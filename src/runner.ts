import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { collectSuiteHelperDeps, type TestIndex } from "./discover.ts";
import { cloneTree, killsOf, linkModules, type LocalWorker, qualify } from "./exec.ts";
import { applyMutant, mutantsOf } from "./mutants.ts";
import type { KillableProc } from "./proc.ts";
import { verdictOf } from "./report.ts";
import type { Mutant, ResultRow, TargetSpec, VerdictMap } from "./types.ts";

// Unused and unreachable diagnostics flag dead code a mutant left behind, not a change in behaviour.
const DEAD_CODE_DIAGNOSTICS = new Set(["6133", "6138", "6192", "6196", "6198", "6199", "6205", "7027", "7028"]);

export function hasTypeError(output: string): boolean {
  return [...output.matchAll(/error TS(\d+):/gu)].some(([, code]) => !DEAD_CODE_DIAGNOSTICS.has(code ?? ""));
}

interface TargetItem {
  readonly mutant: Mutant;
  readonly out: string;
  readonly suites: readonly string[];
}

export interface StaleOnlyWarning {
  readonly file: string;
  readonly stale: number;
  readonly total: number;
  readonly message: string;
}

export interface RunOptions {
  readonly root: string;
  readonly specs: readonly TargetSpec[];
  readonly stopAtKill?: boolean;
  readonly prune?: boolean;
  readonly concurrency?: number;
  readonly timeoutSeconds?: number;
  readonly deadlineMs?: number;
  readonly testIndex?: TestIndex;
  readonly typecheck?: boolean;
  readonly warn?: (message: string) => void;
  readonly progress?: (message: string) => void;
}

export interface RunSummary {
  readonly run: number;
  readonly heldBefore: number;
  readonly unrun: number;
  readonly refused: string | null;
  readonly staleWarnings: readonly StaleOnlyWarning[];
  readonly rows: readonly ResultRow[];
}

const linesOf = (path: string): string[] =>
  existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];

/** Completes a mutant's verdicts: a suite that never ran reads `null` after a kill under `--bail`, else `false`. */
export function finalizeRow(names: readonly string[], raw: Readonly<VerdictMap>, stopAtKill: boolean): VerdictMap {
  const killed = Object.values(raw).includes(true);
  return Object.fromEntries(names.map((name) => [name, name in raw ? (raw[name] ?? null) : stopAtKill && killed ? null : false]));
}

function collectTargets(root: string, specs: readonly TargetSpec[], warn: (message: string) => void) {
  const originals = new Map<string, string>();
  const doneByOut = new Map<string, Set<string>>();
  const allSuites = new Map<string, readonly string[]>();
  const todo: TargetItem[] = [];
  const staleWarnings: StaleOnlyWarning[] = [];
  for (const spec of specs) {
    if (!originals.has(spec.file)) originals.set(spec.file, readFileSync(join(root, spec.file), "utf8"));
    let seen = doneByOut.get(spec.out);
    if (seen === undefined) {
      seen = new Set(linesOf(spec.out).map((line) => (JSON.parse(line) as ResultRow).id));
      doneByOut.set(spec.out, seen);
    }
    const names = Object.keys(spec.suites);
    for (const [name, paths] of Object.entries(spec.suites)) allSuites.set(name, paths);
    const wanted = spec.ids === undefined ? null : new Set(spec.ids.filter((id) => id.startsWith(`${spec.file}:`)));
    const current = mutantsOf(root, spec.file);
    if (wanted !== null && wanted.size > 0) {
      const currentIds = new Set(current.map((mutant) => mutant.id));
      const stale = [...wanted].filter((id) => !currentIds.has(id)).length;
      if (stale > 0) {
        const message = `stale --only IDs in ${spec.file}: ${String(stale)}/${String(wanted.size)} matched no current mutant (code moved since recorded)`;
        staleWarnings.push({ file: spec.file, stale, total: wanted.size, message });
        warn(message);
      }
    }
    for (const mutant of current) {
      if (!seen.has(mutant.id) && (wanted?.has(mutant.id) ?? true)) todo.push({ mutant, out: spec.out, suites: names });
    }
  }
  const heldBefore = [...doneByOut.values()].reduce((sum, set) => sum + set.size, 0);
  return { originals, allSuites, todo, heldBefore, staleWarnings };
}

/** Typechecks a worker's clone with `tsc --noEmit`, incrementally per clone; `null` when the repository has no tsc. */
function tscOf(root: string): ((clone: string) => boolean) | null {
  const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
  if (!existsSync(join(root, "tsconfig.json")) || !existsSync(tsc)) return null;
  return (clone) => {
    const args = ["--noEmit", "--incremental", "--tsBuildInfoFile", join(clone, ".tsbuildinfo"), "-p", "."];
    const ran = Bun.spawnSync([process.execPath, tsc, ...args], { cwd: clone, stdout: "pipe", stderr: "pipe" });
    return hasTypeError(`${ran.stdout.toString()}${ran.stderr.toString()}`);
  };
}

/**
 * Runs each mutant's suites in order, one bailing `bun test` each, in a per-worker copy of the tree,
 * appending each row as it settles. A suite runs unmutated the first time a mutant needs it; one that
 * fails there is skipped with a warning, and mutants that reach it stay unrun. Under `typecheck`, a
 * survivor whose mutated tree fails `tsc` is killed under `typecheck`.
 */
export async function runMutationSpecs(opts: RunOptions): Promise<RunSummary> {
  const stopAtKill = opts.stopAtKill ?? true;
  const prune = opts.prune ?? true;
  const seconds = opts.timeoutSeconds ?? 300;
  const deadline = opts.deadlineMs ?? Number.POSITIVE_INFINITY;
  const defaultConc = Math.max(1, Math.min(8, Math.floor(availableParallelism() / 2)));
  const concurrency = Math.max(1, Math.min(16, opts.concurrency ?? defaultConc));
  const warn = opts.warn ?? ((msg: string) => console.error(msg));
  const progress = opts.progress ?? (() => {});

  const { originals, allSuites, todo, heldBefore, staleWarnings } = collectTargets(opts.root, opts.specs, warn);
  const rows: ResultRow[] = [];
  if (todo.length === 0) return { run: 0, heldBefore, unrun: 0, refused: null, staleWarnings, rows };

  const helperFiles = collectSuiteHelperDeps(opts.root, allSuites, opts.testIndex);
  const workerCount = Math.min(concurrency, todo.length);
  const localConc = Math.min(2, Math.max(1, Math.floor(availableParallelism() / (workerCount * 2))));
  progress(
    `mutating ${String(todo.length)} mutant(s) across ${String(originals.size)} file(s) (${String(allSuites.size)} suite(s)), ${String(workerCount)} worker(s)`,
  );

  const madeDirs = new Set<string>();
  const write = (item: TargetItem, killed: VerdictMap, reached: readonly string[]) => {
    const dir = dirname(item.out);
    if (!madeDirs.has(dir)) mkdirSync(dir, { recursive: true });
    madeDirs.add(dir);
    const { id, file, line, label, source } = item.mutant;
    const tests = reached.flatMap((name) => allSuites.get(name) ?? [name]);
    const row: ResultRow = { id, file, line, label, killed, reached: tests, source };
    appendFileSync(item.out, `${JSON.stringify(row)}\n`);
    rows.push(row);
  };

  const durations = new Map<string, number>();
  const uncovered = new Map<string, Map<string, Set<number>>>();
  const qualified = new Map<string, Promise<string | null>>();
  const passed = new Set<string>();
  const skipped = new Map<string, string>();
  const qualifyOnce = (worker: LocalWorker, name: string): Promise<string | null> => {
    let pending = qualified.get(name);
    if (pending === undefined) {
      pending = (async () => {
        const paths = allSuites.get(name) ?? [];
        const qOpts = { root: opts.root, files: [...originals.keys()], helperFiles: helperFiles.get(name) ?? [], prune, seconds, localConc };
        let res = await qualify(worker, name, paths, qOpts);
        // One slower retry, so a baseline that timed out under load is not mistaken for a broken suite.
        if (res.refused !== null) res = await qualify(worker, name, paths, { ...qOpts, seconds: 2 * seconds, localConc: 1 });
        durations.set(name, res.durationMs);
        if (res.uncovered !== undefined) uncovered.set(name, res.uncovered);
        if (res.refused === null) passed.add(name);
        if (res.refused !== null && !skipped.has(name)) {
          skipped.set(name, res.refused);
          warn(`${res.refused}; skipping suite "${name}"`);
        }
        return res.refused;
      })();
      qualified.set(name, pending);
    }
    return pending;
  };

  const tsc = opts.typecheck === true ? tscOf(opts.root) : null;
  let tscBaseline: boolean | null = null;
  const failsTypecheck = (worker: LocalWorker, mutant: Mutant): boolean => {
    if (tsc === null) return false;
    const original = originals.get(mutant.file) ?? "";
    if (tscBaseline === null) {
      tscBaseline = !tsc(worker.clone);
      if (!tscBaseline) progress("typecheck: the unmutated tree fails tsc, so survivors stay unscreened");
    }
    if (!tscBaseline) return false;
    const path = join(worker.clone, mutant.file);
    writeFileSync(path, applyMutant(original, mutant));
    try {
      return tsc(worker.clone);
    } finally {
      writeFileSync(path, original);
    }
  };

  const ephemeral = mkdtempSync(join(tmpdir(), "bun-mutate-clones-"));
  const activeProcs = new Set<KillableProc>();
  const unrunBy = new Set<string>();
  const queue = [...todo];
  let done = 0;
  let killedSoFar = 0;
  let lastProgressAt = Date.now();

  const runWorker = async (id: number): Promise<void> => {
    const worker: LocalWorker = { id, clone: join(ephemeral, `slot-${String(id)}`) };
    await cloneTree(opts.root, worker.clone);
    linkModules(opts.root, worker.clone);
    for (const [file, text] of originals) {
      rmSync(join(worker.clone, file), { force: true });
      writeFileSync(join(worker.clone, file), text);
    }
    for (let item = queue.shift(); item !== undefined && Date.now() < deadline; item = queue.shift()) {
      const { mutant } = item;
      const outcome = await killsOf(worker, mutant, item.suites, {
        original: originals.get(mutant.file) ?? "",
        suites: allSuites,
        durations,
        stopAtKill,
        seconds,
        localConc,
        activeProcs,
        needsQualifying: (name) => !passed.has(name),
        qualify: (name) => qualifyOnce(worker, name),
        isPruned: (name) => prune && uncovered.get(name)?.get(mutant.file)?.has(mutant.line) === true,
      });
      if (outcome.kind === "refused") {
        unrunBy.add(outcome.why);
        continue;
      }
      let killed = finalizeRow(item.suites, outcome.killed, stopAtKill);
      if (verdictOf(killed) === "survived" && failsTypecheck(worker, mutant)) killed = { ...killed, typecheck: true };
      write(item, killed, outcome.reached);
      done += 1;
      if (Object.values(killed).includes(true)) killedSoFar += 1;
      if (done % 25 === 0 || Date.now() - lastProgressAt >= 10_000) {
        lastProgressAt = Date.now();
        progress(`${String(done)}/${String(todo.length)} done (${String(killedSoFar)} killed)`);
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: workerCount }, (_, id) => runWorker(id)));
  } finally {
    rmSync(ephemeral, { recursive: true, force: true });
  }
  const refused = unrunBy.size === 0 ? null : [...unrunBy].join("\n");
  return { run: rows.length, heldBefore, unrun: todo.length - rows.length, refused, staleWarnings, rows };
}

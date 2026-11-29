import {
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { SUBPROCESS_RE, toPosix } from "./discover.ts";
import { gitMaybe, gitRaw } from "./git.ts";
import { applyMutant } from "./mutants.ts";
import { drainProcess, type KillableProc } from "./proc.ts";
import type { Mutant, VerdictMap } from "./types.ts";

const VERDICT_RE = /\n *\d+ (pass|fail)|\nBailed out after \d+ failures?/;

const CLONE_SKIP_DIRS = new Set(["node_modules", ".bun-mutate", ".cache", ".turbo", ".next", "coverage"]);

const explicitPath = (path: string): string =>
  isAbsolute(path) || path.startsWith("./") || path.startsWith("../") ? path : `./${path}`;

export interface LocalWorker {
  readonly id: number;
  readonly clone: string;
}

export function suiteTimeoutSeconds(capSeconds: number, durationMs: number | undefined): number {
  if (durationMs === undefined) return capSeconds;
  return Math.min(capSeconds, Math.max(12, Math.ceil((durationMs / 1000) * 12) + 8));
}

/** One bailing `bun test` run: `true` when a test failed, `false` when all passed, `null` without a verdict. */
async function verdict(
  cwd: string,
  paths: readonly string[],
  seconds: number,
  localConc: number,
  activeProcs?: Set<KillableProc>,
  covDir?: string,
): Promise<boolean | null> {
  // Keep Bun's per-test timeout above the external SIGKILL watchdog so infinite loops surface as `unread` (`null`).
  const bunTimeoutMs = Math.max(60_000, Math.ceil(seconds * 1000) + 5_000);
  const covArgs = covDir === undefined ? [] : ["--coverage", "--coverage-reporter=lcov", `--coverage-dir=${covDir}`];
  const run = Bun.spawn(
    [
      process.execPath,
      "test",
      "--bail",
      `--max-concurrency=${String(localConc)}`,
      `--timeout=${String(bunTimeoutMs)}`,
      ...covArgs,
      ...paths.map(explicitPath),
    ],
    { cwd, stdout: "pipe", stderr: "pipe", detached: true },
  );
  const { said, code, signalled } = await drainProcess(run, seconds, activeProcs);
  if (signalled) return null;
  return VERDICT_RE.test(said) ? code !== 0 : null;
}

export type KillOutcome =
  | { readonly kind: "ok"; readonly killed: VerdictMap; readonly reached: readonly string[] }
  | { readonly kind: "refused"; readonly why: string; readonly suite: string };

function replaceFile(path: string, contents: string): void {
  // Unlink before writing so Linux hardlinked clones (`cp -al`) never mutate the original workspace file.
  rmSync(path, { force: true });
  writeFileSync(path, contents);
}

/**
 * Runs the mutant against its suites in order, one bailing `bun test` each, in the worker's clone.
 * `qualify` runs a suite's unmutated baseline the first time it is needed (with the clone restored);
 * a suite whose coverage never reaches the mutant's line reads `false` without running.
 */
export async function killsOf(
  seat: LocalWorker,
  mutant: Mutant,
  active: readonly string[],
  opts: {
    readonly original: string;
    readonly suites: ReadonlyMap<string, readonly string[]>;
    readonly durations: ReadonlyMap<string, number>;
    readonly stopAtKill: boolean;
    readonly seconds: number;
    readonly localConc: number;
    readonly activeProcs: Set<KillableProc>;
    readonly needsQualifying: (name: string) => boolean;
    readonly qualify: (name: string) => Promise<string | null>;
    readonly isPruned: (name: string) => boolean;
  },
): Promise<KillOutcome> {
  const target = join(seat.clone, mutant.file);
  const killed: VerdictMap = {};
  const reached: string[] = [];
  replaceFile(target, applyMutant(opts.original, mutant));
  try {
    for (const name of active) {
      if (opts.stopAtKill && Object.values(killed).includes(true)) {
        killed[name] = null;
        continue;
      }
      if (opts.needsQualifying(name)) {
        replaceFile(target, opts.original);
        const why = await opts.qualify(name);
        if (why !== null) return { kind: "refused", why, suite: name };
        replaceFile(target, applyMutant(opts.original, mutant));
      }
      if (opts.isPruned(name)) {
        killed[name] = false;
        continue;
      }
      reached.push(name);
      const seconds = suiteTimeoutSeconds(opts.seconds, opts.durations.get(name));
      killed[name] = await verdict(seat.clone, opts.suites.get(name) ?? [], seconds, opts.localConc, opts.activeProcs);
    }
    return { kind: "ok", killed, reached };
  } finally {
    replaceFile(target, opts.original);
  }
}

export interface Qualification {
  readonly refused: string | null;
  readonly durationMs: number;
  /** Lines of each mutated file the suite loads but never runs; absent when the suite starts processes. */
  readonly uncovered?: Map<string, Set<number>>;
}

/**
 * Runs a suite unmutated in a worker's clone. When pruning and the suite and its helpers start no
 * process, the run records LCOV, so mutants on lines it never runs need not run it.
 */
export async function qualify(
  worker: LocalWorker,
  name: string,
  paths: readonly string[],
  opts: {
    readonly root: string;
    readonly files: readonly string[];
    readonly helperFiles: readonly string[];
    readonly prune: boolean;
    readonly seconds: number;
    readonly localConc: number;
  },
): Promise<Qualification> {
  if (paths.length === 0) return { refused: "no suites given", durationMs: 0 };
  const covDir =
    opts.prune && !spawnsSubprocess(opts.root, paths, opts.helperFiles) ? mkdtempSync(join(tmpdir(), "bm-lcov-")) : undefined;
  try {
    const started = Date.now();
    const said = await verdict(worker.clone, paths, opts.seconds, opts.localConc, undefined, covDir);
    const durationMs = Math.max(1, Date.now() - started);
    if (said !== false) {
      const why = `baseline suite "${name}" did not pass unmutated (${said === true ? "failed" : "no verdict"})`;
      return { refused: why, durationMs };
    }
    const lcov = covDir === undefined ? null : join(covDir, "lcov.info");
    if (lcov === null || !existsSync(lcov)) return { refused: null, durationMs };
    const uncovered = parseCoverage(worker.clone, readFileSync(lcov, "utf8"), new Set(opts.files.map(toPosix)));
    return { refused: null, durationMs, uncovered };
  } finally {
    if (covDir !== undefined) rmSync(covDir, { recursive: true, force: true });
  }
}

function cloneGitTree(absRoot: string, absDest: string, skipInsideRoot: string | null): boolean {
  if (gitMaybe(absRoot, "rev-parse", "--show-prefix") !== "") return false;
  const objects = gitMaybe(absRoot, "rev-parse", "--path-format=absolute", "--git-path", "objects");
  if (objects === null) return false;
  const listed = gitRaw(
    absRoot,
    "-c",
    "core.quotePath=false",
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
  );
  if (listed === null) return false;
  if (gitMaybe(absDest, "init", "-q") === null) return false;
  mkdirSync(join(absDest, ".git", "objects", "info"), { recursive: true });
  writeFileSync(join(absDest, ".git", "objects", "info", "alternates"), `${objects}\n`);
  const head = gitMaybe(absRoot, "rev-parse", "-q", "--verify", "HEAD^{commit}");
  if (head !== null) writeFileSync(join(absDest, ".git", "HEAD"), `${head}\n`);
  const index = gitMaybe(absRoot, "rev-parse", "--path-format=absolute", "--git-path", "index");
  if (index !== null && existsSync(index)) {
    copyFileSync(index, join(absDest, ".git", "index"), constants.COPYFILE_FICLONE);
  }
  // Use `git for-each-ref` so refs replicate cleanly across both files and reftable backends without copying `.lock` files.
  const refs = gitRaw(absRoot, "for-each-ref", "--format=%(objectname) %(refname)");
  if (refs !== null && refs.length > 0) {
    writeFileSync(join(absDest, ".git", "packed-refs"), `# pack-refs with: peeled fully-peeled sorted \n${refs}`);
  }
  const common = gitMaybe(absRoot, "rev-parse", "--path-format=absolute", "--git-common-dir");
  if (common !== null) {
    const shallow = join(common, "shallow");
    if (existsSync(shallow)) copyFileSync(shallow, join(absDest, ".git", "shallow"), constants.COPYFILE_FICLONE);
  }
  const made = new Set<string>();
  for (const rel of listed.split("\0")) {
    if (rel === "") continue;
    const top = rel.split("/")[0] ?? "";
    if (CLONE_SKIP_DIRS.has(top) || top.startsWith(".bun-mutate") || top === skipInsideRoot) continue;
    const src = join(absRoot, rel);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(src);
    } catch {
      continue;
    }
    const dst = join(absDest, rel);
    const parent = dirname(dst);
    if (!made.has(parent)) {
      mkdirSync(parent, { recursive: true });
      made.add(parent);
    }
    if (stat.isSymbolicLink()) symlinkSync(readlinkSync(src), dst);
    else if (stat.isFile()) copyFileSync(src, dst, constants.COPYFILE_FICLONE);
  }
  return true;
}

export async function cloneTree(root: string, dest: string): Promise<void> {
  const absRoot = resolve(root);
  const absDest = resolve(dest);
  rmSync(absDest, { recursive: true, force: true });
  mkdirSync(absDest, { recursive: true });
  const skipInsideRoot = absDest.startsWith(`${absRoot}/`)
    ? absDest.slice(absRoot.length + 1).split("/")[0] ?? null
    : null;
  if (cloneGitTree(absRoot, absDest, skipInsideRoot)) return;
  rmSync(absDest, { recursive: true, force: true });
  mkdirSync(absDest, { recursive: true });
  const entries = readdirSync(absRoot).filter(
    (name) => !CLONE_SKIP_DIRS.has(name) && !name.startsWith(".bun-mutate") && name !== skipInsideRoot,
  );
  if (entries.length > 0 && (process.platform === "darwin" || process.platform === "linux")) {
    const flag = process.platform === "darwin" ? "-cRp" : "-al";
    const fast = Bun.spawn(["cp", flag, ...entries.map((name) => join(absRoot, name)), absDest], {
      stdout: "ignore",
      stderr: "ignore",
    });
    if ((await fast.exited) === 0) return;
    rmSync(absDest, { recursive: true, force: true });
    mkdirSync(absDest, { recursive: true });
  }
  for (const name of entries) {
    cpSync(join(absRoot, name), join(absDest, name), { recursive: true, force: true });
  }
}

export function linkModules(root: string, clone: string): void {
  const absRoot = resolve(root);
  const rootModules = join(absRoot, "node_modules");
  const cloneModules = join(clone, "node_modules");
  if (existsSync(rootModules) && !existsSync(cloneModules)) {
    symlinkSync(rootModules, cloneModules);
  }
  for (const wsDir of ["packages", "apps"]) {
    const absWs = join(absRoot, wsDir);
    if (!existsSync(absWs)) continue;
    try {
      for (const entry of readdirSync(absWs, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const pkgMods = join(absWs, entry.name, "node_modules");
        const clonePkgMods = join(clone, wsDir, entry.name, "node_modules");
        if (existsSync(pkgMods) && existsSync(dirname(clonePkgMods)) && !existsSync(clonePkgMods)) {
          symlinkSync(pkgMods, clonePkgMods);
        }
      }
    } catch {
      // Ignore unreadable workspace directories
    }
  }
}

export function spawnsSubprocess(
  root: string,
  paths: readonly string[],
  helperFiles: readonly string[] = [],
): boolean {
  for (const path of [...paths, ...helperFiles]) {
    const full = join(root, path);
    if (existsSync(full) && SUBPROCESS_RE.test(readFileSync(full, "utf8"))) return true;
  }
  return false;
}

function parseCoverage(root: string, lcov: string, files: ReadonlySet<string>): Map<string, Set<number>> {
  const uncovered = new Map<string, Set<number>>();
  let current: string | null = null;
  for (const row of lcov.split("\n")) {
    if (row.startsWith("SF:")) {
      const raw = row.slice(3).trim();
      const norm = toPosix(isAbsolute(raw) ? relative(root, raw) : raw);
      current = files.has(norm) ? norm : null;
    } else if (current !== null && row.startsWith("DA:")) {
      const [lineNo = "", hits = ""] = row.slice(3).split(",");
      if (hits === "0") uncovered.set(current, (uncovered.get(current) ?? new Set<number>()).add(Number(lineNo)));
    } else if (row === "end_of_record") {
      current = null;
    }
  }
  return uncovered;
}

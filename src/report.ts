import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mutantsOf, mutatedLine } from "./mutants.ts";
import type { Mutant, ResultRow, VerdictKind, VerdictMap } from "./types.ts";

export function verdictOf(killed: Readonly<VerdictMap>): VerdictKind {
  const verdicts = Object.values(killed);
  if (verdicts.includes(true)) return "killed";
  return verdicts.length > 0 && verdicts.every((one) => one === false) ? "survived" : "unread";
}

export function classifyRow(row: ResultRow, oldSuite: string | null = null): string {
  if (oldSuite === null) return verdictOf(row.killed);
  const others = new Set(
    Object.entries(row.killed).flatMap(([name, kill]) => (name === oldSuite ? [] : [kill])),
  );
  const kept = others.has(true);
  if (!kept && (row.killed[oldSuite] == null || others.has(null))) return "unread";
  return `${row.killed[oldSuite] === true ? "O" : "-"}${kept ? "N" : "-"}`;
}

export function rowsOf(path: string): ResultRow[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ResultRow);
}

const keyOf = (file: string, label: string, source: string) => `${file}  ${label}  ${source}`;

export interface TreeReading {
  /** One row per mutant of the current tree that some earlier row anchors to, sorted by file and line. */
  readonly rows: ResultRow[];
  /** Earlier mutants whose file, line text or operator no longer exists at the current tree. */
  readonly gone: number;
}

/**
 * Reads rows from any number of runs at the current tree. A row anchors to every current mutant
 * with its label on a line whose trimmed text matches the row's, nearest its old line first (rows
 * written before `source` was recorded anchor by ID alone), so line shifts keep it and any edit to
 * its line retires it. Rows that anchor to one mutant merge suite by suite in the order given: a
 * later verdict replaces an earlier one, except that a kill stands until its line changes.
 */
export function readAtTree(root: string, rows: readonly ResultRow[]): TreeReading {
  const current = new Map<string, readonly Mutant[]>();
  const texts = new Map<string, string>();
  const merged = new Map<string, ResultRow>();
  const gone = new Set<string>();
  for (const row of rows) {
    if (!current.has(row.file)) {
      const exists = existsSync(join(root, row.file));
      current.set(row.file, exists ? mutantsOf(root, row.file) : []);
      texts.set(row.file, exists ? readFileSync(join(root, row.file), "utf8") : "");
    }
    const same = (current.get(row.file) ?? []).filter(
      (mutant) =>
        mutant.label === row.label && (row.source === undefined ? mutant.id === row.id : mutant.source === row.source),
    );
    const nearest = Math.min(...same.map((mutant) => Math.abs(mutant.line - row.line)));
    const at = same.filter((mutant) => Math.abs(mutant.line - row.line) === nearest);
    if (at.length === 0) gone.add(`${keyOf(row.file, row.label, row.source ?? row.id)}  ${String(row.line)}`);
    for (const mutant of at) {
      const prior = merged.get(mutant.id);
      const killed: VerdictMap = { ...prior?.killed };
      for (const [suite, kill] of Object.entries(row.killed)) if (killed[suite] !== true) killed[suite] = kill;
      const reach = [prior?.reached, row.reached].filter((one) => one !== undefined);
      const { id, file, line, label, source } = mutant;
      merged.set(id, {
        id,
        file,
        line,
        label,
        killed,
        source,
        after: mutatedLine(texts.get(file) ?? "", mutant),
        ...(reach.length === 0 ? {} : { reached: [...new Set(reach.flat())] }),
      });
    }
  }
  const sorted = [...merged.values()].toSorted((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  return { rows: sorted, gone: gone.size };
}

export interface SurvivorEntry {
  readonly id: string;
  readonly file: string;
  readonly line: number;
  readonly label: string;
  readonly source: string;
  readonly key: string;
  readonly reached: readonly string[] | null;
  readonly after: string | null;
}

export const ANSWER_KINDS: ReadonlySet<string> = new Set(["equivalent", "presentation", "unit-only"]);

export interface Answer {
  readonly file: string;
  /** The mutation operator, or `*` for every survivor on the line. */
  readonly label: string;
  readonly source: string;
}

/** Answers keyed by `file  label  source`. */
export type Answers = ReadonlyMap<string, Answer>;

/**
 * Reads a ledger of answered survivors: one tab-separated row per answer with columns `path`,
 * `label` (or `*` for every survivor on the line), `source` (the trimmed source line), `kind` and
 * `reason`, under an optional header row. An `equivalent` survivor changes nothing observable, a
 * `presentation` one changes only printed wording, and a `unit-only` one sits on a guard no table,
 * property check or end-to-end flow can reach. Editing the line retires its answer.
 */
export function readAnswers(path: string | null): Answers {
  if (path === null || !existsSync(path)) return new Map();
  const rows = readFileSync(path, "utf8").split("\n").filter(Boolean);
  return new Map(
    rows
      .filter((row, at) => !(at === 0 && row.startsWith("path\t")))
      .map((row) => {
        const [file = "", label = "", source = "", kind = "", reason = ""] = row.split("\t");
        if (!ANSWER_KINDS.has(kind) || reason.trim().split(/\s+/u).length < 3) {
          throw new Error(
            `${path}: "${row}" needs a kind (${[...ANSWER_KINDS].join(", ")}) and a reason a reviewer can check`,
          );
        }
        return [keyOf(file, label, source), { file, label, source }] as const;
      }),
  );
}

export const isAnswered = (answers: Answers, { file, label, source }: Answer): boolean =>
  answers.has(keyOf(file, label, source)) || answers.has(keyOf(file, "*", source));

/** Answers whose line no longer exists in their file: each answers nothing and wants deleting. */
export function lapsedAnswers(root: string, answers: Answers): string[] {
  const lines = new Map<string, ReadonlySet<string>>();
  return [...answers].flatMap(([key, { file, source }]) => {
    if (!lines.has(file)) {
      const full = join(root, file);
      lines.set(file, new Set(existsSync(full) ? readFileSync(full, "utf8").split("\n").map((one) => one.trim()) : []));
    }
    return lines.get(file)?.has(source) === true ? [] : [key];
  });
}

export const survivorLineCount = (entries: readonly SurvivorEntry[]): number =>
  new Set(entries.map(({ file, line }) => `${file}:${String(line)}`)).size;

/** How to resolve a survivor given the suites that ran with it active. */
export function routeOf(reached: readonly string[]): string {
  if (reached.length === 0) {
    return "no test runs its line: cover it, delete it if nothing calls it, or answer it";
  }
  const named = reached.slice(0, 3).map((suite) => `\`${suite}\``);
  const more = reached.length > 3 ? ` and ${String(reached.length - 3)} more` : "";
  return `ran under ${named.join(", ")}${more}: assert it through one of these tests, or answer it`;
}

export function survivorEntries(rows: readonly ResultRow[]): SurvivorEntry[] {
  return rows.flatMap((row) => {
    if (verdictOf(row.killed) !== "survived") return [];
    const { id, file, line, label, source = "" } = row;
    const after = row.after ?? null;
    return [{ id, file, line, label, source, key: keyOf(file, label, source), reached: row.reached ?? null, after }];
  });
}

export function formatSurvivorClusters(entries: readonly SurvivorEntry[]): string[] {
  const groups = [...Map.groupBy(entries, ({ file, line }) => `${file}:${String(line)}`).values()].toSorted(
    (a, b) =>
      b.length - a.length ||
      (a[0]?.file ?? "").localeCompare(b[0]?.file ?? "") ||
      (a[0]?.line ?? 0) - (b[0]?.line ?? 0),
  );
  return groups.flatMap((group) => {
    const first = group[0];
    if (first === undefined) return [];
    const snippet = first.source === "" ? "" : `  ${first.source}`;
    const line = `- \`${first.file}:${String(first.line)}${snippet}\``;
    const changes = group.map(({ label, after }) => `  - ${label}${after === null ? "" : `: \`${after}\``}`);
    const known = group.flatMap(({ reached }) => (reached === null ? [] : [reached]));
    if (known.length < group.length) return [line, ...changes];
    return [line, ...changes, `  ${routeOf([...new Set(known.flat())])}`];
  });
}

const suitesInGroup = (group: readonly ResultRow[]): string =>
  [...new Set(group.flatMap((row) => Object.keys(row.killed)))].join(", ");

/** Tabulates rows against a baseline suite: killed by it and by newer suites (`ON`), by it alone, and so on. */
export function formatReportTable(rows: readonly ResultRow[], oldSuite: string): string {
  const columns = ["ON", "O-", "-N", "--", "unread"];
  const lines = [["file", ...columns].join("  ")];
  for (const [file, group] of Map.groupBy(rows, (row) => row.file)) {
    const counts = columns.map((kind) => String(group.filter((row) => classifyRow(row, oldSuite) === kind).length));
    lines.push([file, ...counts].join("  "));
  }
  return lines.join("\n");
}

export function recheckIdsOf(rows: readonly ResultRow[], oldSuite: string | null = null): string[] {
  const survivorKind = oldSuite === null ? "survived" : "O-";
  const ids: string[] = [];
  for (const row of rows) {
    const kind = classifyRow(row, oldSuite);
    if (kind === survivorKind || kind === "unread") ids.push(row.id);
  }
  return ids;
}

export function writeSurvivorsFile(path: string, ids: readonly string[]): boolean {
  if (ids.length === 0) return false;
  writeFileSync(path, `${ids.join("\n")}\n`);
  return true;
}

export function mutationScore(killed: number, survived: number): number | null {
  const scored = killed + survived;
  return scored === 0 ? null : (killed / scored) * 100;
}

export function formatScore(killed: number, survived: number): string {
  const pct = mutationScore(killed, survived);
  return pct === null ? "n/a" : `${pct.toFixed(1)}%`;
}

export interface MarkdownReport {
  readonly markdown: string;
  readonly killed: number;
  readonly survived: number;
  /** Unanswered survivors at the current tree. */
  readonly open: number;
  readonly unread: number;
  readonly score: number | null;
  /** The unanswered survivors at the current tree. */
  readonly survivors: readonly SurvivorEntry[];
  /** Current IDs of the unread mutants. */
  readonly unreadIds: readonly string[];
  /** What to do next, in order, as plain sentences with exact commands. */
  readonly next: readonly string[];
  /** Each open survivor line with how to resolve it, then how to answer survivors and rerun unread mutants. */
  readonly steps: readonly string[];
  /** Current IDs of the unanswered survivors and unread mutants, for `--only`. */
  readonly recheckIds: readonly string[];
  /** Answers no survivor of a fully mutated file matches any more (listed with `listStale`). */
  readonly stale: readonly string[];
  /** Answers whose line no longer exists in their file. */
  readonly lapsed: readonly string[];
  /** Earlier mutants whose line has since changed or gone. */
  readonly gone: number;
}

/** Reads rows from any number of runs at the current tree (`readAtTree`) and reports what remains open. */
export function buildMarkdownReport(opts: {
  readonly root: string;
  readonly heading: string;
  readonly rows: readonly ResultRow[];
  readonly untested?: readonly (readonly [string, number])[];
  readonly idsFile?: string | null;
  readonly answered?: Answers;
  readonly listStale?: boolean;
  /** The command that reruns this report's open survivors and unread mutants. */
  readonly recheck?: string | null;
}): MarkdownReport {
  const answered = opts.answered ?? new Map<string, Answer>();
  const { rows, gone } = readAtTree(opts.root, opts.rows);
  const all = survivorEntries(rows);
  const entries = all.filter((entry) => !isAnswered(answered, entry));
  const openIds = new Set(entries.map(({ id }) => id));
  const recheckIds = rows.flatMap(({ id, killed }) => (openIds.has(id) || verdictOf(killed) === "unread" ? [id] : []));
  const mutated = new Set(rows.map(({ file }) => file));
  const live = new Set(all.flatMap(({ file, label, source }) => [keyOf(file, label, source), keyOf(file, "*", source)]));
  const stale =
    opts.listStale === true
      ? [...answered].flatMap(([key, { file }]) => (mutated.has(file) && !live.has(key) ? [key] : []))
      : [];
  const lapsed = lapsedAnswers(opts.root, answered);
  const counts = (group: readonly ResultRow[]) =>
    (["killed", "survived", "unread"] as const).map((kind) => group.filter((row) => verdictOf(row.killed) === kind).length);
  const lines = [
    opts.heading,
    "",
    "| file | killed | survived | unread | score | suites |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const [file, group] of Map.groupBy(rows, (row) => row.file)) {
    const [k = 0, s = 0, u = 0] = counts(group);
    lines.push(`| \`${file}\` | ${String(k)} | ${String(s)} | ${String(u)} | ${formatScore(k, s)} | ${suitesInGroup(group)} |`);
  }
  const [killed = 0, survived = 0, unread = 0] = counts(rows);
  const unreadIds = rows.flatMap(({ id, killed }) => (verdictOf(killed) === "unread" ? [id] : []));
  const rerun = opts.recheck == null ? "`bun-mutate run --recheck <results.jsonl>`" : `\`${opts.recheck}\``;
  const next = [
    ...lapsed.map((key) => `Delete the ledger row whose line is gone: \`${key}\`.`),
    ...(entries.length === 0
      ? []
      : [
          `Kill each survivor with an assertion in one of the tests that ran it, one that fails on the mutated line shown and passes on the original; where no test runs the line, add one or delete code nothing calls.`,
          "Answer a survivor no test should catch with a tab-separated row in the ledger (`answered-survivors.tsv`, or `--answers`): path, label (or `*` for the whole line), source line, kind (`equivalent`, `presentation` or `unit-only`) and a reason a reviewer can check.",
        ]),
    ...(unread === 0
      ? []
      : [`${String(unread)} mutant(s) timed out or crashed and have no verdict; rerun them, raising \`--timeout\` if they hang.`]),
    ...(recheckIds.length === 0 ? [] : [`Then rerun what is open with ${rerun}, and repeat until nothing is.`]),
  ];
  const steps = [...formatSurvivorClusters(entries), ...(next.length === 0 ? [] : ["", "Next:", ...next.map((step, at) => `${String(at + 1)}. ${step}`)])];
  lines.push("");
  for (const [file, n] of opts.untested ?? []) lines.push(`No nearby test: \`${file}\` (${String(n)} mutants)`);
  lines.push(
    `Totals: ${String(rows.length)} mutants (${String(killed)} killed, ${String(survived)} survived, ${String(entries.length)} unanswered across ${String(survivorLineCount(entries))} line(s), ${String(unread)} unread, score ${formatScore(killed, survived)})`,
  );
  if (all.length > entries.length) lines.push(`Answered in the ledger: ${String(all.length - entries.length)}`);
  if (gone > 0) lines.push(`Gone: ${String(gone)} earlier mutant(s) on lines since changed or removed`);
  for (const key of stale) lines.push(`Stale answer, no such survivor now (delete the row): \`${key}\``);
  if (opts.idsFile !== null && opts.idsFile !== undefined && recheckIds.length > 0) {
    lines.push(`Recheck IDs (\`bun-mutate run --only\`): \`${opts.idsFile}\``);
  }
  lines.push(...steps);
  return {
    markdown: `${lines.join("\n")}\n`,
    killed,
    survived,
    open: entries.length,
    unread,
    score: mutationScore(killed, survived),
    survivors: entries,
    unreadIds,
    next,
    steps,
    recheckIds,
    stale,
    lapsed,
    gone,
  };
}

export interface Recheck {
  /** Mutant IDs at the current tree, by file, that carry an earlier run's open rows. */
  readonly targets: Map<string, string[]>;
  /** Earlier mutants whose file, line text or operator no longer exists at the current tree. */
  readonly gone: number;
  /** Open mutants of the current tree. */
  readonly anchored: number;
}

/**
 * Finds an earlier run's unanswered survivors and unread mutants at the current tree
 * (`readAtTree`), so tests added since can be checked without a full run.
 */
export function recheckTargets(root: string, rows: readonly ResultRow[], answered: Answers = new Map()): Recheck {
  const reading = readAtTree(root, rows);
  const open = reading.rows.filter((row) => {
    const verdict = verdictOf(row.killed);
    return verdict === "unread" || (verdict === "survived" && !isAnswered(answered, { ...row, source: row.source ?? "" }));
  });
  const targets = new Map<string, string[]>();
  for (const { file, id } of open) targets.set(file, [...(targets.get(file) ?? []), id]);
  return { targets, gone: reading.gone, anchored: open.length };
}

/** The report as data for an agent: every open item with what it needs to act, and the steps in order. */
export function agentView(report: MarkdownReport) {
  return {
    killed: report.killed,
    survived: report.survived,
    unread: report.unread,
    score: report.score,
    open: report.survivors.map(({ id, file, line, label, source, after, reached }) => ({
      id,
      file,
      line,
      label,
      source,
      mutated: after,
      tests: reached,
      ledgerRow: [file, label, source, "<equivalent|presentation|unit-only>", "<reason>"].join("\t"),
    })),
    unreadIds: report.unreadIds,
    lapsed: report.lapsed,
    stale: report.stale,
    next: report.next,
  };
}

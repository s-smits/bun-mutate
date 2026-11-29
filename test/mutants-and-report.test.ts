import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentView,
  buildMarkdownReport,
  classifyRow,
  formatReportTable,
  formatSurvivorClusters,
  lapsedAnswers,
  mutantsFromSource,
  readAnswers,
  recheckIdsOf,
  routeOf,
  runMutationSpecs,
  survivorEntries,
  verdictOf,
  writeSurvivorsFile,
} from "../src/index.ts";
import type { ResultRow } from "../src/types.ts";

describe("mutantsFromSource", () => {
  it("generates expected syntactic mutations and skips inert nodes", () => {
    const source = [
      'import { join } from "node:path";',
      "type Flag = true | false;",
      "interface Pair { a: number; b: number; }",
      "export function check(a: number, b: number, ok: boolean): number {",
      "  console.log(a + b, ok === true);",
      "  const msg = `sum=${a + b}`;",
      "  if (!ok && a < b) return a + 1;",
      "  if (a === 0) throw new Error(b > 1 ? 'many' : 'one');",
      "  return a >= b ? 10 : 20;",
      "}",
      "export const obj = { 1: true };",
    ].join("\n");

    const mutants = mutantsFromSource("src/sample.ts", source);
    const labels = mutants.map((m) => m.label);

    // Inert lines: import (1), type (2), interface (3), console.log (5), template literal (6)
    expect(mutants.every((m) => ![1, 2, 3, 5, 6].includes(m.line))).toBe(true);
    // On line 8: `if (a === 0)` guard IS mutated, while `new Error(...)` message ternary is arid
    const line8Labels = mutants.filter((m) => m.line === 8).map((m) => m.label);
    expect(line8Labels).toContain("delete if");
    expect(line8Labels).toContain("=== -> !==");
    expect(line8Labels).not.toContain("> -> >=");
    expect(line8Labels).not.toContain("swap ?:");
    // Numeric property name `1` in `{ 1: true }` must not be mutated
    expect(mutants.some((m) => m.line === 11 && m.label === "1 -> 2")).toBe(false);
    // Boolean value in `{ 1: true }` IS mutated
    expect(mutants.some((m) => m.line === 11 && m.label === "true -> false")).toBe(true);

    expect(labels).toContain("delete if");
    expect(labels).toContain("drop !");
    expect(labels).toContain("&& -> ||");
    expect(labels).toContain("< -> <=");
    expect(labels).toContain("+ -> -");
    expect(labels).toContain("1 -> 2");
    expect(labels).toContain("swap ?:");
    expect(labels).toContain(">= -> >");
    expect(labels).toContain("10 -> 11");
    expect(labels).toContain("20 -> 21");
  });
});

describe("verdictOf and reporting", () => {
  it("enforces strict verdict honesty (mixed false/null is unread)", () => {
    expect(verdictOf({ a: true, b: null })).toBe("killed");
    expect(verdictOf({ a: false, b: true })).toBe("killed");
    expect(verdictOf({ a: false, b: false })).toBe("survived");
    expect(verdictOf({ a: false, b: null })).toBe("unread");
    expect(verdictOf({ a: null })).toBe("unread");
    expect(verdictOf({})).toBe("unread");
  });

  it("classifies rows against an --old baseline suite", () => {
    const mk = (killed: Record<string, boolean | null>): ResultRow => ({
      id: "src/a.ts:1:+ -> -",
      file: "src/a.ts",
      line: 1,
      label: "+ -> -",
      killed,
    });
    expect(classifyRow(mk({ old: true, fresh: true }), "old")).toBe("ON");
    expect(classifyRow(mk({ old: true, fresh: false }), "old")).toBe("O-");
    expect(classifyRow(mk({ old: false, fresh: true }), "old")).toBe("-N");
    expect(classifyRow(mk({ old: false, fresh: false }), "old")).toBe("--");
    expect(classifyRow(mk({ old: true, fresh: null }), "old")).toBe("unread");
    expect(classifyRow(mk({ old: null, fresh: false }), "old")).toBe("unread");
  });

  it("clusters survivors by file:line, diffs fresh survivors, and exports survivors.ids.txt", () => {
    const dir = mkdtempSync(join(tmpdir(), "bm-report-"));
    try {
      const src = ["export function f(x: number) {", "  return x > 0 && x < 10;", "}"].join("\n");
      writeFileSync(join(dir, "a.ts"), src);
      const source = "return x > 0 && x < 10;";
      const rows: ResultRow[] = [
        { id: "a.ts:38:> -> >=", file: "a.ts", line: 2, label: "> -> >=", killed: { u: false }, source },
        { id: "a.ts:43:&& -> ||", file: "a.ts", line: 2, label: "&& -> ||", killed: { u: false }, source },
        { id: "a.ts:48:< -> <=", file: "a.ts", line: 2, label: "< -> <=", killed: { u: false }, source },
        { id: "a.ts:50:10 -> 11", file: "a.ts", line: 2, label: "10 -> 11", killed: { u: true }, source },
        { id: "a.ts:40:0 -> 1", file: "a.ts", line: 2, label: "0 -> 1", killed: { u: false, v: null }, source },
      ];

      const entries = survivorEntries(rows);
      expect(entries).toHaveLength(3);

      const clusters = formatSurvivorClusters(entries);
      expect(clusters).toEqual([
        "- `a.ts:2  return x > 0 && x < 10;`",
        "  - > -> >=",
        "  - && -> ||",
        "  - < -> <=",
      ]);


      const ids = recheckIdsOf(rows);
      expect(ids).toEqual([
        "a.ts:38:> -> >=",
        "a.ts:43:&& -> ||",
        "a.ts:48:< -> <=",
        "a.ts:40:0 -> 1",
      ]);

      const idsPath = join(dir, "survivors.ids.txt");
      expect(writeSurvivorsFile(idsPath, ids)).toBe(true);
      expect(readFileSync(idsPath, "utf8").trim().split("\n")).toEqual(ids);

      expect(formatReportTable(rows, "u").split("\n")).toEqual(["file  ON  O-  -N  --  unread", "a.ts  0  1  0  3  1"]);

      const md = buildMarkdownReport({ root: dir, heading: "# Test", rows, idsFile: idsPath });
      expect(md.killed).toBe(1);
      expect(md.survived).toBe(3);
      expect(md.unread).toBe(1);
      expect(md.markdown).toContain("| `a.ts` | 1 | 3 | 1 | 25.0% | u, v |");
      expect(md.markdown).toContain(idsPath);
      expect(md.recheckIds).toEqual(["a.ts:42:> -> >=", "a.ts:46:&& -> ||", "a.ts:51:< -> <=", "a.ts:44:0 -> 1"]);

      // A later run over the same tree layers on: its kill stands, and its verdicts replace earlier ones.
      const later: ResultRow[] = [
        { id: "a.ts:46:&& -> ||", file: "a.ts", line: 2, label: "&& -> ||", killed: { w: true }, source },
        { id: "a.ts:44:0 -> 1", file: "a.ts", line: 2, label: "0 -> 1", killed: { v: false }, source },
        { id: "a.ts:53:10 -> 11", file: "a.ts", line: 2, label: "10 -> 11", killed: { u: false }, source },
      ];
      const layered = buildMarkdownReport({ root: dir, heading: "# Test", rows: [...rows, ...later] });
      expect([layered.killed, layered.survived, layered.unread, layered.gone]).toEqual([2, 3, 0, 0]);
      writeFileSync(join(dir, "a.ts"), `// Bounds.\n${src.replace("x < 10", "x < 11")}`);
      const edited = buildMarkdownReport({ root: dir, heading: "# Test", rows: [...rows, ...later] });
      expect([edited.killed + edited.survived + edited.unread, edited.gone]).toEqual([0, 5]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("drops answered survivors from the report and recheck IDs, lists stale answers, and routes the rest by the suites that run them", () => {
    const dir = mkdtempSync(join(tmpdir(), "bm-answers-"));
    try {
      const src = ["export function f(x: number) {", "  if (x < 0) return 0;", "  return x > 1 ? x : 1;", "}"];
      writeFileSync(join(dir, "a.ts"), src.join("\n"));
      const [guard, tail] = ["if (x < 0) return 0;", "return x > 1 ? x : 1;"];
      const rows: ResultRow[] = [
        { id: "a.ts:40:< -> <=", file: "a.ts", line: 2, label: "< -> <=", killed: { u: false, v: false }, reached: ["u"], source: guard },
        { id: "a.ts:60:> -> >=", file: "a.ts", line: 3, label: "> -> >=", killed: { u: false, v: false }, reached: [], source: tail },
        { id: "a.ts:50:delete if", file: "a.ts", line: 2, label: "delete if", killed: { u: false, v: false }, reached: ["u"], source: guard },
      ];
      const ledger = join(dir, "answered-survivors.tsv");
      const answer = (label: string, source: string, kind: string) =>
        ["a.ts", label, source, kind, "x is never zero or below at any caller"].join("\t");
      writeFileSync(
        ledger,
        [
          "path\tlabel\tsource\tkind\treason",
          answer("< -> <=", "if (x < 0) return 0;", "equivalent"),
          answer("> -> >=", "return x > 2 ? x : 1;", "unit-only"),
          "",
        ].join("\n"),
      );

      const md = buildMarkdownReport({
        root: dir,
        heading: "# Test",
        rows,
        answered: readAnswers(ledger),
        listStale: true,
      });
      expect([md.survived, md.open]).toEqual([3, 2]);
      expect(md.recheckIds).toEqual(["a.ts:33:delete if", "a.ts:65:> -> >="]);
      expect(md.stale).toEqual(["a.ts  > -> >=  return x > 2 ? x : 1;"]);
      expect(md.lapsed).toEqual(["a.ts  > -> >=  return x > 2 ? x : 1;"]);
      expect(md.next[0]).toBe("Delete the ledger row whose line is gone: `a.ts  > -> >=  return x > 2 ? x : 1;`.");
      expect(md.next.at(-1)).toBe("Then rerun what is open with `bun-mutate run --recheck <results.jsonl>`, and repeat until nothing is.");
      const view = agentView(md);
      expect(view.open.map(({ mutated, tests, ledgerRow }) => [mutated, tests, ledgerRow.split("\t").slice(0, 3)])).toEqual([
        ["(statement removed)", ["u"], ["a.ts", "delete if", guard]],
        ["return x >= 1 ? x : 1;", [], ["a.ts", "> -> >=", tail]],
      ]);

      writeFileSync(ledger, `${answer("*", guard, "equivalent")}\n`);
      const wild = buildMarkdownReport({ root: dir, heading: "# Test", rows, answered: readAnswers(ledger) });
      expect([wild.open, wild.recheckIds, wild.lapsed]).toEqual([1, ["a.ts:65:> -> >="], []]);
      expect(md.steps.slice(0, 8)).toEqual([
        "- `a.ts:2  if (x < 0) return 0;`",
        "  - delete if: `(statement removed)`",
        "  ran under `u`: assert it through one of these tests, or answer it",
        "- `a.ts:3  return x > 1 ? x : 1;`",
        "  - > -> >=: `return x >= 1 ? x : 1;`",
        "  no test runs its line: cover it, delete it if nothing calls it, or answer it",
        "",
        "Next:",
      ]);
      expect(routeOf(["a", "b", "c", "d"])).toStartWith("ran under `a`, `b`, `c` and 1 more:");
      expect(formatSurvivorClusters(survivorEntries(rows.map(({ reached: _, ...row }) => row))).filter((line) => !line.startsWith("  - "))).toHaveLength(2);

      for (const kind of ["fine", "presentation"]) {
        const bad = join(dir, `${kind}.tsv`);
        writeFileSync(bad, `${["a.ts", "< -> <=", "x", kind, kind === "fine" ? "a checkable reason here" : "short"].join("\t")}\n`);
        expect(() => readAnswers(bad)).toThrow("needs a kind (equivalent, presentation, unit-only)");
      }
      expect(readAnswers(join(dir, "missing.tsv")).size).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits an explicit stale --only IDs warning when byte offsets shifted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bm-stale-"));
    try {
      writeFileSync(join(dir, "math.ts"), "export function add(a: number, b: number) { return a + b; }\n");
      writeFileSync(
        join(dir, "math.test.ts"),
        'import { expect, it } from "bun:test";\nimport { add } from "./math.ts";\nit("adds", () => { expect(add(1, 2)).toBe(3); });\n',
      );
      const warnings: string[] = [];
      const res = await runMutationSpecs({
        root: dir,
        specs: [
          {
            file: "math.ts",
            out: join(dir, "out.jsonl"),
            suites: { math: ["math.test.ts"] },
            ids: ["math.ts:999:+ -> -", "math.ts:1234:< -> <="],
          },
        ],
        warn: (msg) => warnings.push(msg),
      });
      expect(res.run).toBe(0);
      expect(res.staleWarnings).toHaveLength(1);
      expect(res.staleWarnings[0]?.stale).toBe(2);
      expect(res.staleWarnings[0]?.total).toBe(2);
      expect(warnings[0]).toContain("stale --only IDs in math.ts: 2/2 matched no current mutant");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the .agents and .claude skills identical and the root answered-survivors.tsv valid", () => {
    const repo = join(import.meta.dir, "..");
    const agentsSkill = readFileSync(join(repo, ".agents/skills/bun-mutate/SKILL.md"), "utf8");
    const claudeSkill = readFileSync(join(repo, ".claude/skills/bun-mutate/SKILL.md"), "utf8");
    expect(claudeSkill).toBe(agentsSkill);
    expect(agentsSkill).toContain("name: bun-mutate");
    expect(agentsSkill).toContain("answered-survivors.tsv");
    expect(lapsedAnswers(repo, readAnswers(join(repo, "answered-survivors.tsv")))).toEqual([]);
  });
});

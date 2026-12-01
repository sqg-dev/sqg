import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import consola from "consola";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { processProject } from "../src/sqltool";

const SAME_SHAPE = `
-- MIGRATE 1
create table games (id integer primary key, title text not null);

-- QUERY browse
select id, title from games;

-- QUERY search
select id, title from games where title <> '';
`;

describe(":result=Name", () => {
  let dir: string;
  let warnings: string[];
  let infos: string[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sqg-result-"));
    warnings = [];
    infos = [];
    vi.spyOn(consola, "warn").mockImplementation((m) => void warnings.push(String(m)));
    vi.spyOn(consola, "info").mockImplementation((m) => void infos.push(String(m)));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  async function generate(sql: string, ...generators: string[]) {
    writeFileSync(join(dir, "site.sql"), sql);
    const gens = generators.map(
      (g) => `      - generator: ${g}\n        output: ./out/\n        config: { package: com.test }`,
    );
    const yaml = `version: 1\nname: t\nsql:\n  - files: [site.sql]\n    gen:\n${gens.join("\n")}\n`;
    writeFileSync(join(dir, "sqg.yaml"), yaml);
    const files = await processProject(join(dir, "sqg.yaml"));
    return files.map((f) => readFileSync(f, "utf-8"));
  }
  const hints = () => infos.filter((m) => m.includes("same row shape"));
  const ignored = () =>
    warnings.filter((m) => m.includes("has no effect") || m.includes("is ignored"));

  describe("TypeScript output", () => {
    it.each(["better-sqlite3", "node", "libsql", "turso", "duckdb"])("%s", async (driver) => {
      const files = await processProject("tests/test-result-names.yaml");
      const file = files.find((f) => f.includes(`/${driver}/`))!;
      const ts = readFileSync(file, "utf-8");
      const async = driver === "libsql" || driver === "turso" || driver === "duckdb";
      const ret = (t: string) => (async ? `Promise<${t}>` : t);

      expect(ts.match(/export type GameRow = \{/g)).toHaveLength(1);
      expect(ts).toContain(`browseGames(): ${ret("GameRow[]")}`);
      expect(ts).toMatch(/gameById\(id: number\): /);
      expect(ts).toContain(ret("GameRow | undefined"));
      expect(ts).toMatch(/titles\(\): .*\{ title: string/);
      expect(ts).toMatch(/allIds\(\): .*number/);
      expect(ignored()).toEqual([]);
    });

    it("compiles in strict mode", async () => {
      const files = await processProject("tests/test-result-names.yaml");
      const ts = await import("typescript");
      // Generated outside the package, so resolve the drivers from here. libsql and
      // turso are not dependencies, hence not compiled.
      const program = ts.createProgram(
        files.filter((f) => /\/(better-sqlite3|node|duckdb)\//.test(f)),
        {
          strict: true,
          noUncheckedIndexedAccess: true,
          noEmit: true,
          skipLibCheck: true,
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          types: ["node"],
          typeRoots: [`${process.cwd()}/node_modules/@types`],
          paths: {
            "better-sqlite3": [`${process.cwd()}/node_modules/@types/better-sqlite3`],
            "@duckdb/node-api": [`${process.cwd()}/node_modules/@duckdb/node-api`],
          },
        },
      );
      const diagnostics = ts
        .getPreEmitDiagnostics(program)
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
      expect(diagnostics).toEqual([]);
    });

    it("leaves unannotated queries inline", async () => {
      const [ts] = await generate(SAME_SHAPE, "typescript/sqlite/node");
      expect(ts).not.toContain("export type");
    });

    it.each(["Site", "RunResult", "Map"])("keeps %s inline and warns: name in use", async (name) => {
      const [ts] = await generate(
        SAME_SHAPE.replace("QUERY browse", `QUERY browse :result=${name}`),
        "typescript/sqlite/node",
      );
      expect(ts).not.toContain("export type");
      expect(ts).toContain("browse(): { id: number; title: string }[]");
      expect(ignored()).toHaveLength(1);
      expect(ignored()[0]).toContain(`':result=${name}' is ignored`);
    });

    it("does not redeclare a TABLE appender's row type", async () => {
      const [ts] = await generate(
        // Nullable columns: DuckDB reports every query column as nullable, and
        // a differing shape is rejected outright.
        `-- MIGRATE 1
create table games (id integer, title text);

-- QUERY browse :result=GamesRow
select id, title from games;

-- TABLE games :appender
`,
        "typescript/duckdb",
      );
      expect(ts).toContain("export interface GamesRow");
      expect(ts).not.toContain("export type GamesRow");
      expect(ignored()).toHaveLength(1);
    });
  });

  describe("sharing hint", () => {
    it.each(["typescript/sqlite/node", "java/sqlite"])("shown for %s", async (generator) => {
      await generate(SAME_SHAPE, generator);
      expect(hints()).toHaveLength(1);
    });

    it("not shown when no generator supports :result=", async () => {
      await generate(SAME_SHAPE, "python/sqlite");
      expect(hints()).toEqual([]);
    });

    it("gone once one query is annotated", async () => {
      await generate(
        SAME_SHAPE.replace("QUERY browse", "QUERY browse :result=GameRow"),
        "typescript/sqlite/node",
      );
      expect(hints()).toEqual([]);
    });
  });

  describe("ignored modifier warning", () => {
    const annotated = SAME_SHAPE.replace("QUERY browse", "QUERY browse :result=GameRow");

    it("warns when no generator supports it", async () => {
      await generate(annotated, "python/sqlite");
      expect(ignored()).toEqual([
        "':result=GameRow' on 'browse' (site.sql:5) has no effect: not supported by python/sqlite.",
      ]);
    });

    it("does not warn when one generator of several supports it", async () => {
      await generate(annotated, "python/sqlite", "typescript/sqlite/node");
      expect(ignored()).toEqual([]);
    });

    it("warns on :pluck queries and EXEC", async () => {
      await generate(
        `${SAME_SHAPE}
-- QUERY ids :pluck :result=IdRow
select id from games;

-- EXEC clear :result=ClearRow
delete from games;
`,
        "typescript/sqlite/node",
      );
      expect(ignored()).toHaveLength(2);
      expect(ignored()[0]).toMatch(/IdRow.*':pluck' query returns no row type/);
      expect(ignored()[1]).toMatch(/ClearRow.*only QUERY blocks/);
    });
  });
});

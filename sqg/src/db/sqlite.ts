import BetterSqlite3, { type Database } from "better-sqlite3";
import consola from "consola";
import { isNotNil } from "es-toolkit";
import { DatabaseError, SqlExecutionError } from "../errors.js";
import { bindableValue, type SQLQuery, type TableInfo } from "../sql-query.js";
import type { ProgressReporter } from "../ui.js";
import {
  type DatabaseEngine,
  initializeDatabase,
  isConstraintViolation,
  warnConstraintViolation,
} from "./types.js";

export const sqlite = new (class implements DatabaseEngine {
  db!: Database;

  async initializeDatabase(queries: SQLQuery[], reporter?: ProgressReporter) {
    const db = new BetterSqlite3(":memory:");

    await initializeDatabase(
      queries,
      (query) => {
        try {
          db.exec(query.rawQueryWithSources);
        } catch (e) {
          throw new SqlExecutionError(
            (e as Error).message,
            query.id,
            query.filename,
            query.rawQueryWithSources,
            e as Error,
          );
        }
        return Promise.resolve();
      },
      reporter,
    );

    this.db = db;
  }

  executeQueries(queries: SQLQuery[], reporter?: ProgressReporter) {
    const db = this.db;
    if (!db) {
      throw new DatabaseError(
        "SQLite database not initialized",
        "sqlite",
        "This is an internal error. Migrations may have failed silently.",
      );
    }
    // better-sqlite3 turns foreign keys ON by default. QUERY and EXEC blocks are
    // introspected against whatever MIGRATE and TESTDATA left behind, so an
    // INSERT referencing a row that no fixture created cannot satisfy them.
    // Enforcement stays on while the database is initialized above, so a broken
    // foreign key in a MIGRATE or TESTDATA block is still an error.
    db.pragma("foreign_keys = OFF");

    try {
      // Skip the setup query as it's already executed
      const executableQueries = queries.filter((q) => !q.skipGenerateFunction);

      for (const query of executableQueries) {
        reporter?.onQueryStart?.(query.id);

        this.executeQuery(db, query);

        reporter?.onQueryComplete?.(query.id);
      }
    } catch (error) {
      consola.error("Error executing queries:", (error as Error).message);
      throw error;
    }
  }

  introspectTables(tables: TableInfo[], reporter?: ProgressReporter) {
    // SQLite doesn't have an appender API, so we just introspect for documentation
    const db = this.db;
    if (!db) {
      throw new DatabaseError(
        "SQLite database not initialized",
        "sqlite",
        "This is an internal error. Migrations may have failed silently.",
      );
    }

    for (const table of tables) {
      reporter?.onTableStart?.(table.tableName);
      const info = this.getTableInfo(db, table.tableName);
      table.columns = Array.from(info.values()).map((col) => ({
        name: col.name,
        type: col.type || "TEXT",
        nullable: col.notnull === 0 && col.pk === 0,
      }));
      reporter?.onTableComplete?.(table.tableName, table.columns.length);
    }
  }

  close() {
    this.db.close();
  }

  /**
   * Tables whose columns can be NULL because they are on the nullable side of
   * an outer join, or "unknown" if there is an outer join on something that is
   * not a table (a materialized subquery or view, a virtual table).
   *
   * In the query's bytecode, SQLite calls `NullRow` on the cursor of an
   * outer-joined table to make all its columns NULL. The cursor's `OpenRead`
   * says which table (or index of it) it reads. SQLite also simplifies outer
   * joins to inner joins, so a `WHERE` that rules out NULL leaves no `NullRow`.
   * This is per table: if one is joined twice, once with an outer join, its
   * columns are nullable in both roles.
   */
  private outerJoinedTables(db: Database, sql: string, params: unknown[]): Set<string> | "unknown" {
    const tables = new Set<string>();
    // Automatic indexes are separate cursors, not traceable to their table.
    const automaticIndex = db.pragma("automatic_index", { simple: true });
    db.pragma("automatic_index = OFF");
    try {
      const ops = db.prepare(`EXPLAIN ${sql}`).all(...params) as {
        opcode: string;
        p1: number;
        p2: number;
        p3: number;
      }[];
      const databases = db.pragma("database_list") as { seq: number; name: string }[];
      for (const [i, { opcode, p1: cursor }] of ops.entries()) {
        if (opcode !== "NullRow") continue;
        // The end of the subroutine that fills the set of an IN (…), not a join.
        if (ops[i + 1]?.opcode === "Return") continue;
        const opens = ops.filter(
          (o) => /^(Open|VOpen|ReopenIdx)/.test(o.opcode) && o.p1 === cursor,
        );
        // The queue of a recursive CTE, not a join.
        if (opens.length > 0 && opens.every((o) => o.opcode === "OpenPseudo")) continue;
        if (opens.length === 0) return "unknown";
        for (const open of opens) {
          const schema = databases.find((d) => d.seq === open.p3)?.name;
          if (!/^(OpenRead|ReopenIdx)$/.test(open.opcode) || !schema) return "unknown";
          const table = db
            .prepare(`SELECT tbl_name FROM "${schema}".sqlite_master WHERE rootpage = ?`)
            .pluck()
            .get(open.p2) as string | undefined;
          if (!table) return "unknown";
          tables.add(table);
        }
      }
    } catch (e) {
      consola.debug(`EXPLAIN failed; skipping outer-join nullability: ${(e as Error).message}`);
    } finally {
      db.pragma(`automatic_index = ${automaticIndex}`);
    }
    return tables;
  }

  /**
   * Types that SQLite itself assigns to expression columns, independent of any
   * data: `CREATE TABLE … AS SELECT` gives each column the affinity of its
   * expression, which is how an explicit `CAST(expr AS INTEGER)` (or TEXT,
   * REAL) becomes a declared type. Returns "" where SQLite has no answer (e.g.
   * COUNT(*), CASE, or NUMERIC affinity, which may hold integers or reals).
   */
  private castTypes(db: Database, sql: string, params: unknown[], count: number): string[] {
    const result = new Array<string>(count).fill("");
    const affinityTypes: Record<string, string> = { INT: "INTEGER", REAL: "REAL", TEXT: "TEXT" };
    const table = "sqg_type_probe";
    try {
      db.prepare(`CREATE TEMP TABLE ${table} AS SELECT * FROM (${sql}) LIMIT 0`).run(...params);
      try {
        const info = db.pragma(`temp.table_info('${table}')`) as { cid: number; type: string }[];
        for (const col of info) {
          if (col.cid < count) result[col.cid] = affinityTypes[col.type] ?? "";
        }
      } finally {
        db.exec(`DROP TABLE temp.${table}`);
      }
    } catch (e) {
      consola.debug(`CREATE TABLE AS probe failed; skipping cast types: ${(e as Error).message}`);
    }
    return result;
  }

  /**
   * For columns where SQLite's columns() returned no type (any expression),
   * probe the storage class via typeof() against a single row of the query.
   * Returns the SQL type and observed nullability per column (in the same
   * order as `info`), and whether a row was sampled at all. When the type
   * cannot be inferred (no rows, or the sampled value was NULL), `type` is ""
   * and the caller should fall back to "unknown" + nullable.
   */
  private probeExpressionTypes(
    db: Database,
    sql: string,
    params: unknown[],
    info: { name: string; type: string | null }[],
  ): { columns: { type: string; nullable: boolean }[]; sampled: boolean } {
    const columns = info.map(() => ({ type: "", nullable: true }));
    const result = { columns, sampled: false };
    if (!info.some((c) => !c.type)) return result;

    // SQLite typeof() values: 'integer', 'real', 'text', 'blob', 'null'.
    const typeofMap: Record<string, string> = {
      integer: "INTEGER",
      real: "REAL",
      text: "TEXT",
      blob: "BLOB",
    };

    // Wrap the original query in a subquery and ask for the storage class of
    // each output column by ordinal. Aliasing to sqg_c<i> first sidesteps
    // having to escape arbitrary expression-derived column names like
    // `EXISTS(...)` or `COUNT(*)`.
    const aliased = info.map((c, i) => `"${c.name.replace(/"/g, '""')}" AS sqg_c${i}`).join(", ");
    const typeofExprs = info.map((_, i) => `typeof(sqg_c${i}) AS sqg_t${i}`).join(", ");
    // Strip trailing semicolon(s)/whitespace — they're not allowed inside a
    // subquery and would make the probe fail silently.
    const inner = sql.replace(/[\s;]+$/, "");
    const probeSql = `SELECT ${typeofExprs} FROM (SELECT ${aliased} FROM (${inner})) LIMIT 1`;

    try {
      const row = db.prepare(probeSql).get(...params) as Record<string, string> | undefined;
      if (!row) return result;
      result.sampled = true;
      for (let i = 0; i < info.length; i++) {
        const t = row[`sqg_t${i}`];
        if (!t) continue;
        if (t === "null") {
          // Sampled value is NULL — keep nullable, leave type unknown.
          continue;
        }
        if (typeofMap[t]) {
          columns[i] = { type: typeofMap[t], nullable: false };
        }
      }
    } catch (e) {
      consola.debug(`typeof() probe failed; falling back to 'unknown': ${(e as Error).message}`);
    }
    return result;
  }

  private getTableInfo(db: Database, table: string) {
    const info = db.pragma(`table_info('${table}')`) as {
      cid: number;
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
      pk: number;
    }[];
    return new Map(info.map((col) => [col.name, col]));
  }

  // Execute a query with parameters
  private executeQuery(db: Database, query: SQLQuery) {
    const statement = query.queryAnonymous;
    try {
      consola.debug("Query:", statement.sql);

      const stmt = db.prepare(statement.sql);
      const params = statement.parameters.map((p) => bindableValue(p.value));

      // Get column information for queries
      if (query.isQuery) {
        const info = stmt.columns();

        const tables = new Set(info.map((col) => col.table).filter(isNotNil));

        const data = new Map(
          Array.from(tables).map((table) => [table, this.getTableInfo(db, table)]),
        );

        // SQLite's columns() returns type=null for any expression (EXISTS(),
        // COUNT(*), CAST, literals, arithmetic). For those, fall back to
        // probing storage class with the typeof() SQL function so we don't
        // emit `unknown` when a clear answer is available.
        // An explicit CAST is honoured without needing any rows; only what is
        // left after that depends on the sampled data.
        const castTypes = this.castTypes(
          db,
          statement.sql.replace(/[\s;]+$/, ""),
          params,
          info.length,
        );
        const probe = this.probeExpressionTypes(db, statement.sql, params, info);
        const outerJoined = this.outerJoinedTables(db, statement.sql, params);

        query.columns = info.map((col, i) => {
          // `name` may be an alias; `column` is the table's own name for it.
          const colInfo = col.table ? data.get(col.table)?.get(col.column ?? col.name) : null;
          const probed = probe.columns[i];
          const canBeNullRow =
            col.table !== null && (outerJoined === "unknown" || outerJoined.has(col.table));
          return {
            name: col.name,
            type: col.type || castTypes[i] || probed.type || "unknown",
            // For real table columns, use schema info (PK is treated as non-null
            // even though SQLite technically allows it), unless an outer join can
            // make the whole row NULL. For expression columns, use the probe's
            // observation: a non-null sample means non-null (e.g. COUNT/EXISTS),
            // a null sample or no rows means nullable.
            nullable:
              canBeNullRow ||
              (col.table ? colInfo?.pk === 0 && colInfo?.notnull === 0 : probed.nullable),
            sourceTable: col.table ?? undefined,
          };
        });

        const unknown = query.columns
          .filter((c) => c.type === "unknown" && !query.config?.getOverride(c.name)?.type)
          .map((c) => `'${c.name}'`);
        if (unknown.length > 0) {
          consola.warn(
            `Column${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")} of '${query.id}' in ${query.filename} ` +
              `typed as unknown: ${
                probe.sampled
                  ? "the sampled row had NULL there"
                  : "the query returned no rows during introspection"
              }, and SQLite does not declare a type for expressions.\n` +
              "  Add a TESTDATA block with rows the query matches, or state the type: with a 'result:' " +
              `annotation (e.g. '${unknown[0].slice(1, -1)}: integer not null') or CAST(expr AS TEXT|INTEGER|REAL).`,
          );
        }
      }

      if (query.isQuery) {
        if (query.isOne) {
          return stmt.get(...params);
        }
        return stmt.all(...params);
      }
      return stmt.run(...params);
    } catch (error) {
      if (!query.isQuery && isConstraintViolation(error)) {
        warnConstraintViolation(query, error);
        return;
      }
      consola.error(
        `Failed to execute query '${query.id}' in ${query.filename}:\n ${statement.sql} \n ${statement.parameters.map((p) => p.value).join(", ")}`,
        error,
      );
      throw error;
    }
  }
})();

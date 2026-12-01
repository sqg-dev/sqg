import { readFileSync } from "node:fs";
import type { SyntaxNode } from "@lezer/common";
import consola from "consola";
import { SqgError } from "./errors.js";
import { parser } from "./parser/sql-parser.js";
import { Config, type ExtraVariable } from "./sqltool.js";

export interface ColumnInfo {
  name: string;
  type: ColumnType;
  nullable: boolean;
  /** Whether this column is auto-generated (SERIAL, IDENTITY, etc.) — excluded from bulk insert appenders */
  generated?: boolean;
  /** Source table name when the column comes from a real table column (SQLite/Postgres only); undefined for expressions. */
  sourceTable?: string;
}

export type ColumnType = string | IsColumnType;

export interface IsColumnType {
  toString(): string;
}

export class ListType implements IsColumnType {
  constructor(public baseType: ColumnType) {}

  toString(): string {
    return `${this.baseType.toString()}[]`;
  }
}

export class StructType implements IsColumnType {
  constructor(public fields: ColumnInfo[]) {}

  toString(): string {
    return `STRUCT(${this.fields.map((f) => `"${f.name}" ${f.type.toString()}`).join(", ")})`;
  }
}
export class MapType implements IsColumnType {
  constructor(
    public keyType: ColumnInfo,
    public valueType: ColumnInfo,
  ) {}

  toString(): string {
    return `MAP(${this.keyType.toString()}, ${this.valueType.toString()})`;
  }
}

export class EnumType implements IsColumnType {
  constructor(
    public values: readonly string[],
    public name?: string,
  ) {}

  toString(): string {
    return `ENUM(${this.values.map((v) => `'${v}'`).join(", ")})`;
  }
}

export type ParameterEntry = {
  name: string;
  value: string;
};

export type SqlQueryPart = string | ParameterEntry;

/**
 * True when a `@set x = null` default declares the parameter as accepting null.
 * Drives both the generated parameter's nullability and the value bound during
 * introspection.
 */
export function isNullLiteral(value: string): boolean {
  return value.trim().toLowerCase() === "null";
}

/** Matches an SQL hex blob literal such as `x'00ff'` / `X'00FF'`. */
const BLOB_LITERAL = /^[xX]'((?:[0-9a-fA-F]{2})*)'$/;

/** True if a `@set` value is a hex blob literal (`x'00ff'`), i.e. a BLOB parameter. */
export function isBlobLiteral(value: string): boolean {
  return BLOB_LITERAL.test(value.trim());
}

/**
 * Convert a `@set` literal into the value to bind while introspecting.
 * `null` becomes a real SQL NULL -- binding the string "null" makes strictly
 * typed engines fail with a conversion error on any non-text column.
 * A hex blob literal (`x'00ff'`) binds as real bytes, so the engine stores a
 * BLOB and result columns derived from it introspect as BLOB.
 */
export function bindableValue(value: string): string | Buffer | null {
  if (isNullLiteral(value)) {
    return null;
  }
  const blob = BLOB_LITERAL.exec(value.trim());
  if (blob) {
    return Buffer.from(blob[1], "hex");
  }
  if (
    (value.startsWith("'") && value.endsWith("'")) ||
    (value.startsWith('"') && value.endsWith('"'))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

/**
 * Like {@link bindableValue}, but preserves the literal's natural JS type.
 *
 * Needed for parameters DuckDB cannot type at prepare time: their type is
 * inferred from whatever we bind, so an unquoted `@set n = 3` must bind as the
 * number 3, not the string "3" (which DuckDB reads as STRING_LITERAL and then
 * refuses to use in arithmetic).
 */
export function typedBindableValue(value: string): string | number | boolean | null {
  const trimmed = value.trim();
  if (isNullLiteral(trimmed)) {
    return null;
  }
  // A quoted literal is text by construction: `@set s = '3'` means the string "3".
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1);
  }
  const lower = trimmed.toLowerCase();
  if (lower === "true" || lower === "false") {
    return lower === "true";
  }
  if (trimmed !== "" && !Number.isNaN(Number(trimmed))) {
    return Number(trimmed);
  }
  return trimmed;
}

export type SqlQueryStatement = {
  sql: string; // for backwards compatibility, use sqlParts instead

  sqlParts: SqlQueryPart[];

  parameters: ParameterEntry[];
};

/**
 * Append a placeholder (`?`, `$1`, `$name`, or an inlined source) to the parts
 * rendered so far, keeping it separated from the preceding SQL text.
 *
 * Without the separator, `LIMIT ${n}` would render as `LIMIT$1` — which
 * Postgres lexes as the identifier `limit$1` and rejects. The whitespace is
 * added to the parts themselves so every rendering path (the joined `sql`
 * string and `sqlParts`, used by the template-literal renderers) agrees.
 */
function pushPlaceholder(parts: SqlQueryPart[], placeholder: SqlQueryPart): void {
  const lastIndex = parts.length - 1;
  const last = parts[lastIndex];
  // Only word characters glue onto a placeholder; `(`, `=`, `,` etc. are fine.
  if (typeof last === "string" && /[A-Za-z0-9_$]$/.test(last)) {
    parts[lastIndex] = `${last} `;
  }
  parts.push(placeholder);
}

export class SQLQuery {
  columns: ColumnInfo[];

  allColumns!: ColumnInfo;

  /** Database-reported parameter types (variable name → SQL type), set by database adapters */
  parameterTypes?: Map<string, ColumnType>;

  /** Explicit row-type name from `:result=Name` modifier, when present. */
  resultTypeOverride?: string;

  /**
   * Name of the postgres `source` this block targets, from a `:source=name`
   * modifier on a BASELINE block. Such blocks define the schema of an external
   * postgres source and run natively against that source's container during
   * generation (not against the DuckDB introspection connection).
   */
  sourceTarget?: string;

  /** Final row-type identifier assigned by assignResultTypeNames (after introspection). */
  resultTypeName?: string;

  /**
   * The `:result=` name that applies to this query: its own, or the one given to
   * another query of the same shape. Unlike `resultTypeName` it is not set for
   * automatic full-table matches.
   */
  namedResultType?: string;

  constructor(
    public filename: string,
    public id: string,
    public rawQuery: string,

    public queryAnonymous: SqlQueryStatement,
    public queryNamed: SqlQueryStatement,
    public queryPositional: SqlQueryStatement,

    public type: "EXEC" | "QUERY" | "MIGRATE" | "TESTDATA" | "BASELINE",
    public isOne: boolean,
    public isPluck: boolean,
    public isBatch: boolean,
    public variables: Map<string, string>,
    public config: Config | null,
    /** 1-indexed line number of the annotation comment in the source file */
    public line: number,
  ) {
    this.columns = [];
  }

  get isQuery(): boolean {
    return this.type === "QUERY";
  }

  get isExec(): boolean {
    return this.type === "EXEC";
  }

  get isMigrate(): boolean {
    return this.type === "MIGRATE";
  }

  get isTestdata(): boolean {
    return this.type === "TESTDATA";
  }

  get isBaseline(): boolean {
    return this.type === "BASELINE";
  }

  get skipGenerateFunction(): boolean {
    return this.isTestdata || this.isMigrate || this.isBaseline || this.id.startsWith("_");
  }

  /**
   * `rawQuery` with file-source variables inlined.
   *
   * Generation-time blocks (BASELINE, MIGRATE, TESTDATA) are executed verbatim
   * rather than through the placeholder machinery, so a `${sources_x}` in one
   * would otherwise reach the database unsubstituted. Only source variables are
   * inlined — they are plain text by design; anything else in such a block is a
   * parameter, which these blocks do not bind.
   */
  get rawQueryWithSources(): string {
    return this.rawQuery.replace(
      /\$\{(sources_[a-zA-Z0-9_]*)\}/g,
      (placeholder, name) => this.variables.get(name) ?? placeholder,
    );
  }

  validateVariables(): string[] {
    const missingVars: string[] = [];
    const varRegex = /\$\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g;
    let match: RegExpExecArray | null;

    while (true) {
      match = varRegex.exec(this.rawQuery);
      if (match === null) break;
      const varName = match[1];
      if (!this.variables.has(varName)) {
        missingVars.push(varName);
      }
    }

    return missingVars;
  }
}

/**
 * Represents a TABLE annotation for generating appenders.
 * TABLE annotations specify a table name for which to generate bulk insert appenders.
 */
export class TableInfo {
  /** Columns introspected from the database table schema */
  columns: ColumnInfo[] = [];

  constructor(
    public filename: string,
    /** The identifier for the generated appender (e.g., "users_appender") */
    public id: string,
    /** The actual table name in the database */
    public tableName: string,
    /** Optional list of columns to include (if empty, all columns are included) */
    public includeColumns: string[],
    /** Whether :appender modifier was specified (required for generation) */
    public hasAppender: boolean,
    /** 1-indexed line number of the annotation comment in the source file */
    public line: number,
  ) {}

  get skipGenerateFunction(): boolean {
    return !this.hasAppender;
  }
}

export interface ParseResult {
  queries: SQLQuery[];
  tables: TableInfo[];
}

export function parseSQLQueries(filePath: string, extraVariables: ExtraVariable[]): ParseResult {
  const content = readFileSync(filePath, "utf-8");
  consola.debug(`Parsing SQL file: ${filePath}`);
  consola.debug(`File start: ${content.slice(0, 200)}`);
  const queries: SQLQuery[] = [];
  const tables: TableInfo[] = [];

  const tree = parser.parse(content);
  const cursor = tree.cursor();

  function getLineNumber(position: number): number {
    return content.slice(0, position).split("\n").length;
  }

  function getStr(nodeName: string, optional: true): string | undefined;
  function getStr(nodeName: string, optional?: false): string;

  function getStr(nodeName: string, optional = false): string | undefined {
    const node = cursor.node.getChild(nodeName);
    if (!node) {
      if (optional) {
        return undefined;
      }
      const lineNumber = getLineNumber(cursor.node.from);
      throw new Error(`Node '${nodeName}' not found at line ${lineNumber}`);
    }
    return nodeStr(node);
  }

  function nodeStr(node: SyntaxNode): string {
    return content.slice(node.from, node.to);
  }

  const namesByKind = new Map<string, Set<string>>();
  // QUERY, EXEC and TABLE all emit methods on the generated class, so they share a namespace.
  // MIGRATE (migration IDs), TESTDATA (schema labels) and BASELINE (pre-migration schema)
  // each have their own.
  const namespaceFor = (kind: string) =>
    kind === "MIGRATE" || kind === "TESTDATA" || kind === "BASELINE" ? kind : "METHOD";
  const checkDuplicate = (kind: string, n: string) => {
    const ns = namespaceFor(kind);
    let set = namesByKind.get(ns);
    if (!set) {
      set = new Set<string>();
      namesByKind.set(ns, set);
    }
    if (set.has(n)) {
      const label = ns === "METHOD" ? "query/table name" : `${ns} name`;
      throw SqgError.inFile(`Duplicate ${label} '${n}'`, "DUPLICATE_QUERY", filePath, {
        suggestion: `Rename one of the ${ns === "METHOD" ? "queries/tables" : ns.toLowerCase() + " blocks"} to have a unique name`,
      });
    }
    set.add(n);
  };

  do {
    if (cursor.name === "QueryBlock") {
      const annotationNode =
        cursor.node.getChild("LineCommentStartSpecial") ??
        cursor.node.getChild("BlockCommentStartSpecial");
      const annotationLine = annotationNode
        ? getLineNumber(annotationNode.from)
        : getLineNumber(cursor.node.from);
      const queryTypeRaw =
        getStr("LineCommentStartSpecial", true) ?? getStr("BlockCommentStartSpecial");
      const queryType = queryTypeRaw.replace("--", "").replace("/*", "").trim();
      const name = getStr("Name").trim();
      const modifiers = cursor.node
        .getChildren("Modifiers")
        .map((node: SyntaxNode) => nodeStr(node));
      const isOne = modifiers.includes(":one");
      const isPluck = modifiers.includes(":pluck");
      const isBatch = modifiers.includes(":batch");
      const resultModifier = modifiers.find((m) => m.startsWith(":result="));
      const resultTypeOverride = resultModifier?.slice(":result=".length);
      const sourceModifier = modifiers.find((m) => m.startsWith(":source="));
      const sourceTarget = sourceModifier?.slice(":source=".length);
      if (sourceTarget && queryType !== "BASELINE") {
        throw SqgError.inQuery(
          `The ':source=' modifier is only valid on BASELINE blocks, not ${queryType}`,
          "SQL_PARSE_ERROR",
          name,
          filePath,
          {
            suggestion:
              "Move the schema for a postgres source into a '-- BASELINE <name> :source=<source>' block",
          },
        );
      }

      let configStr = getStr("Config", true);
      if (configStr?.endsWith("*/")) {
        configStr = configStr.slice(0, -"*/".length);
      }
      let config: Config | null = null;

      if (configStr) {
        config = Config.fromYaml(name, filePath, configStr);
      }

      const setVars = cursor.node.getChildren("SetVarLine");
      const variables = new Map<string, string>();

      for (const setVar of setVars) {
        const varName = nodeStr(setVar.getChild("Name")!);
        const value = nodeStr(setVar.getChild("Value")!);
        variables.set(varName, value.trim());
      }

      function getVariable(varName: string): string {
        if (variables.has(varName)) {
          return variables.get(varName)!;
        }
        for (const extraVariable of extraVariables) {
          if (extraVariable.name === varName) {
            // add the sources variables only when needed (used in the query)
            variables.set(varName, extraVariable.value);
            return extraVariable.value;
          }
        }
        const definedVars = Array.from(variables.keys());
        const suggestion =
          definedVars.length > 0
            ? `Add '@set ${varName} = <value>' before the query. Defined variables: ${definedVars.join(", ")}`
            : `Add '@set ${varName} = <value>' before the query`;
        throw SqgError.inQuery(
          `Variable '\${${varName}}' is referenced but not defined`,
          "MISSING_VARIABLE",
          name,
          filePath,
          { suggestion },
        );
      }

      const sqlNode = cursor.node.getChild("SQLBlock");
      if (!sqlNode) {
        throw SqgError.inQuery("SQL block not found", "SQL_PARSE_ERROR", name, filePath, {
          suggestion: "Ensure the query has valid SQL content after the annotation comment",
        });
      }
      const sqlContentStr = nodeStr(sqlNode).trim();

      const sqlCursor = sqlNode.cursor();
      let from = -1;
      let to = -1;

      class SQLQueryBuilder {
        sqlParts: SqlQueryPart[] = [];

        appendSql(sql: string) {
          this.sqlParts.push(sql);
        }

        appendVariable(varName: string, value: string) {
          this.sqlParts.push({ name: varName, value: value });
        }

        trim() {
          // Strip whitespace left over after annotation comments are removed
          // (each is replaced by a " " part, leaving surrounding newlines in the
          // adjacent text parts). Operating on the parts themselves keeps every
          // rendering path clean — the joined `sql` string AND `sqlParts` (used
          // by the Java/TS template-literal renderers).
          const isBlankString = (p: SqlQueryPart) => typeof p === "string" && p.trim() === "";
          // Leading: drop blank-only string parts, then trimStart the first text.
          while (this.sqlParts.length > 0 && isBlankString(this.sqlParts[0])) {
            this.sqlParts.shift();
          }
          if (this.sqlParts.length > 0 && typeof this.sqlParts[0] === "string") {
            this.sqlParts[0] = (this.sqlParts[0] as string).trimStart();
          }
          // Trailing: symmetric.
          while (
            this.sqlParts.length > 0 &&
            isBlankString(this.sqlParts[this.sqlParts.length - 1])
          ) {
            this.sqlParts.pop();
          }
          const lastIdx = this.sqlParts.length - 1;
          if (lastIdx >= 0 && typeof this.sqlParts[lastIdx] === "string") {
            this.sqlParts[lastIdx] = (this.sqlParts[lastIdx] as string).trimEnd();
          }
        }

        parameters() {
          return this.sqlParts.filter(
            (part) => typeof part !== "string" && !part.name.startsWith("sources_"),
          ) as ParameterEntry[];
        }

        toSqlWithAnonymousPlaceholders() {
          const sqlParts: SqlQueryPart[] = [];
          for (const part of this.sqlParts) {
            if (typeof part === "string") {
              sqlParts.push(part);
            } else if (part.name.startsWith("sources_")) {
              // Sources variables are inlined, not parameterized
              pushPlaceholder(sqlParts, part);
            } else {
              pushPlaceholder(sqlParts, "?");
            }
          }
          return {
            parameters: this.parameters(),
            sql: sqlParts.map((part) => (typeof part === "string" ? part : "?")).join(""),
            sqlParts: sqlParts,
          };
        }

        toSqlWithPositionalPlaceholders() {
          const parameters: ParameterEntry[] = [];
          const sqlParts: SqlQueryPart[] = [];
          const paramIndex = 0;

          for (const part of this.sqlParts) {
            if (typeof part === "string") {
              sqlParts.push(part);
            } else {
              const varName = part.name;
              const value = part.value;

              // Sources variables are inlined, not parameterized
              if (varName.startsWith("sources_")) {
                pushPlaceholder(sqlParts, part);
              } else {
                let pos = parameters.findIndex((p) => p.name === varName);
                if (pos < 0) {
                  parameters.push({ name: varName, value: value });
                  pos = parameters.length;
                } else {
                  pos = pos + 1;
                }
                pushPlaceholder(sqlParts, `$${pos}`);
              }
            }
          }

          return {
            parameters,
            sqlParts,
            sql: sqlParts
              .map((part) => (typeof part === "string" ? part : ` ${part.value} `))
              .join("")
              .trim(),
          };
        }

        toSqlWithNamedPlaceholders() {
          const sqlParts: SqlQueryPart[] = [];

          for (const part of this.sqlParts) {
            if (typeof part === "string") {
              sqlParts.push(part);
            } else if (part.name.startsWith("sources_")) {
              // Sources variables are inlined
              pushPlaceholder(sqlParts, part);
            } else {
              pushPlaceholder(sqlParts, `$${part.name}`);
            }
          }

          return {
            parameters: this.parameters(),
            sqlParts,
            sql: sqlParts
              .map((part) =>
                typeof part === "string" ? part : `$${(part as ParameterEntry).name}`,
              )
              .join("")
              .trim(),
          };
        }
      }

      const sql = new SQLQueryBuilder();

      if (sqlCursor.firstChild()) {
        do {
          const child = sqlCursor.node;
          if (child.name === "BlockComment" || child.name === "LineComment") {
            if (to > from) {
              sql.appendSql(content.slice(from, to));
            }
            from = child.to;
            sql.appendSql(" ");
            continue;
          }
          if (child.name === "VarRef") {
            const varRef = nodeStr(child);
            if (!varRef.startsWith("${") || !varRef.endsWith("}")) {
              throw SqgError.inQuery(
                `Invalid variable reference: ${varRef}`,
                "SQL_PARSE_ERROR",
                name,
                filePath,
                { suggestion: "Variables should be in the format ${varName}" },
              );
            }
            const varName = varRef.replace("${", "").replace("}", "");
            const value = getVariable(varName);

            // Slice up to the start of the variable, not to the end of the last
            // token: the whitespace in front of `${...}` is part of the SQL and
            // must survive, or `LIMIT ${n}` renders as `LIMIT$1` — which
            // Postgres lexes as an identifier instead of a placeholder.
            if (from >= 0 && child.from > from) {
              sql.appendSql(content.slice(from, child.from));
            }
            from = child.to;
            to = child.to;
            sql.appendVariable(varName, value);
          } else {
            if (from < 0) {
              from = child.from;
            }
            to = child.to;
          }
        } while (sqlCursor.nextSibling());
        if (to > from) {
          sql.appendSql(content.slice(from, to));
        }
        sql.trim();
      }
      // Handle TABLE annotations specially - they declare tables for appender generation
      if (queryType === "TABLE") {
        const hasAppender = modifiers.includes(":appender");
        // For TABLE, only the first non-empty line is used as the optional table name override.
        // Everything else (subsequent comments, blank lines) is ignored.
        const firstLine = sqlContentStr
          .split("\n")
          .map((l) => l.trim())
          .find((l) => l.length > 0);
        const tableName = firstLine || name;

        // Parse column list from modifiers like :appender(col1,col2)
        const includeColumns: string[] = [];
        for (const mod of modifiers) {
          const match = mod.match(/:appender\(([^)]+)\)/);
          if (match) {
            includeColumns.push(...match[1].split(",").map((c) => c.trim()));
          }
        }

        const table = new TableInfo(
          filePath,
          name,
          tableName,
          includeColumns,
          hasAppender,
          annotationLine,
        );

        checkDuplicate("TABLE", name);

        tables.push(table);
        consola.debug(`Added table: ${name} -> ${tableName} (appender: ${hasAppender})`);
        continue;
      }

      consola.debug("Parsed query:", {
        type: queryType,
        name: name,
        modifiers,
        variables: Object.fromEntries(variables),
        sqlContent: sqlContentStr,
        sql: sql,
        config: config,
      });

      const query = new SQLQuery(
        filePath,
        name,
        sqlContentStr,
        sql.toSqlWithAnonymousPlaceholders(),
        sql.toSqlWithNamedPlaceholders(),
        sql.toSqlWithPositionalPlaceholders(),
        queryType as "EXEC" | "QUERY" | "MIGRATE" | "TESTDATA" | "BASELINE",
        isOne,
        isPluck,
        isBatch,
        variables,
        config,
        annotationLine,
      );
      query.resultTypeOverride = resultTypeOverride;
      query.sourceTarget = sourceTarget;

      checkDuplicate(queryType, name);

      queries.push(query);

      consola.debug(`Added query: ${name} (${queryType})`);
    }
  } while (cursor.next());

  consola.debug(`Total queries parsed: ${queries.length}, tables: ${tables.length}`);
  consola.debug(`Query names: ${queries.map((q) => q.id).join(", ")}`);
  if (tables.length > 0) {
    consola.debug(`Table names: ${tables.map((t) => t.id).join(", ")}`);
  }

  return { queries, tables };
}

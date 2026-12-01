/**
 * SQG Constants - Centralized definitions for supported generators
 *
 * Generator format: <language>/<engine>/<driver>
 * Short format:  <language>/<engine> (uses default driver)
 */

/** Supported database engines */
export const DB_ENGINES = ["sqlite", "duckdb", "postgres"] as const;
export type DbEngine = (typeof DB_ENGINES)[number];

/** Supported languages */
export const LANGUAGES = ["typescript", "java", "python"] as const;
export type Language = (typeof LANGUAGES)[number];

/** Generator information */
export interface GeneratorInfo {
  language: Language;
  engine: DbEngine;
  driver: string;
  description: string;
  extension: ".ts" | ".java" | ".py";
  template: string;
}

/** All supported generators with their full specification */
export const GENERATORS: Record<string, GeneratorInfo> = {
  "typescript/sqlite/better-sqlite3": {
    language: "typescript",
    engine: "sqlite",
    driver: "better-sqlite3",
    description: "TypeScript with better-sqlite3 driver",
    extension: ".ts",
    template: "better-sqlite3.hbs",
  },
  "typescript/sqlite/node": {
    language: "typescript",
    engine: "sqlite",
    driver: "node",
    description: "TypeScript with Node.js built-in SQLite",
    extension: ".ts",
    template: "node-sqlite.hbs",
  },
  "typescript/sqlite/libsql": {
    language: "typescript",
    engine: "sqlite",
    driver: "libsql",
    description: "TypeScript with @libsql/client (Turso)",
    extension: ".ts",
    template: "libsql.hbs",
  },
  "typescript/sqlite/turso": {
    language: "typescript",
    engine: "sqlite",
    driver: "turso",
    description: "TypeScript with Turso (limbo) native driver",
    extension: ".ts",
    template: "turso.hbs",
  },
  "typescript/duckdb/node-api": {
    language: "typescript",
    engine: "duckdb",
    driver: "node-api",
    description: "TypeScript with @duckdb/node-api driver",
    extension: ".ts",
    template: "typescript-duckdb.hbs",
  },
  "java/sqlite/jdbc": {
    language: "java",
    engine: "sqlite",
    driver: "jdbc",
    description: "Java with JDBC for SQLite",
    extension: ".java",
    template: "java-jdbc.hbs",
  },
  "java/duckdb/jdbc": {
    language: "java",
    engine: "duckdb",
    driver: "jdbc",
    description: "Java with JDBC for DuckDB",
    extension: ".java",
    template: "java-jdbc.hbs",
  },
  "java/duckdb/arrow": {
    language: "java",
    engine: "duckdb",
    driver: "arrow",
    description: "Java with DuckDB Arrow API",
    extension: ".java",
    template: "java-duckdb-arrow.hbs",
  },
  "java/postgres/jdbc": {
    language: "java",
    engine: "postgres",
    driver: "jdbc",
    description: "Java with JDBC for PostgreSQL",
    extension: ".java",
    template: "java-jdbc.hbs",
  },
  "python/sqlite/sqlite3": {
    language: "python",
    engine: "sqlite",
    driver: "sqlite3",
    description: "Python with sqlite3 standard library",
    extension: ".py",
    template: "python.hbs",
  },
  "python/duckdb/duckdb": {
    language: "python",
    engine: "duckdb",
    driver: "duckdb",
    description: "Python with duckdb driver",
    extension: ".py",
    template: "python.hbs",
  },
  "python/postgres/psycopg": {
    language: "python",
    engine: "postgres",
    driver: "psycopg",
    description: "Python with psycopg3 driver",
    extension: ".py",
    template: "python.hbs",
  },
} as const;

/** Default drivers for language/engine combinations */
export const DEFAULT_DRIVERS: Record<string, string> = {
  "typescript/sqlite": "better-sqlite3",
  "typescript/duckdb": "node-api",
  "java/sqlite": "jdbc",
  "java/duckdb": "jdbc",
  "java/postgres": "jdbc",
  "python/sqlite": "sqlite3",
  "python/duckdb": "duckdb",
  "python/postgres": "psycopg",
};

/** List of all full generator names */
export const GENERATOR_NAMES = Object.keys(GENERATORS);

/** List of short generator names (language/engine) */
export const SHORT_GENERATOR_NAMES = Object.keys(DEFAULT_DRIVERS);

/**
 * Resolve a generator string to its full form.
 * Accepts both short (language/engine) and full (language/engine/driver) formats.
 */
export function resolveGenerator(generator: string): string {
  // Already a full generator
  if (generator in GENERATORS) {
    return generator;
  }

  // Check if it's a short form
  if (generator in DEFAULT_DRIVERS) {
    const driver = DEFAULT_DRIVERS[generator];
    return `${generator}/${driver}`;
  }

  // Return as-is (validation will catch invalid generators)
  return generator;
}

/**
 * Parse a generator string and return its info.
 * Throws if the generator is invalid.
 */
export function parseGenerator(generator: string): GeneratorInfo {
  const fullGenerator = resolveGenerator(generator);
  const info = GENERATORS[fullGenerator];

  if (!info) {
    throw new Error(`Invalid generator: ${generator}`);
  }

  return info;
}

/**
 * Check if a generator string is valid (either short or full form).
 */
export function isValidGenerator(generator: string): boolean {
  const fullGenerator = resolveGenerator(generator);
  return fullGenerator in GENERATORS;
}

/**
 * Get the database engine for a generator.
 */
export function getGeneratorEngine(generator: string): DbEngine {
  return parseGenerator(generator).engine;
}

/**
 * Get the language for a generator.
 */
export function getGeneratorLanguage(generator: string): Language {
  return parseGenerator(generator).language;
}

/**
 * Find similar generator names for typo suggestions.
 */
export function findSimilarGenerators(input: string): string[] {
  const normalized = input.toLowerCase();
  const allNames = [...GENERATOR_NAMES, ...SHORT_GENERATOR_NAMES];

  return allNames.filter((name) => {
    const nameLower = name.toLowerCase();
    // Check for partial matches
    if (nameLower.includes(normalized) || normalized.includes(nameLower)) {
      return true;
    }
    // Check for common typos (wrong separator)
    const variants = [
      normalized.replace(/\//g, "-"),
      normalized.replace(/-/g, "/"),
      normalized.replace(/_/g, "/"),
      normalized.replace(/_/g, "-"),
    ];
    return variants.some((v) => nameLower.includes(v) || v.includes(nameLower));
  });
}

/**
 * Format generators for CLI help output.
 */
export function formatGeneratorsHelp(): string {
  const lines: string[] = [];

  // Group by short form
  for (const shortName of SHORT_GENERATOR_NAMES) {
    const defaultDriver = DEFAULT_DRIVERS[shortName];
    const fullName = `${shortName}/${defaultDriver}`;
    const info = GENERATORS[fullName];

    lines.push(`  ${shortName.padEnd(24)} ${info.description} (default)`);

    // Show non-default drivers for this language/engine
    for (const [generatorName, generatorInfo] of Object.entries(GENERATORS)) {
      if (generatorName.startsWith(`${shortName}/`) && generatorName !== fullName) {
        lines.push(`  ${generatorName.padEnd(24)} ${generatorInfo.description}`);
      }
    }
  }

  return lines.join("\n");
}

/**
 * Format a simple list of valid generators.
 */
export function formatGeneratorsList(): string {
  return [
    ...SHORT_GENERATOR_NAMES,
    ...GENERATOR_NAMES.filter(
      (t) => !SHORT_GENERATOR_NAMES.some((s) => t === `${s}/${DEFAULT_DRIVERS[s]}`),
    ),
  ].join(", ");
}

/** SQL annotation syntax reference */
export const SQL_SYNTAX_REFERENCE = `
SQL Annotation Syntax:
  -- QUERY <name> [:one] [:pluck]   Select query (returns rows)
  -- EXEC <name> [:batch]           Execute statement (INSERT/UPDATE/DELETE)
  -- BASELINE <name>                Schema created outside SQG (runs before migrations, not tracked)
  -- BASELINE <name> :source=<src>  Schema of a 'type: postgres' source (applied to a managed testcontainer, attached into DuckDB)
  -- MIGRATE <name>                 Schema migration (runs in source order; name is any identifier, e.g. "1" or "add_email")
  -- TESTDATA <name>                Test data setup (not generated)
  -- TABLE <name> :appender         Table for bulk insert appender (DuckDB, PostgreSQL)

  @set <varName> = <value>          Define a variable
  \${varName}                        Reference a variable in SQL

Modifiers:
  :one          Return single row (or null) instead of array
  :pluck        Return single column value (requires exactly 1 column)
  :all          Return all rows (default)
  :batch        Generate a JDBC batch method for an EXEC (Java only)
  :appender     Generate bulk insert appender for TABLE annotation
  :source=Name  Mark a BASELINE block as the schema of a postgres source (Name)
  :result=Name  Name (and share) the row type (Java, TypeScript). Annotate ONE query
                with :result=Name — every other query in the same file with the
                same column shape automatically gets the same name; you do NOT
                need to repeat the modifier on each query.
                Without :result=, each query keeps its own per-query row type.
                Exception (Java): SELECT * matching a -- TABLE schema (same columns,
                same order) auto-uses the table's row type with no annotation.

Generator config (sqg.yaml, under gen[].config):
  package       Java package name for generated classes (Java only)
  migrations    true → generate applyMigrations() with built-in tracking
  observer      true → generate an optional instrumentation hook (Java only).
                Emits a shared SqgObserver interface + a (Connection, SqgObserver)
                constructor; the hook wraps every QUERY/EXEC/:batch with a
                start(queryName) → Scope.end(rowCount, error) callback for
                tracing/metrics/logging. Off by default (zero overhead, no diff).

Example:
  -- MIGRATE 1
  CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);

  -- QUERY get_user :one
  @set id = 1
  SELECT * FROM users WHERE id = \${id};

  -- TABLE users :appender
`.trim();

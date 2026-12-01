# AGENTS.md - SQG Project Guide for AI Agents

## Project Overview

SQG (SQL Query Generator) is a **type-safe SQL code generator** that reads SQL queries from `.sql` files with special annotations and generates type-safe database access code in multiple target languages (TypeScript, Java, and Python). It introspects SQL queries at build time against real database engines to determine column types and generates strongly-typed wrapper functions.

**Repository:** https://github.com/sqg-dev/sqg
**Website:** https://sqg.dev

**Key capabilities:**
- Parse SQL files with metadata annotations
- Execute queries against SQLite, DuckDB, or PostgreSQL to introspect types
- Generate type-safe TypeScript, Java, or Python code
- Support complex types: structs, lists, maps (especially for DuckDB)

## Project Structure

This is a **pnpm monorepo workspace**:

```
sqg/
├── sqg/                          # Core code generator package (@sqg/sqg)
│   ├── src/
│   │   ├── sqg.ts               # CLI entry point
│   │   ├── sqltool.ts           # Main orchestration, validation
│   │   ├── sql-query.ts         # SQL parsing logic
│   │   ├── constants.ts         # Centralized generator definitions and parsing
│   │   ├── errors.ts            # Structured error classes
│   │   ├── init.ts              # Project scaffolding (sqg init)
│   │   ├── type-mapping.ts      # Type system mapping
│   │   ├── db/
│   │   │   ├── sqlite.ts        # SQLite adapter
│   │   │   ├── postgres.ts      # PostgreSQL adapter
│   │   │   └── duckdb.ts        # DuckDB adapter
│   │   ├── generators/          # Language-specific generators
│   │   │   ├── typescript-generator.ts
│   │   │   ├── java-generator.ts
│   │   │   └── python-generator.ts
│   │   ├── parser/
│   │   │   ├── sql.grammar      # Lezer grammar definition
│   │   │   └── sql-parser.ts    # Generated parser (do not edit)
│   │   └── templates/           # Handlebars code templates
│   │       ├── typescript-duckdb.hbs
│   │       ├── better-sqlite3.hbs
│   │       ├── java-jdbc.hbs
│   │       ├── java-duckdb-arrow.hbs
│   │       └── python.hbs
│   ├── tests/                   # Test files and fixtures
│   │   ├── sqltool.test.ts      # Integration tests
│   │   ├── generator.test.ts    # Unit tests
│   │   ├── test-duckdb.yaml     # Test project configs
│   │   ├── test-duckdb.sql      # Test SQL files
│   │   └── __snapshots__/       # Snapshot test files
│   ├── java/                    # Java test project (Gradle)
│   ├── python/                  # Python test project (uv + pytest)
│   └── justfile                 # Task runner recipes
├── website/                     # Astro + Starlight documentation site
├── examples/
│   ├── typescript-sqlite/       # Example: SQLite + TypeScript
│   └── typescript-duckdb/       # Example: DuckDB + TypeScript
└── pnpm-workspace.yaml
```

## Key Files Reference

| File | Purpose |
|------|---------|
| `sqg/src/sqg.ts` | CLI entry point with commands (init, syntax) and options (--validate, --format) |
| `sqg/src/sqltool.ts` | Main orchestrator: parses YAML config, validates, coordinates generation |
| `sqg/src/sql-query.ts` | Custom SQL parser using Lezer, extracts query metadata |
| `sqg/src/constants.ts` | Centralized generator definitions, parsing functions (parseGenerator, resolveGenerator) |
| `sqg/src/errors.ts` | Structured error classes with codes, suggestions, context |
| `sqg/src/init.ts` | Project scaffolding logic for `sqg init` command |
| `sqg/src/type-mapping.ts` | Maps SQL types to target language types |
| `sqg/src/parser/sql.grammar` | Lezer grammar for annotated SQL syntax |
| `sqg/src/templates/*.hbs` | Handlebars templates for generated code |

## Tech Stack

- **Runtime:** Node.js >= 20
- **Package Manager:** pnpm
- **Build:** tsdown, tsc
- **Testing:** vitest
- **Linting:** biome
- **Parsing:** @lezer/lr (LR parser generator)
- **Templates:** handlebars
- **DB Drivers:** better-sqlite3, pg, @duckdb/node-api
- **Validation:** zod

## External Documentation

- **DuckDB Node.js API:** https://duckdb.org/docs/stable/clients/node_neo/overview
- **DuckDB Java API:** https://duckdb.org/docs/stable/clients/java

## Build & Test Commands

**From the `sqg/` subdirectory:**

```bash
# Install dependencies
pnpm install

# Build the project
pnpm build

# Run tests
pnpm test        # Watch mode
pnpm test:run    # Single run
pnpm test:run -u # Update snapshots

# Regenerate Lezer parser (after editing sql.grammar)
pnpm lezer-gen

# Lint and format
pnpm check

# Run SQG directly
pnpm sqg <path>

# Validate configuration without generating
pnpm sqg --validate <path>

# Get JSON output (for programmatic use)
pnpm sqg --format json <path>

# Initialize a new project
pnpm sqg init --generator typescript/duckdb
```

**Using justfile (from `sqg/sqg/`):**

```bash
just                # List all available recipes
just generate       # Generate all code from test SQL files
just test-all       # Generate + run vitest + Java + Python tests
just test-vitest    # Run vitest snapshot tests
just test-java      # Run Java integration tests
just test-python    # Run Python integration tests
just start-pg       # Start PostgreSQL Docker container
```

## SQL File Format

Queries use special comment annotations:

```sql
-- MIGRATE 1
CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);

-- QUERY get_user_by_id :one
@set id = 1
SELECT * FROM users WHERE id = ${id};

-- QUERY all_users
SELECT * FROM users;

-- EXEC insert_user
@set name = 'John'
INSERT INTO users (name) VALUES (${name});

-- QUERY countUsers :one :pluck
SELECT COUNT(*) FROM users;

-- TABLE users :appender
```

**Query types:** `QUERY`, `EXEC`, `MIGRATE`, `BASELINE`, `TESTDATA`, `TABLE`
**Modifiers:** `:one` (single row), `:pluck` (single column), `:all` (default), `:appender` (generate bulk insert appender), `:result=Name` (name the row type — Java and TypeScript, warns where it has no effect (e.g. Python-only, `:pluck`, EXEC); annotating ONE query in a same-shape group is enough, the rest share it. Without `:result=`, queries keep per-query types except, in Java, for `SELECT *` matching a TABLE), `:source=name` (on a BASELINE block — schema of a `type: postgres` source; see below)
**Variables:** `@set varName = value` to define, `${varName}` to reference

**MIGRATE ordering:** MIGRATE blocks run in source order (within and across files in the order listed in `sqg.yaml`). The name after `-- MIGRATE` is an arbitrary identifier used to track applied migrations — `1`, `2`, `add_email`, `2026_01_users`, etc. It does **not** control execution order.

**BASELINE:** Use `-- BASELINE <name>` for schema that is created outside SQG (ETL job, sibling service, third-party tool). BASELINE blocks run before MIGRATE blocks during type introspection but are **not** emitted in the generated `getMigrations()` array. The application is expected to obtain that schema from elsewhere.

**Postgres sources (DuckDB):** Declare `sources: [{ name: prod, type: postgres }]` in `sqg.yaml` to query an attached Postgres database (`prod.public.…`). Tag the schema with `-- BASELINE <name> :source=prod` (valid Postgres DDL). At generation SQG starts a Postgres testcontainer (needs Docker — fails fast with a clear message if unavailable), applies the `:source=` blocks natively (real PG types), attaches it into DuckDB, and type-checks — none of it is emitted. For runtime, SQG generates an `attach<Source>(connectionString)` helper that the app calls to attach the real database under the same alias; the helper runs `INSTALL postgres; LOAD postgres;` (idempotent) before `ATTACH`. Requires a `duckdb` generator.

- **No Docker / no drift:** set `url` on a postgres source (`{ name: prod, type: postgres, url: $DATABASE_URL }`) to introspect against an existing database instead of a container. `url` may be a literal DSN or `$VAR`/`${VAR}` read from the environment. With `url` set, no container starts and the live schema is used (the `:source=` BASELINE blocks are ignored).
- **Scoping:** sources are declared once at the project top level but only affect the `sql` blocks whose queries reference them (a `:source=<name>` BASELINE or a `<name>.` catalog reference). Unrelated generators stay byte-identical — no `attach<Source>` helper, no container started — when a source used by another block is added.

Sources without `type` are **file sources**: a path exposed as an inlined `${sources_<name>}` variable for `QUERY`/`EXEC` (e.g. `read_csv`, sqlite `ATTACH`). The variable name is `sources_` + `name`, or the file basename (sans extension) when `name` is omitted — prefer an explicit `name:`. **Runtime contract (identical across TS/Java/Python):** `${sources_<name>}` becomes a runtime string method parameter interpolated into the SQL; the generation-time absolute path is used only for introspection and is never baked into generated code.

The `sql[]` block schema is **strict**: unknown keys (e.g. a misplaced `sources:` under an sql block — it belongs at the top level) are rejected with a pointed `CONFIG_VALIDATION_ERROR` rather than silently dropped.

### TABLE Annotation (Appenders)

The `TABLE` annotation generates high-performance bulk insert appenders for DuckDB:

```sql
-- TABLE <table_name> :appender
```

- `<table_name>` is the database table name (also used as the identifier)
- The `:appender` modifier is required to generate appender code
- Appenders provide type-safe bulk insert methods that are much faster than individual INSERT statements

For a different identifier, specify the table name on the next line:
```sql
-- TABLE user_bulk_insert :appender
users
```

## Project Configuration (sqg.yaml)

The configuration uses a **generator** parameter with format `<language>/<engine>[/<driver>]`:

```yaml
version: 1
name: my-project
sql:
  - files:
      - queries.sql
    gen:
      - generator: typescript/duckdb
        output: ./generated/
      - generator: java/duckdb
        output: ./java/src/main/java/generated/
        config:
          package: generated
```

### Generator Format

Generators follow the pattern `<language>/<engine>[/<driver>]`:

| Generator (short) | Generator (full) | Description |
|-------------------|------------------|-------------|
| `typescript/sqlite` | `typescript/sqlite/better-sqlite3` | TypeScript with better-sqlite3 driver |
| `typescript/duckdb` | `typescript/duckdb/node-api` | TypeScript with @duckdb/node-api driver |
| `java/sqlite` | `java/sqlite/jdbc` | Java with JDBC for SQLite |
| `java/duckdb` | `java/duckdb/jdbc` | Java with JDBC for DuckDB |
| `java/duckdb/arrow` | `java/duckdb/arrow` | Java with DuckDB Arrow API |
| `java/postgres` | `java/postgres/jdbc` | Java with JDBC for PostgreSQL |
| `python/sqlite` | `python/sqlite/sqlite3` | Python with sqlite3 standard library |
| `python/duckdb` | `python/duckdb/duckdb` | Python with duckdb driver |
| `python/postgres` | `python/postgres/psycopg` | Python with psycopg3 driver |

The driver can be omitted to use the default driver for that language/engine combination.

## Development Workflow

1. **Making changes to code generation:**
   - Edit the relevant generator in `sqg/src/generators/`
   - Or modify Handlebars templates in `sqg/src/templates/`
   - Run `pnpm test:run` to verify against snapshots
   - Update snapshots if changes are intentional

2. **Adding support for new SQL syntax:**
   - Modify `sqg/src/parser/sql.grammar`
   - Run `pnpm lezer-gen` to regenerate the parser
   - Update `sqg/src/sql-query.ts` to handle new constructs

3. **Adding a new generator:**
   - Add generator definition to `GENERATORS` in `sqg/src/constants.ts`
   - Add default driver mapping if needed to `DEFAULT_DRIVERS`
   - Create template in `sqg/src/templates/new-generator.hbs`
   - Add generator class extending `BaseGenerator` in `generators/`
   - Add type mapper in `type-mapping.ts` if needed
   - Register in `getGenerator()` switch statement

## Testing Strategy

- **Snapshot testing:** Generated code compared against `.snapshot` files
- **Integration tests:** Full pipeline in `sqltool.test.ts`
- **Unit tests:** Individual functions in `generator.test.ts`
- **In-memory databases:** SQLite and DuckDB for fast tests
- **PostgreSQL tests:** Require Docker, may be skipped in CI
- **Java integration tests:** `java/` Gradle project with JUnit 5 (DuckDB, DuckDB Arrow, PostgreSQL)
- **Python integration tests:** `python/` uv project with pytest (SQLite, DuckDB, PostgreSQL)

**Update snapshots:** When generation changes are intentional, run `pnpm test:run -u`

## Code Conventions

- **TypeScript:** Use Biome for linting/formatting
- **Naming:** camelCase for functions, PascalCase for classes
- **Templates:** Handlebars with custom helpers in `generator.ts`
- **Error handling:** Use consola for logging, Zod for validation
- **Type safety:** Strict TypeScript with no implicit any

## Important Architecture Notes

1. **Parser is minimal:** Only parses metadata comments, treats SQL as opaque blocks
2. **Type introspection via execution:** Runs queries against real databases to get types
3. **Template separation:** Code patterns live in `.hbs` files, logic in generators
4. **No full SQL parsing:** Uses Lezer for annotations only, not SQL syntax
5. **Centralized generator handling:** All generator parsing/validation in `constants.ts`

## Common Tasks

### Add a new database engine
1. Implement adapter in `sqg/src/db/new-engine.ts`
2. Export from `sqg/src/db/index.ts`
3. Add engine to `DB_ENGINES` in `constants.ts`
4. Add generators for the new engine to `GENERATORS` and `DEFAULT_DRIVERS`

### Add a new generator language
1. Create template: `sqg/src/templates/new-lang.hbs`
2. Create type mapper in `type-mapping.ts`
3. Create generator class in `generators/`
4. Add generator definitions to `GENERATORS` in `constants.ts`
5. Register generator in `getGenerator()` switch statement

### Debug type introspection
- Check that migrations run successfully in `database.ts`
- Verify column types are captured correctly after query execution
- Look at `SQLQuery.columns` after `executeQueries()`

## CLI Reference (for AI Agents)

### Commands

```bash
sqg <config>              # Generate code from config file
sqg init [options]        # Initialize new project
sqg syntax                # Show SQL annotation syntax reference
sqg --help                # Show all options
```

### Key Options

| Option | Description |
|--------|-------------|
| `--validate` | Validate config without generating code |
| `--format json` | Output as JSON (useful for parsing errors programmatically) |
| `--verbose` | Show detailed debug output |
| `--generator <generator>` | Code generation generator (for CLI-only mode) |
| `--file <file>` | SQL file path (can be repeated, for CLI-only mode) |

### JSON Output Mode

Use `--format json` for machine-readable output:

```bash
sqg --validate --format json sqg.yaml
```

Returns structured JSON with validation results or errors:

```json
{
  "valid": true,
  "project": { "name": "my-project", "version": 1 },
  "sqlFiles": ["queries.sql"],
  "generators": ["typescript/sqlite"]
}
```

### Error Codes

All errors include structured codes for programmatic handling:

| Code | Description |
|------|-------------|
| `CONFIG_PARSE_ERROR` | Invalid YAML syntax |
| `CONFIG_VALIDATION_ERROR` | Schema validation failed |
| `FILE_NOT_FOUND` | SQL or config file missing |
| `INVALID_GENERATOR` | Unknown or invalid generator |
| `SQL_PARSE_ERROR` | Invalid SQL annotation syntax |
| `SQL_EXECUTION_ERROR` | Query failed during introspection |
| `DUPLICATE_QUERY` | Two queries have the same name |
| `MISSING_VARIABLE` | Variable used but not defined |

### Supported Generators

Defined in `sqg/src/constants.ts`:

| Generator | Engine | Description |
|-----------|--------|-------------|
| `typescript/sqlite` | SQLite | TypeScript with better-sqlite3 driver (default) |
| `typescript/duckdb` | DuckDB | TypeScript with @duckdb/node-api driver (default) |
| `java/sqlite` | SQLite | Java with JDBC (default) |
| `java/duckdb` | DuckDB | Java with JDBC (default) |
| `java/duckdb/arrow` | DuckDB | Java with DuckDB Arrow API |
| `java/postgres` | PostgreSQL | Java with JDBC (default) |
| `python/sqlite` | SQLite | Python with sqlite3 standard library (default) |
| `python/duckdb` | DuckDB | Python with duckdb driver (default) |
| `python/postgres` | PostgreSQL | Python with psycopg3 driver (default) |


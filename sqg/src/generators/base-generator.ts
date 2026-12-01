import type { DbEngine } from "../constants.js";
import type { ColumnInfo, ColumnType, SQLQuery, TableInfo } from "../sql-query.js";
import type { GeneratorConfig, SqlQueryStatement } from "../sqltool.js";
import type { TypeMapper } from "../type-mapping.js";
import type { AuxiliaryFile, Generator } from "./types.js";

/**
 * Unwrap a dynamically imported CommonJS module.
 *
 * The interop shape depends on the loader: plain node exposes the module under
 * `default`, while tsx (and vitest) hand back the namespace with the exports on
 * it directly. Destructuring `default` therefore yields `undefined` under one of
 * them — silently, since prettier only fails once it reads into the plugin.
 */
export function interopDefault<T>(module: T): T {
  return (module as { default?: T }).default ?? module;
}

export abstract class BaseGenerator implements Generator {
  constructor(
    public template: string,
    public typeMapper: TypeMapper,
  ) {}
  abstract getFilename(sqlFileName: string): string;
  abstract getClassName(name: string): string;
  abstract getFunctionName(id: string): string;

  mapType(column: ColumnInfo): string {
    return this.typeMapper.getTypeName(column);
  }

  mapParameterType(type: ColumnType, nullable: boolean): string {
    return this.mapType({ name: "", type, nullable });
  }

  listType(column: ColumnInfo): string {
    return this.typeMapper.listType(column);
  }
  abstract afterGenerate(outputPath: string): Promise<void>;
  auxiliaryFiles(_gen: GeneratorConfig): AuxiliaryFile[] {
    return [];
  }
  async beforeGenerate(
    _projectDir: string,
    _gen: GeneratorConfig,
    _queries: SQLQuery[],
    _tables: TableInfo[],
  ): Promise<void> {}
  isCompatibleWith(_engine: DbEngine): boolean {
    return true;
  }
  supportsAppenders(_engine: DbEngine): boolean {
    return false;
  }
  supportsNamedResults(): boolean {
    return false;
  }
  namedResultTypes(_queries: SQLQuery[], _takenNames: Set<string>): Map<SQLQuery, string> {
    return new Map();
  }
  functionReturnType(query: SQLQuery): string {
    if (query.isOne) {
      return this.rowType(query);
    }
    return this.typeMapper.formatListType(this.rowType(query));
  }
  rowType(query: SQLQuery): string {
    if (query.isPluck) {
      return this.mapType({ ...query.columns[0], name: query.id });
    }
    return this.getClassName(query.resultTypeName ?? `${query.id}_Result`);
  }
  getStatement(q: SQLQuery): SqlQueryStatement {
    return q.queryAnonymous;
  }
}

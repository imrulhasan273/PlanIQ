export interface PgERColumn {
  ordinal: number;
  name: string;
  dataType: string;
  isNullable: boolean;
  defaultVal?: string;
  isPk: boolean;
  isFk: boolean;
  isUnique: boolean;
  isIndexed: boolean;
  comment?: string;
  roleCanSelect: boolean;
  roleCanInsert: boolean;
  roleCanUpdate: boolean;
}

export interface PgERIndex {
  name: string;
  isUnique: boolean;
  isPrimary: boolean;
  method: string;
  columns: string[];
  definition: string;
}

export type PgERRoleAccessLevel =
  | 'read_write'
  | 'read_only'
  | 'partial'
  | 'none'
  | 'owner_or_super';

export interface PgERTable {
  id: string; // schema.table
  schema: string;
  name: string;
  kind: string; // BASE TABLE | PARTITIONED TABLE | FOREIGN TABLE
  owner: string;
  rowEstimate: number;
  sizeBytes: number;
  comment?: string;
  rlsEnabled: boolean;
  forceRls: boolean;
  rlsPolicyCount: number;
  hasPk: boolean;
  isJunctionTable: boolean;
  partitionCount: number;
  columns: PgERColumn[];
  indexes: PgERIndex[];
  checkConstraints: string[];
  roleAccessLevel: PgERRoleAccessLevel;
  rolePrivileges: string[];
  hasColumnPrivs: boolean;
  dependencyGaps?: string[];
}

export type PgERCardinality = '1:1' | '1:N' | '0..1:N';

export interface PgERRelation {
  id: string;
  constraintName: string;
  sourceTable: string; // child
  targetTable: string; // parent
  sourceColumns: string[];
  targetColumns: string[];
  cardinality: PgERCardinality;
  isSelfRef: boolean;
  isNullableFk: boolean;
  isUniqueFk: boolean;
  isIndexedFk: boolean;
  onDelete: string;
  onUpdate: string;
}

export interface PgERGraph {
  database: string;
  roleName: string;
  roleIsSuperuser: boolean;
  schemas: string[];
  tables: PgERTable[];
  relations: PgERRelation[];
  unindexedFkCount: number;
  noPkTableCount: number;
  dependencyGapCount: number;
}

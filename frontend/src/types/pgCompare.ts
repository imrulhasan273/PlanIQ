export interface PgCompareTargetInput {
  id: string;
  label: string;
  profileId: string; // "__active__", saved profile id, or "__snapshot__"
  environment?: string;
  database: string;
  isBaseline: boolean;
  snapshotId?: string;
  snapshotAt?: string;
}

export interface PgSchemaSnapshotSummary {
  id: string;
  name: string;
  tag?: string;
  sourceLabel?: string;
  environment?: string;
  databaseName: string;
  schemaCount: number;
  tableCount: number;
  objectCount: number;
  sizeBytes: number;
  createdAt: string;
}

export interface PgComparePreset {
  id: string;
  name: string;
  description?: string;
  payloadJson: string;
  createdAt: string;
  updatedAt: string;
}

export interface PgCompareCatalogInfo {
  schemas: string[];
  tablesBySchema: Record<string, string[]>;
  allTables: string[];
  targetErrors?: Record<string, string>;
}

export type PgCompareScopeMode = 'full' | 'schemas' | 'tables';
export type PgCompareRowCountMode = 'none' | 'estimate' | 'exact';

export interface PgMultiCompareOptions {
  scopeMode: PgCompareScopeMode;
  schemas: string[];
  tables: string[];
  includeTables: boolean;
  includeIndexes: boolean;
  includeConstraints: boolean;
  includeViews: boolean;
  includeFunctions: boolean;
  includeTriggers: boolean;
  includeSequences: boolean;
  includeTypes: boolean;
  includeExtensions: boolean;
  includeRls: boolean;
  rowCountMode: PgCompareRowCountMode;
  rowCountWorkers?: number;
  includeDataChecksum: boolean;
  includePrivileges: boolean;
  ignoreWhitespace: boolean;
  ignoreColumnOrder: boolean;
  ignoreSequenceValue: boolean;
  ignoreComments: boolean;
  executionMode?: 'local' | 'remote_ssh';
}

export interface PgMultiCompareRequest {
  targets: PgCompareTargetInput[];
  options: PgMultiCompareOptions;
}

export interface PgCompareAttributeDiff {
  field: string;
  values: Record<string, string>;
  allMatch: boolean;
}

export interface PgCompareColumnDiff {
  columnName: string;
  status: 'match' | 'mismatch' | 'missing' | 'extra';
  definitions: Record<string, string>;
  diffReasons?: string[];
}

export type PgCompareRiskLevel = 'safe' | 'caution' | 'breaking';

export interface PgCompareObjectCell {
  status: 'match' | 'mismatch' | 'missing' | 'extra' | 'absent' | 'error';
  summary: string;
  definition: string;
  rowCount?: number;
  dataHash?: string;
  syncSql?: string;
  isBreaking?: boolean;
  riskLevel?: PgCompareRiskLevel;
}

export type PgCompareCategory =
  | 'schema'
  | 'table'
  | 'index'
  | 'constraint'
  | 'view'
  | 'matview'
  | 'function'
  | 'trigger'
  | 'sequence'
  | 'type'
  | 'extension'
  | 'rls';

export interface PgCompareObjectRow {
  key: string;
  category: PgCompareCategory;
  schema: string;
  name: string;
  parentTable?: string;
  overallStatus: 'match' | 'mismatch' | 'missing' | 'extra';
  diffSummary: string;
  cells: Record<string, PgCompareObjectCell>;
  columnDiffs?: PgCompareColumnDiff[];
  attributeDiffs?: PgCompareAttributeDiff[];
  isBreaking?: boolean;
  riskLevel?: PgCompareRiskLevel;
}

export interface PgCompareDbSummary {
  targetId: string;
  label: string;
  environment?: string;
  database: string;
  isBaseline: boolean;
  connected: boolean;
  error?: string;
  durationMs: number;
  totalObjects: number;
  matched: number;
  mismatched: number;
  missing: number;
  extra: number;
  parityPercent: number;
  syncSql: string;
}

export interface PgMultiCompareReport {
  generatedAt: string;
  baselineId: string;
  baselineLabel: string;
  scopeMode: string;
  selectedSchemas?: string[];
  selectedTables?: string[];
  durationMs: number;
  totalObjects: number;
  matchedObjects: number;
  mismatchedObjects: number;
  missingObjects: number;
  extraObjects: number;
  overallParityPercent: number;
  summaries: PgCompareDbSummary[];
  rows: PgCompareObjectRow[];
}

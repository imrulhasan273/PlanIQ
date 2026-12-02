import { PgERGraph, PgERRelation, PgERTable } from '../../../../types/erDiagram';

export type ERDensity = 'keys' | 'standard' | 'full';
export type ERLayoutMode = 'hierarchical' | 'schema';

export interface ERBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const CARD_WIDTH = 288;

export function getVisibleColumns(table: PgERTable, density: ERDensity) {
  if (density === 'keys') {
    const keys = table.columns.filter((c) => c.isPk || c.isFk || c.isUnique);
    return keys.length > 0 ? keys : table.columns.slice(0, 3);
  }
  return table.columns;
}

export function estimateCardHeight(table: PgERTable, density: ERDensity): number {
  const cols = getVisibleColumns(table, density);
  const headerH = density === 'full' ? 66 : 52;
  const colRowH = 22;
  const footerH =
    density === 'full' && (table.indexes.length > 0 || table.checkConstraints.length > 0) ? 46 : 8;
  return headerH + Math.max(1, cols.length) * colRowH + footerH;
}

/**
 * Computes clean non-overlapping card coordinates using either:
 * - 'hierarchical': parent tables (referenced PKs) placed left-to-right by FK depth
 * - 'schema': grouped cleanly by PostgreSQL schema in grid clusters
 */
export function computeERLayout(
  tables: PgERTable[],
  relations: PgERRelation[],
  mode: ERLayoutMode,
  density: ERDensity,
): Record<string, ERBox> {
  const result: Record<string, ERBox> = {};
  if (tables.length === 0) return result;

  const hGap = 88;
  const vGap = 44;

  if (mode === 'schema') {
    const bySchema = new Map<string, PgERTable[]>();
    for (const t of tables) {
      const arr = bySchema.get(t.schema);
      if (arr) arr.push(t);
      else bySchema.set(t.schema, [t]);
    }

    let cursorX = 48;
    const sortedSchemas = Array.from(bySchema.keys()).sort();
    for (const schema of sortedSchemas) {
      const list = (bySchema.get(schema) || []).slice().sort((a, b) => a.name.localeCompare(b.name));
      const colsPerSchema = list.length > 10 ? 3 : list.length > 4 ? 2 : 1;
      const colHeights = new Array<number>(colsPerSchema).fill(56);

      list.forEach((tbl, idx) => {
        const colIdx = idx % colsPerSchema;
        const h = estimateCardHeight(tbl, density);
        const x = cursorX + colIdx * (CARD_WIDTH + 38);
        const y = colHeights[colIdx];
        result[tbl.id] = { x, y, width: CARD_WIDTH, height: h };
        colHeights[colIdx] += h + vGap;
      });

      cursorX += colsPerSchema * (CARD_WIDTH + 38) + 84;
    }
    return result;
  }

  // Hierarchical topological layering (Parent / Referenced tables on left, Children on right)
  const idSet = new Set(tables.map((t) => t.id));
  const parentsOf = new Map<string, Set<string>>();
  for (const t of tables) parentsOf.set(t.id, new Set());
  for (const r of relations) {
    if (r.isSelfRef) continue;
    if (idSet.has(r.sourceTable) && idSet.has(r.targetTable)) {
      parentsOf.get(r.sourceTable)!.add(r.targetTable);
    }
  }

  const levelMap = new Map<string, number>();
  const visiting = new Set<string>();

  const computeDepth = (id: string): number => {
    if (levelMap.has(id)) return levelMap.get(id)!;
    if (visiting.has(id)) return 0; // cycle guard
    visiting.add(id);
    let maxParent = -1;
    for (const pid of parentsOf.get(id) ?? []) {
      maxParent = Math.max(maxParent, computeDepth(pid));
    }
    visiting.delete(id);
    const d = maxParent + 1;
    levelMap.set(id, d);
    return d;
  };

  for (const t of tables) computeDepth(t.id);

  // Move completely isolated tables (0 relations) to a neat trailing column or bottom grid
  const connected = new Set<string>();
  for (const r of relations) {
    if (idSet.has(r.sourceTable) && idSet.has(r.targetTable)) {
      connected.add(r.sourceTable);
      connected.add(r.targetTable);
    }
  }

  const layers = new Map<number, PgERTable[]>();
  const isolated: PgERTable[] = [];
  let maxLayer = 0;

  for (const t of tables) {
    if (!connected.has(t.id) && relations.length > 0) {
      isolated.push(t);
      continue;
    }
    const lv = levelMap.get(t.id) ?? 0;
    maxLayer = Math.max(maxLayer, lv);
    const arr = layers.get(lv);
    if (arr) arr.push(t);
    else layers.set(lv, [t]);
  }

  let curX = 48;
  for (let lv = 0; lv <= maxLayer; lv++) {
    const list = (layers.get(lv) || []).slice().sort((a, b) => a.id.localeCompare(b.id));
    if (list.length === 0) continue;
    const subCols = list.length > 10 ? 2 : 1;
    const colY = new Array<number>(subCols).fill(48);

    list.forEach((tbl, idx) => {
      const sc = idx % subCols;
      const h = estimateCardHeight(tbl, density);
      result[tbl.id] = {
        x: curX + sc * (CARD_WIDTH + 40),
        y: colY[sc],
        width: CARD_WIDTH,
        height: h,
      };
      colY[sc] += h + vGap;
    });

    curX += subCols * CARD_WIDTH + (subCols - 1) * 40 + hGap;
  }

  // Place isolated tables in a neat grid on the right
  if (isolated.length > 0) {
    const isoCols = Math.min(3, Math.max(1, Math.ceil(Math.sqrt(isolated.length))));
    const colY = new Array<number>(isoCols).fill(48);
    isolated
      .sort((a, b) => a.id.localeCompare(b.id))
      .forEach((tbl, idx) => {
        const sc = idx % isoCols;
        const h = estimateCardHeight(tbl, density);
        result[tbl.id] = {
          x: curX + sc * (CARD_WIDTH + 34),
          y: colY[sc],
          width: CARD_WIDTH,
          height: h,
        };
        colY[sc] += h + vGap;
      });
  }

  return result;
}

/**
 * Returns the set of table IDs within N hops of rootId along FK edges.
 */
export function getNeighborhoodIds(
  rootId: string,
  relations: PgERRelation[],
  hops: 1 | 2,
): Set<string> {
  const visited = new Set<string>([rootId]);
  let frontier = new Set<string>([rootId]);

  for (let step = 0; step < hops; step++) {
    const next = new Set<string>();
    for (const r of relations) {
      if (frontier.has(r.sourceTable) && !visited.has(r.targetTable)) {
        visited.add(r.targetTable);
        next.add(r.targetTable);
      }
      if (frontier.has(r.targetTable) && !visited.has(r.sourceTable)) {
        visited.add(r.sourceTable);
        next.add(r.sourceTable);
      }
    }
    frontier = next;
    if (frontier.size === 0) break;
  }
  return visited;
}

function mermaidSafeName(id: string): string {
  return id.replace(/[^a-zA-Z0-9_]/g, '_');
}

function mermaidSafeType(dt: string): string {
  return dt.replace(/\s+/g, '_').replace(/[(),]/g, '_').replace(/_+/g, '_').replace(/_$/, '');
}

/**
 * Generates standard Mermaid `erDiagram` markup ready to paste into Markdown/GitHub PRs.
 */
export function generateMermaidERD(tables: PgERTable[], relations: PgERRelation[]): string {
  const lines: string[] = ['erDiagram'];
  const visibleIds = new Set(tables.map((t) => t.id));

  for (const r of relations) {
    if (!visibleIds.has(r.sourceTable) || !visibleIds.has(r.targetTable)) continue;
    // Mermaid parent (one) to child (many) syntax: PARENT ||--o{ CHILD : label
    let connector = '||--|{';
    if (r.cardinality === '1:1') connector = '||--||';
    else if (r.cardinality === '0..1:N') connector = '|o--o{';
    lines.push(
      `    ${mermaidSafeName(r.targetTable)} ${connector} ${mermaidSafeName(r.sourceTable)} : "${r.constraintName}"`,
    );
  }

  for (const t of tables) {
    lines.push(`    ${mermaidSafeName(t.id)} {`);
    for (const c of t.columns) {
      const keys: string[] = [];
      if (c.isPk) keys.push('PK');
      if (c.isFk) keys.push('FK');
      if (c.isUnique && !c.isPk) keys.push('UK');
      const keySuffix = keys.length > 0 ? ` ${keys.join(',')}` : '';
      lines.push(`        ${mermaidSafeType(c.dataType)} ${mermaidSafeName(c.name)}${keySuffix}`);
    }
    lines.push(`    }`);
  }

  return lines.join('\n');
}

/**
 * Generates DBML (dbdiagram.io compatible) markup for the visible schema graph.
 */
export function generateDBML(tables: PgERTable[], relations: PgERRelation[]): string {
  const lines: string[] = [];
  const visibleIds = new Set(tables.map((t) => t.id));

  for (const t of tables) {
    lines.push(`Table "${t.schema}"."${t.name}" {`);
    for (const c of t.columns) {
      const attrs: string[] = [];
      if (c.isPk) attrs.push('pk');
      if (!c.isNullable) attrs.push('not null');
      if (c.isUnique && !c.isPk) attrs.push('unique');
      if (c.defaultVal) attrs.push(`default: \`${c.defaultVal.replace(/`/g, "'")}\``);
      const attrStr = attrs.length > 0 ? ` [${attrs.join(', ')}]` : '';
      lines.push(`  "${c.name}" "${c.dataType}"${attrStr}`);
    }
    lines.push(`}`, ``);
  }

  for (const r of relations) {
    if (!visibleIds.has(r.sourceTable) || !visibleIds.has(r.targetTable)) continue;
    const [cs, ct] = r.sourceTable.split('.', 2);
    const [ps, pt] = r.targetTable.split('.', 2);
    const srcCols = r.sourceColumns.map((c) => `"${c}"`).join(', ');
    const tgtCols = r.targetColumns.map((c) => `"${c}"`).join(', ');
    const symbol = r.cardinality === '1:1' ? '-' : '>';
    lines.push(
      `Ref "${r.constraintName}": "${cs}"."${ct}".(${srcCols}) ${symbol} "${ps}"."${pt}".(${tgtCols}) [delete: ${r.onDelete.toLowerCase()}, update: ${r.onUpdate.toLowerCase()}]`,
    );
  }

  return lines.join('\n');
}

export function buildCreateIndexForFK(rel: PgERRelation): string {
  const parts = rel.sourceTable.split('.', 2);
  const schema = parts[0] || 'public';
  const table = parts[1] || rel.sourceTable;
  const colsSlug = rel.sourceColumns.join('_');
  const idxName = `idx_${table}_${colsSlug}`.slice(0, 60);
  const qSchema = `"${schema.replace(/"/g, '""')}"`;
  const qTable = `"${table.replace(/"/g, '""')}"`;
  const qIdx = `"${idxName.replace(/"/g, '""')}"`;
  const qCols = rel.sourceColumns.map((c) => `"${c.replace(/"/g, '""')}"`).join(', ');
  return `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${qIdx} ON ${qSchema}.${qTable} (${qCols});`;
}

export function collectParentChainIds(
  startTableId: string,
  relations: PgERRelation[],
): string[] {
  const visited = new Set<string>([startTableId]);
  const queue = [startTableId];
  const result: string[] = [startTableId];

  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const r of relations) {
      if (r.sourceTable === cur && !visited.has(r.targetTable)) {
        visited.add(r.targetTable);
        queue.push(r.targetTable);
        result.push(r.targetTable);
      }
    }
  }
  return result;
}

export function formatERBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

export function formatERRowCount(n: number): string {
  if (!n || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export function getGraphBounds(boxes: Record<string, ERBox>): {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
} {
  const vals = Object.values(boxes);
  if (vals.length === 0) {
    return { minX: 0, minY: 0, maxX: 800, maxY: 600, width: 800, height: 600 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const b of vals) {
    minX = Math.min(minX, b.x);
    minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + b.width);
    maxY = Math.max(maxY, b.y + b.height);
  }
  return {
    minX,
    minY,
    maxX,
    maxY,
    width: Math.max(400, maxX - minX + 100),
    height: Math.max(300, maxY - minY + 100),
  };
}

export type unusedGraphCheck = PgERGraph;

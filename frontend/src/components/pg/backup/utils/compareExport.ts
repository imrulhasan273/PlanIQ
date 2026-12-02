import { PgMultiCompareReport } from '../../../../types/pgCompare';

export interface DiffLine {
  kind: 'same' | 'add' | 'remove';
  baseLineNo?: number;
  tgtLineNo?: number;
  text: string;
}

/**
 * Computes an LCS line-by-line diff between baselineText and targetText.
 * Caps input lines to keep UI responsive on huge functions.
 */
export function computeLineDiff(baselineText: string, targetText: string): DiffLine[] {
  const a = (baselineText || '').split(/\r?\n/);
  const b = (targetText || '').split(/\r?\n/);

  if (a.length * b.length > 250000) {
    const out: DiffLine[] = [];
    const max = Math.max(a.length, b.length);
    for (let i = 0; i < max; i++) {
      const av = a[i];
      const bv = b[i];
      if (av !== undefined && bv !== undefined && av === bv) {
        out.push({ kind: 'same', baseLineNo: i + 1, tgtLineNo: i + 1, text: av });
      } else {
        if (av !== undefined) out.push({ kind: 'remove', baseLineNo: i + 1, text: av });
        if (bv !== undefined) out.push({ kind: 'add', tgtLineNo: i + 1, text: bv });
      }
    }
    return out;
  }

  const m = a.length;
  const n = b.length;
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const result: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      result.push({ kind: 'same', baseLineNo: i + 1, tgtLineNo: j + 1, text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      result.push({ kind: 'remove', baseLineNo: i + 1, text: a[i] });
      i++;
    } else {
      result.push({ kind: 'add', tgtLineNo: j + 1, text: b[j] });
      j++;
    }
  }
  while (i < m) {
    result.push({ kind: 'remove', baseLineNo: i + 1, text: a[i] });
    i++;
  }
  while (j < n) {
    result.push({ kind: 'add', tgtLineNo: j + 1, text: b[j] });
    j++;
  }
  return result;
}

export interface SplitDiffRow {
  kind: 'same' | 'changed' | 'add' | 'remove';
  baseLineNo?: number;
  baseText: string;
  tgtLineNo?: number;
  tgtText: string;
}

/**
 * Converts unified line diff into paired side-by-side rows (Baseline on left, Target on right)
 * pairing contiguous removed + added lines as 'changed'.
 */
export function computeSplitDiff(baselineText: string, targetText: string): SplitDiffRow[] {
  const unified = computeLineDiff(baselineText, targetText);
  const rows: SplitDiffRow[] = [];
  let i = 0;
  while (i < unified.length) {
    const cur = unified[i];
    if (cur.kind === 'same') {
      rows.push({
        kind: 'same',
        baseLineNo: cur.baseLineNo,
        baseText: cur.text,
        tgtLineNo: cur.tgtLineNo,
        tgtText: cur.text,
      });
      i++;
      continue;
    }

    const removes: DiffLine[] = [];
    const adds: DiffLine[] = [];
    while (i < unified.length && unified[i].kind === 'remove') {
      removes.push(unified[i]);
      i++;
    }
    while (i < unified.length && unified[i].kind === 'add') {
      adds.push(unified[i]);
      i++;
    }

    const maxLen = Math.max(removes.length, adds.length);
    for (let k = 0; k < maxLen; k++) {
      const rem = removes[k];
      const add = adds[k];
      if (rem && add) {
        rows.push({
          kind: 'changed',
          baseLineNo: rem.baseLineNo,
          baseText: rem.text,
          tgtLineNo: add.tgtLineNo,
          tgtText: add.text,
        });
      } else if (rem) {
        rows.push({
          kind: 'remove',
          baseLineNo: rem.baseLineNo,
          baseText: rem.text,
          tgtText: '',
        });
      } else if (add) {
        rows.push({
          kind: 'add',
          baseText: '',
          tgtLineNo: add.tgtLineNo,
          tgtText: add.text,
        });
      }
    }
  }
  return rows;
}

/**
 * Builds a dependency-ordered Sync SQL script for cherry-picked object rows
 * targeting a chosen non-baseline database (putting CONCURRENTLY indexes outside BEGIN..COMMIT
 * and breaking/review statements at the bottom).
 */
export function buildSelectedSyncSQL(
  report: PgMultiCompareReport,
  targetId: string,
  selectedKeys: Set<string>,
): string {
  const summary = report.summaries.find((s) => s.targetId === targetId);
  if (!summary || selectedKeys.size === 0) return '';

  const pickedRows = report.rows.filter((r) => selectedKeys.has(r.key));
  const phaseBuckets: Record<number, string[]> = {};
  const concurrentIdx: string[] = [];
  const breakingStmts: string[] = [];

  for (const r of pickedRows) {
    const cell = r.cells[targetId];
    const sql = cell?.syncSql?.trim();
    if (!sql) continue;
    if (cell.isBreaking) {
      breakingStmts.push(sql);
      continue;
    }
    if (r.category === 'index' && /CONCURRENTLY/i.test(sql)) {
      concurrentIdx.push(sql);
      continue;
    }
    let phase = 4;
    if (r.category === 'extension') phase = 0;
    else if (r.category === 'schema') phase = 1;
    else if (r.category === 'type') phase = 2;
    else if (r.category === 'sequence') phase = 3;
    else if (r.category === 'table') phase = 4;
    else if (r.category === 'constraint') phase = /FOREIGN KEY/i.test(sql) ? 6 : 5;
    else if (r.category === 'view' || r.category === 'matview') phase = 7;
    else if (r.category === 'function') phase = 8;
    else if (r.category === 'trigger') phase = 9;
    else if (r.category === 'rls') phase = 10;

    if (!phaseBuckets[phase]) phaseBuckets[phase] = [];
    phaseBuckets[phase].push(sql);
  }

  const lines: string[] = [
    `-- ============================================================`,
    `-- PlanIQ Selective Sync SQL (${pickedRows.length} object(s) selected)`,
    `-- Direction : Baseline ${report.baselineLabel} -> Target ${summary.label} (${summary.database})`,
    `-- ============================================================`,
    ``,
  ];

  const txKeys = Object.keys(phaseBuckets)
    .map(Number)
    .sort((a, b) => a - b);

  if (txKeys.length > 0) {
    lines.push(`BEGIN;`, ``);
    for (const k of txKeys) {
      lines.push(...phaseBuckets[k], ``);
    }
    lines.push(`COMMIT;`, ``);
  }

  if (concurrentIdx.length > 0) {
    lines.push(`-- Concurrent Indexes (run outside transaction block)`);
    lines.push(...concurrentIdx, ``);
  }

  if (breakingStmts.length > 0) {
    lines.push(`-- ============================================================`);
    lines.push(`-- BREAKING / REVIEW REQUIRED BEFORE RUNNING`);
    lines.push(`-- ============================================================`);
    lines.push(...breakingStmts, ``);
  }

  if (txKeys.length === 0 && concurrentIdx.length === 0 && breakingStmts.length === 0) {
    lines.push(`-- Selected objects have no pending Sync SQL changes for ${summary.label}.`);
  }

  return lines.join('\n');
}

function escapeCsvCell(val: string): string {
  const s = String(val ?? '');
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function generateCompareCSV(report: PgMultiCompareReport): string {
  const dbCols = report.summaries.map((s) => `${s.label}${s.isBaseline ? ' (Baseline)' : ''}`);
  const header = ['Overall Status', 'Risk Level', 'Category', 'Schema', 'Object', 'Parent Table', 'Difference Summary', ...dbCols];
  const lines = [header.map(escapeCsvCell).join(',')];

  for (const r of report.rows) {
    const cells = report.summaries.map((s) => {
      const c = r.cells[s.targetId];
      return c ? `${c.status}: ${c.summary}` : '';
    });
    lines.push(
      [
        r.overallStatus,
        r.riskLevel || 'safe',
        r.category,
        r.schema,
        r.name,
        r.parentTable || '',
        r.diffSummary,
        ...cells,
      ]
        .map(escapeCsvCell)
        .join(','),
    );
  }
  return lines.join('\r\n');
}

export function generateCompareMarkdown(report: PgMultiCompareReport): string {
  const lines: string[] = [];
  lines.push(`# PlanIQ PostgreSQL Multi-DB Compare Report`);
  lines.push(``);
  lines.push(`- **Generated:** ${report.generatedAt}`);
  lines.push(`- **Baseline:** ${report.baselineLabel}`);
  lines.push(`- **Scope:** \`${report.scopeMode}\`${report.selectedSchemas?.length ? ` (Schemas: ${report.selectedSchemas.join(', ')})` : ''}`);
  lines.push(`- **Overall Parity:** **${report.overallParityPercent.toFixed(1)}%** (${report.matchedObjects}/${report.totalObjects} objects match)`);
  lines.push(``);
  lines.push(`## Target Databases`);
  lines.push(``);
  lines.push(`| Database | Env | Status | Matched | Mismatched | Missing | Extra | Parity |`);
  lines.push(`| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |`);
  for (const s of report.summaries) {
    lines.push(
      `| ${s.label}${s.isBaseline ? ' ⭐ Baseline' : ''} | ${s.environment || '—'} | ${s.connected ? 'Connected' : `Error: ${s.error || 'failed'}`} | ${s.matched} | ${s.mismatched} | ${s.missing} | ${s.extra} | ${s.parityPercent.toFixed(1)}% |`,
    );
  }
  lines.push(``);

  const diffs = report.rows.filter((r) => r.overallStatus !== 'match');
  lines.push(`## Mismatches & Drift (${diffs.length})`);
  lines.push(``);
  if (diffs.length === 0) {
    lines.push(`All compared objects match cleanly across all reachable databases.`);
  } else {
    const dbHeaders = report.summaries.map((s) => s.label).join(' | ');
    const sep = report.summaries.map(() => '---').join(' | ');
    lines.push(`| Status | Risk | Category | Object | What Differs | ${dbHeaders} |`);
    lines.push(`| --- | --- | --- | --- | --- | ${sep} |`);
    for (const r of diffs) {
      const objName = r.parentTable ? `${r.parentTable} → ${r.name}` : r.schema ? `${r.schema}.${r.name}` : r.name;
      const cellCols = report.summaries
        .map((s) => (r.cells[s.targetId]?.summary || '—').replace(/\|/g, '\\|'))
        .join(' | ');
      lines.push(`| ${r.overallStatus.toUpperCase()} | ${(r.riskLevel || 'safe').toUpperCase()} | ${r.category} | \`${objName}\` | ${r.diffSummary.replace(/\|/g, '\\|')} | ${cellCols} |`);
    }
  }
  return lines.join('\n');
}

function escapeHtml(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function generateCompareHTML(report: PgMultiCompareReport): string {
  const badgeColor = (status: string) => {
    switch (status) {
      case 'match':
        return 'background:#dcfce7;color:#166534;border:1px solid #86efac;';
      case 'missing':
        return 'background:#ffe4e6;color:#9f1239;border:1px solid #fda4af;';
      case 'absent':
        return 'background:#f1f5f9;color:#64748b;border:1px solid #cbd5e1;';
      case 'extra':
        return 'background:#f3e8ff;color:#6b21a8;border:1px solid #d8b4fe;';
      case 'error':
        return 'background:#fee2e2;color:#991b1b;border:1px solid #fca5a5;';
      default:
        return 'background:#fef3c7;color:#92400e;border:1px solid #fcd34d;';
    }
  };

  const summaryCards = report.summaries
    .map(
      (s) => `
      <div class="card">
        <div class="card-title">${escapeHtml(s.label)} ${s.isBaseline ? '<span class="pill base">BASELINE</span>' : ''} ${s.environment ? `<span class="pill env">${escapeHtml(s.environment)}</span>` : ''}</div>
        <div class="card-sub">DB: <code>${escapeHtml(s.database)}</code> · ${s.durationMs}ms</div>
        ${
          s.connected
            ? `<div class="metrics">
                 <span style="color:#15803d">✓ ${s.matched} Match</span>
                 <span style="color:#b45309">≠ ${s.mismatched} Drift</span>
                 <span style="color:#be123c">✗ ${s.missing} Missing</span>
                 <span style="color:#7e22ce">+ ${s.extra} Extra</span>
                 <strong>${s.parityPercent.toFixed(1)}%</strong>
               </div>`
            : `<div class="err">Connection Error: ${escapeHtml(s.error || 'Failed')}</div>`
        }
      </div>`,
    )
    .join('');

  const rowsHtml = report.rows
    .map((r) => {
      const objLabel = r.parentTable ? `${r.parentTable} → ${r.name}` : r.schema ? `${r.schema}.${r.name}` : r.name;
      const cells = report.summaries
        .map((s) => {
          const c = r.cells[s.targetId];
          if (!c) return '<td>—</td>';
          return `<td><span class="badge" style="${badgeColor(c.status)}">${escapeHtml(c.summary)}</span></td>`;
        })
        .join('');
      return `<tr>
        <td><span class="badge" style="${badgeColor(r.overallStatus)}">${escapeHtml(r.overallStatus.toUpperCase())}</span></td>
        <td><span class="badge" style="${r.riskLevel === 'breaking' ? badgeColor('missing') : r.riskLevel === 'caution' ? badgeColor('mismatch') : badgeColor('match')}">${escapeHtml((r.riskLevel || 'safe').toUpperCase())}</span></td>
        <td><code>${escapeHtml(r.category)}</code></td>
        <td><code>${escapeHtml(objLabel)}</code></td>
        <td>${escapeHtml(r.diffSummary)}</td>
        ${cells}
      </tr>`;
    })
    .join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>PlanIQ Multi-DB Compare Report</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; margin: 24px; background: #f8fafc; color: #0f172a; }
  h1 { margin: 0 0 6px; font-size: 20px; }
  .meta { color: #475569; font-size: 13px; margin-bottom: 18px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; margin-bottom: 20px; }
  .card { background: #fff; border: 1px solid #cbd5e1; border-radius: 10px; padding: 12px 14px; }
  .card-title { font-weight: 700; font-size: 14px; display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .card-sub { font-size: 12px; color: #64748b; margin-top: 4px; }
  .metrics { display: flex; gap: 10px; flex-wrap: wrap; font-size: 12px; margin-top: 8px; font-weight: 600; }
  .err { color: #b91c1c; font-size: 12px; margin-top: 8px; }
  .pill { font-size: 10px; font-weight: 700; padding: 2px 6px; border-radius: 999px; }
  .pill.base { background: #dbeafe; color: #1d4ed8; }
  .pill.env { background: #f1f5f9; color: #334155; border: 1px solid #cbd5e1; }
  .badge { display: inline-block; font-size: 11px; font-weight: 600; padding: 2px 7px; border-radius: 6px; }
  table { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid #cbd5e1; border-radius: 8px; overflow: hidden; font-size: 12.5px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #e2e8f0; vertical-align: top; }
  th { background: #f1f5f9; font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: #475569; }
  code { font-family: Consolas, 'JetBrains Mono', monospace; font-size: 12px; }
</style>
</head>
<body>
  <h1>PlanIQ — Multi-DB Comparison Report</h1>
  <div class="meta">
    Generated: ${escapeHtml(report.generatedAt)} · Baseline: <strong>${escapeHtml(report.baselineLabel)}</strong> · Scope: <strong>${escapeHtml(report.scopeMode)}</strong> · Overall Parity: <strong>${report.overallParityPercent.toFixed(1)}%</strong> (${report.matchedObjects}/${report.totalObjects} exact matches)
  </div>
  <div class="grid">${summaryCards}</div>
  <table>
    <thead>
      <tr>
        <th>Status</th>
        <th>Risk</th>
        <th>Category</th>
        <th>Object</th>
        <th>What Differs</th>
        ${report.summaries.map((s) => `<th>${escapeHtml(s.label)}</th>`).join('')}
      </tr>
    </thead>
    <tbody>${rowsHtml}</tbody>
  </table>
</body>
</html>`;
}

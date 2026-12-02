import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Code2,
  Columns,
  Copy,
  FileCode2,
  Star,
  X,
} from 'lucide-react';
import {
  PgCompareDbSummary,
  PgCompareObjectRow,
} from '../../../../types/pgCompare';
import { computeLineDiff, computeSplitDiff } from '../utils/compareExport';

interface CompareDiffInspectorProps {
  row: PgCompareObjectRow;
  summaries: PgCompareDbSummary[];
  baselineId: string;
  onClose: () => void;
}

type InspectorTab = 'side-by-side' | 'code-diff' | 'sync-sql';

export const CompareDiffInspector: React.FC<CompareDiffInspectorProps> = ({
  row,
  summaries,
  baselineId,
  onClose,
}) => {
  const nonBaselineTargets = useMemo(
    () => summaries.filter((s) => s.targetId !== baselineId),
    [summaries, baselineId],
  );

  // Pick first differing target by default so diff inspector opens immediately to the drift
  const defaultCompareId = useMemo(() => {
    const firstDiff = nonBaselineTargets.find((s) => {
      const st = row.cells[s.targetId]?.status;
      return st && st !== 'match';
    });
    return firstDiff?.targetId || nonBaselineTargets[0]?.targetId || '';
  }, [nonBaselineTargets, row.cells]);

  const [tab, setTab] = useState<InspectorTab>('side-by-side');
  const [diffMode, setDiffMode] = useState<'split' | 'unified'>('split');
  const [selectedTargetId, setSelectedTargetId] = useState<string>(defaultCompareId);
  const [onlyDiffCols, setOnlyDiffCols] = useState<boolean>(false);
  const [copiedKey, setCopiedKey] = useState<string>('');

  useEffect(() => {
    setSelectedTargetId(defaultCompareId);
  }, [defaultCompareId, row.key]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const copyText = (key: string, text: string) => {
    if (!text) return;
    navigator?.clipboard?.writeText?.(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(''), 1500);
  };

  const baselineSummary = summaries.find((s) => s.targetId === baselineId);
  const activeTargetSummary = summaries.find((s) => s.targetId === selectedTargetId);

  const baselineDef = row.cells[baselineId]?.definition || '';
  const targetDef = row.cells[selectedTargetId]?.definition || '';
  const syncSql = row.cells[selectedTargetId]?.syncSql || '';
  const isTargetBreaking = Boolean(row.cells[selectedTargetId]?.isBreaking);

  const diffLines = useMemo(
    () => computeLineDiff(baselineDef, targetDef),
    [baselineDef, targetDef],
  );
  const splitRows = useMemo(
    () => computeSplitDiff(baselineDef, targetDef),
    [baselineDef, targetDef],
  );

  const addedLines = diffLines.filter((d) => d.kind === 'add').length;
  const removedLines = diffLines.filter((d) => d.kind === 'remove').length;

  const visibleCols = useMemo(() => {
    const all = row.columnDiffs ?? [];
    if (!onlyDiffCols) return all;
    return all.filter((c) => c.status !== 'match');
  }, [row.columnDiffs, onlyDiffCols]);

  const objDisplayName = row.parentTable
    ? `${row.parentTable} → ${row.name}`
    : row.schema && row.schema !== row.name
      ? `${row.schema}.${row.name}`
      : row.name;

  return (
    <aside
      className="pgc-inspector"
      style={tab === 'code-diff' && diffMode === 'split' ? { width: 650, maxWidth: '52vw' } : undefined}
      aria-label="Object Difference Inspector"
    >
      {/* Header */}
      <div className="pgc-inspector-header">
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span className={`pgc-status-pill pgc-status-${row.overallStatus}`}>
              {row.overallStatus.toUpperCase()}
            </span>
            {row.overallStatus !== 'match' && (
              <span className={`pgc-risk-pill pgc-risk-${row.riskLevel || 'safe'}`}>
                {(row.riskLevel || 'safe').toUpperCase()} RISK
              </span>
            )}
            <span className="pgc-cat-pill">{row.category.toUpperCase()}</span>
          </div>
          <div className="pgc-inspector-title rbac-mono" title={objDisplayName}>
            {objDisplayName}
          </div>
          <div className="pgc-inspector-sub">{row.diffSummary}</div>
        </div>
        <button
          type="button"
          className="rbac-btn"
          style={{ padding: '4px 8px' }}
          onClick={onClose}
          title="Close inspector (Esc)"
        >
          <X size={14} />
        </button>
      </div>

      {/* Inspector Tabs */}
      <div className="pgc-inspector-tabs">
        <button
          type="button"
          className={`pgc-inspector-tab ${tab === 'side-by-side' ? 'active' : ''}`}
          onClick={() => setTab('side-by-side')}
        >
          <Columns size={13} />
          <span>Matrix &amp; Attributes</span>
        </button>
        <button
          type="button"
          className={`pgc-inspector-tab ${tab === 'code-diff' ? 'active' : ''}`}
          onClick={() => setTab('code-diff')}
        >
          <Code2 size={13} />
          <span>DDL Diff</span>
        </button>
        <button
          type="button"
          className={`pgc-inspector-tab ${tab === 'sync-sql' ? 'active' : ''}`}
          onClick={() => setTab('sync-sql')}
        >
          <FileCode2 size={13} />
          <span>Sync SQL</span>
        </button>
      </div>

      {/* Tab Body */}
      <div className="pgc-inspector-body">
        {tab === 'side-by-side' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            {/* Per-DB Quick Cards */}
            <div className="pgc-cell-cards">
              {summaries.map((s) => {
                const c = row.cells[s.targetId];
                const st = c?.status || 'error';
                return (
                  <div key={s.targetId} className={`pgc-cell-card ${s.isBaseline ? 'baseline' : ''}`}>
                    <div className="pgc-cell-card-head">
                      <span className="rbac-mono" style={{ fontWeight: 700, fontSize: 12 }}>
                        {s.label}
                      </span>
                      {s.isBaseline && (
                        <span className="pgc-baseline-badge">
                          <Star size={10} /> Baseline
                        </span>
                      )}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 4, flexWrap: 'wrap' }}>
                      <span className={`pgc-status-pill pgc-status-${st}`}>
                        {c?.summary || st}
                      </span>
                    </div>
                    {c?.dataHash && (
                      <div className="pgc-meta-line rbac-mono" title={`Order-independent row hash: ${c.dataHash}`}>
                        Hash: {c.dataHash.slice(0, 12)}…
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Table Columns Matrix */}
            {row.columnDiffs && row.columnDiffs.length > 0 && (
              <div className="pgc-section-box">
                <div className="pgc-section-head">
                  <span>
                    Columns ({visibleCols.length} / {row.columnDiffs.length})
                  </span>
                  <label className="pgc-inline-check">
                    <input
                      type="checkbox"
                      checked={onlyDiffCols}
                      onChange={(e) => setOnlyDiffCols(e.target.checked)}
                    />
                    <span>Differing only</span>
                  </label>
                </div>
                <div className="pgc-mini-table-wrap">
                  <table className="pgc-mini-table">
                    <thead>
                      <tr>
                        <th>Column</th>
                        {summaries.map((s) => (
                          <th key={s.targetId}>
                            {s.label}
                            {s.isBaseline ? ' ★' : ''}
                          </th>
                        ))}
                        <th>Diff</th>
                      </tr>
                    </thead>
                    <tbody>
                      {visibleCols.map((col) => {
                        const baseDefStr = col.definitions[baselineId] || '';
                        return (
                          <tr key={col.columnName} className={col.status !== 'match' ? `pgc-col-row-${col.status}` : ''}>
                            <td className="rbac-mono" style={{ fontWeight: 600 }}>
                              {col.columnName}
                            </td>
                            {summaries.map((s) => {
                              const val = col.definitions[s.targetId];
                              const differsFromBase =
                                !s.isBaseline &&
                                val !== undefined &&
                                val !== baseDefStr;
                              return (
                                <td
                                  key={s.targetId}
                                  className={`rbac-mono ${
                                    val === ''
                                      ? 'pgc-val-missing'
                                      : differsFromBase
                                        ? 'pgc-val-diff'
                                        : ''
                                  }`}
                                >
                                  {val === undefined ? '—' : val === '' ? 'MISSING' : val}
                                </td>
                              );
                            })}
                            <td>
                              {col.status === 'match' ? (
                                <span style={{ color: 'var(--accent-emerald)', fontWeight: 600 }}>✓</span>
                              ) : (
                                <span className={`pgc-status-pill pgc-status-${col.status}`}>
                                  {col.diffReasons?.join(', ') || col.status}
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                      {visibleCols.length === 0 && (
                        <tr>
                          <td colSpan={summaries.length + 2} style={{ textAlign: 'center', padding: 14, color: 'var(--text-muted)' }}>
                            All columns match cleanly across reachable databases.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* Attribute Diff Grid */}
            {row.attributeDiffs && row.attributeDiffs.length > 0 && (
              <div className="pgc-section-box">
                <div className="pgc-section-head">
                  <span>Object Properties</span>
                </div>
                <div className="pgc-mini-table-wrap">
                  <table className="pgc-mini-table">
                    <thead>
                      <tr>
                        <th>Property</th>
                        {summaries.map((s) => (
                          <th key={s.targetId}>
                            {s.label}
                            {s.isBaseline ? ' ★' : ''}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {row.attributeDiffs.map((attr) => (
                        <tr key={attr.field} className={!attr.allMatch ? 'pgc-col-row-mismatch' : ''}>
                          <td style={{ fontWeight: 600 }}>{attr.field}</td>
                          {summaries.map((s) => (
                            <td
                              key={s.targetId}
                              className="rbac-mono"
                              style={{
                                whiteSpace: 'pre-wrap',
                                wordBreak: 'break-word',
                                maxWidth: 220,
                              }}
                            >
                              {attr.values[s.targetId] ?? '—'}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}

        {tab === 'code-diff' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="pgc-diff-toolbar">
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>Compare Baseline</span>
                <strong className="rbac-mono" style={{ fontSize: 12 }}>
                  {baselineSummary?.label || 'Baseline'}
                </strong>
                <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>vs</span>
                <select
                  className="rbac-select"
                  value={selectedTargetId}
                  onChange={(e) => setSelectedTargetId(e.target.value)}
                >
                  {nonBaselineTargets.map((t) => (
                    <option key={t.targetId} value={t.targetId}>
                      {t.label} ({t.database})
                    </option>
                  ))}
                </select>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <div className="pgc-seg-group">
                  <button
                    type="button"
                    className={`pgc-seg-btn ${diffMode === 'split' ? 'active' : ''}`}
                    style={{ padding: '2px 8px', fontSize: 11 }}
                    onClick={() => setDiffMode('split')}
                  >
                    Side-by-Side
                  </button>
                  <button
                    type="button"
                    className={`pgc-seg-btn ${diffMode === 'unified' ? 'active' : ''}`}
                    style={{ padding: '2px 8px', fontSize: 11 }}
                    onClick={() => setDiffMode('unified')}
                  >
                    Unified
                  </button>
                </div>
                <span className="pgc-diff-stat add">+{addedLines}</span>
                <span className="pgc-diff-stat remove">-{removedLines}</span>
                <button
                  type="button"
                  className="rbac-btn"
                  style={{ padding: '3px 8px', fontSize: 11 }}
                  onClick={() => copyText('base', baselineDef)}
                  disabled={!baselineDef}
                >
                  {copiedKey === 'base' ? <Check size={11} /> : <Copy size={11} />}
                  <span>Copy Base</span>
                </button>
              </div>
            </div>

            {!baselineDef && !targetDef ? (
              <div className="pgc-empty-inline">
                No DDL definition recorded for either database.
              </div>
            ) : diffMode === 'split' ? (
              <div className="pgc-split-diff-box">
                <div className="pgc-split-diff-head">
                  <div>★ Baseline: {baselineSummary?.label || 'Baseline'}</div>
                  <div>Target: {activeTargetSummary?.label || 'Target'}</div>
                </div>
                <div className="pgc-split-diff-scroll">
                  {splitRows.map((sr, idx) => (
                    <div key={idx} className={`pgc-split-row pgc-split-${sr.kind}`}>
                      <div className="pgc-split-cell left">
                        <span className="pgc-diff-ln">{sr.baseLineNo ?? ''}</span>
                        <span className="pgc-diff-txt">{sr.baseText}</span>
                      </div>
                      <div className="pgc-split-cell right">
                        <span className="pgc-diff-ln">{sr.tgtLineNo ?? ''}</span>
                        <span className="pgc-diff-txt">{sr.tgtText}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="pgc-code-diff-box">
                {diffLines.map((ln, idx) => (
                  <div key={idx} className={`pgc-diff-line ${ln.kind}`}>
                    <span className="pgc-diff-ln">{ln.baseLineNo ?? ''}</span>
                    <span className="pgc-diff-ln">{ln.tgtLineNo ?? ''}</span>
                    <span className="pgc-diff-sigil">
                      {ln.kind === 'add' ? '+' : ln.kind === 'remove' ? '-' : ' '}
                    </span>
                    <span className="pgc-diff-txt">{ln.text}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {tab === 'sync-sql' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="pgc-diff-toolbar">
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>Target DB:</span>
                <select
                  className="rbac-select"
                  value={selectedTargetId}
                  onChange={(e) => setSelectedTargetId(e.target.value)}
                >
                  {nonBaselineTargets.map((t) => (
                    <option key={t.targetId} value={t.targetId}>
                      {t.label} ({t.database})
                    </option>
                  ))}
                </select>
              </div>
              <button
                type="button"
                className="rbac-btn rbac-btn-primary"
                style={{ padding: '4px 10px', fontSize: 11.5 }}
                disabled={!syncSql}
                onClick={() => copyText('sync', syncSql)}
              >
                {copiedKey === 'sync' ? <Check size={12} /> : <Copy size={12} />}
                <span>{copiedKey === 'sync' ? 'Copied' : 'Copy Sync SQL'}</span>
              </button>
            </div>

            {isTargetBreaking && (
              <div className="pgc-warn-banner">
                <AlertTriangle size={14} style={{ flexShrink: 0 }} />
                <span>
                  Review carefully before running on{' '}
                  <strong>{activeTargetSummary?.label || 'target'}</strong>: contains column type change,
                  NOT NULL enforcement, index rebuild, or DROP statement.
                </span>
              </div>
            )}

            <pre className="pgb-cli-preview" style={{ maxHeight: 420 }}>
              {syncSql || `-- No sync changes required for ${activeTargetSummary?.label || 'target DB'}.`}
            </pre>
          </div>
        )}
      </div>
    </aside>
  );
};

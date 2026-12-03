import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  Database,
  RefreshCw,
  Table2,
  X,
} from 'lucide-react';
import { PgCompareTargetInput } from '../../../../types/pgCompare';

export interface PgRowDiffModified {
  key: string;
  baseValues: Record<string, string>;
  targetValues: Record<string, string>;
  changedColumns: string[];
}

export interface PgTableRowDiffResult {
  schema: string;
  table: string;
  baselineLabel: string;
  targetLabel: string;
  pkColumns: string[];
  columns: string[];
  baseRowCount: number;
  targetRowCount: number;
  sampledLimit: number;
  truncated: boolean;
  missingInTarget: Record<string, string>[];
  extraInTarget: Record<string, string>[];
  modifiedRows: PgRowDiffModified[];
  syncSql: string;
  error?: string;
}

interface RowDataDiffModalProps {
  schema: string;
  table: string;
  baselineTarget: PgCompareTargetInput;
  candidateTargets: PgCompareTargetInput[];
  initialTargetId?: string;
  onClose: () => void;
}

export const RowDataDiffModal: React.FC<RowDataDiffModalProps> = ({
  schema,
  table,
  baselineTarget,
  candidateTargets,
  initialTargetId,
  onClose,
}) => {
  const [selectedTargetId, setSelectedTargetId] = useState<string>(
    initialTargetId && candidateTargets.some((t) => t.id === initialTargetId)
      ? initialTargetId
      : candidateTargets[0]?.id || '',
  );
  const [loading, setLoading] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [result, setResult] = useState<PgTableRowDiffResult | null>(null);
  const [activeTab, setActiveTab] = useState<'modified' | 'missing' | 'extra' | 'sql'>('modified');
  const [copied, setCopied] = useState(false);

  const selectedTarget = candidateTargets.find((t) => t.id === selectedTargetId);

  const runDiff = async () => {
    if (!selectedTarget) return;
    const fn = (window as any)?.go?.main?.App?.ComparePgTableRows;
    if (!fn) {
      setErrMsg('ComparePgTableRows backend bridge unavailable.');
      return;
    }
    setLoading(true);
    setErrMsg(null);
    setResult(null);
    try {
      const res: PgTableRowDiffResult = await fn({
        baselineTarget,
        target: selectedTarget,
        schema,
        table,
        limit: 200,
      });
      setResult(res);
      if (res.modifiedRows.length > 0) setActiveTab('modified');
      else if (res.missingInTarget.length > 0) setActiveTab('missing');
      else if (res.extraInTarget.length > 0) setActiveTab('extra');
      else setActiveTab('sql');
    } catch (e: any) {
      setErrMsg(e?.message ?? String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    runDiff();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedTargetId, schema, table]);

  const handleCopySql = () => {
    if (!result?.syncSql || !navigator?.clipboard?.writeText) return;
    navigator.clipboard.writeText(result.syncSql);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const renderRowTable = (rows: Record<string, string>[], cols: string[], emptyLabel: string) => {
    if (rows.length === 0) {
      return <div style={{ padding: 16, color: 'var(--text-muted)', fontSize: 12 }}>{emptyLabel}</div>;
    }
    return (
      <div style={{ overflow: 'auto', maxHeight: 340 }}>
        <table className="pgc-matrix-table" style={{ fontSize: 11.5 }}>
          <thead>
            <tr>
              {cols.map((c) => (
                <th key={c} className="rbac-mono">
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, idx) => (
              <tr key={idx}>
                {cols.map((c) => (
                  <td
                    key={c}
                    className="rbac-mono"
                    style={{
                      maxWidth: 220,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      color: r[c] === 'NULL' ? 'var(--text-dim)' : 'var(--text-main)',
                    }}
                    title={r[c]}
                  >
                    {r[c]}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  };

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(2, 6, 23, 0.78)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 130,
        padding: 18,
      }}
      onClick={onClose}
    >
      <div
        style={{
          width: '100%',
          maxWidth: 960,
          maxHeight: '86vh',
          background: 'var(--bg-surface, #0f172a)',
          border: '1px solid var(--border-subtle, #334155)',
          borderRadius: 12,
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          boxShadow: '0 24px 60px rgba(0, 0, 0, 0.65)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            padding: '12px 16px',
            borderBottom: '1px solid var(--border-subtle)',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Table2 size={16} style={{ color: 'var(--accent-cyan)' }} />
            <span style={{ fontWeight: 700, fontSize: 13.5 }}>Row-Level Data Diff:</span>
            <span className="rbac-mono" style={{ color: 'var(--accent-cyan)', fontWeight: 700 }}>
              {schema}.{table}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
              Baseline: <strong className="rbac-mono">{baselineTarget.label}</strong> vs
            </span>
            <select
              className="rbac-select"
              style={{ fontSize: 11.5 }}
              value={selectedTargetId}
              onChange={(e) => setSelectedTargetId(e.target.value)}
            >
              {candidateTargets.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label} ({t.database})
                </option>
              ))}
            </select>
            <button type="button" className="rbac-btn" onClick={runDiff} disabled={loading}>
              <RefreshCw size={12} className={loading ? 'pgb-spin' : ''} />
              <span>Re-diff</span>
            </button>
            <button type="button" className="rbac-btn" style={{ padding: '4px 7px' }} onClick={onClose}>
              <X size={14} />
            </button>
          </div>
        </div>

        {/* Body */}
        <div style={{ padding: 14, overflowY: 'auto', flex: 1, display: 'flex', flexDirection: 'column', gap: 12 }}>
          {loading && (
            <div style={{ padding: 24, textAlign: 'center', color: 'var(--text-muted)', fontSize: 12.5 }}>
              Fetching &amp; comparing primary-key rows between {baselineTarget.label} and {selectedTarget?.label}…
            </div>
          )}

          {errMsg && (
            <div
              style={{
                padding: '10px 12px',
                borderRadius: 8,
                background: 'rgba(244, 63, 94, 0.12)',
                border: '1px solid rgba(244, 63, 94, 0.45)',
                color: '#fda4af',
                fontSize: 12,
                display: 'flex',
                alignItems: 'center',
                gap: 8,
              }}
            >
              <AlertTriangle size={14} />
              <span>{errMsg}</span>
            </div>
          )}

          {result?.error && (
            <div
              style={{
                padding: '10px 12px',
                borderRadius: 8,
                background: 'rgba(245, 158, 11, 0.12)',
                border: '1px solid rgba(245, 158, 11, 0.45)',
                color: '#fcd34d',
                fontSize: 12,
              }}
            >
              {result.error}
            </div>
          )}

          {result && !result.error && (
            <>
              {/* Summary Bar */}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                <span className="rbac-stat-pill rbac-mono">
                  <Database size={11} /> {result.baselineLabel}: {result.baseRowCount.toLocaleString()} rows
                </span>
                <span className="rbac-stat-pill rbac-mono">
                  <Database size={11} /> {result.targetLabel}: {result.targetRowCount.toLocaleString()} rows
                </span>
                <span className="rbac-stat-pill rbac-mono">
                  PK: {result.pkColumns.join(', ')}
                </span>
                {result.truncated && (
                  <span
                    className="rbac-stat-pill"
                    style={{ color: '#fbbf24', borderColor: 'rgba(245, 158, 11, 0.45)' }}
                  >
                    Sampled first {result.sampledLimit.toLocaleString()} rows by PK
                  </span>
                )}
              </div>

              {/* Sub-tabs */}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {(
                    [
                      { id: 'modified', label: `Modified (${result.modifiedRows.length})` },
                      { id: 'missing', label: `Missing in Target (${result.missingInTarget.length})` },
                      { id: 'extra', label: `Extra in Target (${result.extraInTarget.length})` },
                      { id: 'sql', label: 'Data Sync SQL' },
                    ] as const
                  ).map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      className={`pgc-filter-pill ${activeTab === t.id ? 'active' : ''}`}
                      onClick={() => setActiveTab(t.id)}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
                <button type="button" className="rbac-btn rbac-btn-primary" onClick={handleCopySql}>
                  {copied ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copied ? 'Copied Sync SQL!' : 'Copy Data Sync SQL'}</span>
                </button>
              </div>

              {/* Tab Content */}
              {activeTab === 'modified' && (
                result.modifiedRows.length === 0 ? (
                  <div style={{ padding: 16, color: 'var(--text-muted)', fontSize: 12 }}>
                    No modified rows found for matching primary keys.
                  </div>
                ) : (
                  <div style={{ overflow: 'auto', maxHeight: 340 }}>
                    <table className="pgc-matrix-table" style={{ fontSize: 11.5 }}>
                      <thead>
                        <tr>
                          <th className="rbac-mono">PK ({result.pkColumns.join(', ')})</th>
                          <th>Changed Columns</th>
                          <th>Baseline vs Target Values</th>
                        </tr>
                      </thead>
                      <tbody>
                        {result.modifiedRows.map((mr) => (
                          <tr key={mr.key}>
                            <td className="rbac-mono" style={{ fontWeight: 700, color: 'var(--accent-cyan)' }}>
                              {mr.key}
                            </td>
                            <td className="rbac-mono" style={{ color: '#fbbf24' }}>
                              {mr.changedColumns.join(', ')}
                            </td>
                            <td className="rbac-mono" style={{ fontSize: 11 }}>
                              {mr.changedColumns.map((col) => (
                                <div key={col} style={{ marginBottom: 2 }}>
                                  <span style={{ color: 'var(--text-muted)' }}>{col}:</span>{' '}
                                  <span style={{ color: '#34d399' }}>{mr.baseValues[col]}</span>{' '}
                                  <span style={{ color: 'var(--text-dim)' }}>→</span>{' '}
                                  <span style={{ color: '#fb7185' }}>{mr.targetValues[col]}</span>
                                </div>
                              ))}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )
              )}

              {activeTab === 'missing' &&
                renderRowTable(
                  result.missingInTarget,
                  result.columns,
                  `No rows missing in ${result.targetLabel} (within sampled range).`,
                )}

              {activeTab === 'extra' &&
                renderRowTable(
                  result.extraInTarget,
                  result.columns,
                  `No extra rows in ${result.targetLabel} (within sampled range).`,
                )}

              {activeTab === 'sql' && (
                <pre
                  className="rbac-code-pre"
                  style={{
                    margin: 0,
                    padding: 12,
                    borderRadius: 8,
                    background: '#020617',
                    border: '1px solid var(--border-subtle)',
                    maxHeight: 340,
                    overflow: 'auto',
                    color: '#34d399',
                    fontSize: 11.5,
                  }}
                >
                  {result.syncSql}
                </pre>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};

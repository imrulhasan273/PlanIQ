import React, { useEffect, useMemo, useState } from 'react';
import {
  GitCompare,
  ArrowRight,
  ArrowLeftRight,
  Copy,
  Check,
  Download,
  AlertTriangle,
  Loader2,
  Database,
  Table2,
  KeyRound,
  ShieldCheck,
  RefreshCw,
} from 'lucide-react';
import { DBConnectionProfile } from '../types/livedb';
import {
  ComparePostgresSchemas,
  GetSavedDBConnections,
} from '../../wailsjs/go/main/App';
import { livedb } from '../../wailsjs/go/models';

type CategoryFilter = 'all' | 'table' | 'column' | 'index' | 'constraint';

const ENV_ORDER: Record<string, number> = {
  dev: 1,
  qa: 2,
  stg: 3,
  staging: 3,
  prod: 4,
};

export const SchemaDiffTab: React.FC = () => {
  const [profiles, setProfiles] = useState<DBConnectionProfile[]>([]);
  const [sourceId, setSourceId] = useState('');
  const [targetId, setTargetId] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<livedb.SchemaDiffReport | null>(null);
  const [catFilter, setCatFilter] = useState<CategoryFilter>('all');
  const [search, setSearch] = useState('');
  const [copied, setCopied] = useState(false);

  const loadProfiles = async () => {
    try {
      const list = await GetSavedDBConnections();
      const pgList = (Array.isArray(list) ? list : []).filter(
        (p) => p.engine === 'postgresql' || p.port === 5432 || p.database?.toLowerCase() === 'postgres',
      );
      pgList.sort(
        (a, b) =>
          (ENV_ORDER[(a.environment || '').toLowerCase()] || 99) -
          (ENV_ORDER[(b.environment || '').toLowerCase()] || 99),
      );
      setProfiles(pgList);
      if (pgList.length >= 2 && !sourceId && !targetId) {
        setSourceId(pgList[0].id);
        setTargetId(pgList[1].id);
      } else if (pgList.length === 1 && !sourceId) {
        setSourceId(pgList[0].id);
      }
    } catch (err: any) {
      setError(err?.message || String(err));
    }
  };

  useEffect(() => {
    loadProfiles();
  }, []);

  const handleCompare = async () => {
    if (!sourceId || !targetId) {
      setError('Select both a Source and a Target PostgreSQL profile.');
      return;
    }
    if (sourceId === targetId) {
      setError('Source and Target must be different connection profiles.');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await ComparePostgresSchemas(sourceId, targetId);
      setReport(res);
    } catch (err: any) {
      setError(err?.message || String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleSwap = () => {
    setSourceId(targetId);
    setTargetId(sourceId);
  };

  const filteredItems = useMemo(() => {
    const items = report?.items || [];
    return items.filter((it) => {
      if (catFilter !== 'all' && it.category !== catFilter) return false;
      if (search.trim()) {
        const q = search.toLowerCase();
        return (
          it.table.toLowerCase().includes(q) ||
          it.objectName.toLowerCase().includes(q) ||
          it.schema.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [report, catFilter, search]);

  const handleCopySQL = () => {
    if (!report?.combinedSafeSql) return;
    navigator.clipboard.writeText(report.combinedSafeSql).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  };

  const handleDownloadSQL = () => {
    if (!report?.combinedSafeSql) return;
    const blob = new Blob([report.combinedSafeSql], { type: 'text/sql;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `planiq_migration_${Date.now()}.sql`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const renderProfileOption = (p: DBConnectionProfile) => {
    const env = p.environment ? `[${(p.environment === 'staging' ? 'STG' : p.environment).toUpperCase()}] ` : '';
    const ssh = p.sshTunnel?.enabled ? ' (SSH)' : '';
    return `${env}${p.name} — ${p.server}:${p.port || 5432}/${p.database}${ssh}`;
  };

  return (
    <div style={{ padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: '14px', height: '100%', overflowY: 'auto' }}>
      {/* Header */}
      <div className="conn-section-card" style={{ padding: '14px 16px' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px', marginBottom: '12px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <div className="ssh-tunnel-icon" style={{ background: 'rgba(56, 189, 248, 0.14)', color: '#38bdf8', borderColor: 'rgba(56, 189, 248, 0.35)' }}>
              <GitCompare size={16} />
            </div>
            <div>
              <div style={{ fontSize: '14px', fontWeight: 700, color: 'var(--text-main)' }}>
                PostgreSQL Schema Diff (DEV → STG → PROD)
              </div>
              <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                Compare tables, columns, indexes, and constraints between two saved profiles (supports SSH tunnels) and preview non-destructive migration DDL.
              </div>
            </div>
          </div>

          <button type="button" className="btn btn-secondary btn-sm" onClick={loadProfiles} title="Refresh saved profiles">
            <RefreshCw size={12} />
            <span>Refresh Profiles</span>
          </button>
        </div>

        {/* Source -> Target Picker */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr auto 1fr auto', gap: '10px', alignItems: 'end' }}>
          <div className="conn-input-group">
            <label>Source Environment (Desired Schema)</label>
            <select className="conn-select" value={sourceId} onChange={(e) => setSourceId(e.target.value)}>
              <option value="">Select Source Profile...</option>
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {renderProfileOption(p)}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={handleSwap}
            title="Swap Source and Target"
            style={{ height: '33px' }}
          >
            <ArrowLeftRight size={13} />
          </button>

          <div className="conn-input-group">
            <label>Target Environment (To Migrate)</label>
            <select className="conn-select" value={targetId} onChange={(e) => setTargetId(e.target.value)}>
              <option value="">Select Target Profile...</option>
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {renderProfileOption(p)}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={loading || !sourceId || !targetId}
            onClick={handleCompare}
            style={{ height: '33px', padding: '0 14px', gap: '6px' }}
          >
            {loading ? <Loader2 size={13} className="spin" /> : <GitCompare size={13} />}
            <span>{loading ? 'Comparing...' : 'Compare Schemas'}</span>
          </button>
        </div>

        {error && (
          <div className="ssh-test-feedback err" style={{ marginTop: '10px' }}>
            <AlertTriangle size={14} style={{ flexShrink: 0 }} />
            <span>{error}</span>
          </div>
        )}
      </div>

      {/* Results */}
      {report && (
        <>
          {/* Summary KPI Row */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '10px' }}>
            <div className="conn-section-card" style={{ padding: '10px 14px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '11.5px', fontWeight: 700, color: 'var(--text-muted)' }}>
                <Table2 size={14} color="#38bdf8" />
                <span>Tables &amp; Columns</span>
              </div>
              <div style={{ display: 'flex', gap: '10px', marginTop: '6px', fontSize: '12px', fontWeight: 700 }}>
                <span style={{ color: '#10b981' }}>+{report.summary.tablesAdded} new</span>
                <span style={{ color: '#f59e0b' }}>~{report.summary.tablesModified} modified</span>
                <span style={{ color: '#f43f5e' }}>-{report.summary.tablesRemoved} missing in src</span>
              </div>
            </div>

            <div className="conn-section-card" style={{ padding: '10px 14px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '11.5px', fontWeight: 700, color: 'var(--text-muted)' }}>
                <Database size={14} color="#818cf8" />
                <span>Indexes</span>
              </div>
              <div style={{ display: 'flex', gap: '10px', marginTop: '6px', fontSize: '12px', fontWeight: 700 }}>
                <span style={{ color: '#10b981' }}>+{report.summary.indexesAdded} new</span>
                <span style={{ color: '#f59e0b' }}>~{report.summary.indexesChanged} changed</span>
                <span style={{ color: '#f43f5e' }}>-{report.summary.indexesRemoved} extra in tgt</span>
              </div>
            </div>

            <div className="conn-section-card" style={{ padding: '10px 14px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '11.5px', fontWeight: 700, color: 'var(--text-muted)' }}>
                <KeyRound size={14} color="#34d399" />
                <span>Constraints (PK/FK/UQ/CHK)</span>
              </div>
              <div style={{ display: 'flex', gap: '10px', marginTop: '6px', fontSize: '12px', fontWeight: 700 }}>
                <span style={{ color: '#10b981' }}>+{report.summary.constraintsAdded} new</span>
                <span style={{ color: '#f59e0b' }}>~{report.summary.constraintsChanged} changed</span>
                <span style={{ color: '#f43f5e' }}>-{report.summary.constraintsRemoved} extra in tgt</span>
              </div>
            </div>
          </div>

          {/* Split Diff List + Safe Migration DDL */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '14px', minHeight: '380px' }}>
            {/* Left: Diff Items */}
            <div className="conn-section-card" style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12.5px', fontWeight: 700 }}>
                  <span>{report.sourceLabel}</span>
                  <ArrowRight size={13} color="#38bdf8" />
                  <span>{report.targetLabel}</span>
                </div>
                <input
                  type="text"
                  className="conn-input"
                  style={{ maxWidth: '180px', padding: '4px 8px', fontSize: '11.5px' }}
                  placeholder="Filter table/object..."
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>

              <div style={{ display: 'flex', gap: '5px', flexWrap: 'wrap' }}>
                {(['all', 'table', 'column', 'index', 'constraint'] as const).map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setCatFilter(cat)}
                    className={`conn-chip ${catFilter === cat ? 'active' : ''}`}
                    style={
                      catFilter === cat
                        ? { background: 'rgba(56, 189, 248, 0.18)', borderColor: 'rgba(56, 189, 248, 0.45)', color: 'var(--accent-cyan)' }
                        : undefined
                    }
                  >
                    {cat.toUpperCase()}
                  </button>
                ))}
              </div>

              <div style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '7px', maxHeight: '420px' }}>
                {filteredItems.length === 0 ? (
                  <div style={{ padding: '24px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '12px' }}>
                    {report.items.length === 0
                      ? 'Schemas match! No differences found.'
                      : 'No differences match the current filter.'}
                  </div>
                ) : (
                  filteredItems.map((it, idx) => {
                    const color =
                      it.action === 'add' ? '#10b981' : it.action === 'modify' ? '#f59e0b' : '#f43f5e';
                    return (
                      <div
                        key={`${it.category}_${it.table}_${it.objectName}_${idx}`}
                        style={{
                          padding: '8px 10px',
                          borderRadius: '7px',
                          background: 'var(--bg-card)',
                          border: '1px solid var(--border-subtle)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '4px',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                          <span
                            style={{
                              fontSize: '9.5px',
                              fontWeight: 700,
                              padding: '1px 6px',
                              borderRadius: '4px',
                              background: `${color}22`,
                              color,
                              border: `1px solid ${color}55`,
                              textTransform: 'uppercase',
                            }}
                          >
                            {it.action} {it.category}
                          </span>
                          <span style={{ fontSize: '12px', fontWeight: 700, color: 'var(--text-main)' }}>
                            {it.schema}.{it.table}
                            {it.category !== 'table' ? `.${it.objectName}` : ''}
                          </span>
                          {it.isBreaking && (
                            <span style={{ fontSize: '9.5px', color: '#f43f5e', fontWeight: 700, marginLeft: 'auto' }}>
                              REVIEW
                            </span>
                          )}
                        </div>
                        {it.sourceDef && (
                          <div style={{ fontSize: '10.5px', color: 'var(--text-muted)', fontFamily: 'monospace', wordBreak: 'break-all' }}>
                            + src: {it.sourceDef}
                          </div>
                        )}
                        {it.targetDef && (
                          <div style={{ fontSize: '10.5px', color: 'var(--text-muted)', fontFamily: 'monospace', wordBreak: 'break-all' }}>
                            - tgt: {it.targetDef}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>

            {/* Right: Safe Migration DDL Preview */}
            <div className="conn-section-card" style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12.5px', fontWeight: 700 }}>
                  <ShieldCheck size={14} color="#10b981" />
                  <span>Safe Migration DDL Preview</span>
                </div>
                <div style={{ display: 'flex', gap: '6px' }}>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={handleCopySQL}>
                    {copied ? <Check size={12} color="#10b981" /> : <Copy size={12} />}
                    <span>{copied ? 'Copied' : 'Copy SQL'}</span>
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={handleDownloadSQL}>
                    <Download size={12} />
                    <span>.sql</span>
                  </button>
                </div>
              </div>

              <pre
                style={{
                  flex: 1,
                  margin: 0,
                  padding: '10px 12px',
                  borderRadius: '7px',
                  background: '#0b1120',
                  color: '#e2e8f0',
                  border: '1px solid rgba(148, 163, 184, 0.2)',
                  fontSize: '11.5px',
                  lineHeight: 1.45,
                  fontFamily: "'JetBrains Mono', 'SF Mono', Menlo, monospace",
                  overflow: 'auto',
                  maxHeight: '420px',
                  whiteSpace: 'pre-wrap',
                }}
              >
                {report.combinedSafeSql}
              </pre>
            </div>
          </div>
        </>
      )}
    </div>
  );
};

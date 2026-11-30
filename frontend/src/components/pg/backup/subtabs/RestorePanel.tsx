import React, { useMemo, useState } from 'react';
import { FolderOpen, FileSearch, AlertCircle, Zap, ShieldCheck, GitCompare } from 'lucide-react';
import {
  BackupCatalog,
  MultiDbManifest,
  RestoreRequest,
  TestRestoreResult,
  TocDiffResult,
  TocEntry,
  ToolchainInfo,
} from '../../../../types/pgbackup';
import {
  ComparePgBackupTOCs,
  InspectPgBackupTOC,
  InspectPgMultiDbManifest,
  PickPgRestoreSource,
  RunPgTestRestoreSandbox,
  VerifyPgBackupFiles,
} from '../../../../../wailsjs/go/main/App';
import {
  DynamicTableFilter,
  DynamicColumnFilter,
  DynamicFilterColumn,
  applyDynamicFilters,
  createDefaultDynamicFilter,
  useTablePagination,
} from '../../rbac/components/DynamicTableFilter';
import { VerifyGuideModal, VerifyHelpButton } from '../components/VerifyGuideModal';
import { PathLocationToggle, RemotePathBrowserModal } from '../components/RemotePathBrowserModal';

interface RestorePanelProps {
  req: RestoreRequest;
  onChange: (next: RestoreRequest) => void;
  catalog: BackupCatalog | null;
  toolchain: ToolchainInfo | null;
  sshTunneled?: boolean;
  environment?: string;
}

export const RestorePanel: React.FC<RestorePanelProps> = ({ req, onChange, catalog, toolchain, sshTunneled = false, environment }) => {
  const [tocEntries, setTocEntries] = useState<TocEntry[]>([]);
  const [manifest, setManifest] = useState<MultiDbManifest | null>(null);
  const [inspectLoading, setInspectLoading] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [tocFilters, setTocFilters] = useState<DynamicColumnFilter[]>(() => [
    createDefaultDynamicFilter('__any__'),
  ]);
  const [testResult, setTestResult] = useState<TestRestoreResult | null>(null);
  const [testLoading, setTestLoading] = useState(false);
  const [verifyOnlyResult, setVerifyOnlyResult] = useState<{
    passed: boolean;
    backupType: string;
    method: string;
    sha256State: string;
    durationMs: number;
    message: string;
  } | null>(null);
  const [verifyOnlyLoading, setVerifyOnlyLoading] = useState(false);
  const [showVerifyGuide, setShowVerifyGuide] = useState(false);
  const [remoteBrowserMode, setRemoteBrowserMode] = useState<'open_file' | 'open_dir' | null>(null);
  const [diffLocation, setDiffLocation] = useState<'local' | 'remote_vps'>('local');
  const [diffBrowserField, setDiffBrowserField] = useState<'A' | 'B' | null>(null);

  const handleVerifyOnly = async () => {
    if (!req.sourcePath.trim()) return;
    setVerifyOnlyLoading(true);
    setVerifyOnlyResult(null);
    setInspectError(null);
    try {
      const res = await VerifyPgBackupFiles([req.sourcePath]);
      if (Array.isArray(res) && res.length > 0) {
        setVerifyOnlyResult(res[0]);
      }
    } catch (e: any) {
      setInspectError(e?.message || String(e));
    } finally {
      setVerifyOnlyLoading(false);
    }
  };

  const [diffPathA, setDiffPathA] = useState('');
  const [diffPathB, setDiffPathB] = useState('');
  const [diffResult, setDiffResult] = useState<TocDiffResult | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);

  const handleTestRestore = async () => {
    if (!req.sourcePath.trim()) return;
    setTestLoading(true);
    setTestResult(null);
    setInspectError(null);
    try {
      const res = await RunPgTestRestoreSandbox(req.sourcePath);
      setTestResult(res);
    } catch (e: any) {
      setInspectError(e?.message || String(e));
    } finally {
      setTestLoading(false);
    }
  };

  const handleCompareTOCs = async () => {
    if (!diffPathA.trim() || !diffPathB.trim()) return;
    setDiffLoading(true);
    setDiffResult(null);
    setInspectError(null);
    try {
      const res = await ComparePgBackupTOCs(diffPathA, diffPathB);
      setDiffResult(res);
    } catch (e: any) {
      setInspectError(e?.message || String(e));
    } finally {
      setDiffLoading(false);
    }
  };

  const patch = (p: Partial<RestoreRequest>) => onChange({ ...req, ...p });

  const pickFile = async () => {
    if (sshTunneled && req.pathLocation === 'remote_vps') {
      setRemoteBrowserMode('open_file');
      return;
    }
    try {
      const p = await PickPgRestoreSource(false);
      if (!p) return;
      const lower = p.toLowerCase();
      const nextKind = lower.endsWith('.sql')
        ? 'plain_sql'
        : lower.endsWith('planiq-backup-manifest.json')
          ? 'multi_db_manifest'
          : 'archive';
      patch({ sourcePath: p, sourceKind: nextKind, selectedTocIds: [] });
      setTocEntries([]);
      setManifest(null);
    } catch {}
  };

  const pickDir = async () => {
    if (sshTunneled && req.pathLocation === 'remote_vps') {
      setRemoteBrowserMode('open_dir');
      return;
    }
    try {
      const p = await PickPgRestoreSource(true);
      if (!p) return;
      patch({ sourcePath: p, selectedTocIds: [] });
      setTocEntries([]);
      setManifest(null);
    } catch {}
  };

  const handleInspect = async () => {
    if (!req.sourcePath.trim()) return;
    setInspectLoading(true);
    setInspectError(null);
    try {
      if (req.sourceKind === 'multi_db_manifest') {
        const m = await InspectPgMultiDbManifest(req.sourcePath);
        setManifest(m);
        patch({
          selectedDatabases: (m?.entries ?? []).map((e: any) => e.database),
        });
      } else if (req.sourceKind === 'archive') {
        const entries = await InspectPgBackupTOC(req.sourcePath);
        setTocEntries(entries ?? []);
      }
    } catch (e: any) {
      setInspectError(e?.message || String(e));
    } finally {
      setInspectLoading(false);
    }
  };

  const tocFilterCols = useMemo<DynamicFilterColumn[]>(
    () => [
      { id: '__any__', label: 'All Columns', placeholder: 'Filter TOC objects by schema, name, type...' },
      { id: 'section', label: 'Section', options: ['pre-data', 'data', 'post-data'] },
      { id: 'objectType', label: 'Object Type' },
      { id: 'schema', label: 'Schema' },
      { id: 'name', label: 'Object Name' },
      { id: 'owner', label: 'Owner' },
    ],
    [],
  );

  const filteredToc = useMemo(
    () =>
      applyDynamicFilters(tocEntries, tocFilters, tocFilterCols, (e, colId) => {
        if (colId === 'section') return e.section;
        if (colId === 'objectType') return e.objectType;
        if (colId === 'schema') return e.schema;
        if (colId === 'name') return e.name;
        if (colId === 'owner') return e.owner;
        return `${e.section} ${e.objectType} ${e.schema} ${e.name} ${e.owner}`;
      }),
    [tocEntries, tocFilters, tocFilterCols],
  );

  const tocPagination = useTablePagination(filteredToc);

  const selectedTocSet = useMemo(() => new Set(req.selectedTocIds), [req.selectedTocIds]);

  const toggleTocId = (id: number) => {
    const next = new Set(selectedTocSet);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    patch({ selectedTocIds: Array.from(next) });
  };

  const databases = catalog?.databases ?? [];

  const applyTurboRestore = () => {
    const jobs = toolchain?.recommendedJobs || 4;
    patch({
      parallelJobs: req.sourceKind === 'archive' ? jobs : 1,
      singleTransaction: false,
      boostRestore: true,
      boostMem: '512MB',
      runAnalyzeAfter: true,
    });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, overflow: 'hidden', gap: 12 }}>
      {/* Sticky Source Picker & Inspect Bar */}
      <div className="rbac-sticky-controls" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          {(
            [
              { key: 'archive', label: 'Archive (.dump / .tar / Dir)' },
              { key: 'plain_sql', label: 'Plain SQL / Cluster Script (.sql)' },
              { key: 'multi_db_manifest', label: 'Multi-DB Manifest Batch' },
            ] as const
          ).map((k) => (
            <button
              key={k.key}
              type="button"
              className={`rbac-btn ${req.sourceKind === k.key ? 'rbac-btn-primary' : ''}`}
              onClick={() => {
                setTocEntries([]);
                setManifest(null);
                setInspectError(null);
                patch({ sourceKind: k.key, selectedTocIds: [], selectedDatabases: [] });
              }}
            >
              {k.label}
            </button>
          ))}
          <div className="rbac-spacer" />
          <button
            type="button"
            className="rbac-btn"
            style={{ borderColor: 'var(--accent-amber)', color: 'var(--accent-amber)', background: 'rgba(245, 158, 11, 0.10)' }}
            onClick={applyTurboRestore}
            title="Enable parallel workers, PGOPTIONS speed boost (synchronous_commit=off + 512MB maintenance_work_mem), and post-restore ANALYZE"
          >
            <Zap size={12} />
            <span>Turbo Parallel Restore (-j {toolchain?.recommendedJobs || 4})</span>
          </button>
        </div>

        <div className="rbac-card" style={{ padding: '10px 12px', display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <div className="pgb-field" style={{ flex: 1, minWidth: 260 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <label className="pgb-field-label">Backup Source Path</label>
              <PathLocationToggle
                sshTunneled={sshTunneled}
                value={req.pathLocation}
                onChange={(loc) =>
                  patch({
                    pathLocation: loc,
                    executionMode: loc === 'remote_vps' ? 'remote_ssh' : req.executionMode,
                  })
                }
              />
            </div>
            <div className="pgb-input-row">
              <input
                className="rbac-input rbac-mono"
                style={{ flex: 1 }}
                placeholder="Select .dump, .tar, .sql file or backup directory..."
                value={req.sourcePath}
                onChange={(e) => patch({ sourcePath: e.target.value })}
              />
              <button type="button" className="rbac-btn" onClick={pickFile}>
                <FolderOpen size={12} />
                <span>File…</span>
              </button>
              <button type="button" className="rbac-btn" onClick={pickDir}>
                <FolderOpen size={12} />
                <span>Folder…</span>
              </button>
              {req.sourceKind !== 'plain_sql' && (
                <button
                  type="button"
                  className="rbac-btn rbac-btn-primary"
                  disabled={!req.sourcePath.trim() || inspectLoading}
                  onClick={handleInspect}
                >
                  <FileSearch size={12} />
                  <span>
                    {inspectLoading
                      ? 'Inspecting…'
                      : req.sourceKind === 'multi_db_manifest'
                        ? 'Load Manifest'
                        : 'Inspect TOC'}
                  </span>
                </button>
              )}
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <button
                  type="button"
                  className="rbac-btn"
                  disabled={!req.sourcePath.trim() || verifyOnlyLoading}
                  onClick={handleVerifyOnly}
                  title="Verify backup header, checksums, and readability (like SQL Server RESTORE VERIFYONLY) for any format"
                >
                  <ShieldCheck size={12} />
                  <span>{verifyOnlyLoading ? 'Verifying…' : 'Verify Backup'}</span>
                </button>
                <VerifyHelpButton onClick={() => setShowVerifyGuide(true)} />
              </div>
              {req.sourceKind === 'archive' && (
                <button
                  type="button"
                  className="rbac-btn"
                  disabled={!req.sourcePath.trim() || testLoading}
                  onClick={handleTestRestore}
                  title="Restore into a temporary _planiq_verify_* database, verify tables & rows, and drop it"
                >
                  <ShieldCheck size={12} />
                  <span>{testLoading ? 'Verifying…' : 'Test Restore'}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Scrollable Configuration + Selective TOC Table */}
      <div className="rbac-scroll-body" style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingRight: 4 }}>
        {inspectError && (
          <div className="rbac-empty-error-box" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <AlertCircle size={14} />
            <span>{inspectError}</span>
          </div>
        )}

        {verifyOnlyResult && (
          <div
            className="rbac-card"
            style={{
              borderColor: verifyOnlyResult.passed ? 'var(--accent-emerald)' : 'var(--accent-red)',
              background: verifyOnlyResult.passed ? 'rgba(16,185,129,0.08)' : 'rgba(239,68,68,0.08)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              fontSize: 12,
            }}
          >
            <div>
              <strong style={{ color: verifyOnlyResult.passed ? 'var(--accent-emerald)' : 'var(--accent-red)' }}>
                {verifyOnlyResult.passed ? 'VERIFYONLY PASSED' : 'VERIFYONLY FAILED'}
              </strong>{' '}
              — <code className="rbac-mono">{verifyOnlyResult.backupType}</code> ({verifyOnlyResult.method}): {verifyOnlyResult.message}{' '}
              <span style={{ color: 'var(--text-muted)' }}>
                [{verifyOnlyResult.durationMs}ms · SHA-256: {verifyOnlyResult.sha256State}]
              </span>
            </div>
            <button type="button" className="rbac-btn" style={{ padding: '2px 8px', fontSize: 11 }} onClick={() => setVerifyOnlyResult(null)}>
              Dismiss
            </button>
          </div>
        )}

        {testResult && (
          <div
            className="rbac-card"
            style={{
              borderColor: testResult.passed ? 'var(--accent-emerald)' : 'var(--accent-red)',
              background: testResult.passed ? 'rgba(16,185,129,0.08)' : 'rgba(239,68,68,0.08)',
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
              fontSize: 12,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <strong style={{ color: testResult.passed ? 'var(--accent-emerald)' : 'var(--accent-red)' }}>
                {testResult.passed
                  ? `Test Restore PASSED (${testResult.tableCount} tables · ~${testResult.approxRows.toLocaleString()} rows · ${(testResult.durationMs / 1000).toFixed(1)}s)`
                  : `Test Restore FAILED: ${testResult.errorMessage}`}
              </strong>
              <button type="button" className="rbac-btn" style={{ padding: '2px 8px', fontSize: 11 }} onClick={() => setTestResult(null)}>
                Dismiss
              </button>
            </div>
            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              Sandbox DB <code className="rbac-mono">{testResult.tempDb}</code> was automatically dropped after verification.
            </div>
            {testResult.warnings.length > 0 && (
              <div style={{ fontSize: 11, color: 'var(--accent-amber)' }}>
                {testResult.warnings.slice(0, 3).join(' · ')}
              </div>
            )}
          </div>
        )}

        {/* Selective Archive TOC Inspector */}
        {req.sourceKind === 'archive' && tocEntries.length > 0 && (
          <div className="rbac-card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <span className="rbac-section-title">
                Archive Table of Contents ({req.selectedTocIds.length === 0 ? 'All items will be restored' : `${req.selectedTocIds.length} selective items checked`})
              </span>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="rbac-btn"
                  onClick={() => {
                    const next = new Set(req.selectedTocIds);
                    filteredToc.forEach((e) => next.add(e.id));
                    patch({ selectedTocIds: Array.from(next) });
                  }}
                >
                  Select Matching ({filteredToc.length})
                </button>
                <button
                  type="button"
                  className="rbac-btn"
                  onClick={() => patch({ selectedTocIds: [] })}
                >
                  Restore All (Clear Selective)
                </button>
              </div>
            </div>

            <DynamicTableFilter
              columns={tocFilterCols}
              filters={tocFilters}
              onChange={setTocFilters}
              totalCount={tocEntries.length}
              filteredCount={filteredToc.length}
              itemLabel="TOC items"
              compact
              pagination={tocPagination.control}
            />

            <div className="rbac-table-wrap" style={{ maxHeight: 240, overflowY: 'auto' }}>
              <table className="rbac-table">
                <thead>
                  <tr>
                    <th style={{ width: 34 }} className="center">Sel</th>
                    <th style={{ width: 62 }}>ID</th>
                    <th>Section</th>
                    <th>Type</th>
                    <th>Schema</th>
                    <th>Object</th>
                    <th>Owner</th>
                  </tr>
                </thead>
                <tbody>
                  {tocPagination.paginatedItems.map((e) => {
                    const isChecked = selectedTocSet.has(e.id);
                    return (
                      <tr key={e.id} onClick={() => toggleTocId(e.id)} style={{ cursor: 'pointer' }}>
                        <td className="center" onClick={(ev) => ev.stopPropagation()}>
                          <input
                            type="checkbox"
                            checked={isChecked}
                            onChange={() => toggleTocId(e.id)}
                          />
                        </td>
                        <td className="rbac-mono" style={{ fontSize: 11 }}>{e.id}</td>
                        <td style={{ fontSize: 11, color: 'var(--text-muted)' }}>{e.section}</td>
                        <td className="rbac-mono" style={{ fontSize: 11 }}>{e.objectType}</td>
                        <td className="rbac-mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>{e.schema || '—'}</td>
                        <td className="rbac-mono"><strong>{e.name || '—'}</strong></td>
                        <td style={{ fontSize: 11, color: 'var(--text-muted)' }}>{e.owner || '—'}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Multi-DB Manifest Selector */}
        {req.sourceKind === 'multi_db_manifest' && manifest && (
          <div className="rbac-card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <span className="rbac-section-title">
              Databases in Manifest ({manifest.entries.length} backups · Format: {manifest.format})
            </span>
            {manifest.globalsFile && (
              <label className="pgb-toggle-item" style={{ width: 'fit-content' }}>
                <input
                  type="checkbox"
                  checked={req.restoreGlobals}
                  onChange={(e) => patch({ restoreGlobals: e.target.checked })}
                />
                <span>Restore cluster globals first ({manifest.globalsFile})</span>
              </label>
            )}
            <div className="pgb-toggle-grid">
              {manifest.entries.map((entry) => (
                <label key={entry.database} className="pgb-toggle-item rbac-mono">
                  <input
                    type="checkbox"
                    checked={req.selectedDatabases.includes(entry.database)}
                    onChange={() => {
                      const next = req.selectedDatabases.includes(entry.database)
                        ? req.selectedDatabases.filter((x) => x !== entry.database)
                        : [...req.selectedDatabases, entry.database];
                      patch({ selectedDatabases: next });
                    }}
                  />
                  <span>{entry.database}</span>
                </label>
              ))}
            </div>
          </div>
        )}

        {/* Target & Restore Flags */}
        <div className="rbac-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <span className="rbac-section-title">Target Database &amp; Restore Behavior</span>

          <div className="pgb-field-grid">
            {req.sourceKind !== 'multi_db_manifest' && (
              <div className="pgb-field">
                <label className="pgb-field-label">Target Database</label>
                <select
                  className="rbac-select"
                  value={req.targetDatabase}
                  onChange={(e) => patch({ targetDatabase: e.target.value })}
                >
                  {databases.length === 0 ? (
                    <option value={req.targetDatabase}>{req.targetDatabase}</option>
                  ) : (
                    databases.map((d) => (
                      <option key={d.name} value={d.name}>{d.name}</option>
                    ))
                  )}
                </select>
              </div>
            )}

            {req.sourceKind !== 'plain_sql' && (
              <>
                <div className="pgb-field">
                  <label className="pgb-field-label">Content Scope</label>
                  <select
                    className="rbac-select"
                    value={req.contentMode}
                    onChange={(e) => patch({ contentMode: e.target.value as any })}
                  >
                    <option value="full">Full (Schema + Data)</option>
                    <option value="schema_only">Structure Only (--schema-only)</option>
                    <option value="data_only">Data Only (--data-only)</option>
                  </select>
                </div>

                <div className="pgb-field">
                  <label className="pgb-field-label">Parallel Workers (-j)</label>
                  <input
                    type="number"
                    min={1}
                    max={32}
                    className="rbac-input rbac-mono"
                    value={req.parallelJobs}
                    onChange={(e) => patch({ parallelJobs: Math.max(1, Number(e.target.value) || 1) })}
                  />
                </div>
              </>
            )}

            <div className="pgb-field">
              <label className="pgb-field-label">Execution Mode</label>
              <select
                className="rbac-select"
                value={req.executionMode || 'local'}
                onChange={(e) => patch({ executionMode: e.target.value as 'local' | 'remote_ssh' })}
                title="Remote SSH uploads a compressed copy to /tmp on your VPS and runs psql/pg_restore locally on the server (5x-20x faster for remote DBs)"
              >
                <option value="local">Execute From Local (Stream over tunnel)</option>
                <option value="remote_ssh" disabled={!sshTunneled}>
                  {sshTunneled
                    ? 'Execute on Remote via SSH (5x–20x Faster)'
                    : 'Execute on Remote via SSH (Requires SSH Tunnel)'}
                </option>
              </select>
            </div>

            <div className="pgb-field">
              <label className="pgb-field-label">Extra CLI Flags</label>
              <input
                className="rbac-input rbac-mono"
                placeholder="e.g. --verbose"
                value={req.extraArgs}
                onChange={(e) => patch({ extraArgs: e.target.value })}
              />
            </div>
          </div>

          <div className="pgb-toggle-grid">
            {req.sourceKind !== 'plain_sql' && (
              <>
                <label className="pgb-toggle-item">
                  <input type="checkbox" checked={req.createDb} onChange={(e) => patch({ createDb: e.target.checked })} />
                  <span>Create Database (--create)</span>
                </label>
                <label className="pgb-toggle-item" style={{ borderColor: req.clean ? 'var(--accent-red)' : undefined }}>
                  <input type="checkbox" checked={req.clean} onChange={(e) => patch({ clean: e.target.checked })} />
                  <span>Drop Existing (--clean)</span>
                </label>
                <label className="pgb-toggle-item">
                  <input type="checkbox" checked={req.ifExists} onChange={(e) => patch({ ifExists: e.target.checked })} />
                  <span>IF EXISTS (--if-exists)</span>
                </label>
                <label className="pgb-toggle-item">
                  <input type="checkbox" checked={req.noOwner} onChange={(e) => patch({ noOwner: e.target.checked })} />
                  <span>No Owner (--no-owner)</span>
                </label>
                <label className="pgb-toggle-item">
                  <input type="checkbox" checked={req.noPrivileges} onChange={(e) => patch({ noPrivileges: e.target.checked })} />
                  <span>No Privileges (--no-acl)</span>
                </label>
                <label className="pgb-toggle-item">
                  <input type="checkbox" checked={req.noTablespaces} onChange={(e) => patch({ noTablespaces: e.target.checked })} />
                  <span>No Tablespaces</span>
                </label>
                <label className="pgb-toggle-item">
                  <input type="checkbox" checked={req.disableTriggers} onChange={(e) => patch({ disableTriggers: e.target.checked })} />
                  <span>Disable Triggers</span>
                </label>
                <label className="pgb-toggle-item">
                  <input type="checkbox" checked={req.exitOnError} onChange={(e) => patch({ exitOnError: e.target.checked })} />
                  <span>Exit on Error</span>
                </label>
              </>
            )}
            <label className="pgb-toggle-item">
              <input
                type="checkbox"
                checked={req.singleTransaction}
                onChange={(e) => patch({ singleTransaction: e.target.checked })}
              />
              <span>Single Transaction (-1)</span>
            </label>
            <label
              className="pgb-toggle-item"
              style={{ borderColor: req.boostRestore ? 'var(--accent-amber)' : undefined }}
              title="Passes PGOPTIONS=-c synchronous_commit=off -c maintenance_work_mem=... to accelerate index creation & COPY"
            >
              <input
                type="checkbox"
                checked={req.boostRestore}
                onChange={(e) => patch({ boostRestore: e.target.checked })}
              />
              <span>Speed Boost (PGOPTIONS)</span>
            </label>
            <label className="pgb-toggle-item">
              <input
                type="checkbox"
                checked={req.runAnalyzeAfter}
                onChange={(e) => patch({ runAnalyzeAfter: e.target.checked })}
              />
              <span>Post-Restore ANALYZE</span>
            </label>
            {req.sourceKind !== 'multi_db_manifest' && (
              <label
                className="pgb-toggle-item"
                style={{
                  borderColor:
                    req.safetySnapshotBeforeRestore || (environment || '').toLowerCase() === 'prod'
                      ? 'rgba(244, 63, 94, 0.55)'
                      : undefined,
                }}
                title="Automatically runs pg_dump -Fc of the target database into ~/PlanIQ_SafetySnapshots/ before restoring"
              >
                <input
                  type="checkbox"
                  checked={Boolean(req.safetySnapshotBeforeRestore)}
                  onChange={(e) => patch({ safetySnapshotBeforeRestore: e.target.checked })}
                />
                <span>
                  Safety Snapshot First
                  {(environment || '').toLowerCase() === 'prod' && (
                    <strong style={{ marginLeft: 5, fontSize: 10, color: '#fda4af' }}>PROD</strong>
                  )}
                </span>
              </label>
            )}
          </div>

          {req.sourceKind === 'archive' && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 8, flexWrap: 'wrap' }}>
              <label style={{ fontSize: 11.5, color: 'var(--text-muted)', fontWeight: 600 }}>
                Restore Role (--role):
              </label>
              <input
                type="text"
                className="pgb-input"
                style={{ maxWidth: 240, fontSize: 12 }}
                value={req.restoreRole ?? ''}
                onChange={(e) => patch({ restoreRole: e.target.value })}
                placeholder="e.g. usr_uddeshyo_dev (optional)"
                title="Passes --role=<role> to pg_restore. Combine with --no-owner so restored objects are owned by this role instead of postgres."
              />
              <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                Pair <code>--no-owner</code> + <code>--role=app_user</code> so restored tables/schemas are owned by your app role.
              </span>
            </div>
          )}

          {req.boostRestore && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4 }}>
              <span className="pgb-field-label">maintenance_work_mem (PGOPTIONS):</span>
              <select
                className="rbac-select"
                value={req.boostMem}
                onChange={(e) => patch({ boostMem: e.target.value })}
              >
                <option value="256MB">256MB</option>
                <option value="512MB">512MB (Recommended)</option>
                <option value="1GB">1GB</option>
                <option value="2GB">2GB</option>
              </select>
            </div>
          )}
        </div>

        {/* Backup-to-Backup TOC Diff */}
        <div className="rbac-card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <GitCompare size={13} style={{ color: 'var(--accent-cyan)' }} />
              <span className="rbac-section-title">Backup-to-Backup TOC Diff (Compare Two Archives)</span>
            </div>
            <PathLocationToggle
              sshTunneled={sshTunneled}
              value={diffLocation}
              onChange={setDiffLocation}
            />
          </div>
          <div className="pgb-field-grid">
            <div className="pgb-field">
              <label className="pgb-field-label">Baseline Archive (A)</label>
              <div className="pgb-input-row">
                <input
                  className="rbac-input rbac-mono"
                  style={{ flex: 1 }}
                  value={diffPathA}
                  onChange={(e) => setDiffPathA(e.target.value)}
                  placeholder="Select older .dump / directory..."
                />
                <button
                  type="button"
                  className="rbac-btn"
                  onClick={async () => {
                    if (sshTunneled && diffLocation === 'remote_vps') {
                      setDiffBrowserField('A');
                      return;
                    }
                    try {
                      const p = await PickPgRestoreSource(false);
                      if (p) setDiffPathA(p);
                    } catch {}
                  }}
                >
                  File…
                </button>
              </div>
            </div>
            <div className="pgb-field">
              <label className="pgb-field-label">Newer Archive (B)</label>
              <div className="pgb-input-row">
                <input
                  className="rbac-input rbac-mono"
                  style={{ flex: 1 }}
                  value={diffPathB}
                  onChange={(e) => setDiffPathB(e.target.value)}
                  placeholder="Select newer .dump / directory..."
                />
                <button
                  type="button"
                  className="rbac-btn"
                  onClick={async () => {
                    if (sshTunneled && diffLocation === 'remote_vps') {
                      setDiffBrowserField('B');
                      return;
                    }
                    try {
                      const p = await PickPgRestoreSource(false);
                      if (p) setDiffPathB(p);
                    } catch {}
                  }}
                >
                  File…
                </button>
              </div>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              className="rbac-btn rbac-btn-primary"
              disabled={!diffPathA.trim() || !diffPathB.trim() || diffLoading}
              onClick={handleCompareTOCs}
            >
              <GitCompare size={12} />
              <span>{diffLoading ? 'Comparing…' : 'Compare TOCs'}</span>
            </button>
            {diffResult && (
              <span style={{ fontSize: 12, color: 'var(--accent-cyan)', fontWeight: 600 }}>
                {diffResult.summary}
              </span>
            )}
          </div>

          {diffResult && (diffResult.added.length > 0 || diffResult.removed.length > 0) && (
            <div className="rbac-table-wrap" style={{ maxHeight: 200, overflowY: 'auto' }}>
              <table className="rbac-table">
                <thead>
                  <tr>
                    <th>Change</th>
                    <th>Type</th>
                    <th>Schema</th>
                    <th>Object</th>
                  </tr>
                </thead>
                <tbody>
                  {diffResult.added.slice(0, 60).map((e, idx) => (
                    <tr key={`add-${idx}`}>
                      <td><span className="rbac-badge" style={{ color: 'var(--accent-emerald)', border: '1px solid rgba(16,185,129,0.4)' }}>+ ADDED</span></td>
                      <td className="rbac-mono" style={{ fontSize: 11 }}>{e.objectType}</td>
                      <td className="rbac-mono" style={{ fontSize: 11 }}>{e.schema || '—'}</td>
                      <td className="rbac-mono">{e.name}</td>
                    </tr>
                  ))}
                  {diffResult.removed.slice(0, 60).map((e, idx) => (
                    <tr key={`rem-${idx}`}>
                      <td><span className="rbac-badge" style={{ color: 'var(--accent-red)', border: '1px solid rgba(239,68,68,0.4)' }}>- REMOVED</span></td>
                      <td className="rbac-mono" style={{ fontSize: 11 }}>{e.objectType}</td>
                      <td className="rbac-mono" style={{ fontSize: 11 }}>{e.schema || '—'}</td>
                      <td className="rbac-mono">{e.name}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      <VerifyGuideModal open={showVerifyGuide} onClose={() => setShowVerifyGuide(false)} />

      <RemotePathBrowserModal
        isOpen={remoteBrowserMode !== null || diffBrowserField !== null}
        mode={diffBrowserField ? 'open_file' : remoteBrowserMode || 'open_file'}
        initialPath={
          diffBrowserField === 'A'
            ? diffPathA || '/tmp'
            : diffBrowserField === 'B'
              ? diffPathB || '/tmp'
              : req.sourcePath || '/tmp'
        }
        title={
          diffBrowserField === 'A'
            ? 'Select Baseline Archive (A) on Remote VPS'
            : diffBrowserField === 'B'
              ? 'Select Newer Archive (B) on Remote VPS'
              : remoteBrowserMode === 'open_dir'
                ? 'Select Remote VPS Backup Folder'
                : 'Select Remote VPS Backup File'
        }
        onSelect={(remotePath) => {
          if (diffBrowserField === 'A') {
            setDiffPathA(remotePath);
            return;
          }
          if (diffBrowserField === 'B') {
            setDiffPathB(remotePath);
            return;
          }
          const lower = remotePath.toLowerCase();
          const kind: RestoreRequest['sourceKind'] =
            lower.endsWith('.sql') ? 'plain_sql' : lower.endsWith('planiq-backup-manifest.json') ? 'multi_db_manifest' : 'archive';
          patch({ sourcePath: remotePath, sourceKind: kind, pathLocation: 'remote_vps', executionMode: 'remote_ssh' });
        }}
        onClose={() => {
          setRemoteBrowserMode(null);
          setDiffBrowserField(null);
        }}
      />
    </div>
  );
};

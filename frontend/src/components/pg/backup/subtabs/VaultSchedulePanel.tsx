import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CalendarClock,
  CloudUpload,
  FolderOpen,
  HardDrive,
  Lock,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Send,
  ShieldCheck,
  Trash2,
  Unlock,
  Zap,
  CheckCircle2,
  AlertTriangle,
} from 'lucide-react';
import { BackupCatalog } from '../../../../types/pgbackup';
import { formatLocalDateTime, getLocalUtcOffsetLabel } from '../../../../utils/dateTime';
import {
  CompressPgBackupParallel,
  DecryptPgBackupFile,
  DeletePgBackupFile,
  DeletePgBackupSchedule,
  EncryptPgBackupFile,
  ListPgBackupSchedules,
  ListRemoteSSHDir,
  PickPgBackupOutputPath,
  PickPgRestoreSource,
  RunPgBackupScheduleNow,
  RunPgTestRestoreSandbox,
  SavePgBackupSchedule,
  ScanPgBackupDirectory,
  SendPgBackupWebhook,
  SyncPgBackupOffsite,
  TogglePgBackupSchedule,
  VerifyPgBackupChecksum,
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

interface BackupScheduleRule {
  id: string;
  name: string;
  database: string;
  format: string;
  compression: string;
  outputDir: string;
  intervalMinutes: number;
  retentionDays: number;
  offsiteTarget?: string;
  encryptPassphrase?: string;
  autoTestRestore?: boolean;
  webhookUrl?: string;
  enabled: boolean;
  lastRunAt?: string;
  lastStatus?: string;
  lastError?: string;
  nextRunAt?: string;
}

interface BackupFileEntry {
  name: string;
  path: string;
  kind: string;
  sizeBytes: number;
  modTime: string;
  hasSha256: boolean;
  isEncrypted: boolean;
}

interface VaultSchedulePanelProps {
  catalog: BackupCatalog | null;
  activeDatabase?: string;
  sshTunneled?: boolean;
  onRestoreFromPath?: (path: string, kind: 'archive' | 'plain_sql') => void;
}

function formatBytes(bytes: number): string {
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

export const VaultSchedulePanel: React.FC<VaultSchedulePanelProps> = ({
  catalog,
  activeDatabase,
  sshTunneled = false,
  onRestoreFromPath,
}) => {
  const [schedPathLocation, setSchedPathLocation] = useState<'local' | 'remote_vps'>('local');
  const [vaultPathLocation, setVaultPathLocation] = useState<'local' | 'remote_vps'>('local');
  const [remoteBrowserTarget, setRemoteBrowserTarget] = useState<'sched' | 'vault' | null>(null);
  const defaultDb = activeDatabase || catalog?.activeDatabase || 'postgres';
  const [schedules, setSchedules] = useState<BackupScheduleRule[]>([]);
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<{ ok: boolean; text: string } | null>(null);

  // New schedule form
  const [sName, setSName] = useState('Daily Prod Backup');
  const [sDb, setSDb] = useState(defaultDb);
  const [sFormat, setSFormat] = useState('custom');
  const [sComp, setSComp] = useState('gzip');
  const [sOutDir, setSOutDir] = useState('');
  const [sInterval, setSInterval] = useState(1440);
  const [sRetention, setSRetention] = useState(7);
  const [sOffsite, setSOffsite] = useState('');
  const [sEncryptPass, setSEncryptPass] = useState('');
  const [sAutoVerify, setSAutoVerify] = useState(false);
  const [sWebhookUrl, setSWebhookUrl] = useState('');

  // Vault: Encrypt / Decrypt / Compress / Offsite
  const [vaultPath, setVaultPath] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [offsiteTarget, setOffsiteTarget] = useState('');

  // Storage Browser
  const [browseDir, setBrowseDir] = useState('');
  const [showVerifyGuide, setShowVerifyGuide] = useState(false);
  const [files, setFiles] = useState<BackupFileEntry[]>([]);
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set());
  const [verifyResults, setVerifyResults] = useState<Array<{
    path: string;
    name: string;
    backupType: string;
    method: string;
    passed: boolean;
    sha256State: string;
    durationMs: number;
    message: string;
  }>>([]);
  const [fileFilters, setFileFilters] = useState<DynamicColumnFilter[]>(() => [
    createDefaultDynamicFilter('__any__'),
  ]);

  const loadSchedules = useCallback(async () => {
    try {
      const list = await ListPgBackupSchedules();
      setSchedules(Array.isArray(list) ? list : []);
    } catch {}
  }, []);

  useEffect(() => {
    loadSchedules();
  }, [loadSchedules]);

  const scanFolder = async (dir: string, locOverride?: 'local' | 'remote_vps') => {
    if (!dir.trim()) return;
    const loc = locOverride ?? vaultPathLocation;
    setBusy(true);
    setBanner(null);
    try {
      if (sshTunneled && loc === 'remote_vps') {
        const listing = await ListRemoteSSHDir(dir.trim());
        const mapped = (listing.entries || []).map((e) => ({
          name: e.name,
          path: e.path,
          kind: e.isDir ? 'dir' : e.name.endsWith('.sql') ? 'plain' : e.name.endsWith('.enc') ? 'encrypted' : 'archive',
          sizeBytes: e.sizeBytes || 0,
          modTime: '',
          hasSha256: false,
          isEncrypted: e.name.endsWith('.enc'),
        }));
        setFiles(mapped);
      } else {
        const res = await ScanPgBackupDirectory(dir.trim());
        setFiles(Array.isArray(res) ? res : []);
      }
      setSelectedFiles(new Set());
      setVerifyResults([]);
    } catch (e: any) {
      setBanner({ ok: false, text: e?.message || String(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleBatchVerify = async (paths: string[]) => {
    if (paths.length === 0) return;
    setBusy(true);
    setBanner(null);
    try {
      const res = await VerifyPgBackupFiles(paths);
      const list = Array.isArray(res) ? res : [];
      setVerifyResults(list);
      const passedCount = list.filter((r) => r.passed).length;
      setBanner({
        ok: passedCount === list.length,
        text: `Verified ${passedCount} of ${list.length} backup(s) (RESTORE VERIFYONLY).`,
      });
    } catch (e: any) {
      setBanner({ ok: false, text: e?.message || String(e) });
    } finally {
      setBusy(false);
    }
  };

  const runAction = async (fn: () => Promise<string>) => {
    setBusy(true);
    setBanner(null);
    try {
      const msg = await fn();
      setBanner({ ok: true, text: msg || 'Completed successfully.' });
      await loadSchedules();
      if (browseDir.trim()) {
        const res = await ScanPgBackupDirectory(browseDir.trim()).catch(() => null);
        if (Array.isArray(res)) setFiles(res);
      }
    } catch (e: any) {
      setBanner({ ok: false, text: e?.message || String(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sName.trim() || !sOutDir.trim()) return;
    setBusy(true);
    setBanner(null);
    try {
      await SavePgBackupSchedule({
        id: '',
        name: sName.trim(),
        database: sDb,
        format: sFormat,
        compression: sComp,
        outputDir: sOutDir.trim(),
        intervalMinutes: sInterval,
        retentionDays: sRetention,
        offsiteTarget: sOffsite.trim(),
        encryptPassphrase: sEncryptPass.trim(),
        autoTestRestore: sAutoVerify,
        webhookUrl: sWebhookUrl.trim(),
        enabled: true,
      });
      setBanner({ ok: true, text: `Saved schedule "${sName.trim()}".` });
      await loadSchedules();
    } catch (err: any) {
      setBanner({ ok: false, text: err?.message || String(err) });
    } finally {
      setBusy(false);
    }
  };

  const fileFilterCols = useMemo<DynamicFilterColumn[]>(
    () => [
      { id: '__any__', label: 'All Columns', placeholder: 'Filter files by name, type...' },
      { id: 'name', label: 'Name' },
      { id: 'kind', label: 'Type', options: ['dump', 'dir', 'tar', 'sql', 'enc', 'other'] },
      { id: 'sha', label: 'SHA-256', options: ['Verified Sidecar', 'No Sidecar'] },
    ],
    [],
  );

  const filteredFiles = useMemo(
    () =>
      applyDynamicFilters(files, fileFilters, fileFilterCols, (f, colId) => {
        if (colId === 'name') return f.name;
        if (colId === 'kind') return f.kind;
        if (colId === 'sha') return f.hasSha256 ? 'Verified Sidecar' : 'No Sidecar';
        return `${f.name} ${f.kind} ${f.hasSha256 ? 'Verified Sidecar' : ''}`;
      }),
    [files, fileFilters, fileFilterCols],
  );
  const filePagination = useTablePagination(filteredFiles);

  const databases = catalog?.databases ?? [];

  return (
    <div style={{ height: '100%', minHeight: 0, overflowY: 'auto' }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {banner && (
          <div
            className={banner.ok ? 'rbac-card' : 'rbac-empty-error-box'}
            style={
              banner.ok
                ? {
                    borderColor: 'rgba(16,185,129,0.4)',
                    background: 'rgba(16,185,129,0.08)',
                    color: 'var(--accent-emerald)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    fontSize: 12,
                  }
                : { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }
            }
          >
            {banner.ok ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
            <span style={{ flex: 1 }}>{banner.text}</span>
            <button type="button" className="rbac-btn" style={{ padding: '2px 8px', fontSize: 11 }} onClick={() => setBanner(null)}>
              Dismiss
            </button>
          </div>
        )}

        {/* 1. In-App Scheduled Backups */}
        <div className="rbac-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <CalendarClock size={14} style={{ color: 'var(--accent-cyan)' }} />
              <span className="rbac-section-title">In-App Scheduled Backups &amp; Auto-Retention</span>
            </div>
            <button type="button" className={`rbac-btn ${busy ? 'rbac-btn-reloading' : ''}`} disabled={busy} onClick={loadSchedules}>
              <RefreshCw size={11} className={busy ? 'rbac-spin' : ''} /> {busy ? 'Refreshing…' : 'Refresh'}
            </button>
          </div>

          <form onSubmit={handleSaveSchedule} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div className="pgb-field-grid">
              <div className="pgb-field">
                <label className="pgb-field-label">Schedule Name</label>
                <input className="rbac-input" value={sName} onChange={(e) => setSName(e.target.value)} required />
              </div>
              <div className="pgb-field">
                <label className="pgb-field-label">Database</label>
                <select className="rbac-select" value={sDb} onChange={(e) => setSDb(e.target.value)}>
                  {(databases.length > 0 ? databases.map((d) => d.name) : [sDb]).map((d) => (
                    <option key={d} value={d}>{d}</option>
                  ))}
                </select>
              </div>
              <div className="pgb-field">
                <label className="pgb-field-label">Interval</label>
                <select className="rbac-select" value={sInterval} onChange={(e) => setSInterval(Number(e.target.value))}>
                  <option value={60}>Every 1 Hour</option>
                  <option value={360}>Every 6 Hours</option>
                  <option value={720}>Every 12 Hours</option>
                  <option value={1440}>Daily (24 Hours)</option>
                  <option value={10080}>Weekly</option>
                </select>
              </div>
              <div className="pgb-field">
                <label className="pgb-field-label">Retention (Days)</label>
                <input
                  type="number"
                  min={1}
                  max={365}
                  className="rbac-input rbac-mono"
                  value={sRetention}
                  onChange={(e) => setSRetention(Math.max(1, Number(e.target.value) || 7))}
                />
              </div>
              <div className="pgb-field">
                <label className="pgb-field-label">Format / Compression</label>
                <div style={{ display: 'flex', gap: 6 }}>
                  <select className="rbac-select" value={sFormat} onChange={(e) => setSFormat(e.target.value)}>
                    <option value="custom">Custom (-Fc)</option>
                    <option value="directory">Directory (-Fd)</option>
                    <option value="plain">Plain SQL (-Fp)</option>
                  </select>
                  <select className="rbac-select" value={sComp} onChange={(e) => setSComp(e.target.value)}>
                    <option value="gzip">gzip</option>
                    <option value="none">none</option>
                  </select>
                </div>
              </div>
              <div className="pgb-field">
                <label className="pgb-field-label">Offsite Copy Target (opt)</label>
                <input
                  className="rbac-input rbac-mono"
                  value={sOffsite}
                  onChange={(e) => setSOffsite(e.target.value)}
                  placeholder="s3://bucket/pg or user@host:/backups"
                />
              </div>
              <div className="pgb-field">
                <label className="pgb-field-label">Auto-Encrypt Passphrase (opt)</label>
                <input
                  type="password"
                  className="rbac-input rbac-mono"
                  value={sEncryptPass}
                  onChange={(e) => setSEncryptPass(e.target.value)}
                  placeholder="Optional AES-256"
                />
              </div>
              <div className="pgb-field">
                <label className="pgb-field-label">Webhook Alert URL (Slack/Discord/HTTP)</label>
                <div className="pgb-input-row">
                  <input
                    className="rbac-input rbac-mono"
                    style={{ flex: 1 }}
                    value={sWebhookUrl}
                    onChange={(e) => setSWebhookUrl(e.target.value)}
                    placeholder="https://hooks.slack.com/..."
                  />
                  <button
                    type="button"
                    className="rbac-btn"
                    disabled={busy || !sWebhookUrl.trim()}
                    title="Send a test webhook alert"
                    onClick={() =>
                      runAction(async () => {
                        await SendPgBackupWebhook(sWebhookUrl.trim(), 'PlanIQ Backup Webhook Test', 'Test notification from PlanIQ Backup & Restore Studio.');
                        return 'Sent test webhook notification.';
                      })
                    }
                  >
                    <Send size={11} /> Test
                  </button>
                </div>
              </div>
            </div>

            <div className="pgb-field">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <label className="pgb-field-label">Output Directory</label>
                <PathLocationToggle
                  sshTunneled={sshTunneled}
                  value={schedPathLocation}
                  onChange={setSchedPathLocation}
                />
              </div>
              <div className="pgb-input-row">
                <input
                  className="rbac-input rbac-mono"
                  style={{ flex: 1 }}
                  value={sOutDir}
                  onChange={(e) => setSOutDir(e.target.value)}
                  placeholder={schedPathLocation === 'remote_vps' ? '/var/backups/postgresql' : '/Users/you/Backups/PostgreSQL'}
                  required
                />
                <button
                  type="button"
                  className="rbac-btn"
                  onClick={async () => {
                    if (sshTunneled && schedPathLocation === 'remote_vps') {
                      setRemoteBrowserTarget('sched');
                      return;
                    }
                    try {
                      const d = await PickPgBackupOutputPath('directory', 'schedules');
                      if (d) setSOutDir(d);
                    } catch {}
                  }}
                >
                  <FolderOpen size={12} /> Browse…
                </button>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11.5 }}>
                  <input type="checkbox" checked={sAutoVerify} onChange={(e) => setSAutoVerify(e.target.checked)} />
                  <span>Auto Test Restore</span>
                </label>
                <button type="submit" className="rbac-btn rbac-btn-primary" disabled={busy || !sOutDir.trim()}>
                  <Plus size={12} /> Add Schedule
                </button>
              </div>
            </div>
          </form>

          {schedules.length > 0 && (
            <div className="rbac-table-wrap">
              <table className="rbac-table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>DB</th>
                    <th>Every</th>
                    <th>Keep</th>
                    <th>Options</th>
                    <th>Status</th>
                    <th>Next Run ({getLocalUtcOffsetLabel()})</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {schedules.map((sc) => (
                    <tr key={sc.id}>
                      <td><strong>{sc.name}</strong></td>
                      <td className="rbac-mono">{sc.database}</td>
                      <td className="rbac-mono" style={{ fontSize: 11 }}>{sc.intervalMinutes}m</td>
                      <td className="rbac-mono" style={{ fontSize: 11 }}>{sc.retentionDays}d</td>
                      <td style={{ fontSize: 10.5 }}>
                        {[
                          sc.encryptPassphrase ? 'AES-256' : '',
                          sc.autoTestRestore ? 'TestRestore' : '',
                          sc.offsiteTarget ? 'Offsite' : '',
                          sc.webhookUrl ? 'Webhook' : '',
                        ]
                          .filter(Boolean)
                          .join(' · ') || 'Standard'}
                      </td>
                      <td>
                        <span className="rbac-badge">
                          {!sc.enabled ? 'paused' : sc.lastStatus || 'scheduled'}
                        </span>
                      </td>
                      <td className="rbac-mono" style={{ fontSize: 11 }} title={sc.nextRunAt || ''}>
                        {formatLocalDateTime(sc.nextRunAt, false)}
                      </td>
                      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <button
                          type="button"
                          className="rbac-btn"
                          style={{ padding: '2px 7px', fontSize: 10.5, marginRight: 4 }}
                          disabled={busy}
                          onClick={async () => {
                            await TogglePgBackupSchedule(sc.id);
                            loadSchedules();
                          }}
                        >
                          {sc.enabled ? <Pause size={10} /> : <Play size={10} />} {sc.enabled ? 'Pause' : 'Resume'}
                        </button>
                        <button
                          type="button"
                          className="rbac-btn"
                          style={{ padding: '2px 7px', fontSize: 10.5, marginRight: 4 }}
                          disabled={busy}
                          onClick={() => runAction(() => RunPgBackupScheduleNow(sc.id))}
                        >
                          <Play size={10} /> Run Now
                        </button>
                        <button
                          type="button"
                          className="rbac-btn rbac-btn-danger"
                          style={{ padding: '2px 6px', fontSize: 10.5 }}
                          disabled={busy}
                          onClick={async () => {
                            await DeletePgBackupSchedule(sc.id);
                            loadSchedules();
                          }}
                        >
                          <Trash2 size={10} />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* 2. Backup Storage Browser */}
        <div className="rbac-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <HardDrive size={14} style={{ color: 'var(--accent-emerald)' }} />
              <span className="rbac-section-title">Backup Storage Browser &amp; Multi-File Verifier</span>
              <VerifyHelpButton onClick={() => setShowVerifyGuide(true)} />
            </div>
            {files.length > 0 && (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="rbac-btn rbac-btn-primary"
                  disabled={busy || selectedFiles.size === 0}
                  onClick={() => handleBatchVerify(Array.from(selectedFiles))}
                >
                  <ShieldCheck size={12} /> Verify Selected ({selectedFiles.size})
                </button>
                <button
                  type="button"
                  className="rbac-btn"
                  disabled={busy || filteredFiles.length === 0}
                  onClick={() => handleBatchVerify(filteredFiles.map((f) => f.path))}
                >
                  <ShieldCheck size={12} /> Verify All Listed ({filteredFiles.length})
                </button>
              </div>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <PathLocationToggle
              sshTunneled={sshTunneled}
              value={vaultPathLocation}
              onChange={setVaultPathLocation}
            />
          </div>

          <div className="pgb-input-row">
            <input
              className="rbac-input rbac-mono"
              style={{ flex: 1 }}
              value={browseDir}
              onChange={(e) => setBrowseDir(e.target.value)}
              placeholder={vaultPathLocation === 'remote_vps' ? 'Choose a remote VPS backup folder (e.g. /var/backups)...' : 'Choose a backup directory to browse .dump, .sql, .enc files...'}
            />
            <button
              type="button"
              className="rbac-btn"
              onClick={async () => {
                if (sshTunneled && vaultPathLocation === 'remote_vps') {
                  setRemoteBrowserTarget('vault');
                  return;
                }
                try {
                  const d = await PickPgBackupOutputPath('directory', 'browse');
                  if (d) {
                    setBrowseDir(d);
                    scanFolder(d, 'local');
                  }
                } catch {}
              }}
            >
              <FolderOpen size={12} /> Browse…
            </button>
            <button
              type="button"
              className={`rbac-btn rbac-btn-primary ${busy ? 'rbac-btn-reloading' : ''}`}
              disabled={busy || !browseDir.trim()}
              onClick={() => scanFolder(browseDir)}
            >
              <RefreshCw size={12} className={busy ? 'rbac-spin' : ''} /> {busy ? 'Scanning…' : 'Scan'}
            </button>
          </div>

          {files.length > 0 && (
            <>
              <DynamicTableFilter
                columns={fileFilterCols}
                filters={fileFilters}
                onChange={setFileFilters}
                totalCount={files.length}
                filteredCount={filteredFiles.length}
                itemLabel="files"
                compact
                pagination={filePagination.control}
              />
              <div className="rbac-table-wrap" style={{ maxHeight: 240, overflowY: 'auto' }}>
                <table className="rbac-table">
                  <thead>
                    <tr>
                      <th style={{ width: 32 }} className="center">
                        <input
                          type="checkbox"
                          checked={filteredFiles.length > 0 && filteredFiles.every((f) => selectedFiles.has(f.path))}
                          onChange={(e) => {
                            if (e.target.checked) {
                              setSelectedFiles(new Set(filteredFiles.map((f) => f.path)));
                            } else {
                              setSelectedFiles(new Set());
                            }
                          }}
                          title="Select all listed files"
                        />
                      </th>
                      <th>Name</th>
                      <th>Type</th>
                      <th>Size</th>
                      <th>SHA-256</th>
                      <th>Modified ({getLocalUtcOffsetLabel()})</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {filePagination.paginatedItems.map((f) => (
                      <tr key={f.path}>
                        <td className="center">
                          <input
                            type="checkbox"
                            checked={selectedFiles.has(f.path)}
                            onChange={(e) => {
                              const next = new Set(selectedFiles);
                              if (e.target.checked) next.add(f.path);
                              else next.delete(f.path);
                              setSelectedFiles(next);
                            }}
                          />
                        </td>
                        <td className="rbac-mono"><strong>{f.name}</strong></td>
                        <td><span className="rbac-badge">{f.kind}</span></td>
                        <td className="rbac-mono" style={{ fontSize: 11 }}>{formatBytes(f.sizeBytes)}</td>
                        <td style={{ fontSize: 11, color: f.hasSha256 ? 'var(--accent-emerald)' : 'var(--text-dim)' }}>
                          {f.hasSha256 ? '✓ Sidecar' : '—'}
                        </td>
                        <td className="rbac-mono" style={{ fontSize: 11 }} title={f.modTime}>{formatLocalDateTime(f.modTime, false)}</td>
                        <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                          {f.hasSha256 && (
                            <button
                              type="button"
                              className="rbac-btn"
                              style={{ padding: '2px 6px', fontSize: 10.5, marginRight: 4 }}
                              disabled={busy}
                              onClick={() => runAction(async () => (await VerifyPgBackupChecksum(f.path)).message)}
                            >
                              Verify
                            </button>
                          )}
                          {(f.kind === 'dump' || f.kind === 'dir' || f.kind === 'tar') && (
                            <button
                              type="button"
                              className="rbac-btn"
                              style={{ padding: '2px 6px', fontSize: 10.5, marginRight: 4 }}
                              disabled={busy}
                              title="Run Test Restore Sandbox"
                              onClick={() =>
                                runAction(async () => {
                                  const r = await RunPgTestRestoreSandbox(f.path);
                                  return r.passed
                                    ? `Test Restore PASSED (${r.tableCount} tables, ~${r.approxRows} rows)`
                                    : `Test Restore FAILED: ${r.errorMessage}`;
                                })
                              }
                            >
                              <ShieldCheck size={10} /> Test
                            </button>
                          )}
                          {onRestoreFromPath && (f.kind === 'dump' || f.kind === 'dir' || f.kind === 'tar' || f.kind === 'sql') && (
                            <button
                              type="button"
                              className="rbac-btn"
                              style={{ padding: '2px 6px', fontSize: 10.5, marginRight: 4 }}
                              onClick={() => onRestoreFromPath(f.path, f.kind === 'sql' ? 'plain_sql' : 'archive')}
                            >
                              Restore
                            </button>
                          )}
                          <button
                            type="button"
                            className="rbac-btn"
                            style={{ padding: '2px 6px', fontSize: 10.5, marginRight: 4 }}
                            onClick={() => setVaultPath(f.path)}
                            title="Load into Encryption / Offsite Vault below"
                          >
                            Vault
                          </button>
                          <button
                            type="button"
                            className="rbac-btn rbac-btn-danger"
                            style={{ padding: '2px 6px', fontSize: 10.5 }}
                            disabled={busy}
                            onClick={() =>
                              runAction(async () => {
                                await DeletePgBackupFile(f.path);
                                return `Deleted ${f.name}`;
                              })
                            }
                          >
                            <Trash2 size={10} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {verifyResults.length > 0 && (
            <div className="rbac-table-wrap" style={{ maxHeight: 200, overflowY: 'auto' }}>
              <table className="rbac-table">
                <thead>
                  <tr>
                    <th>Backup File</th>
                    <th>Format</th>
                    <th>Verify Method</th>
                    <th>SHA-256</th>
                    <th>Status</th>
                    <th>Details</th>
                    <th>Time</th>
                  </tr>
                </thead>
                <tbody>
                  {verifyResults.map((vr) => (
                    <tr key={vr.path}>
                      <td className="rbac-mono"><strong>{vr.name}</strong></td>
                      <td className="rbac-mono" style={{ fontSize: 11 }}>{vr.backupType || '—'}</td>
                      <td style={{ fontSize: 11 }}>{vr.method || '—'}</td>
                      <td className="rbac-mono" style={{ fontSize: 11 }}>{vr.sha256State}</td>
                      <td>
                        <span
                          className="rbac-badge"
                          style={{
                            border: '1px solid',
                            color: vr.passed ? 'var(--accent-emerald)' : 'var(--accent-red)',
                            borderColor: vr.passed ? 'rgba(16,185,129,0.4)' : 'rgba(239,68,68,0.4)',
                          }}
                        >
                          {vr.passed ? 'VERIFIED' : 'FAILED'}
                        </span>
                      </td>
                      <td style={{ fontSize: 11 }}>{vr.message}</td>
                      <td className="rbac-mono" style={{ fontSize: 11 }}>{vr.durationMs}ms</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* 3. Encryption Vault, Multi-Threaded Compression & Offsite Sync */}
        <div className="rbac-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Lock size={14} style={{ color: 'var(--accent-blue)' }} />
            <span className="rbac-section-title">
              AES-256 Encryption Vault, Parallel Compression &amp; Offsite Sync
            </span>
          </div>

          <div className="pgb-field">
            <label className="pgb-field-label">Target Backup File (.dump, .sql, .tar, .enc)</label>
            <div className="pgb-input-row">
              <input
                className="rbac-input rbac-mono"
                style={{ flex: 1 }}
                value={vaultPath}
                onChange={(e) => setVaultPath(e.target.value)}
                placeholder="Select backup file..."
              />
              <button
                type="button"
                className="rbac-btn"
                onClick={async () => {
                  try {
                    const p = await PickPgRestoreSource(false);
                    if (p) setVaultPath(p);
                  } catch {}
                }}
              >
                <FolderOpen size={12} /> File…
              </button>
            </div>
          </div>

          <div className="pgb-field-grid">
            <div className="pgb-field">
              <label className="pgb-field-label">AES-256-GCM Passphrase</label>
              <div className="pgb-input-row">
                <input
                  type="password"
                  className="rbac-input rbac-mono"
                  style={{ flex: 1 }}
                  value={passphrase}
                  onChange={(e) => setPassphrase(e.target.value)}
                  placeholder="Min 4 chars"
                />
                <button
                  type="button"
                  className="rbac-btn rbac-btn-primary"
                  disabled={busy || !vaultPath.trim() || passphrase.length < 4}
                  onClick={() => runAction(async () => `Encrypted: ${await EncryptPgBackupFile(vaultPath, passphrase)}`)}
                >
                  <Lock size={11} /> Encrypt
                </button>
                <button
                  type="button"
                  className="rbac-btn"
                  disabled={busy || !vaultPath.trim() || passphrase.length < 4}
                  onClick={() => runAction(async () => `Decrypted: ${await DecryptPgBackupFile(vaultPath, passphrase)}`)}
                >
                  <Unlock size={11} /> Decrypt
                </button>
              </div>
            </div>

            <div className="pgb-field">
              <label className="pgb-field-label">Offsite Destination (S3 / SCP / NAS)</label>
              <div className="pgb-input-row">
                <input
                  className="rbac-input rbac-mono"
                  style={{ flex: 1 }}
                  value={offsiteTarget}
                  onChange={(e) => setOffsiteTarget(e.target.value)}
                  placeholder="s3://my-bucket/pg or user@host:/backups"
                />
                <button
                  type="button"
                  className="rbac-btn rbac-btn-primary"
                  disabled={busy || !vaultPath.trim() || !offsiteTarget.trim()}
                  onClick={() => runAction(() => SyncPgBackupOffsite(vaultPath, offsiteTarget))}
                >
                  <CloudUpload size={11} /> Sync
                </button>
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <button
              type="button"
              className="rbac-btn"
              disabled={busy || !vaultPath.trim()}
              onClick={() => runAction(() => CompressPgBackupParallel(vaultPath, 'zstd'))}
              title="Compress using multi-threaded zstd -T0 (falls back to pigz / gzip)"
            >
              <Zap size={12} /> Compress Multi-Threaded (zstd -T0 / pigz)
            </button>
          </div>
        </div>
      </div>

      <VerifyGuideModal open={showVerifyGuide} onClose={() => setShowVerifyGuide(false)} />

      <RemotePathBrowserModal
        isOpen={remoteBrowserTarget !== null}
        mode="open_dir"
        initialPath={remoteBrowserTarget === 'sched' ? sOutDir || '/tmp' : browseDir || '/tmp'}
        title={remoteBrowserTarget === 'sched' ? 'Select Remote VPS Schedule Directory' : 'Select Remote VPS Vault Directory'}
        onSelect={(remotePath) => {
          if (remoteBrowserTarget === 'sched') {
            setSOutDir(remotePath);
            setSchedPathLocation('remote_vps');
          } else {
            setBrowseDir(remotePath);
            setVaultPathLocation('remote_vps');
            scanFolder(remotePath, 'remote_vps');
          }
        }}
        onClose={() => setRemoteBrowserTarget(null)}
      />
    </div>
  );
};

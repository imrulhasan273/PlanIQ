import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Database,
  GitBranch,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Server,
  Settings2,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { DBConnectionProfile } from '../../../../types/livedb';
import { BackupCatalog, PgSyncOverview } from '../../../../types/pgbackup';
import { formatLocalDateTime } from '../../../../utils/dateTime';
import { ExecutePgSyncSQL, GetPgSyncOverview, ResetPgDbSyncToStandalone } from '../../../../../wailsjs/go/main/App';
import {
  DynamicTableFilter,
  DynamicColumnFilter,
  DynamicFilterColumn,
  applyDynamicFilters,
  createDefaultDynamicFilter,
  useTablePagination,
} from '../../rbac/components/DynamicTableFilter';

interface DbSyncPanelProps {
  catalog: BackupCatalog | null;
  activeDatabase?: string;
  savedPgProfiles?: DBConnectionProfile[];
}

type SetupTab = 'pub' | 'sub' | 'slot' | 'physical';
type PubScope = 'all_tables' | 'schemas' | 'tables';
type InspectorTab = 'streams' | 'pubsub_tables' | 'wal_conflicts';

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

function qIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function qLit(val: string): string {
  return `'${val.replace(/'/g, "''")}'`;
}

function stateBadgeStyle(syncState: string): React.CSSProperties {
  const s = syncState.toLowerCase();
  if (s === 'synchronized' || s === 'streaming' || s === 'subscribed') {
    return {
      color: 'var(--accent-emerald)',
      borderColor: 'rgba(16, 185, 129, 0.35)',
      background: 'rgba(16, 185, 129, 0.12)',
    };
  }
  if (s === 'catchup' || s === 'configured' || s === 'paused') {
    return {
      color: 'var(--accent-amber)',
      borderColor: 'rgba(245, 158, 11, 0.35)',
      background: 'rgba(245, 158, 11, 0.12)',
    };
  }
  return {
    color: 'var(--text-muted)',
    borderColor: 'var(--border-subtle)',
    background: 'transparent',
  };
}

export const DbSyncPanel: React.FC<DbSyncPanelProps> = ({
  catalog,
  activeDatabase,
  savedPgProfiles = [],
}) => {
  const defaultDb = activeDatabase || catalog?.activeDatabase || 'postgres';
  const [selectedDb, setSelectedDb] = useState<string>(defaultDb);
  const [overview, setOverview] = useState<PgSyncOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [autoRefreshSec, setAutoRefreshSec] = useState<number>(0);

  // Setup Studio & Inspector state
  const [showSetup, setShowSetup] = useState<boolean>(false);
  const [showGuide, setShowGuide] = useState<boolean>(false);
  const [setupTab, setSetupTab] = useState<SetupTab>('pub');
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('streams');
  const [execLoading, setExecLoading] = useState(false);
  const [execMsg, setExecMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [copiedSql, setCopiedSql] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);

  // 1. Publication builder state
  const [pubDb, setPubDb] = useState<string>(defaultDb);
  const [pubName, setPubName] = useState<string>('pub_sync');
  const [pubScope, setPubScope] = useState<PubScope>('all_tables');
  const [pubTargets, setPubTargets] = useState<string>('public');
  const [pubInsert, setPubInsert] = useState(true);
  const [pubUpdate, setPubUpdate] = useState(true);
  const [pubDelete, setPubDelete] = useState(true);
  const [pubTruncate, setPubTruncate] = useState(true);
  const [pubViaRoot, setPubViaRoot] = useState(false);

  // 2. Subscription builder state
  const [subDb, setSubDb] = useState<string>(defaultDb);
  const [subName, setSubName] = useState<string>('sub_sync');
  const [subSameServer, setSubSameServer] = useState<boolean>(true);
  const [subProfileId, setSubProfileId] = useState<string>('');
  const [subHost, setSubHost] = useState<string>('127.0.0.1');
  const [subPort, setSubPort] = useState<string>('5432');
  const [subUser, setSubUser] = useState<string>('postgres');
  const [subPassword, setSubPassword] = useState<string>('');
  const [subSourceDb, setSubSourceDb] = useState<string>(defaultDb);
  const [subPubNames, setSubPubNames] = useState<string>('pub_sync');
  const [subCopyData, setSubCopyData] = useState<boolean>(true);
  const [subCreateSlot, setSubCreateSlot] = useState<boolean>(false);
  const [subSlotName, setSubSlotName] = useState<string>('slot_sub_sync');
  const [subEnabled, setSubEnabled] = useState<boolean>(true);
  const [subSyncCommit, setSubSyncCommit] = useState<string>('off');
  const [subStreaming, setSubStreaming] = useState<string>('off');
  const [subBinary, setSubBinary] = useState<boolean>(false);
  const [subTwoPhase, setSubTwoPhase] = useState<boolean>(false);

  // 3. Slot builder state
  const [slotName, setSlotName] = useState<string>('slot_sync_01');
  const [slotType, setSlotType] = useState<'logical' | 'physical'>('logical');
  const [slotPlugin, setSlotPlugin] = useState<string>('pgoutput');
  const [slotDb, setSlotDb] = useState<string>(defaultDb);
  const [slotTemp, setSlotTemp] = useState<boolean>(false);

  // 4. Physical streaming config generator state
  const [physPrimaryHost, setPhysPrimaryHost] = useState<string>('10.0.0.10');
  const [physReplUser, setPhysReplUser] = useState<string>('replicator');
  const [physReplCidr, setPhysReplCidr] = useState<string>('10.0.0.0/24');
  const [physStandbyName, setPhysStandbyName] = useState<string>('standby1');
  const [physSyncMode, setPhysSyncMode] = useState<'async' | 'sync'>('async');
  const [physDataDir, setPhysDataDir] = useState<string>('/var/lib/postgresql/17/main');
  const [physSlotName, setPhysSlotName] = useState<string>('standby1_slot');

  const [dbFilters, setDbFilters] = useState<DynamicColumnFilter[]>(() => [
    createDefaultDynamicFilter('__any__'),
  ]);
  const [subRelFilters, setSubRelFilters] = useState<DynamicColumnFilter[]>(() => [
    createDefaultDynamicFilter('__any__'),
  ]);
  const [pubTableFilters, setPubTableFilters] = useState<DynamicColumnFilter[]>(() => [
    createDefaultDynamicFilter('__any__'),
  ]);

  const loadSyncOverview = useCallback(async (dbName: string) => {
    setLoading(true);
    setError(null);
    try {
      const data = await GetPgSyncOverview(dbName);
      setOverview(data);
    } catch (e: any) {
      setError(e?.message || String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadSyncOverview(selectedDb);
  }, [selectedDb, loadSyncOverview]);

  useEffect(() => {
    if (!autoRefreshSec) return;
    const id = setInterval(() => {
      loadSyncOverview(selectedDb);
    }, autoRefreshSec * 1000);
    return () => clearInterval(id);
  }, [autoRefreshSec, selectedDb, loadSyncOverview]);

  const runSyncSQL = async (targetDb: string, sqlText: string) => {
    setExecLoading(true);
    setExecMsg(null);
    try {
      const res = await ExecutePgSyncSQL(targetDb, sqlText);
      setExecMsg({ ok: true, text: res || 'Executed successfully.' });
      await loadSyncOverview(selectedDb);
    } catch (e: any) {
      setExecMsg({ ok: false, text: e?.message || String(e) });
    } finally {
      setExecLoading(false);
    }
  };

  const handleResetStandalone = async () => {
    setExecLoading(true);
    setExecMsg(null);
    try {
      const msg = await ResetPgDbSyncToStandalone(selectedDb, true);
      setExecMsg({ ok: true, text: msg });
      setConfirmReset(false);
      await loadSyncOverview(selectedDb);
    } catch (e: any) {
      setExecMsg({ ok: false, text: e?.message || String(e) });
    } finally {
      setExecLoading(false);
    }
  };

  // Generated Publication SQL
  const pubSql = useMemo(() => {
    const name = qIdent(pubName.trim() || 'pub_sync');
    let scopeClause = 'FOR ALL TABLES';
    if (pubScope === 'schemas') {
      const items = pubTargets
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map(qIdent);
      scopeClause = items.length > 0 ? `FOR TABLES IN SCHEMA ${items.join(', ')}` : 'FOR ALL TABLES';
    } else if (pubScope === 'tables') {
      const items = pubTargets
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((t) => {
          const dot = t.indexOf('.');
          return dot !== -1 ? `${qIdent(t.slice(0, dot))}.${qIdent(t.slice(dot + 1))}` : qIdent(t);
        });
      scopeClause = items.length > 0 ? `FOR TABLE ${items.join(', ')}` : 'FOR ALL TABLES';
    }

    const ops: string[] = [];
    if (pubInsert) ops.push('insert');
    if (pubUpdate) ops.push('update');
    if (pubDelete) ops.push('delete');
    if (pubTruncate) ops.push('truncate');

    const withOpts: string[] = [`publish = '${ops.join(', ')}'`];
    if (pubViaRoot) withOpts.push('publish_via_partition_root = true');

    return `CREATE PUBLICATION ${name}\n  ${scopeClause}\n  WITH (${withOpts.join(', ')});`;
  }, [pubName, pubScope, pubTargets, pubInsert, pubUpdate, pubDelete, pubTruncate, pubViaRoot]);

  // Generated Subscription SQL
  const subSql = useMemo(() => {
    const name = qIdent(subName.trim() || 'sub_sync');
    const pubs = subPubNames
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map(qIdent);
    const pubList = pubs.length > 0 ? pubs.join(', ') : 'pub_sync';

    const connParts = [
      `host=${subHost.trim() || '127.0.0.1'}`,
      `port=${subPort.trim() || '5432'}`,
      `dbname=${subSourceDb.trim() || 'postgres'}`,
      `user=${subUser.trim() || 'postgres'}`,
    ];
    if (subPassword.trim()) {
      connParts.push(`password=${subPassword.trim()}`);
    }

    const withOpts: string[] = [
      `copy_data = ${subCopyData}`,
      `create_slot = ${subSameServer ? false : subCreateSlot}`,
      `enabled = ${subEnabled}`,
      `synchronous_commit = '${subSyncCommit}'`,
    ];
    const effectiveSlot = (subSlotName.trim() || `slot_${subName.trim() || 'sub_sync'}`);
    if (subSameServer || !subCreateSlot || subSlotName.trim()) {
      withOpts.push(`slot_name = ${qLit(effectiveSlot)}`);
    }
    if (subStreaming !== 'off') {
      withOpts.push(`streaming = ${subStreaming === 'parallel' ? 'parallel' : 'on'}`);
    }
    if (subBinary) withOpts.push('binary = true');
    if (subTwoPhase) withOpts.push('two_phase = true');

    return `CREATE SUBSCRIPTION ${name}\n  CONNECTION ${qLit(connParts.join(' '))}\n  PUBLICATION ${pubList}\n  WITH (${withOpts.join(', ')});`;
  }, [
    subName,
    subPubNames,
    subHost,
    subPort,
    subSourceDb,
    subUser,
    subPassword,
    subCopyData,
    subCreateSlot,
    subSameServer,
    subSlotName,
    subEnabled,
    subSyncCommit,
    subStreaming,
    subBinary,
    subTwoPhase,
  ]);

  // Generated Slot SQL
  const slotSql = useMemo(() => {
    const sName = qLit(slotName.trim() || 'slot_sync_01');
    if (slotType === 'physical') {
      return `SELECT pg_create_physical_replication_slot(${sName}, true, ${slotTemp});`;
    }
    return `SELECT pg_create_logical_replication_slot(${sName}, ${qLit(slotPlugin.trim() || 'pgoutput')}, ${slotTemp});`;
  }, [slotName, slotType, slotPlugin, slotTemp]);

  // Generated Physical Streaming Config
  const physicalConfigText = useMemo(() => {
    const syncNames = physSyncMode === 'sync' ? `'${physStandbyName}'` : `''`;
    return `# ─── 1. Primary: postgresql.conf ─────────────────────────────────────────
wal_level = replica                 # (or 'logical' if also using Pub/Sub)
max_wal_senders = 10
max_replication_slots = 10
wal_keep_size = '1GB'
synchronous_commit = ${physSyncMode === 'sync' ? 'on' : 'local'}
synchronous_standby_names = ${syncNames}

# ─── 2. Primary: pg_hba.conf ─────────────────────────────────────────────
host  replication  ${physReplUser}  ${physReplCidr}  scram-sha-256

# ─── 3. Primary SQL (create replication role & slot) ─────────────────────
CREATE ROLE ${qIdent(physReplUser)} WITH REPLICATION LOGIN PASSWORD 'CHANGE_ME';
SELECT pg_create_physical_replication_slot(${qLit(physSlotName)});

# ─── 4. Standby Shell (pg_basebackup -R writes standby.signal + conninfo) ─
pg_basebackup -h ${physPrimaryHost} -p 5432 -U ${physReplUser} \\
  -D ${physDataDir} -Fp -Xs -P -R -S ${physSlotName}`;
  }, [physPrimaryHost, physReplUser, physReplCidr, physStandbyName, physSyncMode, physDataDir, physSlotName]);

  const activeSetupSql =
    setupTab === 'pub'
      ? pubSql
      : setupTab === 'sub'
        ? subSql
        : setupTab === 'slot'
          ? slotSql
          : physicalConfigText;

  const dbFilterCols = useMemo<DynamicFilterColumn[]>(
    () => [
      { id: '__any__', label: 'All Columns', placeholder: 'Filter DBs by name, sync type, state, target...' },
      { id: 'database', label: 'Database' },
      { id: 'syncType', label: 'Sync Type', options: ['Physical + Logical', 'Physical Streaming (Cluster)', 'Logical Publisher', 'Logical Subscriber', 'Standby (Physical Replay)', 'Standalone (No Active Sync)'] },
      { id: 'syncState', label: 'Sync State', options: ['Synchronized', 'Streaming', 'Catchup', 'Configured', 'Subscribed', 'Standalone', 'Paused'] },
      { id: 'syncMode', label: 'Mode', options: ['sync', 'async', 'logical', 'replay', 'none'] },
      { id: 'targets', label: 'Targets / Slots' },
    ],
    [],
  );

  const filteredDbs = useMemo(
    () =>
      applyDynamicFilters(overview?.databases ?? [], dbFilters, dbFilterCols, (d, colId) => {
        if (colId === 'database') return d.database;
        if (colId === 'syncType') return d.syncType;
        if (colId === 'syncState') return d.syncState;
        if (colId === 'syncMode') return d.syncMode;
        if (colId === 'targets') return (d.targets ?? []).join(' ');
        return `${d.database} ${d.syncType} ${d.syncState} ${d.syncMode} ${(d.targets ?? []).join(' ')}`;
      }),
    [overview?.databases, dbFilters, dbFilterCols],
  );

  const dbPagination = useTablePagination(filteredDbs);

  const subRelFilterCols = useMemo<DynamicFilterColumn[]>(
    () => [
      { id: '__any__', label: 'All Columns', placeholder: 'Filter by subscription, schema, table, state...' },
      { id: 'subName', label: 'Subscription' },
      { id: 'table', label: 'Table' },
      { id: 'syncState', label: 'Sync State', options: ['Ready (Streaming)', 'Synchronized', 'Copying Data', 'Initializing', 'Finished Copy'] },
    ],
    [],
  );

  const filteredSubRels = useMemo(
    () =>
      applyDynamicFilters(overview?.subTableSyncs ?? [], subRelFilters, subRelFilterCols, (r, colId) => {
        if (colId === 'subName') return r.subName;
        if (colId === 'table') return `${r.schema}.${r.tableName}`;
        if (colId === 'syncState') return r.syncState;
        return `${r.subName} ${r.schema}.${r.tableName} ${r.syncState}`;
      }),
    [overview?.subTableSyncs, subRelFilters, subRelFilterCols],
  );
  const subRelPagination = useTablePagination(filteredSubRels);

  const pubTableFilterCols = useMemo<DynamicFilterColumn[]>(
    () => [
      { id: '__any__', label: 'All Columns', placeholder: 'Filter by publication, table, replica identity...' },
      { id: 'pubName', label: 'Publication' },
      { id: 'table', label: 'Table' },
      { id: 'replicaIdentity', label: 'Replica Identity', options: ['default', 'full', 'index', 'nothing'] },
      { id: 'pk', label: 'Primary Key', options: ['Has PK', 'Missing PK'] },
    ],
    [],
  );

  const filteredPubTables = useMemo(
    () =>
      applyDynamicFilters(overview?.publishedTables ?? [], pubTableFilters, pubTableFilterCols, (t, colId) => {
        if (colId === 'pubName') return t.pubName;
        if (colId === 'table') return `${t.schema}.${t.tableName}`;
        if (colId === 'replicaIdentity') return t.replicaIdentity;
        if (colId === 'pk') return t.hasPrimaryKey ? 'Has PK' : 'Missing PK';
        return `${t.pubName} ${t.schema}.${t.tableName} ${t.replicaIdentity} ${t.hasPrimaryKey ? 'Has PK' : 'Missing PK'} ${t.warning ?? ''}`;
      }),
    [overview?.publishedTables, pubTableFilters, pubTableFilterCols],
  );
  const pubTablePagination = useTablePagination(filteredPubTables);

  const missingPkCount = useMemo(
    () => (overview?.publishedTables ?? []).filter((t) => Boolean(t.warning)).length,
    [overview?.publishedTables],
  );
  const totalSubErrors = useMemo(
    () => (overview?.subErrors ?? []).reduce((acc, s) => acc + s.applyErrorCount + s.syncErrorCount, 0),
    [overview?.subErrors],
  );
  const totalConflicts = useMemo(
    () => (overview?.dbConflicts ?? []).reduce((acc, c) => acc + c.totalConflicts, 0),
    [overview?.dbConflicts],
  );

  const databases = catalog?.databases ?? [];

  return (
    <div style={{ height: '100%', minHeight: 0, overflowY: 'auto' }}>
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {/* Top Toolbar */}
      <div className="rbac-card" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <Activity size={15} style={{ color: 'var(--accent-cyan)' }} />
        <span style={{ fontSize: 13, fontWeight: 700 }}>
          PostgreSQL Replication &amp; DB Sync Monitor
        </span>

        {overview && (
          <span
            className="rbac-badge"
            style={{
              border: '1px solid',
              ...(overview.isInRecovery
                ? { color: 'var(--accent-amber)', borderColor: 'rgba(245,158,11,0.4)', background: 'rgba(245,158,11,0.12)' }
                : { color: 'var(--accent-cyan)', borderColor: 'rgba(56,189,248,0.4)', background: 'rgba(56,189,248,0.12)' }),
            }}
          >
            {overview.serverRole}
          </span>
        )}

        <div className="rbac-spacer" />

        <button
          type="button"
          className={`rbac-btn ${showGuide ? 'rbac-btn-primary' : ''}`}
          onClick={() => setShowGuide(true)}
        >
          <span>Step-by-Step Guide</span>
        </button>

        <button
          type="button"
          className={`rbac-btn ${showSetup ? 'rbac-btn-primary' : ''}`}
          onClick={() => setShowSetup((v) => !v)}
        >
          <Settings2 size={12} />
          <span>{showSetup ? 'Hide Setup Studio' : 'Pub/Sub & Sync Setup'}</span>
        </button>

        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: 'var(--text-muted)' }}>
          <span>Inspect DB:</span>
          <select
            className="rbac-select"
            value={selectedDb}
            onChange={(e) => setSelectedDb(e.target.value)}
            style={{ minWidth: 120 }}
          >
            {(databases.length > 0 ? databases.map((d) => d.name) : [selectedDb]).map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>

        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: 'var(--text-muted)' }}>
          <span>Auto:</span>
          <select
            className="rbac-select"
            value={autoRefreshSec}
            onChange={(e) => setAutoRefreshSec(Number(e.target.value))}
          >
            <option value={0}>Off</option>
            <option value={3}>3s</option>
            <option value={5}>5s</option>
            <option value={10}>10s</option>
          </select>
        </label>

        <button
          type="button"
          className={`rbac-btn ${loading ? 'rbac-btn-reloading' : ''}`}
          disabled={loading}
          onClick={() => loadSyncOverview(selectedDb)}
        >
          <RefreshCw size={12} className={loading ? 'rbac-spin' : ''} />
          <span>{loading ? 'Refreshing…' : 'Refresh'}</span>
        </button>

        {confirmReset ? (
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <button
              type="button"
              className="rbac-btn rbac-btn-danger"
              disabled={execLoading}
              onClick={handleResetStandalone}
              title={`Drop all publications/subscriptions on ${selectedDb}, drop replication slots, and stage wal_level = 'replica'`}
            >
              <Trash2 size={12} />
              <span>{execLoading ? 'Resetting…' : 'Confirm Reset'}</span>
            </button>
            <button
              type="button"
              className="rbac-btn"
              disabled={execLoading}
              onClick={() => setConfirmReset(false)}
            >
              Cancel
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="rbac-btn rbac-btn-danger"
            disabled={execLoading}
            onClick={() => setConfirmReset(true)}
            title={`Reset ${selectedDb} back to Standalone: drop pubs/subs, drop replication slots, and stage wal_level = replica`}
          >
            <Trash2 size={12} />
            <span>Reset to Standalone</span>
          </button>
        )}
      </div>

      {error && (
        <div className="rbac-empty-error-box" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <AlertTriangle size={14} />
          <span>{error}</span>
        </div>
      )}

      {/* wal_level != logical helper banner */}
      {overview && overview.walLevel !== 'logical' && !overview.isInRecovery && (
        <div
          className="rbac-card"
          style={{
            borderColor: 'var(--accent-amber)',
            background: 'rgba(245, 158, 11, 0.08)',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <AlertTriangle size={15} style={{ color: 'var(--accent-amber)', flexShrink: 0 }} />
            <div style={{ flex: 1, minWidth: 240, fontSize: 12 }}>
              <strong>Logical Replication (Pub/Sub) requires <code className="rbac-mono">wal_level = logical</code></strong> — currently{' '}
              <code className="rbac-mono">{overview.walLevel}</code>. Apply <code className="rbac-mono">ALTER SYSTEM</code> and restart PostgreSQL to enable Pub/Sub.
            </div>
            <button
              type="button"
              className="rbac-btn"
              disabled={execLoading}
              onClick={() =>
                runSyncSQL(
                  'postgres',
                  `ALTER SYSTEM SET wal_level = 'logical';\nALTER SYSTEM SET max_replication_slots = 10;\nALTER SYSTEM SET max_wal_senders = 10;`,
                )
              }
            >
              <Play size={11} />
              <span>Stage wal_level = logical (Restart Required)</span>
            </button>
          </div>
          <div style={{ fontSize: 11, color: 'var(--text-muted)', paddingLeft: 25, lineHeight: 1.5 }}>
            <strong>Restart commands:</strong>{' '}
            macOS EDB: <code className="rbac-mono">cd /tmp && sudo -u postgres /Library/PostgreSQL/14/bin/pg_ctl -D /Library/PostgreSQL/14/data restart</code> ·{' '}
            macOS Brew: <code className="rbac-mono">brew services restart postgresql@17</code> ·{' '}
            Ubuntu/AlmaLinux: <code className="rbac-mono">sudo systemctl restart postgresql</code>
          </div>
        </div>
      )}

      {/* Cluster WAL Posture Summary */}
      {overview && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 10 }}>
          <div className="rbac-card" style={{ padding: '10px 12px' }}>
            <div style={{ fontSize: 10.5, color: 'var(--text-dim)', fontWeight: 700 }}>WAL LEVEL</div>
            <div className="rbac-mono" style={{ fontSize: 14, fontWeight: 700, marginTop: 2, color: overview.walLevel === 'logical' ? 'var(--accent-emerald)' : 'var(--accent-cyan)' }}>
              {overview.walLevel || '—'}
            </div>
            <div style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 2 }}>
              {overview.walLevel === 'logical'
                ? 'Supports Physical + Logical'
                : overview.walLevel === 'replica'
                  ? 'Supports Physical Streaming'
                  : 'Minimal (no streaming)'}
            </div>
          </div>

          <div className="rbac-card" style={{ padding: '10px 12px' }}>
            <div style={{ fontSize: 10.5, color: 'var(--text-dim)', fontWeight: 700 }}>SYNC COMMIT / STANDBYS</div>
            <div className="rbac-mono" style={{ fontSize: 13, fontWeight: 700, marginTop: 2 }}>
              {overview.synchronousCommit || 'on'}
            </div>
            <div className="rbac-mono" style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 2 }}>
              standbys: {overview.synchronousStandbyNames || '(none — async)'}
            </div>
          </div>

          <div className="rbac-card" style={{ padding: '10px 12px' }}>
            <div style={{ fontSize: 10.5, color: 'var(--text-dim)', fontWeight: 700 }}>CURRENT WAL LSN</div>
            <div className="rbac-mono" style={{ fontSize: 13.5, fontWeight: 700, marginTop: 2, color: 'var(--accent-cyan)' }}>
              {overview.currentWalLsn || '—'}
            </div>
            <div style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 2 }}>
              senders: {overview.senders.length}/{overview.maxWalSenders} · slots: {overview.slots.length}/{overview.maxReplicationSlots}
            </div>
          </div>

          <div className="rbac-card" style={{ padding: '10px 12px' }}>
            <div style={{ fontSize: 10.5, color: 'var(--text-dim)', fontWeight: 700 }}>ACTIVE STREAMS</div>
            <div className="rbac-mono" style={{ fontSize: 14, fontWeight: 700, marginTop: 2, color: (overview.senders.length + overview.activeStreams.length) > 0 ? 'var(--accent-emerald)' : 'var(--text-muted)' }}>
              {overview.senders.length} replicas · {overview.activeStreams.length} streams
            </div>
            <div style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 2 }}>
              pubs: {overview.publications.length} · subs: {overview.subscriptions.length}
            </div>
          </div>

          <div className="rbac-card" style={{ padding: '10px 12px' }}>
            <div style={{ fontSize: 10.5, color: 'var(--text-dim)', fontWeight: 700 }}>WAL DISK &amp; ARCHIVER</div>
            <div className="rbac-mono" style={{ fontSize: 13.5, fontWeight: 700, marginTop: 2, color: overview.walHealth?.failedCount > 0 ? 'var(--accent-amber)' : 'var(--text-main)' }}>
              {overview.walHealth?.walDirBytes > 0 ? `${formatBytes(overview.walHealth.walDirBytes)} (${overview.walHealth.walFileCount})` : '—'}
            </div>
            <div style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 2 }}>
              archive: {overview.walHealth?.archiveMode || 'off'} · ok {overview.walHealth?.archivedCount ?? 0} / fail {overview.walHealth?.failedCount ?? 0}
            </div>
          </div>
        </div>
      )}

      {/* Visual Sync Topology & Health Strip */}
      {overview && (
        <div className="rbac-card" style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 12px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <GitBranch size={13} style={{ color: 'var(--accent-cyan)' }} />
            <span style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-main)' }}>Sync Topology &amp; Health</span>
            <div className="rbac-spacer" />
            {missingPkCount === 0 && totalSubErrors === 0 && totalConflicts === 0 && (overview.walHealth?.failedCount ?? 0) === 0 ? (
              <span className="rbac-badge" style={{ color: 'var(--accent-emerald)', border: '1px solid rgba(16,185,129,0.35)', background: 'rgba(16,185,129,0.1)' }}>
                All Replication Checks Healthy
              </span>
            ) : (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {missingPkCount > 0 && (
                  <button
                    type="button"
                    className="rbac-btn"
                    style={{ padding: '2px 8px', fontSize: 11, borderColor: 'var(--accent-amber)', color: 'var(--accent-amber)' }}
                    onClick={() => setInspectorTab('pubsub_tables')}
                  >
                    <AlertTriangle size={11} /> {missingPkCount} Published Table(s) Missing PK
                  </button>
                )}
                {(totalSubErrors > 0 || totalConflicts > 0 || (overview.walHealth?.failedCount ?? 0) > 0) && (
                  <button
                    type="button"
                    className="rbac-btn"
                    style={{ padding: '2px 8px', fontSize: 11, borderColor: 'var(--accent-red)', color: 'var(--accent-red)' }}
                    onClick={() => setInspectorTab('wal_conflicts')}
                  >
                    <AlertTriangle size={11} /> Errors/Conflicts: {totalSubErrors + totalConflicts + (overview.walHealth?.failedCount ?? 0)}
                  </button>
                )}
              </div>
            )}
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            {overview.walReceiver && (
              <div className="rbac-badge" style={{ padding: '4px 8px', border: '1px solid rgba(245,158,11,0.4)', background: 'rgba(245,158,11,0.08)' }}>
                Upstream {overview.walReceiver.senderHost}:{overview.walReceiver.senderPort} ──[{overview.walReceiver.status}]──▶ This Standby
              </div>
            )}
            {overview.senders.map((s) => (
              <div key={`topo-s-${s.pid}`} className="rbac-badge" style={{ padding: '4px 8px', border: '1px solid rgba(16,185,129,0.4)', background: 'rgba(16,185,129,0.08)' }}>
                Primary ({overview.currentWalLsn || 'WAL'}) ──[{s.applicationName || 'wal'} · {s.syncState} · {formatBytes(s.lagBytes)} lag]──▶ {s.clientAddr}
              </div>
            ))}
            {overview.publications.map((p) => (
              <div key={`topo-p-${p.pubName}`} className="rbac-badge" style={{ padding: '4px 8px', border: '1px solid rgba(56,189,248,0.4)', background: 'rgba(56,189,248,0.08)' }}>
                {p.database} ({p.pubName}) ──▶ Logical Subscribers
              </div>
            ))}
            {overview.subscriptions.map((sub) => (
              <div key={`topo-sub-${sub.subName}`} className="rbac-badge" style={{ padding: '4px 8px', border: '1px solid rgba(56,189,248,0.4)', background: 'rgba(56,189,248,0.08)' }}>
                Publisher ──[{sub.enabled ? 'active' : 'paused'} · {sub.receivedLsn || 'init'}]──▶ {sub.database} ({sub.subName})
              </div>
            ))}
            {!overview.walReceiver && overview.senders.length === 0 && overview.publications.length === 0 && overview.subscriptions.length === 0 && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11.5, color: 'var(--text-dim)' }}>
                <span>No active physical or logical replication links detected.</span>
                {!showSetup && (
                  <button type="button" className="rbac-btn" style={{ padding: '2px 8px', fontSize: 11 }} onClick={() => setShowSetup(true)}>
                    + Open Setup Studio
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Step-by-Step Pub/Sub Guide Modal */}
      {showGuide && (
        <div className="rbac-modal-backdrop" onClick={() => setShowGuide(false)}>
          <div
            className="rbac-modal"
            style={{ maxWidth: 760, maxHeight: '86vh', overflowY: 'auto', padding: 20, gap: 14 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
              <div>
                <h3 style={{ margin: 0, fontSize: 15, fontWeight: 700, color: 'var(--accent-cyan)' }}>
                  Step-by-Step: PostgreSQL Logical Replication (Pub/Sub)
                </h3>
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>
                  Clear breakdown of what runs <strong>100% inside PlanIQ</strong> vs. when <strong>Terminal / Host access</strong> is required.
                </div>
              </div>
              <button type="button" className="rbac-btn" onClick={() => setShowGuide(false)}>
                Close
              </button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, fontSize: 12, lineHeight: 1.55 }}>
              {/* Step 1 */}
              <div className="rbac-card" style={{ padding: '10px 12px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 4 }}>
                  <strong>Step 1 — Enable <code className="rbac-mono">wal_level = logical</code> &amp; Restart PostgreSQL</strong>
                  <span className="rbac-badge" style={{ color: 'var(--accent-amber)', borderColor: 'rgba(245,158,11,0.4)', background: 'rgba(245,158,11,0.12)' }}>
                    Terminal Required (One-Time Only if wal_level != logical)
                  </span>
                </div>
                <div>
                  If <strong>WAL LEVEL</strong> is <code className="rbac-mono">replica</code> or <code className="rbac-mono">minimal</code>:
                  <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                    <li>
                      <strong>Option A (In PlanIQ — recommended):</strong> Click <em>Stage wal_level = logical</em> (runs <code className="rbac-mono">ALTER SYSTEM</code>, which writes to <code className="rbac-mono">postgresql.auto.conf</code> automatically).
                    </li>
                    <li>
                      <strong>Option B (Manual file edit):</strong> Edit <code className="rbac-mono">postgresql.conf</code> (run <code className="rbac-mono">SHOW config_file;</code> to find its path, e.g. <code className="rbac-mono">/Library/PostgreSQL/14/data/postgresql.conf</code>) and set:
                      <code className="rbac-mono"> wal_level = logical</code>, <code className="rbac-mono">max_replication_slots = 10</code>, <code className="rbac-mono">max_wal_senders = 10</code>.
                    </li>
                  </ul>
                  Then restart PostgreSQL once from terminal (PostgreSQL cannot restart itself via SQL):
                </div>
                <pre className="pgb-cli-preview" style={{ marginTop: 6, fontSize: 11 }}>{`# macOS (EDB Installer — run from /tmp so postgres has directory access):
cd /tmp && sudo -u postgres /Library/PostgreSQL/14/bin/pg_ctl -D /Library/PostgreSQL/14/data restart
# Or via launchctl:
sudo launchctl kickstart -k system/com.edb.launchd.postgresql-14

# macOS (Homebrew):
brew services restart postgresql@17

# Ubuntu / AlmaLinux 10:
sudo systemctl restart postgresql

# Windows (PowerShell as Admin):
Restart-Service postgresql*`}</pre>
                <div style={{ fontSize: 11, color: 'var(--accent-emerald)', marginTop: 4 }}>
                  Once <strong>WAL LEVEL</strong> shows <strong>logical</strong>, you do not need to restart again.
                </div>
              </div>

              {/* Step 2 */}
              <div className="rbac-card" style={{ padding: '10px 12px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 4 }}>
                  <strong>Step 2 — Ensure Target DB Has Matching Table Schemas</strong>
                  <span className="rbac-badge" style={{ color: 'var(--accent-emerald)', borderColor: 'rgba(16,185,129,0.4)', background: 'rgba(16,185,129,0.12)' }}>
                    100% In PlanIQ (No Terminal)
                  </span>
                </div>
                <div>
                  Logical replication streams row changes (<code className="rbac-mono">INSERT / UPDATE / DELETE</code>), not DDL (<code className="rbac-mono">CREATE TABLE</code>). If the target DB is empty, go to <strong>Direct Clone (Zero-Disk)</strong> → set <strong>Clone Content = Schema Only</strong> → run clone first.
                </div>
              </div>

              {/* Step 3 */}
              <div className="rbac-card" style={{ padding: '10px 12px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 4 }}>
                  <strong>Step 3 — Create Publication (Source DB)</strong>
                  <span className="rbac-badge" style={{ color: 'var(--accent-emerald)', borderColor: 'rgba(16,185,129,0.4)', background: 'rgba(16,185,129,0.12)' }}>
                    100% In PlanIQ (No Terminal)
                  </span>
                </div>
                <div>
                  In <strong>1. Publication (Source)</strong>, pick the Source DB, enter a publication name (e.g. <code className="rbac-mono">pub_sync</code>), choose <code className="rbac-mono">FOR ALL TABLES</code> (or specific schemas/tables), and click <strong>Create Publication</strong>.
                </div>
              </div>

              {/* Step 4 */}
              <div className="rbac-card" style={{ padding: '10px 12px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 4 }}>
                  <strong>Step 4 — Cross-Server Network / <code className="rbac-mono">pg_hba.conf</code> (Cross-Server Only)</strong>
                  <span className="rbac-badge" style={{ color: 'var(--accent-amber)', borderColor: 'rgba(245,158,11,0.4)', background: 'rgba(245,158,11,0.12)' }}>
                    Terminal / Host Only for Remote Servers (Skip for Same-Server)
                  </span>
                </div>
                <div>
                  <strong>Same-Server (localhost DB-to-DB):</strong> Skip this step — no <code className="rbac-mono">pg_hba.conf</code> change needed.<br />
                  <strong>Cross-Server (Remote Host):</strong> Ensure the source server&apos;s <code className="rbac-mono">pg_hba.conf</code> allows the subscriber IP to connect to the source DB (PostgreSQL has no SQL command to edit <code className="rbac-mono">pg_hba.conf</code>), then reload config:
                </div>
                <pre className="pgb-cli-preview" style={{ marginTop: 6, fontSize: 11 }}>{`# On Source Server pg_hba.conf (find path via: SHOW hba_file;):
host    all    imrul    <SUBSCRIBER_IP>/32    scram-sha-256

# Reload without restarting (can also run in SQL):
SELECT pg_reload_conf();`}</pre>
              </div>

              {/* Step 5 */}
              <div className="rbac-card" style={{ padding: '10px 12px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 4 }}>
                  <strong>Step 5 — Create Subscription (Target DB)</strong>
                  <span className="rbac-badge" style={{ color: 'var(--accent-emerald)', borderColor: 'rgba(16,185,129,0.4)', background: 'rgba(16,185,129,0.12)' }}>
                    100% In PlanIQ (No Terminal)
                  </span>
                </div>
                <div>In <strong>2. Subscription (Target)</strong>, pick Target DB, Source DB, and Publication name:</div>
                <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                  <li>
                    <strong>Same-Server DB-to-DB:</strong> Keep <em>Same-Server Mode</em> checked (<code className="rbac-mono">create_slot = false</code>), click <strong>Step 1: Create Slot on Source</strong>, then click <strong>Create Subscription</strong>.
                  </li>
                  <li>
                    <strong>Cross-Server (Remote):</strong> Uncheck <em>Same-Server Mode</em>, keep <code className="rbac-mono">create_slot</code> checked, enter the remote host/port/user/password, and click <strong>Create Subscription</strong>.
                  </li>
                </ul>
              </div>

              {/* Step 6 */}
              <div className="rbac-card" style={{ padding: '10px 12px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 4 }}>
                  <strong>Step 6 — Monitor, Pause, Refresh, or Reset</strong>
                  <span className="rbac-badge" style={{ color: 'var(--accent-emerald)', borderColor: 'rgba(16,185,129,0.4)', background: 'rgba(16,185,129,0.12)' }}>
                    100% In PlanIQ (No Terminal)
                  </span>
                </div>
                <div>
                  Click <strong>Refresh</strong> (or enable <strong>Auto: 3s</strong>) to view <strong>Streaming</strong> status, active <strong>WAL Senders</strong>, <strong>Replication Slots</strong>, and LSN lag. Use inline <strong>Pause / Enable / Refresh / Drop</strong> or <strong>Reset to Standalone</strong> anytime.
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Pub/Sub & Replication Setup Studio */}
      {showSetup && (
        <div className="rbac-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Settings2 size={14} style={{ color: 'var(--accent-cyan)' }} />
            <span className="rbac-section-title">Pub/Sub &amp; Replication Setup Studio</span>
            <div className="rbac-spacer" />
            {(
              [
                { key: 'pub', label: '1. Publication (Source)' },
                { key: 'sub', label: '2. Subscription (Target)' },
                { key: 'slot', label: '3. Replication Slots' },
                { key: 'physical', label: '4. Physical Standby Config' },
              ] as const
            ).map((t) => (
              <button
                key={t.key}
                type="button"
                className={`rbac-btn ${setupTab === t.key ? 'rbac-btn-primary' : ''}`}
                onClick={() => {
                  setSetupTab(t.key);
                  setExecMsg(null);
                }}
              >
                {t.label}
              </button>
            ))}
          </div>

          {/* Tab 1: Publication Builder */}
          {setupTab === 'pub' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 8 }}>
                <div className="pgb-field">
                  <label className="pgb-field-label">Source Database</label>
                  <select className="rbac-select" value={pubDb} onChange={(e) => setPubDb(e.target.value)}>
                    {(databases.length > 0 ? databases.map((d) => d.name) : [pubDb]).map((d) => (
                      <option key={d} value={d}>{d}</option>
                    ))}
                  </select>
                </div>
                <div className="pgb-field">
                  <label className="pgb-field-label">Publication Name</label>
                  <input
                    className="rbac-input rbac-mono"
                    value={pubName}
                    onChange={(e) => setPubName(e.target.value)}
                    placeholder="pub_sync"
                  />
                </div>
                <div className="pgb-field">
                  <label className="pgb-field-label">Scope</label>
                  <select className="rbac-select" value={pubScope} onChange={(e) => setPubScope(e.target.value as PubScope)}>
                    <option value="all_tables">FOR ALL TABLES</option>
                    <option value="schemas">FOR TABLES IN SCHEMA (PG 15+)</option>
                    <option value="tables">FOR TABLE (Specific Tables)</option>
                  </select>
                </div>
                {pubScope !== 'all_tables' && (
                  <div className="pgb-field">
                    <label className="pgb-field-label">
                      {pubScope === 'schemas' ? 'Schemas (comma-separated)' : 'Tables (schema.table, ...)'}
                    </label>
                    <input
                      className="rbac-input rbac-mono"
                      value={pubTargets}
                      onChange={(e) => setPubTargets(e.target.value)}
                      placeholder={pubScope === 'schemas' ? 'public, sales' : 'public.orders, public.users'}
                    />
                  </div>
                )}
              </div>

              <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', fontSize: 12 }}>
                <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)' }}>DML Events:</span>
                <label style={{ display: 'inline-flex', gap: 5, alignItems: 'center' }}>
                  <input type="checkbox" checked={pubInsert} onChange={(e) => setPubInsert(e.target.checked)} /> INSERT
                </label>
                <label style={{ display: 'inline-flex', gap: 5, alignItems: 'center' }}>
                  <input type="checkbox" checked={pubUpdate} onChange={(e) => setPubUpdate(e.target.checked)} /> UPDATE
                </label>
                <label style={{ display: 'inline-flex', gap: 5, alignItems: 'center' }}>
                  <input type="checkbox" checked={pubDelete} onChange={(e) => setPubDelete(e.target.checked)} /> DELETE
                </label>
                <label style={{ display: 'inline-flex', gap: 5, alignItems: 'center' }}>
                  <input type="checkbox" checked={pubTruncate} onChange={(e) => setPubTruncate(e.target.checked)} /> TRUNCATE
                </label>
                <label style={{ display: 'inline-flex', gap: 5, alignItems: 'center', marginLeft: 8 }}>
                  <input type="checkbox" checked={pubViaRoot} onChange={(e) => setPubViaRoot(e.target.checked)} /> publish_via_partition_root
                </label>
              </div>
            </div>
          )}

          {/* Tab 2: Subscription Builder */}
          {setupTab === 'sub' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 8 }}>
                <div className="pgb-field">
                  <label className="pgb-field-label">Target (Subscriber) DB</label>
                  <select className="rbac-select" value={subDb} onChange={(e) => setSubDb(e.target.value)}>
                    {(databases.length > 0 ? databases.map((d) => d.name) : [subDb]).map((d) => (
                      <option key={d} value={d}>{d}</option>
                    ))}
                  </select>
                </div>
                <div className="pgb-field">
                  <label className="pgb-field-label">Subscription Name</label>
                  <input className="rbac-input rbac-mono" value={subName} onChange={(e) => setSubName(e.target.value)} />
                </div>
                <div className="pgb-field">
                  <label className="pgb-field-label">Source DB (Publisher)</label>
                  <select className="rbac-select" value={subSourceDb} onChange={(e) => setSubSourceDb(e.target.value)}>
                    {(databases.length > 0 ? databases.map((d) => d.name) : [subSourceDb]).map((d) => (
                      <option key={d} value={d}>{d}</option>
                    ))}
                  </select>
                </div>
                <div className="pgb-field">
                  <label className="pgb-field-label">Publications (comma-sep)</label>
                  <input className="rbac-input rbac-mono" value={subPubNames} onChange={(e) => setSubPubNames(e.target.value)} />
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8 }}>
                <div className="pgb-field">
                  <label className="pgb-field-label">Load Source Profile</label>
                  <select
                    className="rbac-select"
                    value={subProfileId}
                    onChange={(e) => {
                      const id = e.target.value;
                      setSubProfileId(id);
                      const p = savedPgProfiles.find((x) => x.id === id);
                      if (p) {
                        setSubHost(p.server);
                        setSubPort(String(p.port || 5432));
                        setSubUser(p.username || 'postgres');
                        if (p.database) setSubSourceDb(p.database);
                      }
                    }}
                  >
                    <option value="">Custom / Localhost</option>
                    {savedPgProfiles.map((p) => (
                      <option key={p.id} value={p.id}>{p.name} ({p.server})</option>
                    ))}
                  </select>
                </div>
                <div className="pgb-field">
                  <label className="pgb-field-label">Source Host</label>
                  <input className="rbac-input rbac-mono" value={subHost} onChange={(e) => setSubHost(e.target.value)} />
                </div>
                <div className="pgb-field">
                  <label className="pgb-field-label">Port</label>
                  <input className="rbac-input rbac-mono" value={subPort} onChange={(e) => setSubPort(e.target.value)} />
                </div>
                <div className="pgb-field">
                  <label className="pgb-field-label">User</label>
                  <input className="rbac-input rbac-mono" value={subUser} onChange={(e) => setSubUser(e.target.value)} />
                </div>
                <div className="pgb-field">
                  <label className="pgb-field-label">Password (optional)</label>
                  <input type="password" className="rbac-input rbac-mono" value={subPassword} onChange={(e) => setSubPassword(e.target.value)} placeholder="pgpass / trust if blank" />
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8 }}>
                <div className="pgb-field">
                  <label className="pgb-field-label">synchronous_commit</label>
                  <select className="rbac-select" value={subSyncCommit} onChange={(e) => setSubSyncCommit(e.target.value)}>
                    <option value="off">off (Fastest Async)</option>
                    <option value="local">local</option>
                    <option value="remote_write">remote_write</option>
                    <option value="remote_apply">remote_apply</option>
                    <option value="on">on</option>
                  </select>
                </div>
                <div className="pgb-field">
                  <label className="pgb-field-label">streaming</label>
                  <select className="rbac-select" value={subStreaming} onChange={(e) => setSubStreaming(e.target.value)}>
                    <option value="off">off</option>
                    <option value="on">on (PG 14+)</option>
                    <option value="parallel">parallel (PG 16+)</option>
                  </select>
                </div>
                <div className="pgb-field">
                  <label className="pgb-field-label">slot_name</label>
                  <input className="rbac-input rbac-mono" value={subSlotName} onChange={(e) => setSubSlotName(e.target.value)} placeholder="auto / slot_sub_sync" />
                </div>
              </div>

              <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'center', fontSize: 12 }}>
                <label style={{ display: 'inline-flex', gap: 5, alignItems: 'center' }} title="PostgreSQL requires pre-creating the logical slot on the source DB when subscribing on the same server">
                  <input type="checkbox" checked={subSameServer} onChange={(e) => setSubSameServer(e.target.checked)} />
                  <span><strong>Same-Server Mode</strong> (create_slot=false)</span>
                </label>
                {!subSameServer && (
                  <label style={{ display: 'inline-flex', gap: 5, alignItems: 'center' }}>
                    <input type="checkbox" checked={subCreateSlot} onChange={(e) => setSubCreateSlot(e.target.checked)} /> create_slot
                  </label>
                )}
                <label style={{ display: 'inline-flex', gap: 5, alignItems: 'center' }}>
                  <input type="checkbox" checked={subCopyData} onChange={(e) => setSubCopyData(e.target.checked)} /> copy_data
                </label>
                <label style={{ display: 'inline-flex', gap: 5, alignItems: 'center' }}>
                  <input type="checkbox" checked={subEnabled} onChange={(e) => setSubEnabled(e.target.checked)} /> enabled
                </label>
                <label style={{ display: 'inline-flex', gap: 5, alignItems: 'center' }}>
                  <input type="checkbox" checked={subBinary} onChange={(e) => setSubBinary(e.target.checked)} /> binary (PG 14+)
                </label>
                <label style={{ display: 'inline-flex', gap: 5, alignItems: 'center' }}>
                  <input type="checkbox" checked={subTwoPhase} onChange={(e) => setSubTwoPhase(e.target.checked)} /> two_phase (PG 15+)
                </label>
              </div>
            </div>
          )}

          {/* Tab 3: Replication Slots */}
          {setupTab === 'slot' && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 8 }}>
              <div className="pgb-field">
                <label className="pgb-field-label">Slot Type</label>
                <select className="rbac-select" value={slotType} onChange={(e) => setSlotType(e.target.value as 'logical' | 'physical')}>
                  <option value="logical">Logical Replication Slot</option>
                  <option value="physical">Physical Replication Slot</option>
                </select>
              </div>
              <div className="pgb-field">
                <label className="pgb-field-label">Slot Name</label>
                <input className="rbac-input rbac-mono" value={slotName} onChange={(e) => setSlotName(e.target.value)} />
              </div>
              {slotType === 'logical' && (
                <>
                  <div className="pgb-field">
                    <label className="pgb-field-label">Target Database</label>
                    <select className="rbac-select" value={slotDb} onChange={(e) => setSlotDb(e.target.value)}>
                      {(databases.length > 0 ? databases.map((d) => d.name) : [slotDb]).map((d) => (
                        <option key={d} value={d}>{d}</option>
                      ))}
                    </select>
                  </div>
                  <div className="pgb-field">
                    <label className="pgb-field-label">Output Plugin</label>
                    <select className="rbac-select" value={slotPlugin} onChange={(e) => setSlotPlugin(e.target.value)}>
                      <option value="pgoutput">pgoutput (Built-in)</option>
                      <option value="test_decoding">test_decoding</option>
                      <option value="wal2json">wal2json</option>
                    </select>
                  </div>
                </>
              )}
              <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 12, paddingTop: 16 }}>
                <input type="checkbox" checked={slotTemp} onChange={(e) => setSlotTemp(e.target.checked)} /> Temporary Slot
              </label>
            </div>
          )}

          {/* Tab 4: Physical Standby Config Generator */}
          {setupTab === 'physical' && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 8 }}>
              <div className="pgb-field">
                <label className="pgb-field-label">Primary Host / IP</label>
                <input className="rbac-input rbac-mono" value={physPrimaryHost} onChange={(e) => setPhysPrimaryHost(e.target.value)} />
              </div>
              <div className="pgb-field">
                <label className="pgb-field-label">Replication User</label>
                <input className="rbac-input rbac-mono" value={physReplUser} onChange={(e) => setPhysReplUser(e.target.value)} />
              </div>
              <div className="pgb-field">
                <label className="pgb-field-label">Allowed Standby CIDR</label>
                <input className="rbac-input rbac-mono" value={physReplCidr} onChange={(e) => setPhysReplCidr(e.target.value)} />
              </div>
              <div className="pgb-field">
                <label className="pgb-field-label">Sync Mode</label>
                <select className="rbac-select" value={physSyncMode} onChange={(e) => setPhysSyncMode(e.target.value as 'async' | 'sync')}>
                  <option value="async">Async Streaming</option>
                  <option value="sync">Synchronous Standby</option>
                </select>
              </div>
              <div className="pgb-field">
                <label className="pgb-field-label">Standby Name</label>
                <input className="rbac-input rbac-mono" value={physStandbyName} onChange={(e) => setPhysStandbyName(e.target.value)} />
              </div>
              <div className="pgb-field">
                <label className="pgb-field-label">Physical Slot Name</label>
                <input className="rbac-input rbac-mono" value={physSlotName} onChange={(e) => setPhysSlotName(e.target.value)} />
              </div>
              <div className="pgb-field">
                <label className="pgb-field-label">Standby PGDATA</label>
                <input className="rbac-input rbac-mono" value={physDataDir} onChange={(e) => setPhysDataDir(e.target.value)} />
              </div>
            </div>
          )}

          {/* SQL / Config Preview + Actions */}
          <pre className="pgb-cli-preview" style={{ maxHeight: 190 }}>{activeSetupSql}</pre>

          {execMsg && (
            <div
              className={execMsg.ok ? 'rbac-card' : 'rbac-empty-error-box'}
              style={
                execMsg.ok
                  ? { borderColor: 'rgba(16,185,129,0.4)', background: 'rgba(16,185,129,0.08)', color: 'var(--accent-emerald)', display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }
                  : { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }
              }
            >
              {execMsg.ok ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
              <span>{execMsg.text}</span>
            </div>
          )}

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
            <button
              type="button"
              className="rbac-btn"
              onClick={() => {
                navigator?.clipboard?.writeText?.(activeSetupSql);
                setCopiedSql(true);
                setTimeout(() => setCopiedSql(false), 1500);
              }}
            >
              {copiedSql ? <Check size={12} /> : <Copy size={12} />}
              <span>{copiedSql ? 'Copied' : 'Copy'}</span>
            </button>

            {setupTab === 'sub' && subSameServer && (
              <button
                type="button"
                className="rbac-btn"
                disabled={execLoading}
                onClick={() => {
                  const effSlot = subSlotName.trim() || `slot_${subName.trim() || 'sub_sync'}`;
                  runSyncSQL(subSourceDb, `SELECT pg_create_logical_replication_slot(${qLit(effSlot)}, 'pgoutput');`);
                }}
                title="Step 1 for same-server subscriptions: create the logical slot on the source DB first"
              >
                <Plus size={12} />
                <span>Step 1: Create Slot on {subSourceDb}</span>
              </button>
            )}

            {setupTab !== 'physical' && (
              <button
                type="button"
                className="rbac-btn rbac-btn-primary"
                disabled={execLoading}
                onClick={() => {
                  const target =
                    setupTab === 'pub'
                      ? pubDb
                      : setupTab === 'sub'
                        ? subDb
                        : slotType === 'logical'
                          ? slotDb
                          : 'postgres';
                  runSyncSQL(target, activeSetupSql);
                }}
              >
                <Play size={12} />
                <span>
                  {execLoading
                    ? 'Executing…'
                    : setupTab === 'pub'
                      ? `Create Publication on ${pubDb}`
                      : setupTab === 'sub'
                        ? `Create Subscription on ${subDb}`
                        : `Create Slot`}
                </span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Standby Upstream WAL Receiver (if node is a Standby) */}
      {overview?.walReceiver && (
        <div className="rbac-card" style={{ borderColor: 'rgba(245, 158, 11, 0.35)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
            <Server size={14} style={{ color: 'var(--accent-amber)' }} />
            <span className="rbac-section-title">Standby Upstream WAL Receiver (pg_stat_wal_receiver)</span>
          </div>
          <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 12 }}>
            <span><strong>Status:</strong> <code className="rbac-mono">{overview.walReceiver.status}</code></span>
            <span><strong>Upstream:</strong> <code className="rbac-mono">{overview.walReceiver.senderHost}:{overview.walReceiver.senderPort}</code></span>
            <span><strong>Slot:</strong> <code className="rbac-mono">{overview.walReceiver.slotName || '—'}</code></span>
            <span><strong>Received LSN:</strong> <code className="rbac-mono">{overview.walReceiver.receivedLsn}</code></span>
            <span><strong>Latest End LSN:</strong> <code className="rbac-mono">{overview.walReceiver.latestEndLsn}</code></span>
          </div>
        </div>
      )}

      {/* Per-Database Sync Mapping Table */}
      <div className="rbac-card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Database size={14} style={{ color: 'var(--accent-cyan)' }} />
          <span className="rbac-section-title">
            Per-Database Sync Mapping ({overview?.databases.length ?? 0} Databases)
          </span>
        </div>

        <DynamicTableFilter
          columns={dbFilterCols}
          filters={dbFilters}
          onChange={setDbFilters}
          totalCount={(overview?.databases ?? []).length}
          filteredCount={filteredDbs.length}
          itemLabel="databases"
          compact
          pagination={dbPagination.control}
        />

        <div className="rbac-table-wrap" style={{ maxHeight: 280, overflowY: 'auto' }}>
          <table className="rbac-table">
            <thead>
              <tr>
                <th>Database</th>
                <th>Size</th>
                <th>Sync Type</th>
                <th>Status</th>
                <th>Mode</th>
                <th>Targets / Slots</th>
                <th>WAL Lag</th>
              </tr>
            </thead>
            <tbody>
              {dbPagination.paginatedItems.length === 0 ? (
                <tr>
                  <td colSpan={7} style={{ textAlign: 'center', padding: 16, color: 'var(--text-dim)', fontSize: 12 }}>
                    {loading ? 'Inspecting databases…' : 'No databases match the current filter.'}
                  </td>
                </tr>
              ) : (
                dbPagination.paginatedItems.map((d) => (
                  <tr key={d.database}>
                    <td className="rbac-mono"><strong>{d.database}</strong></td>
                    <td className="rbac-mono" style={{ fontSize: 11 }}>{formatBytes(d.sizeBytes)}</td>
                    <td style={{ fontSize: 11.5 }}>{d.syncType}</td>
                    <td>
                      <span className="rbac-badge" style={{ border: '1px solid', ...stateBadgeStyle(d.syncState) }}>
                        {d.syncState}
                      </span>
                    </td>
                    <td className="rbac-mono" style={{ fontSize: 11 }}>{d.syncMode}</td>
                    <td style={{ fontSize: 11, maxWidth: 280 }}>
                      {d.targets && d.targets.length > 0 ? (
                        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                          {d.targets.map((t, idx) => (
                            <span key={idx} className="rbac-badge" style={{ border: '1px solid var(--border-subtle)', fontSize: 10 }}>
                              {t}
                            </span>
                          ))}
                        </div>
                      ) : (
                        <span style={{ color: 'var(--text-dim)' }}>—</span>
                      )}
                    </td>
                    <td className="rbac-mono" style={{ fontSize: 11 }}>
                      {d.lagBytes > 0 ? formatBytes(d.lagBytes) : '0 B'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Tabbed Deep-Dive Replication Inspector */}
      <div className="rbac-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', borderBottom: '1px solid var(--border-subtle)', paddingBottom: 8 }}>
          <button
            type="button"
            className={`rbac-btn ${inspectorTab === 'streams' ? 'rbac-btn-primary' : ''}`}
            onClick={() => setInspectorTab('streams')}
          >
            <Radio size={12} />
            <span>Streams &amp; Slots ({(overview?.senders.length ?? 0) + (overview?.slots.length ?? 0) + (overview?.activeStreams.length ?? 0)})</span>
          </button>
          <button
            type="button"
            className={`rbac-btn ${inspectorTab === 'pubsub_tables' ? 'rbac-btn-primary' : ''}`}
            onClick={() => setInspectorTab('pubsub_tables')}
          >
            <ShieldCheck size={12} />
            <span>
              Pub/Sub &amp; Table Sync ({(overview?.publications.length ?? 0) + (overview?.subscriptions.length ?? 0)})
              {missingPkCount > 0 ? ` · ${missingPkCount} PK Warn` : ''}
            </span>
          </button>
          <button
            type="button"
            className={`rbac-btn ${inspectorTab === 'wal_conflicts' ? 'rbac-btn-primary' : ''}`}
            onClick={() => setInspectorTab('wal_conflicts')}
          >
            <AlertTriangle size={12} />
            <span>
              WAL &amp; Conflicts
              {totalSubErrors + totalConflicts + (overview?.walHealth?.failedCount ?? 0) > 0
                ? ` (${totalSubErrors + totalConflicts + (overview?.walHealth?.failedCount ?? 0)})`
                : ''}
            </span>
          </button>
        </div>

        {/* Inspector Tab 1: Streams & Slots */}
        {inspectorTab === 'streams' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {/* Physical & Logical Replication Senders (pg_stat_replication) */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Radio size={14} style={{ color: 'var(--accent-emerald)' }} />
                <span className="rbac-section-title">
                  Streaming Replicas / WAL Senders ({overview?.senders.length ?? 0})
                </span>
              </div>
              {(overview?.senders ?? []).length === 0 ? (
                <div style={{ fontSize: 12, color: 'var(--text-dim)', padding: '4px 0' }}>
                  No active physical or logical WAL sender connections (<code className="rbac-mono">pg_stat_replication</code> is empty).
                </div>
              ) : (
                <div className="rbac-table-wrap">
                  <table className="rbac-table">
                    <thead>
                      <tr>
                        <th>PID</th>
                        <th>Application</th>
                        <th>Client</th>
                        <th>User</th>
                        <th>State</th>
                        <th>Sync Mode</th>
                        <th>Sent LSN</th>
                        <th>Replay LSN</th>
                        <th>Replay Lag</th>
                      </tr>
                    </thead>
                    <tbody>
                      {overview!.senders.map((s) => (
                        <tr key={s.pid}>
                          <td className="rbac-mono" style={{ fontSize: 11 }}>{s.pid}</td>
                          <td className="rbac-mono">{s.applicationName || '—'}</td>
                          <td className="rbac-mono" style={{ fontSize: 11 }}>{s.clientAddr}</td>
                          <td className="rbac-mono" style={{ fontSize: 11 }}>{s.usename}</td>
                          <td>
                            <span className="rbac-badge" style={{ border: '1px solid', ...stateBadgeStyle(s.state) }}>
                              {s.state}
                            </span>
                          </td>
                          <td className="rbac-mono" style={{ fontSize: 11 }}>{s.syncState}</td>
                          <td className="rbac-mono" style={{ fontSize: 11 }}>{s.sentLsn}</td>
                          <td className="rbac-mono" style={{ fontSize: 11 }}>{s.replayLsn || '—'}</td>
                          <td className="rbac-mono" style={{ fontSize: 11 }}>
                            {s.replayLag || formatBytes(s.lagBytes)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {/* Replication Slots */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <GitBranch size={14} style={{ color: 'var(--accent-blue)' }} />
                <span className="rbac-section-title">
                  Replication Slots ({overview?.slots.length ?? 0})
                </span>
              </div>
              {(overview?.slots ?? []).length === 0 ? (
                <div style={{ fontSize: 12, color: 'var(--text-dim)' }}>No replication slots configured.</div>
              ) : (
                <div className="rbac-table-wrap">
                  <table className="rbac-table">
                    <thead>
                      <tr>
                        <th>Slot</th>
                        <th>Type</th>
                        <th>DB</th>
                        <th>Active</th>
                        <th>WAL Status</th>
                        <th>Retained WAL</th>
                        <th></th>
                      </tr>
                    </thead>
                    <tbody>
                      {overview!.slots.map((sl) => (
                        <tr key={sl.slotName}>
                          <td className="rbac-mono">{sl.slotName}</td>
                          <td className="rbac-mono" style={{ fontSize: 11 }}>
                            {sl.slotType}{sl.plugin ? ` (${sl.plugin})` : ''}
                          </td>
                          <td className="rbac-mono" style={{ fontSize: 11 }}>{sl.database || '—'}</td>
                          <td>
                            <span className="rbac-badge" style={{ border: '1px solid', ...stateBadgeStyle(sl.active ? 'streaming' : 'paused') }}>
                              {sl.active ? `Active (${sl.activePid})` : 'Inactive'}
                            </span>
                          </td>
                          <td className="rbac-mono" style={{ fontSize: 11 }}>{sl.walStatus || '—'}</td>
                          <td className="rbac-mono" style={{ fontSize: 11 }}>{formatBytes(sl.retainedBytes)}</td>
                          <td style={{ textAlign: 'right' }}>
                            <button
                              type="button"
                              className="rbac-btn rbac-btn-danger"
                              style={{ padding: '2px 6px', fontSize: 10.5 }}
                              disabled={sl.active || execLoading}
                              title={sl.active ? 'Stop consumer before dropping active slot' : 'Drop replication slot'}
                              onClick={() => runSyncSQL('postgres', `SELECT pg_drop_replication_slot(${qLit(sl.slotName)});`)}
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

            {/* Live Backup, Clone & WAL Streams */}
            {(overview?.activeStreams ?? []).length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <span className="rbac-section-title">
                  Live Backup, Clone &amp; WAL Streams ({overview!.activeStreams.length})
                </span>
                <div className="rbac-table-wrap">
                  <table className="rbac-table">
                    <thead>
                      <tr>
                        <th>PID</th>
                        <th>DB</th>
                        <th>App / Tool</th>
                        <th>Backend Type</th>
                        <th>Client</th>
                        <th>State</th>
                        <th></th>
                      </tr>
                    </thead>
                    <tbody>
                      {overview!.activeStreams.map((st) => (
                        <tr key={st.pid}>
                          <td className="rbac-mono" style={{ fontSize: 11 }}>{st.pid}</td>
                          <td className="rbac-mono" style={{ fontSize: 11 }}>{st.database || '—'}</td>
                          <td className="rbac-mono">{st.applicationName || '—'}</td>
                          <td style={{ fontSize: 11 }}>{st.backendType}</td>
                          <td className="rbac-mono" style={{ fontSize: 11 }}>{st.clientAddr}</td>
                          <td><span className="rbac-badge">{st.state || 'active'}</span></td>
                          <td style={{ textAlign: 'right' }}>
                            <button
                              type="button"
                              className="rbac-btn rbac-btn-danger"
                              style={{ padding: '2px 6px', fontSize: 10.5 }}
                              disabled={execLoading}
                              title={`Terminate stream backend PID ${st.pid}`}
                              onClick={() => runSyncSQL('postgres', `SELECT pg_terminate_backend(${st.pid});`)}
                            >
                              <Trash2 size={10} />
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Inspector Tab 2: Pub/Sub & Per-Table Sync */}
        {inspectorTab === 'pubsub_tables' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            {/* Publications & Subscriptions */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <ShieldCheck size={14} style={{ color: 'var(--accent-cyan)' }} />
                <span className="rbac-section-title">
                  Logical Publications &amp; Subscriptions ({selectedDb})
                </span>
              </div>
              {(overview?.publications ?? []).length === 0 && (overview?.subscriptions ?? []).length === 0 ? (
                <div style={{ fontSize: 12, color: 'var(--text-dim)' }}>
                  No logical publications or subscriptions found in <code className="rbac-mono">{selectedDb}</code>.
                </div>
              ) : (
                <div className="rbac-table-wrap">
                  <table className="rbac-table">
                    <thead>
                      <tr>
                        <th>Role</th>
                        <th>Name</th>
                        <th>Scope / State</th>
                        <th>Details</th>
                        <th></th>
                      </tr>
                    </thead>
                    <tbody>
                      {(overview?.publications ?? []).map((p) => (
                        <tr key={`pub-${p.pubName}`}>
                          <td><span className="rbac-badge">PUB</span></td>
                          <td className="rbac-mono">{p.pubName}</td>
                          <td style={{ fontSize: 11 }}>{p.allTables ? 'ALL TABLES' : `${p.tableCount} tables`}</td>
                          <td className="rbac-mono" style={{ fontSize: 11 }}>
                            {[p.insert && 'INS', p.update && 'UPD', p.delete && 'DEL', p.truncate && 'TRUNC'].filter(Boolean).join(', ')}
                          </td>
                          <td style={{ textAlign: 'right' }}>
                            <button
                              type="button"
                              className="rbac-btn rbac-btn-danger"
                              style={{ padding: '2px 6px', fontSize: 10.5 }}
                              disabled={execLoading}
                              title={`Drop publication ${p.pubName}`}
                              onClick={() => runSyncSQL(selectedDb, `DROP PUBLICATION IF EXISTS ${qIdent(p.pubName)};`)}
                            >
                              <Trash2 size={10} />
                            </button>
                          </td>
                        </tr>
                      ))}
                      {(overview?.subscriptions ?? []).map((sub) => (
                        <tr key={`sub-${sub.subName}`}>
                          <td><span className="rbac-badge">SUB</span></td>
                          <td className="rbac-mono">{sub.subName}</td>
                          <td>
                            <span className="rbac-badge" style={{ border: '1px solid', ...stateBadgeStyle(sub.enabled ? 'subscribed' : 'paused') }}>
                              {sub.enabled ? `Active (${sub.pid})` : 'Idle'}
                            </span>
                          </td>
                          <td className="rbac-mono" style={{ fontSize: 11 }}>{sub.receivedLsn || '—'}</td>
                          <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                            <button
                              type="button"
                              className="rbac-btn"
                              style={{ padding: '2px 6px', fontSize: 10.5, marginRight: 4 }}
                              disabled={execLoading}
                              onClick={() =>
                                runSyncSQL(
                                  sub.database || selectedDb,
                                  `ALTER SUBSCRIPTION ${qIdent(sub.subName)} ${sub.enabled ? 'DISABLE' : 'ENABLE'};`,
                                )
                              }
                            >
                              {sub.enabled ? 'Pause' : 'Enable'}
                            </button>
                            <button
                              type="button"
                              className="rbac-btn"
                              style={{ padding: '2px 6px', fontSize: 10.5, marginRight: 4 }}
                              disabled={execLoading}
                              title="Refresh publication tables"
                              onClick={() =>
                                runSyncSQL(
                                  sub.database || selectedDb,
                                  `ALTER SUBSCRIPTION ${qIdent(sub.subName)} REFRESH PUBLICATION;`,
                                )
                              }
                            >
                              Refresh
                            </button>
                            <button
                              type="button"
                              className="rbac-btn rbac-btn-danger"
                              style={{ padding: '2px 6px', fontSize: 10.5 }}
                              disabled={execLoading}
                              title={`Drop subscription ${sub.subName}`}
                              onClick={() =>
                                runSyncSQL(
                                  sub.database || selectedDb,
                                  `DROP SUBSCRIPTION IF EXISTS ${qIdent(sub.subName)};`,
                                )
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
              )}
            </div>

            {/* Per-Table Subscription Sync Progress (pg_subscription_rel) */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span className="rbac-section-title">
                Per-Table Subscription Sync Progress ({overview?.subTableSyncs.length ?? 0})
              </span>
              {(overview?.subTableSyncs ?? []).length === 0 ? (
                <div style={{ fontSize: 12, color: 'var(--text-dim)' }}>
                  No subscribed table sync entries in <code className="rbac-mono">{selectedDb}</code>.
                </div>
              ) : (
                <>
                  <DynamicTableFilter
                    columns={subRelFilterCols}
                    filters={subRelFilters}
                    onChange={setSubRelFilters}
                    totalCount={(overview?.subTableSyncs ?? []).length}
                    filteredCount={filteredSubRels.length}
                    itemLabel="tables"
                    compact
                    pagination={subRelPagination.control}
                  />
                  <div className="rbac-table-wrap" style={{ maxHeight: 240, overflowY: 'auto' }}>
                    <table className="rbac-table">
                      <thead>
                        <tr>
                          <th>Subscription</th>
                          <th>Table</th>
                          <th>Sync Phase</th>
                          <th>LSN</th>
                        </tr>
                      </thead>
                      <tbody>
                        {subRelPagination.paginatedItems.map((r, i) => (
                          <tr key={`${r.subName}-${r.schema}.${r.tableName}-${i}`}>
                            <td className="rbac-mono">{r.subName}</td>
                            <td className="rbac-mono">{r.schema}.{r.tableName}</td>
                            <td>
                              <span
                                className="rbac-badge"
                                style={{
                                  border: '1px solid',
                                  ...stateBadgeStyle(r.syncStateRaw === 'r' || r.syncStateRaw === 's' ? 'streaming' : 'catchup'),
                                }}
                              >
                                {r.syncState}
                              </span>
                            </td>
                            <td className="rbac-mono" style={{ fontSize: 11 }}>{r.lsn || '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </div>

            {/* Published Tables & Primary Key / Replica Identity Health */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span className="rbac-section-title">
                Published Tables &amp; Primary Key Health ({overview?.publishedTables.length ?? 0})
              </span>
              {(overview?.publishedTables ?? []).length === 0 ? (
                <div style={{ fontSize: 12, color: 'var(--text-dim)' }}>
                  No published tables found in <code className="rbac-mono">{selectedDb}</code>.
                </div>
              ) : (
                <>
                  <DynamicTableFilter
                    columns={pubTableFilterCols}
                    filters={pubTableFilters}
                    onChange={setPubTableFilters}
                    totalCount={(overview?.publishedTables ?? []).length}
                    filteredCount={filteredPubTables.length}
                    itemLabel="tables"
                    compact
                    pagination={pubTablePagination.control}
                  />
                  <div className="rbac-table-wrap" style={{ maxHeight: 240, overflowY: 'auto' }}>
                    <table className="rbac-table">
                      <thead>
                        <tr>
                          <th>Publication</th>
                          <th>Table</th>
                          <th>Primary Key</th>
                          <th>Replica Identity</th>
                          <th>Health</th>
                        </tr>
                      </thead>
                      <tbody>
                        {pubTablePagination.paginatedItems.map((t, i) => (
                          <tr key={`${t.pubName}-${t.schema}.${t.tableName}-${i}`}>
                            <td className="rbac-mono">{t.pubName}</td>
                            <td className="rbac-mono">{t.schema}.{t.tableName}</td>
                            <td>
                              <span className="rbac-badge" style={{ border: '1px solid', ...stateBadgeStyle(t.hasPrimaryKey ? 'streaming' : 'paused') }}>
                                {t.hasPrimaryKey ? 'Has PK' : 'No PK'}
                              </span>
                            </td>
                            <td className="rbac-mono" style={{ fontSize: 11 }}>{t.replicaIdentity}</td>
                            <td style={{ fontSize: 11, color: t.warning ? 'var(--accent-amber)' : 'var(--accent-emerald)' }}>
                              {t.warning || 'Ready for INSERT/UPDATE/DELETE'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </div>
          </div>
        )}

        {/* Inspector Tab 3: WAL Health & Conflicts */}
        {inspectorTab === 'wal_conflicts' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            {/* WAL Retention & Archiver Health */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span className="rbac-section-title">WAL Retention &amp; Archiver Health</span>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))', gap: 8, fontSize: 12 }}>
                <div className="rbac-card" style={{ padding: '8px 10px' }}>
                  <div style={{ fontSize: 10.5, color: 'var(--text-dim)', fontWeight: 700 }}>pg_wal SIZE</div>
                  <div className="rbac-mono" style={{ fontWeight: 700, marginTop: 2 }}>
                    {overview?.walHealth?.walDirBytes ? `${formatBytes(overview.walHealth.walDirBytes)} (${overview.walHealth.walFileCount} files)` : '—'}
                  </div>
                </div>
                <div className="rbac-card" style={{ padding: '8px 10px' }}>
                  <div style={{ fontSize: 10.5, color: 'var(--text-dim)', fontWeight: 700 }}>RETENTION CAPS</div>
                  <div className="rbac-mono" style={{ fontSize: 11.5, marginTop: 2 }}>
                    wal_keep_size: {overview?.walHealth?.walKeepSize || '0'}<br />
                    max_slot_wal_keep: {overview?.walHealth?.maxSlotWalKeepSize || '-1'}
                  </div>
                </div>
                <div className="rbac-card" style={{ padding: '8px 10px' }}>
                  <div style={{ fontSize: 10.5, color: 'var(--text-dim)', fontWeight: 700 }}>ARCHIVER ({overview?.walHealth?.archiveMode || 'off'})</div>
                  <div className="rbac-mono" style={{ fontSize: 11.5, marginTop: 2 }}>
                    archived: {overview?.walHealth?.archivedCount ?? 0} · failed: {overview?.walHealth?.failedCount ?? 0}<br />
                    last: {overview?.walHealth?.lastArchivedWal || '—'}
                  </div>
                </div>
              </div>
            </div>

            {/* Subscription Error Stats (PG 15+) */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span className="rbac-section-title">
                Subscription Apply / Sync Error Counters ({overview?.subErrors.length ?? 0})
              </span>
              {(overview?.subErrors ?? []).length === 0 ? (
                <div style={{ fontSize: 12, color: 'var(--text-dim)' }}>
                  No subscription error counters reported (requires PostgreSQL 15+ <code className="rbac-mono">pg_stat_subscription_stats</code> or active subscriptions).
                </div>
              ) : (
                <div className="rbac-table-wrap">
                  <table className="rbac-table">
                    <thead>
                      <tr>
                        <th>Subscription</th>
                        <th>Apply Errors</th>
                        <th>Sync Errors</th>
                        <th>Last Reset</th>
                      </tr>
                    </thead>
                    <tbody>
                      {overview!.subErrors.map((se) => (
                        <tr key={se.subName}>
                          <td className="rbac-mono">{se.subName}</td>
                          <td className="rbac-mono" style={{ color: se.applyErrorCount > 0 ? 'var(--accent-red)' : 'var(--accent-emerald)' }}>
                            {se.applyErrorCount}
                          </td>
                          <td className="rbac-mono" style={{ color: se.syncErrorCount > 0 ? 'var(--accent-red)' : 'var(--accent-emerald)' }}>
                            {se.syncErrorCount}
                          </td>
                          <td className="rbac-mono" style={{ fontSize: 11 }}>{formatLocalDateTime(se.statsReset, true)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {/* Standby Query Conflicts (pg_stat_database_conflicts) */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span className="rbac-section-title">
                Standby Query Conflicts (pg_stat_database_conflicts)
              </span>
              <div className="rbac-table-wrap" style={{ maxHeight: 220, overflowY: 'auto' }}>
                <table className="rbac-table">
                  <thead>
                    <tr>
                      <th>Database</th>
                      <th>Lock</th>
                      <th>Snapshot</th>
                      <th>Bufferpin</th>
                      <th>Deadlock</th>
                      <th>Tablespace</th>
                      <th>Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(overview?.dbConflicts ?? []).map((dc) => (
                      <tr key={dc.database}>
                        <td className="rbac-mono">{dc.database}</td>
                        <td className="rbac-mono">{dc.conflLock}</td>
                        <td className="rbac-mono">{dc.conflSnapshot}</td>
                        <td className="rbac-mono">{dc.conflBufferpin}</td>
                        <td className="rbac-mono">{dc.conflDeadlock}</td>
                        <td className="rbac-mono">{dc.conflTablespace}</td>
                        <td className="rbac-mono" style={{ fontWeight: 700, color: dc.totalConflicts > 0 ? 'var(--accent-amber)' : 'var(--text-muted)' }}>
                          {dc.totalConflicts}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}
      </div>
      </div>
    </div>
  );
};

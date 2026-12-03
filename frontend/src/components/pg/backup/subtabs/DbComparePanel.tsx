import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Bookmark,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Database,
  Download,
  FileSpreadsheet,
  Filter,
  GitCompareArrows,
  History,
  Layers,
  Play,
  Plus,
  RefreshCw,
  Save,
  Search,
  Server,
  SlidersHorizontal,
  Sparkles,
  Star,
  Table2,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { ConnectionStatus, DBConnectionProfile } from '../../../../types/livedb';
import { BackupCatalog } from '../../../../types/pgbackup';
import {
  PgCompareCatalogInfo,
  PgCompareObjectRow,
  PgComparePreset,
  PgCompareRowCountMode,
  PgCompareScopeMode,
  PgCompareTargetInput,
  PgMultiCompareOptions,
  PgMultiCompareReport,
  PgSchemaSnapshotSummary,
} from '../../../../types/pgCompare';
import {
  CapturePgCompareSnapshot,
  ComparePgDatabases,
  DeletePgComparePreset,
  DeletePgCompareSnapshot,
  ListPgCompareDatabases,
  ListPgComparePresets,
  ListPgCompareSnapshots,
  LoadPgCompareScopeCatalog,
  SavePgComparePreset,
  SavePgCompareReportFile,
} from '../../../../../wailsjs/go/main/App';
import { formatLocalDateTime } from '../../../../utils/dateTime';
import { CompareDiffInspector } from '../components/CompareDiffInspector';
import { RowDataDiffModal } from '../components/RowDataDiffModal';
import {
  buildSelectedSyncSQL,
  generateCompareCSV,
  generateCompareHTML,
  generateCompareMarkdown,
} from '../utils/compareExport';

interface DbComparePanelProps {
  catalog: BackupCatalog | null;
  liveStatus: ConnectionStatus | null;
  savedPgProfiles: DBConnectionProfile[];
}

type StatusFilter = 'all' | 'issues' | 'match' | 'mismatch' | 'missing' | 'extra';
type GroupByMode = 'flat' | 'schema' | 'category';

const DEFAULT_OPTIONS: PgMultiCompareOptions = {
  scopeMode: 'full',
  schemas: [],
  tables: [],
  includeTables: true,
  includeIndexes: true,
  includeConstraints: true,
  includeViews: true,
  includeFunctions: true,
  includeTriggers: true,
  includeSequences: true,
  includeTypes: true,
  includeExtensions: false,
  includeRls: true,
  rowCountMode: 'none',
  rowCountWorkers: 1,
  includeDataChecksum: false,
  includePrivileges: false,
  ignoreWhitespace: true,
  ignoreColumnOrder: false,
  ignoreSequenceValue: true,
  ignoreComments: true,
  executionMode: 'local',
};

function envBadgeClass(env?: string): string {
  const e = (env || '').toUpperCase();
  if (e === 'PROD' || e === 'PRODUCTION') return 'pgc-env-prod';
  if (e === 'STG' || e === 'STAGE' || e === 'STAGING') return 'pgc-env-stg';
  if (e === 'QA' || e === 'UAT' || e === 'TEST') return 'pgc-env-qa';
  if (e === 'DEV') return 'pgc-env-dev';
  return 'pgc-env-neutral';
}

function makeTargetId(profileId: string, db: string, idx: number): string {
  return `${profileId}::${db}::${idx}_${Math.random().toString(36).slice(2, 6)}`;
}

export const DbComparePanel: React.FC<DbComparePanelProps> = ({
  catalog,
  liveStatus,
  savedPgProfiles,
}) => {
  // ── Target Selection State ────────────────────────────────────────────────
  const [targets, setTargets] = useState<PgCompareTargetInput[]>([]);
  const [seededInitial, setSeededInitial] = useState(false);

  // Builder controls ("+ Add Database")
  const [builderProfileId, setBuilderProfileId] = useState<string>('__active__');
  const [builderDb, setBuilderDb] = useState<string>('');
  const [dbListCache, setDbListCache] = useState<Record<string, string[]>>({});
  const [dbLoadingMap, setDbLoadingMap] = useState<Record<string, boolean>>({});
  const [dbErrorMap, setDbErrorMap] = useState<Record<string, string>>({});

  // ── Scope & Catalog State ─────────────────────────────────────────────────
  const [options, setOptions] = useState<PgMultiCompareOptions>(DEFAULT_OPTIONS);
  const [showAdvancedOpts, setShowAdvancedOpts] = useState(false);
  const [setupCollapsed, setSetupCollapsed] = useState(false);
  const [scopeCatalog, setScopeCatalog] = useState<PgCompareCatalogInfo | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [schemaSearch, setSchemaSearch] = useState('');
  const [tableSearch, setTableSearch] = useState('');

  // ── Execution & Report State ──────────────────────────────────────────────
  const [running, setRunning] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [runError, setRunError] = useState<string | null>(null);
  const [report, setReport] = useState<PgMultiCompareReport | null>(null);

  // ── Output Filters & Inspector State ──────────────────────────────────────
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('issues');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [focusDbId, setFocusDbId] = useState<string>('all');
  const [rowSearch, setRowSearch] = useState<string>('');
  const [groupBy, setGroupBy] = useState<GroupByMode>('flat');
  const [selectedRow, setSelectedRow] = useState<PgCompareObjectRow | null>(null);
  const [exportDropdownOpen, setExportDropdownOpen] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [syncTargetId, setSyncTargetId] = useState<string>('');
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [reportView, setReportView] = useState<'matrix' | 'row_audit'>('matrix');
  const [runSchemaMatrix, setRunSchemaMatrix] = useState(true);
  const [runRowCountAudit, setRunRowCountAudit] = useState(false);
  const [auditDriftOnly, setAuditDriftOnly] = useState(false);
  const [rowDiffTarget, setRowDiffTarget] = useState<{ schema: string; table: string } | null>(null);

  // ── Saved Presets & Time-Travel Snapshots State ───────────────────────────
  const [presets, setPresets] = useState<PgComparePreset[]>([]);
  const [selectedPresetId, setSelectedPresetId] = useState<string>('');
  const [snapshots, setSnapshots] = useState<PgSchemaSnapshotSummary[]>([]);

  const [showSavePresetModal, setShowSavePresetModal] = useState(false);
  const [presetNameInput, setPresetNameInput] = useState('');
  const [presetDescInput, setPresetDescInput] = useState('');
  const [savingPreset, setSavingPreset] = useState(false);

  const [showCaptureSnapModal, setShowCaptureSnapModal] = useState(false);
  const [snapSourceProfileId, setSnapSourceProfileId] = useState<string>('__active__');
  const [snapSourceDb, setSnapSourceDb] = useState<string>('');
  const [snapNameInput, setSnapNameInput] = useState('');
  const [snapTagInput, setSnapTagInput] = useState('');
  const [capturingSnap, setCapturingSnap] = useState(false);
  const [captureSnapErr, setCaptureSnapErr] = useState<string | null>(null);

  const [showSnapVaultModal, setShowSnapVaultModal] = useState(false);
  const [snapSearch, setSnapSearch] = useState('');

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    setTimeout(() => setToastMsg((prev) => (prev === msg ? null : prev)), 2600);
  }, []);

  const loadPresetsAndSnapshots = useCallback(async () => {
    try {
      const [pList, sList] = await Promise.all([
        ListPgComparePresets().catch(() => []),
        ListPgCompareSnapshots().catch(() => []),
      ]);
      setPresets(Array.isArray(pList) ? pList : []);
      setSnapshots(Array.isArray(sList) ? sList : []);
    } catch { }
  }, []);

  useEffect(() => {
    loadPresetsAndSnapshots();
  }, [loadPresetsAndSnapshots]);

  // Active server DBs from Backup Studio catalog (fast fallback)
  useEffect(() => {
    if (catalog?.databases && catalog.databases.length > 0) {
      const names = catalog.databases.map((d) => d.name).filter(Boolean);
      setDbListCache((prev) => ({
        ...prev,
        __active__: names,
      }));
    }
  }, [catalog?.databases]);

  // Seed initial baseline from active DB once
  useEffect(() => {
    if (seededInitial) return;
    if (liveStatus?.connected && liveStatus.databaseName) {
      setTargets([
        {
          id: makeTargetId('__active__', liveStatus.databaseName, 0),
          label: `${liveStatus.environment || 'ACTIVE'} · ${liveStatus.databaseName}`,
          profileId: '__active__',
          environment: liveStatus.environment || '',
          database: liveStatus.databaseName,
          isBaseline: true,
        },
      ]);
      setBuilderDb(catalog?.databases?.[0]?.name || liveStatus.databaseName);
      setSeededInitial(true);
    } else if (savedPgProfiles.length > 0) {
      const first = savedPgProfiles[0];
      setTargets([
        {
          id: makeTargetId(first.id, first.database || 'postgres', 0),
          label: first.name,
          profileId: first.id,
          environment: first.environment || '',
          database: first.database || 'postgres',
          isBaseline: true,
        },
      ]);
      setBuilderProfileId(savedPgProfiles[1]?.id || first.id);
      setBuilderDb(savedPgProfiles[1]?.database || first.database || 'postgres');
      setSeededInitial(true);
    }
  }, [seededInitial, liveStatus?.connected, liveStatus?.databaseName, liveStatus?.environment, catalog?.databases, savedPgProfiles]);

  // Live elapsed timer during comparison
  useEffect(() => {
    if (!running) return;
    const t0 = performance.now();
    const id = window.setInterval(() => {
      setElapsedMs(Math.round(performance.now() - t0));
    }, 100);
    return () => window.clearInterval(id);
  }, [running]);

  const fetchDatabasesForProfile = useCallback(async (profileId: string, force = false) => {
    if (!profileId) return;
    if (!force && dbListCache[profileId]?.length) return;
    setDbLoadingMap((prev) => ({ ...prev, [profileId]: true }));
    setDbErrorMap((prev) => ({ ...prev, [profileId]: '' }));
    try {
      const list = await ListPgCompareDatabases(profileId);
      const clean = Array.isArray(list) ? list : [];
      setDbListCache((prev) => ({ ...prev, [profileId]: clean }));
      return clean;
    } catch (e: any) {
      setDbErrorMap((prev) => ({
        ...prev,
        [profileId]: e?.message || String(e),
      }));
      return [];
    } finally {
      setDbLoadingMap((prev) => ({ ...prev, [profileId]: false }));
    }
  }, [dbListCache]);

  // Auto-load database list when builder source changes
  useEffect(() => {
    if (!builderProfileId || builderProfileId.startsWith('snap:')) return;
    if (builderProfileId === '__active__' && !liveStatus?.connected) return;

    const profileDefault =
      builderProfileId === '__active__'
        ? liveStatus?.databaseName || 'postgres'
        : savedPgProfiles.find((p) => p.id === builderProfileId)?.database || 'postgres';

    setBuilderDb(profileDefault);
    fetchDatabasesForProfile(builderProfileId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [builderProfileId]);

  const getProfileMeta = useCallback(
    (profileId: string) => {
      if (profileId === '__active__') {
        return {
          name: liveStatus?.serverName || 'Active Server',
          environment: liveStatus?.environment || '',
          defaultDb: liveStatus?.databaseName || 'postgres',
        };
      }
      const found = savedPgProfiles.find((p) => p.id === profileId);
      return {
        name: found?.name || 'Saved Profile',
        environment: found?.environment || '',
        defaultDb: found?.database || 'postgres',
      };
    },
    [liveStatus?.serverName, liveStatus?.environment, liveStatus?.databaseName, savedPgProfiles],
  );

  const handleAddTarget = () => {
    if (builderProfileId.startsWith('snap:')) {
      const snapId = builderProfileId.slice(5);
      const snap = snapshots.find((s) => s.id === snapId);
      if (snap) {
        handleAddSnapshotTarget(snap, targets.length === 0);
      }
      return;
    }

    const meta = getProfileMeta(builderProfileId);
    const dbName = (builderDb || meta.defaultDb || 'postgres').trim();
    if (!dbName) return;

    const alreadyExists = targets.some(
      (t) => !t.snapshotId && t.profileId === builderProfileId && t.database === dbName,
    );
    if (alreadyExists) {
      showToast(`"${dbName}" from ${meta.name} is already added.`);
      return;
    }

    const label =
      builderProfileId === '__active__'
        ? `${meta.environment ? `${meta.environment} · ` : ''}${dbName}`
        : meta.name === dbName
          ? meta.name
          : `${meta.name} (${dbName})`;

    setTargets((prev) => [
      ...prev,
      {
        id: makeTargetId(builderProfileId, dbName, prev.length),
        label,
        profileId: builderProfileId,
        environment: meta.environment,
        database: dbName,
        isBaseline: prev.length === 0,
      },
    ]);
    fetchDatabasesForProfile(builderProfileId);
  };

  const handleAddSnapshotTarget = (snap: PgSchemaSnapshotSummary, makeBaseline = false) => {
    const alreadyExists = targets.some((t) => t.snapshotId === snap.id);
    if (alreadyExists) {
      showToast(`Snapshot "${snap.name}" is already in the comparison.`);
      return;
    }
    setTargets((prev) => {
      const cleared = makeBaseline ? prev.map((t) => ({ ...t, isBaseline: false })) : prev;
      return [
        ...cleared,
        {
          id: makeTargetId('snap', snap.id, prev.length),
          label: `${snap.name} [Snapshot]`,
          profileId: '__snapshot__',
          environment: snap.environment || '',
          database: snap.databaseName,
          isBaseline: makeBaseline || prev.length === 0,
          snapshotId: snap.id,
          snapshotAt: snap.createdAt,
        },
      ];
    });
    showToast(`Added snapshot "${snap.name}"`);
  };

  const handleStartTimeTravelVsLive = (snap: PgSchemaSnapshotSummary) => {
    // Match a saved PG profile with matching environment/db, or fall back to active server
    const matchedProfile =
      savedPgProfiles.find(
        (p) =>
          (snap.environment && (p.environment || '').toUpperCase() === snap.environment.toUpperCase()) ||
          p.database === snap.databaseName,
      ) || null;

    const snapTarget: PgCompareTargetInput = {
      id: makeTargetId('snap', snap.id, 0),
      label: `${snap.name} [Snapshot]`,
      profileId: '__snapshot__',
      environment: snap.environment || '',
      database: snap.databaseName,
      isBaseline: true,
      snapshotId: snap.id,
      snapshotAt: snap.createdAt,
    };

    let liveTarget: PgCompareTargetInput | null = null;
    if (liveStatus?.connected && (!matchedProfile || liveStatus.databaseName === snap.databaseName)) {
      liveTarget = {
        id: makeTargetId('__active__', snap.databaseName, 1),
        label: `${liveStatus.environment || 'LIVE'} · ${snap.databaseName} (Now)`,
        profileId: '__active__',
        environment: liveStatus.environment || snap.environment || '',
        database: snap.databaseName,
        isBaseline: false,
      };
    } else if (matchedProfile) {
      liveTarget = {
        id: makeTargetId(matchedProfile.id, snap.databaseName, 1),
        label: `${matchedProfile.name} (${snap.databaseName} Now)`,
        profileId: matchedProfile.id,
        environment: matchedProfile.environment || snap.environment || '',
        database: snap.databaseName,
        isBaseline: false,
      };
    }

    setTargets(liveTarget ? [snapTarget, liveTarget] : [snapTarget]);
    setShowSnapVaultModal(false);
    showToast(
      liveTarget
        ? `Time-Travel ready: Baseline "${snap.name}" → Live "${snap.databaseName}"`
        : `Snapshot "${snap.name}" set as Baseline — add a live target DB to compare.`,
    );
  };

  const openCaptureSnapshotModal = (profileId?: string, database?: string) => {
    const pid = profileId || (liveStatus?.connected ? '__active__' : savedPgProfiles[0]?.id || '__active__');
    const meta = getProfileMeta(pid);
    const dbName = database || meta.defaultDb || 'postgres';
    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
    setSnapSourceProfileId(pid);
    setSnapSourceDb(dbName);
    setSnapNameInput(`${meta.environment ? `${meta.environment}_` : ''}${dbName}_${stamp.slice(0, 10)}`);
    setSnapTagInput('');
    setCaptureSnapErr(null);
    fetchDatabasesForProfile(pid);
    setShowCaptureSnapModal(true);
  };

  const handleConfirmCaptureSnapshot = async () => {
    if (!snapSourceDb.trim() || !snapNameInput.trim()) {
      setCaptureSnapErr('Snapshot name and database are required.');
      return;
    }
    setCapturingSnap(true);
    setCaptureSnapErr(null);
    try {
      const meta = getProfileMeta(snapSourceProfileId);
      const created = await CapturePgCompareSnapshot(
        snapSourceProfileId,
        snapSourceDb.trim(),
        snapNameInput.trim(),
        snapTagInput.trim(),
        meta.environment || '',
      );
      await loadPresetsAndSnapshots();
      setShowCaptureSnapModal(false);
      showToast(`Captured snapshot "${created.name}" (${created.tableCount} tables, ${created.objectCount} objects)`);
    } catch (e: any) {
      setCaptureSnapErr(e?.message || String(e));
    } finally {
      setCapturingSnap(false);
    }
  };

  const handleLoadPreset = (presetId: string) => {
    setSelectedPresetId(presetId);
    if (!presetId) return;
    const found = presets.find((p) => p.id === presetId);
    if (!found) return;
    try {
      const parsed = JSON.parse(found.payloadJson);
      if (Array.isArray(parsed.targets)) {
        setTargets(parsed.targets);
        for (const t of parsed.targets as PgCompareTargetInput[]) {
          if (t.profileId && t.profileId !== '__snapshot__') {
            fetchDatabasesForProfile(t.profileId);
          }
        }
      }
      if (parsed.options) {
        setOptions((prev) => ({ ...DEFAULT_OPTIONS, ...prev, ...parsed.options }));
      }
      showToast(`Loaded preset "${found.name}"`);
    } catch {
      showToast('Failed to parse saved preset payload.');
    }
  };

  const handleSavePresetConfirm = async () => {
    if (!presetNameInput.trim()) return;
    setSavingPreset(true);
    try {
      const payload = JSON.stringify({ targets, options });
      const saved = await SavePgComparePreset('', presetNameInput.trim(), presetDescInput.trim(), payload);
      await loadPresetsAndSnapshots();
      setSelectedPresetId(saved.id);
      setShowSavePresetModal(false);
      setPresetNameInput('');
      setPresetDescInput('');
      showToast(`Saved compare preset "${saved.name}"`);
    } catch (e: any) {
      showToast(`Save preset failed: ${e?.message || e}`);
    } finally {
      setSavingPreset(false);
    }
  };

  const handleAddAllSavedProfiles = () => {
    setTargets((prev) => {
      const next = [...prev];
      for (const p of savedPgProfiles) {
        const dbName = p.database || 'postgres';
        const exists = next.some((t) => t.profileId === p.id && t.database === dbName);
        if (!exists) {
          next.push({
            id: makeTargetId(p.id, dbName, next.length),
            label: p.name,
            profileId: p.id,
            environment: p.environment || '',
            database: dbName,
            isBaseline: next.length === 0,
          });
          fetchDatabasesForProfile(p.id);
        }
      }
      return next;
    });
  };

  const handleRemoveTarget = (id: string) => {
    setTargets((prev) => {
      const filtered = prev.filter((t) => t.id !== id);
      if (filtered.length > 0 && !filtered.some((t) => t.isBaseline)) {
        filtered[0] = { ...filtered[0], isBaseline: true };
      }
      return filtered;
    });
  };

  const handleSetBaseline = (id: string) => {
    setTargets((prev) =>
      prev.map((t) => ({
        ...t,
        isBaseline: t.id === id,
      })),
    );
  };

  const handleChangeTargetDb = (id: string, nextDb: string) => {
    setTargets((prev) =>
      prev.map((t) => {
        if (t.id !== id) return t;
        const meta = getProfileMeta(t.profileId);
        const label =
          t.profileId === '__active__'
            ? `${meta.environment ? `${meta.environment} · ` : ''}${nextDb}`
            : `${meta.name} (${nextDb})`;
        return { ...t, database: nextDb, label };
      }),
    );
  };

  // Load union of schemas & tables across all selected targets
  const handleLoadScopeCatalog = useCallback(async () => {
    if (targets.length === 0) return;
    setCatalogLoading(true);
    setCatalogError(null);
    try {
      const info = (await LoadPgCompareScopeCatalog(targets as any)) as unknown as PgCompareCatalogInfo;
      setScopeCatalog(info);
    } catch (e: any) {
      setCatalogError(e?.message || String(e));
    } finally {
      setCatalogLoading(false);
    }
  }, [targets]);

  // Auto-load scope catalog when switching into schemas/tables mode
  useEffect(() => {
    if (
      (options.scopeMode === 'schemas' || options.scopeMode === 'tables') &&
      targets.length > 0 &&
      !scopeCatalog &&
      !catalogLoading
    ) {
      handleLoadScopeCatalog();
    }
  }, [options.scopeMode, targets.length, scopeCatalog, catalogLoading, handleLoadScopeCatalog]);

  // Reset scope catalog cache when target list changes meaningfully
  const targetFingerprint = useMemo(
    () => targets.map((t) => `${t.profileId}:${t.database}`).join('|'),
    [targets],
  );
  useEffect(() => {
    setScopeCatalog(null);
  }, [targetFingerprint]);

  const toggleSchema = (schemaName: string) => {
    setOptions((prev) => {
      const exists = prev.schemas.includes(schemaName);
      const nextSchemas = exists
        ? prev.schemas.filter((s) => s !== schemaName)
        : [...prev.schemas, schemaName];
      // Prune tables outside remaining selected schemas if schemas is non-empty
      const nextTables =
        nextSchemas.length > 0
          ? prev.tables.filter((st) => nextSchemas.includes(st.split('.')[0]))
          : prev.tables;
      return { ...prev, schemas: nextSchemas, tables: nextTables };
    });
  };

  const toggleTable = (fullTable: string) => {
    setOptions((prev) => {
      const exists = prev.tables.includes(fullTable);
      return {
        ...prev,
        tables: exists ? prev.tables.filter((x) => x !== fullTable) : [...prev.tables, fullTable],
      };
    });
  };

  // Available schemas & tables filtered by search box
  const visibleSchemas = useMemo(() => {
    const list = scopeCatalog?.schemas ?? [];
    const q = schemaSearch.trim().toLowerCase();
    if (!q) return list;
    return list.filter((s) => s.toLowerCase().includes(q));
  }, [scopeCatalog?.schemas, schemaSearch]);

  const visibleTables = useMemo(() => {
    let list = scopeCatalog?.allTables ?? [];
    if (options.schemas.length > 0) {
      const allowed = new Set(options.schemas);
      list = list.filter((st) => allowed.has(st.split('.')[0]));
    }
    const q = tableSearch.trim().toLowerCase();
    if (!q) return list;
    return list.filter((st) => st.toLowerCase().includes(q));
  }, [scopeCatalog?.allTables, options.schemas, tableSearch]);

  // Run Multi-DB Compare
  const handleRunCompare = async (overrideOptions?: PgMultiCompareOptions) => {
    if (targets.length < 2) {
      setRunError('Select at least 2 databases to compare.');
      return;
    }
    let effectiveOptions: PgMultiCompareOptions;
    if (overrideOptions) {
      effectiveOptions = overrideOptions;
      setOptions(overrideOptions);
      if (overrideOptions.rowCountMode !== 'none') {
        setRunRowCountAudit(true);
      }
    } else if (runRowCountAudit && !runSchemaMatrix) {
      effectiveOptions = {
        ...options,
        includeTables: true,
        includeIndexes: false,
        includeConstraints: false,
        includeViews: false,
        includeFunctions: false,
        includeTriggers: false,
        includeSequences: false,
        includeTypes: false,
        includeExtensions: false,
        includeRls: false,
        rowCountMode: options.rowCountMode === 'none' ? 'exact' : options.rowCountMode,
      };
    } else if (runRowCountAudit && runSchemaMatrix) {
      effectiveOptions = {
        ...options,
        includeTables: true,
        rowCountMode: options.rowCountMode === 'none' ? 'exact' : options.rowCountMode,
      };
    } else {
      effectiveOptions = {
        ...options,
        rowCountMode: 'none',
      };
    }
    setRunning(true);
    setElapsedMs(0);
    setRunError(null);
    setSelectedRow(null);
    setSelectedKeys(new Set());
    setFocusDbId('all');
    try {
      const res = (await ComparePgDatabases({
        targets,
        options: effectiveOptions,
      } as any)) as unknown as PgMultiCompareReport;
      setReport(res);
      const hasIssues =
        res.mismatchedObjects + res.missingObjects + res.extraObjects > 0;
      setStatusFilter(hasIssues ? 'issues' : 'all');
      setCategoryFilter('all');
      if (!overrideOptions) {
        setReportView(runRowCountAudit && !runSchemaMatrix ? 'row_audit' : 'matrix');
      }
      setSetupCollapsed(true);
      const firstNonBase = res.summaries.find((s) => !s.isBaseline && s.connected);
      setSyncTargetId(firstNonBase?.targetId || '');
    } catch (e: any) {
      setRunError(e?.message || String(e));
    } finally {
      setRunning(false);
    }
  };

  // Filtered Output Rows
  const categoryCounts = useMemo(() => {
    const map: Record<string, number> = {};
    for (const r of report?.rows ?? []) {
      map[r.category] = (map[r.category] || 0) + 1;
    }
    return map;
  }, [report?.rows]);

  const filteredRows = useMemo(() => {
    if (!report) return [];
    const q = rowSearch.trim().toLowerCase();
    return report.rows.filter((r) => {
      if (statusFilter === 'issues' && r.overallStatus === 'match') return false;
      if (statusFilter !== 'all' && statusFilter !== 'issues' && r.overallStatus !== statusFilter) {
        return false;
      }
      if (categoryFilter !== 'all' && r.category !== categoryFilter) return false;
      if (focusDbId !== 'all') {
        const cell = r.cells[focusDbId];
        if (!cell || cell.status === 'match' || cell.status === 'absent') return false;
      }
      if (q) {
        const hay = `${r.schema} ${r.name} ${r.parentTable || ''} ${r.diffSummary} ${r.category}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [report, statusFilter, categoryFilter, focusDbId, rowSearch]);

  const groupedRows = useMemo(() => {
    if (groupBy === 'flat') {
      return [{ group: '', rows: filteredRows }];
    }
    const groups = new Map<string, PgCompareObjectRow[]>();
    for (const r of filteredRows) {
      const key =
        groupBy === 'schema' ? r.schema || '(database-wide)' : r.category.toUpperCase();
      const arr = groups.get(key);
      if (arr) arr.push(r);
      else groups.set(key, [r]);
    }
    return Array.from(groups.entries()).map(([group, rows]) => ({ group, rows }));
  }, [filteredRows, groupBy]);

  const handleExport = async (fmt: 'html' | 'csv' | 'md' | 'json') => {
    if (!report) return;
    setExportDropdownOpen(false);
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    let content = '';
    if (fmt === 'html') content = generateCompareHTML(report);
    else if (fmt === 'csv') content = generateCompareCSV(report);
    else if (fmt === 'md') content = generateCompareMarkdown(report);
    else content = JSON.stringify(report, null, 2);

    try {
      const saved = await SavePgCompareReportFile(`planiq_db_compare_${stamp}.${fmt}`, content, fmt);
      if (saved) showToast(`Saved ${fmt.toUpperCase()} report to ${saved}`);
    } catch (e: any) {
      showToast(`Export error: ${e?.message || e}`);
    }
  };

  const handleCopyFullSyncSql = () => {
    if (!report || !syncTargetId) return;
    const summary = report.summaries.find((s) => s.targetId === syncTargetId);
    if (!summary) return;

    if (selectedKeys.size > 0) {
      const sql = buildSelectedSyncSQL(report, syncTargetId, selectedKeys);
      navigator?.clipboard?.writeText?.(sql);
      showToast(`Copied Sync SQL for ${selectedKeys.size} selected object(s) → ${summary.label}`);
      return;
    }

    if (!summary.syncSql) {
      showToast('No sync SQL generated for that target.');
      return;
    }
    navigator?.clipboard?.writeText?.(summary.syncSql);
    showToast(`Copied full dependency-ordered Sync SQL → ${summary.label}`);
  };

  const toggleRowCheck = (key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const actionableVisibleKeys = useMemo(
    () => filteredRows.filter((r) => r.overallStatus !== 'match').map((r) => r.key),
    [filteredRows],
  );
  const allVisibleActionableSelected =
    actionableVisibleKeys.length > 0 && actionableVisibleKeys.every((k) => selectedKeys.has(k));

  const toggleSelectAllVisible = () => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (allVisibleActionableSelected) {
        for (const k of actionableVisibleKeys) next.delete(k);
      } else {
        for (const k of actionableVisibleKeys) next.add(k);
      }
      return next;
    });
  };

  const availableBuilderDbs = dbListCache[builderProfileId] ?? [];

  return (
    <div className="pgc-root">
      {/* Toast Banner */}
      {toastMsg && (
        <div className="pgc-toast">
          <CheckCircle2 size={14} />
          <span>{toastMsg}</span>
        </div>
      )}

      {/* ─── Top Setup & Configuration Card (Collapsible) ─── */}
      {setupCollapsed ? (
        <div className="pgc-collapsed-bar">
          <div className="pgc-collapsed-left">
            <GitCompareArrows size={15} style={{ color: 'var(--accent-cyan)', flexShrink: 0 }} />
            <span className="pgc-collapsed-item">
              <strong>{targets.length} DBs</strong>
            </span>
            <span className="pgc-sep">·</span>
            <span className="pgc-collapsed-item">
              Baseline: <strong className="rbac-mono">{report?.baselineLabel || targets.find((t) => t.isBaseline)?.database || '—'}</strong>
            </span>
            <span className="pgc-sep">·</span>
            <span className="pgc-collapsed-item">
              Scope:{' '}
              <strong>
                {options.scopeMode === 'full'
                  ? 'Full Database'
                  : options.scopeMode === 'schemas'
                    ? `${options.schemas.length || 'All'} Schema(s)`
                    : `${options.tables.length || 'Filtered'} Table(s)`}
              </strong>
            </span>
            {report && (
              <>
                <span className="pgc-sep">·</span>
                <span className="pgc-collapsed-item" style={{ color: 'var(--text-muted)' }}>
                  {report.durationMs}ms
                </span>
              </>
            )}
          </div>
          <div className="pgc-collapsed-actions">
            <label
              className="pgc-inline-check"
              style={{ fontSize: 11.5 }}
              title="Include full Schema Matrix (tables, columns, indexes, constraints, views, functions, etc.)"
            >
              <input
                type="checkbox"
                checked={runSchemaMatrix}
                onChange={(e) => {
                  if (!e.target.checked && !runRowCountAudit) return;
                  setRunSchemaMatrix(e.target.checked);
                }}
              />
              <span>Schema Matrix</span>
            </label>
            <label
              className="pgc-inline-check"
              style={{ fontSize: 11.5 }}
              title="Include cross-DB Row Count Audit across all compared tables"
            >
              <input
                type="checkbox"
                checked={runRowCountAudit}
                onChange={(e) => {
                  if (!e.target.checked && !runSchemaMatrix) return;
                  setRunRowCountAudit(e.target.checked);
                }}
              />
              <span>Row Count Audit</span>
            </label>
            <button
              type="button"
              className="rbac-btn"
              onClick={() => setSetupCollapsed(false)}
            >
              <ChevronDown size={13} />
              <span>Edit Targets &amp; Scope</span>
            </button>
            <button
              type="button"
              className="rbac-btn rbac-btn-primary"
              disabled={running || targets.length < 2}
              onClick={() => handleRunCompare()}
            >
              <RefreshCw size={13} className={running ? 'pgb-spin' : ''} />
              <span>{running ? `Comparing… ${(elapsedMs / 1000).toFixed(1)}s` : 'Re-run Compare'}</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="pgc-setup-card">
          <div className="pgc-setup-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <GitCompareArrows size={16} style={{ color: 'var(--accent-cyan)' }} />
              <span style={{ fontWeight: 700, fontSize: 13.5 }}>
                Multi-DB Schema, Relationship &amp; Parity Compare
              </span>
              <span className="pgc-hint-pill">
                Select 2+ DBs (PROD, STG, QA, DEV) · Full DB, Schema, or Table filter
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <select
                className="rbac-select"
                style={{ fontSize: 11.5, maxWidth: 210 }}
                value={selectedPresetId}
                onChange={(e) => handleLoadPreset(e.target.value)}
                title="Load a saved multi-DB compare preset"
              >
                <option value="">Saved Presets ({presets.length})…</option>
                {presets.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="rbac-btn"
                style={{ fontSize: 11.5 }}
                onClick={() => {
                  const baseLabel = targets.find((t) => t.isBaseline)?.database || 'compare';
                  setPresetNameInput(`${baseLabel}_release_check`);
                  setPresetDescInput('');
                  setShowSavePresetModal(true);
                }}
                title="Save current DB targets, scope & options as a reusable preset"
              >
                <Bookmark size={12} />
                <span>Save Preset</span>
              </button>
              <button
                type="button"
                className="rbac-btn"
                style={{ fontSize: 11.5 }}
                onClick={() => {
                  const base = targets.find((t) => t.isBaseline && !t.snapshotId);
                  openCaptureSnapshotModal(base?.profileId, base?.database);
                }}
                title="Capture a point-in-time schema snapshot to SQLite for Time-Travel drift checks"
              >
                <Camera size={12} />
                <span>Capture Snapshot</span>
              </button>
              <button
                type="button"
                className="rbac-btn"
                style={{ fontSize: 11.5 }}
                onClick={() => setShowSnapVaultModal(true)}
                title="Browse saved schema snapshots & launch Time-Travel comparisons"
              >
                <History size={12} />
                <span>Snapshots ({snapshots.length})</span>
              </button>
              <button
                type="button"
                className="rbac-btn"
                style={{ fontSize: 11.5 }}
                onClick={() => setSetupCollapsed(true)}
                title="Collapse setup bar to maximize comparison workspace"
              >
                <ChevronUp size={13} />
                <span>Collapse Setup</span>
              </button>
            </div>
          </div>

          {/* 1. Target Databases Selector */}
          <div className="pgc-section">
            <div className="pgc-section-title-row">
              <div className="pgc-section-title">
                <Database size={13} />
                <span>1. Select Databases to Compare ({targets.length} selected)</span>
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {savedPgProfiles.length > 0 && (
                  <button
                    type="button"
                    className="rbac-btn"
                    style={{ padding: '3px 9px', fontSize: 11 }}
                    onClick={handleAddAllSavedProfiles}
                    title="Add every saved PostgreSQL profile (PROD, STG, QA, DEV)"
                  >
                    <Sparkles size={11} />
                    <span>+ Add All Saved PG ({savedPgProfiles.length})</span>
                  </button>
                )}
              </div>
            </div>

            {/* Selected Target Cards */}
            <div className="pgc-target-grid">
              {targets.map((t) => {
                const isSnap = Boolean(t.snapshotId || t.profileId === '__snapshot__');
                const availDbs = dbListCache[t.profileId] ?? [];
                const loadingDb = Boolean(dbLoadingMap[t.profileId]);
                return (
                  <div
                    key={t.id}
                    className={`pgc-target-card ${t.isBaseline ? 'baseline' : ''} ${isSnap ? 'pgc-snapshot-card' : ''}`}
                  >
                    <div className="pgc-target-top">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                        <button
                          type="button"
                          className={`pgc-star-btn ${t.isBaseline ? 'active' : ''}`}
                          onClick={() => handleSetBaseline(t.id)}
                          title={t.isBaseline ? 'Current Baseline DB' : 'Set as Baseline reference'}
                        >
                          <Star size={12} fill={t.isBaseline ? 'currentColor' : 'none'} />
                        </button>
                        <span className="pgc-target-name" title={t.label}>
                          {t.label}
                        </span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                        {isSnap && (
                          <span className="pgc-snapshot-badge" title="Saved SQLite Schema Snapshot">
                            <History size={9} /> SNAPSHOT
                          </span>
                        )}
                        {t.environment && (
                          <span className={`pgc-env-badge ${envBadgeClass(t.environment)}`}>
                            {t.environment}
                          </span>
                        )}
                        {t.isBaseline && (
                          <span className="pgc-baseline-badge">BASELINE</span>
                        )}
                        {!isSnap && (
                          <button
                            type="button"
                            className="pgc-icon-btn"
                            onClick={() => openCaptureSnapshotModal(t.profileId, t.database)}
                            title="Capture point-in-time snapshot of this database"
                          >
                            <Camera size={12} />
                          </button>
                        )}
                        <button
                          type="button"
                          className="pgc-icon-btn"
                          onClick={() => handleRemoveTarget(t.id)}
                          title="Remove from comparison"
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </div>

                    {isSnap ? (
                      <div className="pgc-target-db-row">
                        <span className="pgc-field-mini">
                          <Clock size={10} style={{ verticalAlign: '-1px', marginRight: 3 }} />
                          Captured:
                        </span>
                        <span className="rbac-mono" style={{ fontSize: 11, color: 'var(--text-main)' }}>
                          {t.database} · {t.snapshotAt ? formatLocalDateTime(t.snapshotAt) : 'Saved'}
                        </span>
                      </div>
                    ) : (
                      <div className="pgc-target-db-row">
                        <span className="pgc-field-mini">
                          {t.profileId === '__active__' ? 'Active Server' : 'Saved Profile'}
                        </span>
                        {availDbs.length > 0 ? (
                          <select
                            className="rbac-select rbac-mono pgc-db-select"
                            value={availDbs.includes(t.database) ? t.database : '__custom__'}
                            onChange={(e) => {
                              if (e.target.value !== '__custom__') {
                                handleChangeTargetDb(t.id, e.target.value);
                              }
                            }}
                          >
                            {!availDbs.includes(t.database) && (
                              <option value="__custom__">{t.database}</option>
                            )}
                            {availDbs.map((db) => (
                              <option key={db} value={db}>
                                {db}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            type="text"
                            className="rbac-input rbac-mono pgc-db-select"
                            value={t.database}
                            onChange={(e) => handleChangeTargetDb(t.id, e.target.value)}
                            placeholder="database"
                          />
                        )}
                        <button
                          type="button"
                          className="pgc-icon-btn"
                          onClick={() => fetchDatabasesForProfile(t.profileId, true)}
                          title="Refresh database list on this server"
                        >
                          <RefreshCw size={11} className={loadingDb ? 'pgb-spin' : ''} />
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}

              {/* + Add Database Builder Card */}
              <div className="pgc-add-target-card">
                <div className="pgc-add-title">
                  <Plus size={13} />
                  <span>Add Database or Snapshot Target</span>
                </div>
                <div className="pgc-add-controls">
                  <select
                    className="rbac-select"
                    style={{ flex: '1 1 160px', fontSize: 12 }}
                    value={builderProfileId}
                    onChange={(e) => setBuilderProfileId(e.target.value)}
                  >
                    <optgroup label="Live Connections">
                      {liveStatus?.connected && (
                        <option value="__active__">
                          Active Server ({liveStatus.serverName || 'Connected'})
                        </option>
                      )}
                      {savedPgProfiles.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                          {p.environment ? ` [${p.environment}]` : ''}
                        </option>
                      ))}
                    </optgroup>
                    {snapshots.length > 0 && (
                      <optgroup label="Saved Snapshots (Time-Travel)">
                        {snapshots.map((s) => (
                          <option key={s.id} value={`snap:${s.id}`}>
                            [Snapshot] {s.name} ({s.databaseName})
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>

                  {!builderProfileId.startsWith('snap:') && (
                    <>
                      {availableBuilderDbs.length > 0 ? (
                        <select
                          className="rbac-select rbac-mono"
                          style={{ flex: '1 1 130px', fontSize: 12 }}
                          value={builderDb}
                          onChange={(e) => setBuilderDb(e.target.value)}
                        >
                          {availableBuilderDbs.map((d) => (
                            <option key={d} value={d}>
                              {d}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          type="text"
                          className="rbac-input rbac-mono"
                          style={{ flex: '1 1 120px', fontSize: 12, padding: '5px 8px' }}
                          value={builderDb}
                          onChange={(e) => setBuilderDb(e.target.value)}
                          placeholder="db_name"
                        />
                      )}

                      <button
                        type="button"
                        className="rbac-btn"
                        style={{ padding: '5px 9px' }}
                        onClick={() => fetchDatabasesForProfile(builderProfileId, true)}
                        title="Fetch database names from server"
                      >
                        <RefreshCw size={12} className={dbLoadingMap[builderProfileId] ? 'pgb-spin' : ''} />
                      </button>
                    </>
                  )}

                  <button
                    type="button"
                    className="rbac-btn rbac-btn-primary"
                    style={{ padding: '5px 12px' }}
                    disabled={
                      !builderProfileId.startsWith('snap:') &&
                      !liveStatus?.connected &&
                      savedPgProfiles.length === 0
                    }
                    onClick={handleAddTarget}
                  >
                    <Plus size={13} />
                    <span>Add</span>
                  </button>
                </div>
                {dbErrorMap[builderProfileId] && (
                  <div className="pgc-mini-err">{dbErrorMap[builderProfileId]}</div>
                )}
              </div>
            </div>
          </div>

          {/* 2. Scope Selection: Full DB vs Schema Filter vs Table Filter */}
          <div className="pgc-section">
            <div className="pgc-section-title-row">
              <div className="pgc-section-title">
                <Layers size={13} />
                <span>2. Comparison Scope (Applied Across All Selected Databases)</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <div className="pgc-seg-group">
                  {(
                    [
                      { id: 'full', label: 'Full Database' },
                      { id: 'schemas', label: 'Select Schemas' },
                      { id: 'tables', label: 'Select Tables' },
                    ] as Array<{ id: PgCompareScopeMode; label: string }>
                  ).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className={`pgc-seg-btn ${options.scopeMode === m.id ? 'active' : ''}`}
                      onClick={() =>
                        setOptions((prev) => ({
                          ...prev,
                          scopeMode: m.id,
                          includeTables: m.id === 'tables' ? true : prev.includeTables,
                        }))
                      }
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
                {options.scopeMode !== 'full' && (
                  <button
                    type="button"
                    className="rbac-btn"
                    style={{ fontSize: 11.5 }}
                    disabled={catalogLoading || targets.length === 0}
                    onClick={handleLoadScopeCatalog}
                  >
                    <RefreshCw size={12} className={catalogLoading ? 'pgb-spin' : ''} />
                    <span>{catalogLoading ? 'Scanning DBs…' : 'Load Union Catalog'}</span>
                  </button>
                )}
              </div>
            </div>

            {catalogError && <div className="pgc-mini-err">{catalogError}</div>}
            {scopeCatalog?.targetErrors && Object.keys(scopeCatalog.targetErrors).length > 0 && (
              <div className="pgc-warn-banner" style={{ marginTop: 4 }}>
                <AlertTriangle size={13} />
                <span>
                  Partial catalog load:{' '}
                  {Object.entries(scopeCatalog.targetErrors)
                    .map(([id, err]) => {
                      const t = targets.find((x) => x.id === id);
                      return `${t?.label || id}: ${err}`;
                    })
                    .join(' | ')}
                </span>
              </div>
            )}

            {options.scopeMode !== 'full' && (
              <div className="pgc-scope-box">
                {/* Schema multi-select */}
                <div className="pgc-scope-col">
                  <div className="pgc-scope-col-head">
                    <span>
                      Schemas ({options.schemas.length} selected · empty = all {scopeCatalog?.schemas.length ?? 0})
                    </span>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="pgc-link-btn"
                        onClick={() =>
                          setOptions((prev) => ({
                            ...prev,
                            schemas: [...(scopeCatalog?.schemas ?? [])],
                          }))
                        }
                      >
                        All
                      </button>
                      <button
                        type="button"
                        className="pgc-link-btn"
                        onClick={() =>
                          setOptions((prev) => ({ ...prev, schemas: [], tables: [] }))
                        }
                      >
                        Clear
                      </button>
                    </div>
                  </div>
                  <div className="pgc-search-inline">
                    <Search size={12} />
                    <input
                      type="text"
                      value={schemaSearch}
                      onChange={(e) => setSchemaSearch(e.target.value)}
                      placeholder="Filter schemas…"
                    />
                  </div>
                  <div className="pgc-chip-scroll">
                    {visibleSchemas.length === 0 ? (
                      <div className="pgc-empty-inline">
                        {catalogLoading ? 'Loading schemas from selected DBs…' : 'No schemas loaded yet.'}
                      </div>
                    ) : (
                      visibleSchemas.map((s) => {
                        const sel = options.schemas.includes(s);
                        const cnt = scopeCatalog?.tablesBySchema?.[s]?.length ?? 0;
                        return (
                          <button
                            key={s}
                            type="button"
                            className={`pgc-pick-chip ${sel ? 'selected' : ''}`}
                            onClick={() => toggleSchema(s)}
                          >
                            <span className="rbac-mono">{s}</span>
                            <span className="pgc-pick-count">{cnt}</span>
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>

                {/* Table multi-select */}
                {options.scopeMode === 'tables' && (
                  <div className="pgc-scope-col">
                    <div className="pgc-scope-col-head">
                      <span>
                        Tables ({options.tables.length} selected · empty = all in selected schemas)
                      </span>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button
                          type="button"
                          className="pgc-link-btn"
                          onClick={() =>
                            setOptions((prev) => ({
                              ...prev,
                              tables: [...visibleTables],
                            }))
                          }
                        >
                          Select Visible ({visibleTables.length})
                        </button>
                        <button
                          type="button"
                          className="pgc-link-btn"
                          onClick={() => setOptions((prev) => ({ ...prev, tables: [] }))}
                        >
                          Clear
                        </button>
                      </div>
                    </div>
                    <div className="pgc-search-inline">
                      <Search size={12} />
                      <input
                        type="text"
                        value={tableSearch}
                        onChange={(e) => setTableSearch(e.target.value)}
                        placeholder="Filter schema.table…"
                      />
                    </div>
                    <div className="pgc-chip-scroll">
                      {visibleTables.length === 0 ? (
                        <div className="pgc-empty-inline">
                          {catalogLoading ? 'Loading tables…' : 'No matching tables found.'}
                        </div>
                      ) : (
                        visibleTables.map((tbl) => {
                          const sel = options.tables.includes(tbl);
                          return (
                            <button
                              key={tbl}
                              type="button"
                              className={`pgc-pick-chip ${sel ? 'selected' : ''}`}
                              onClick={() => toggleTable(tbl)}
                            >
                              <Table2 size={11} />
                              <span className="rbac-mono">{tbl}</span>
                            </button>
                          );
                        })
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 3. Options & Execute Bar */}
          <div className="pgc-footer-bar">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="rbac-btn"
                onClick={() => setShowAdvancedOpts((v) => !v)}
              >
                <SlidersHorizontal size={13} />
                <span>Objects &amp; Verification Options</span>
                {showAdvancedOpts ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
              </button>

              <label className="pgc-select-inline">
                <span>Row Counts:</span>
                <select
                  className="rbac-select"
                  style={{ fontSize: 11.5, padding: '3px 7px' }}
                  value={options.rowCountMode}
                  onChange={(e) => {
                    const mode = e.target.value as PgCompareRowCountMode;
                    setOptions((prev) => ({
                      ...prev,
                      rowCountMode: mode,
                    }));
                    if (mode !== 'none') {
                      setRunRowCountAudit(true);
                    } else if (runSchemaMatrix) {
                      setRunRowCountAudit(false);
                    }
                  }}
                >
                  <option value="none">Off (Schema Only)</option>
                  <option value="estimate">Fast Estimate (reltuples)</option>
                  <option value="exact">Exact COUNT(*)</option>
                </select>
              </label>

              {(options.rowCountMode === 'exact' || runRowCountAudit) && (
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <label className="pgc-select-inline" title="Choose Sequential or Parallel multi-worker COUNT(*) within each database">
                    <span>Audit Count:</span>
                    <select
                      className="rbac-select"
                      style={{
                        fontSize: 11.5,
                        padding: '3px 7px',
                        borderColor: (options.rowCountWorkers ?? 1) > 1 ? 'rgba(56, 189, 248, 0.55)' : undefined,
                      }}
                      value={(options.rowCountWorkers ?? 1) > 1 ? 'parallel' : 'sequential'}
                      onChange={(e) => {
                        const isParallel = e.target.value === 'parallel';
                        setOptions((prev) => ({
                          ...prev,
                          rowCountWorkers: isParallel ? (prev.rowCountWorkers && prev.rowCountWorkers > 1 ? prev.rowCountWorkers : 4) : 1,
                        }));
                      }}
                    >
                      <option value="sequential">Sequential</option>
                      <option value="parallel">Parallel</option>
                    </select>
                  </label>
                  {(options.rowCountWorkers ?? 1) > 1 && (
                    <label className="pgc-select-inline" title="Number of concurrent table-counting workers per database">
                      <span>Threads:</span>
                      <select
                        className="rbac-select rbac-mono"
                        style={{ fontSize: 11.5, padding: '3px 7px', borderColor: 'rgba(56, 189, 248, 0.55)' }}
                        value={options.rowCountWorkers ?? 4}
                        onChange={(e) =>
                          setOptions((prev) => ({
                            ...prev,
                            rowCountWorkers: Number(e.target.value) || 4,
                          }))
                        }
                      >
                        {[2, 3, 4, 5, 6, 8].map((n) => (
                          <option key={n} value={n}>
                            {n}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                </div>
              )}

              {liveStatus?.sshTunneled && (
                <label className="pgc-select-inline" title="Run catalog & row-count queries from your local Mac over the SSH tunnel, or directly on the VPS via SSH psql (much faster)">
                  <span>Execution Mode:</span>
                  <select
                    className="rbac-select"
                    style={{ fontSize: 11.5, padding: '3px 7px', borderColor: options.executionMode === 'remote_ssh' ? 'rgba(16, 185, 129, 0.55)' : undefined }}
                    value={options.executionMode || 'local'}
                    onChange={(e) =>
                      setOptions((prev) => ({
                        ...prev,
                        executionMode: e.target.value as 'local' | 'remote_ssh',
                      }))
                    }
                  >
                    <option value="local">Local (SSH Tunnel)</option>
                    <option value="remote_ssh">Direct on VPS (SSH · Fast)</option>
                  </select>
                </label>
              )}

              <label
                className="pgc-inline-check"
                title="Computes order-independent table data MD5 checksums (runs on Table Filter mode or up to 25 tables)"
              >
                <input
                  type="checkbox"
                  checked={options.includeDataChecksum}
                  onChange={(e) =>
                    setOptions((prev) => ({
                      ...prev,
                      includeDataChecksum: e.target.checked,
                    }))
                  }
                />
                <span>Data Checksum (MD5)</span>
              </label>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <label
                className="pgc-inline-check"
                style={{ fontSize: 12 }}
                title="Fetch full Schema Matrix (tables, columns, indexes, constraints, views, functions, triggers)"
              >
                <input
                  type="checkbox"
                  checked={runSchemaMatrix}
                  onChange={(e) => {
                    if (!e.target.checked && !runRowCountAudit) return;
                    setRunSchemaMatrix(e.target.checked);
                  }}
                />
                <span>Schema Matrix</span>
              </label>
              <label
                className="pgc-inline-check"
                style={{ fontSize: 12 }}
                title="Fetch cross-DB Row Count Audit (COUNT(*) / reltuples) across all tables"
              >
                <input
                  type="checkbox"
                  checked={runRowCountAudit}
                  onChange={(e) => {
                    if (!e.target.checked && !runSchemaMatrix) return;
                    const checked = e.target.checked;
                    setRunRowCountAudit(checked);
                    if (checked && options.rowCountMode === 'none') {
                      setOptions((prev) => ({ ...prev, rowCountMode: 'exact' }));
                    } else if (!checked) {
                      setOptions((prev) => ({ ...prev, rowCountMode: 'none' }));
                    }
                  }}
                />
                <span>Row Count Audit</span>
              </label>
              <button
                type="button"
                className="rbac-btn rbac-btn-primary"
                style={{ padding: '7px 16px', fontSize: 12.5, fontWeight: 700 }}
                disabled={running || targets.length < 2}
                onClick={() => handleRunCompare()}
              >
              {running ? (
                <>
                  <RefreshCw size={14} className="pgb-spin" />
                  <span>Comparing {targets.length} DBs… {(elapsedMs / 1000).toFixed(1)}s</span>
                </>
              ) : (
                <>
                  <Play size={14} />
                  <span>Run Multi-DB Compare</span>
                </>
              )}
              </button>
            </div>
          </div>

          {showAdvancedOpts && (
            <div className="pgc-adv-panel">
              <div className="pgc-adv-group">
                <span className="pgc-adv-label">Object Types:</span>
                {(
                  [
                    ['includeTables', 'Tables & Columns'],
                    ['includeConstraints', 'Constraints (PK/FK/UQ/CHK)'],
                    ['includeIndexes', 'Indexes'],
                    ['includeViews', 'Views & MatViews'],
                    ['includeFunctions', 'Functions & Procs'],
                    ['includeTriggers', 'Triggers'],
                    ['includeSequences', 'Sequences'],
                    ['includeTypes', 'Enums & Types'],
                    ['includeExtensions', 'Extensions'],
                    ['includeRls', 'RLS Policies'],
                    ['includePrivileges', 'Table Privileges (GRANTs)'],
                  ] as Array<[keyof PgMultiCompareOptions, string]>
                ).map(([key, label]) => (
                  <label key={key} className="pgc-check-pill">
                    <input
                      type="checkbox"
                      checked={Boolean(options[key])}
                      onChange={(e) =>
                        setOptions((prev) => ({ ...prev, [key]: e.target.checked }))
                      }
                    />
                    <span>{label}</span>
                  </label>
                ))}
              </div>

              <div className="pgc-adv-group">
                <span className="pgc-adv-label">Normalization &amp; Noise Control:</span>
                <label className="pgc-check-pill">
                  <input
                    type="checkbox"
                    checked={options.ignoreWhitespace}
                    onChange={(e) =>
                      setOptions((prev) => ({ ...prev, ignoreWhitespace: e.target.checked }))
                    }
                  />
                  <span>Ignore SQL Whitespace</span>
                </label>
                <label className="pgc-check-pill">
                  <input
                    type="checkbox"
                    checked={options.ignoreColumnOrder}
                    onChange={(e) =>
                      setOptions((prev) => ({ ...prev, ignoreColumnOrder: e.target.checked }))
                    }
                  />
                  <span>Ignore Column Order</span>
                </label>
                <label className="pgc-check-pill">
                  <input
                    type="checkbox"
                    checked={options.ignoreSequenceValue}
                    onChange={(e) =>
                      setOptions((prev) => ({ ...prev, ignoreSequenceValue: e.target.checked }))
                    }
                  />
                  <span>Ignore Sequence Last Value</span>
                </label>
                <label className="pgc-check-pill">
                  <input
                    type="checkbox"
                    checked={options.ignoreComments}
                    onChange={(e) =>
                      setOptions((prev) => ({ ...prev, ignoreComments: e.target.checked }))
                    }
                  />
                  <span>Ignore Table/Column Comments</span>
                </label>
              </div>
            </div>
          )}

          {runError && (
            <div className="pgc-err-banner">
              <XCircle size={15} style={{ flexShrink: 0 }} />
              <span>{runError}</span>
            </div>
          )}
        </div>
      )}

      {/* ─── OUTPUT SECTION: Match / Mismatch Report ─── */}
      {!report ? (
        <div className="pgc-empty-state">
          <div className="pgc-empty-card">
            <div className="pgc-empty-icon">
              <GitCompareArrows size={28} />
            </div>
            <h3>Multi-Database Match &amp; Mismatch Studio</h3>
            <p>
              Compare multiple PostgreSQL databases side-by-side (<strong>PROD vs STG vs QA vs DEV</strong>)
              across full databases, shared schemas, or specific tables—complete with column-level diffs,
              DDL comparison, optional row/data checksum parity, and ready-to-run sync SQL.
            </p>
            <div className="pgc-empty-hints">
              <span>1. Add 2 or more DB targets above &amp; star your Baseline</span>
              <span>2. Choose Full DB, Schema, or Table filter</span>
              <span>3. Click <strong>Run Multi-DB Compare</strong> to generate the Match / Mismatch report</span>
            </div>
          </div>
        </div>
      ) : (
        <div className="pgc-output-shell">
          {/* Explicit Comparison Direction Banner */}
          <div className="pgc-direction-bar">
            <div className="pgc-direction-flow">
              <span className="pgc-dir-chip base">
                <Star size={11} fill="currentColor" />
                <span>Source of Truth (Baseline):</span>
                <strong className="rbac-mono">{report.baselineLabel}</strong>
              </span>
              <ArrowRight size={14} style={{ color: 'var(--text-dim)', flexShrink: 0 }} />
              <span className="pgc-dir-chip targets">
                <span>Compared Targets:</span>
                <strong className="rbac-mono">
                  {report.summaries
                    .filter((s) => !s.isBaseline)
                    .map((s) => s.label)
                    .join(', ') || 'None'}
                </strong>
              </span>
            </div>
            <span className="pgc-dir-hint">
              Generated Sync SQL brings Target DBs in line with <strong>★ Baseline</strong> (dependency-ordered; CONCURRENTLY indexes outside BEGIN/COMMIT).
            </span>
          </div>

          {/* Executive Parity Summary Strip */}
          <div className="pgc-summary-strip">
            <div className="pgc-overall-card">
              <div className="pgc-overall-top">
                <span className="pgc-overall-title">Overall Parity</span>
                <span
                  className={`pgc-parity-badge ${
                    report.overallParityPercent >= 99.9
                      ? 'perfect'
                      : report.overallParityPercent >= 80
                        ? 'warn'
                        : 'bad'
                  }`}
                >
                  {report.overallParityPercent.toFixed(1)}%
                </span>
              </div>
              <div className="pgc-parity-bar">
                <div
                  className="pgc-parity-fill"
                  style={{
                    width: `${Math.max(2, Math.min(100, report.overallParityPercent))}%`,
                    background:
                      report.overallParityPercent >= 99.9
                        ? 'var(--accent-emerald)'
                        : report.overallParityPercent >= 80
                          ? 'var(--accent-amber)'
                          : 'var(--accent-red)',
                  }}
                />
              </div>
              <div className="pgc-overall-counts">
                <span className="pgc-cnt-match">✓ {report.matchedObjects} Match</span>
                <span className="pgc-cnt-diff">≠ {report.mismatchedObjects} Drift</span>
                <span className="pgc-cnt-miss">✗ {report.missingObjects} Missing</span>
                <span className="pgc-cnt-extra">+ {report.extraObjects} Extra</span>
              </div>
            </div>

            {report.summaries.map((s) => {
              const activeFilter = focusDbId === s.targetId;
              return (
                <button
                  key={s.targetId}
                  type="button"
                  className={`pgc-db-card ${s.isBaseline ? 'baseline' : ''} ${activeFilter ? 'focused' : ''}`}
                  onClick={() => {
                    if (s.isBaseline) return;
                    setFocusDbId((prev) => (prev === s.targetId ? 'all' : s.targetId));
                  }}
                  title={
                    s.isBaseline
                      ? 'Reference Baseline Database'
                      : 'Click to filter report to mismatches on this database'
                  }
                >
                  <div className="pgc-db-card-head">
                    <span className="pgc-db-label" title={s.label}>
                      {s.isBaseline && <Star size={11} style={{ color: 'var(--accent-amber)' }} fill="currentColor" />}
                      <span>{s.label}</span>
                    </span>
                    {s.environment && (
                      <span className={`pgc-env-badge ${envBadgeClass(s.environment)}`}>
                        {s.environment}
                      </span>
                    )}
                  </div>
                  <div className="pgc-db-sub rbac-mono">
                    <Server size={11} />
                    <span>{s.database}</span>
                    <span>· {s.durationMs}ms</span>
                  </div>
                  {s.connected ? (
                    <div className="pgc-db-metrics">
                      <span className="pgc-cnt-match">✓ {s.matched}</span>
                      <span className="pgc-cnt-diff">≠ {s.mismatched}</span>
                      <span className="pgc-cnt-miss">✗ {s.missing}</span>
                      <span className="pgc-cnt-extra">+ {s.extra}</span>
                      <span className="pgc-db-pct">{s.parityPercent.toFixed(0)}%</span>
                    </div>
                  ) : (
                    <div className="pgc-db-err" title={s.error}>
                      ✗ {s.error || 'Connection failed'}
                    </div>
                  )}
                </button>
              );
            })}
          </div>

          {/* Report Toolbar */}
          <div className="pgc-report-toolbar">
            <div className="pgc-toolbar-left">
              <div className="pgc-seg-group" style={{ marginRight: 4 }}>
                <button
                  type="button"
                  className={`pgc-seg-btn ${reportView === 'matrix' ? 'active' : ''}`}
                  onClick={() => setReportView('matrix')}
                >
                  Schema Matrix
                </button>
                <button
                  type="button"
                  className={`pgc-seg-btn ${reportView === 'row_audit' ? 'active' : ''}`}
                  onClick={() => setReportView('row_audit')}
                >
                  Row Count Audit ({report.rows.filter((r) => r.category === 'table').length})
                </button>
              </div>
              <div className="pgc-status-pills">
                {(
                  [
                    {
                      id: 'issues',
                      label: `Mismatches (${report.mismatchedObjects + report.missingObjects + report.extraObjects})`,
                    },
                    { id: 'all', label: `All (${report.totalObjects})` },
                    { id: 'match', label: `Matches (${report.matchedObjects})` },
                    { id: 'mismatch', label: `Modified (${report.mismatchedObjects})` },
                    { id: 'missing', label: `Missing (${report.missingObjects})` },
                    { id: 'extra', label: `Extra (${report.extraObjects})` },
                  ] as Array<{ id: StatusFilter; label: string }>
                ).map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className={`pgc-filter-pill ${statusFilter === p.id ? 'active' : ''}`}
                    onClick={() => setStatusFilter(p.id)}
                  >
                    {p.label}
                  </button>
                ))}
              </div>

              <div className="pgc-search-inline" style={{ minWidth: 190 }}>
                <Filter size={12} />
                <input
                  type="text"
                  value={rowSearch}
                  onChange={(e) => setRowSearch(e.target.value)}
                  placeholder="Search object, schema, table…"
                />
              </div>

              <select
                className="rbac-select"
                style={{ fontSize: 11.5 }}
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value)}
              >
                <option value="all">All Categories ({report.totalObjects})</option>
                {Object.entries(categoryCounts).map(([cat, cnt]) => (
                  <option key={cat} value={cat}>
                    {cat.toUpperCase()} ({cnt})
                  </option>
                ))}
              </select>

              <select
                className="rbac-select"
                style={{ fontSize: 11.5 }}
                value={groupBy}
                onChange={(e) => setGroupBy(e.target.value as GroupByMode)}
              >
                <option value="flat">Group: Flat</option>
                <option value="schema">Group: By Schema</option>
                <option value="category">Group: By Category</option>
              </select>

              {focusDbId !== 'all' && (
                <button
                  type="button"
                  className="rbac-btn"
                  style={{ fontSize: 11, padding: '3px 8px' }}
                  onClick={() => setFocusDbId('all')}
                >
                  Clear DB Filter ✕
                </button>
              )}
            </div>

            <div className="pgc-toolbar-right">
              {report.summaries.some((s) => !s.isBaseline && s.connected) && (
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <select
                    className="rbac-select"
                    style={{ fontSize: 11.5 }}
                    value={syncTargetId}
                    onChange={(e) => setSyncTargetId(e.target.value)}
                  >
                    {report.summaries
                      .filter((s) => !s.isBaseline && s.connected)
                      .map((s) => (
                        <option key={s.targetId} value={s.targetId}>
                          Sync SQL → {s.label}
                        </option>
                      ))}
                  </select>
                  <button
                    type="button"
                    className={`rbac-btn ${selectedKeys.size > 0 ? 'rbac-btn-primary' : ''}`}
                    style={{ fontSize: 11.5 }}
                    onClick={handleCopyFullSyncSql}
                    title="Copy dependency-ordered Sync SQL (selected rows only, or full target script)"
                  >
                    <Copy size={12} />
                    <span>
                      {selectedKeys.size > 0
                        ? `Copy Selected SQL (${selectedKeys.size})`
                        : 'Copy Full Sync SQL'}
                    </span>
                  </button>
                  {selectedKeys.size > 0 && (
                    <button
                      type="button"
                      className="rbac-btn"
                      style={{ fontSize: 11, padding: '4px 7px' }}
                      onClick={() => setSelectedKeys(new Set())}
                      title="Clear row selection"
                    >
                      Clear
                    </button>
                  )}
                </div>
              )}

              <div style={{ position: 'relative' }}>
                <button
                  type="button"
                  className="rbac-btn rbac-btn-primary"
                  style={{ fontSize: 11.5 }}
                  onClick={() => setExportDropdownOpen((v) => !v)}
                >
                  <Download size={12} />
                  <span>Export Report</span>
                  <ChevronDown size={12} />
                </button>
                {exportDropdownOpen && (
                  <div className="pgc-export-menu" onMouseLeave={() => setExportDropdownOpen(false)}>
                    <button type="button" onClick={() => handleExport('html')}>
                      <Check size={12} /> Export HTML Executive Report
                    </button>
                    <button type="button" onClick={() => handleExport('csv')}>
                      <FileSpreadsheet size={12} /> Export CSV Matrix
                    </button>
                    <button type="button" onClick={() => handleExport('md')}>
                      <Copy size={12} /> Export Markdown Summary
                    </button>
                    <button type="button" onClick={() => handleExport('json')}>
                      <Database size={12} /> Export Raw JSON
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Inline Status & Risk Legend */}
          <div className="pgc-legend-bar">
            <span className="pgc-legend-title">Legend:</span>
            <span className="pgc-legend-item">
              <span className="pgc-status-pill pgc-status-match">✓ Identical</span> Matches Baseline
            </span>
            <span className="pgc-legend-item">
              <span className="pgc-status-pill pgc-status-mismatch">≠ Drifted</span> Exists in both, definition differs
            </span>
            <span className="pgc-legend-item">
              <span className="pgc-status-pill pgc-status-missing">✗ Missing in Target</span> In Baseline only (CREATE/ADD)
            </span>
            <span className="pgc-legend-item">
              <span className="pgc-status-pill pgc-status-extra">+ Extra in Target</span> Only in Target (Review before DROP)
            </span>
            <span className="pgc-legend-item">
              <span className="pgc-status-pill pgc-status-absent">— Not in DB</span> Absent in Baseline &amp; Target
            </span>
          </div>

          {/* ─── Row Count Audit Section (Cross-DB) OR Main Comparison Matrix ─── */}
          {reportView === 'row_audit' ? (() => {
            const q = rowSearch.trim().toLowerCase();
            const tableRows = report.rows.filter((r) => {
              if (r.category !== 'table') return false;
              if (q && !`${r.schema}.${r.name}`.toLowerCase().includes(q)) return false;
              return true;
            });
            const baseSum = report.summaries.find((s) => s.isBaseline) || report.summaries[0];
            const hasAnyCounts = tableRows.some((r) =>
              report.summaries.some((s) => typeof r.cells[s.targetId]?.rowCount === 'number'),
            );
            let parityCount = 0;
            let driftCount = 0;
            let totalBaseRows = 0;

            const auditItems = tableRows.map((r) => {
              const baseCell = baseSum ? r.cells[baseSum.targetId] : undefined;
              const baseCnt = typeof baseCell?.rowCount === 'number' ? baseCell.rowCount : null;
              if (baseCnt !== null) totalBaseRows += baseCnt;
              let hasDrift = false;
              for (const s of report.summaries) {
                if (s.targetId === baseSum?.targetId) continue;
                const tc = r.cells[s.targetId];
                const tCnt = typeof tc?.rowCount === 'number' ? tc.rowCount : null;
                if (tc?.status === 'absent' || tc?.status === 'missing' || tc?.status === 'error') {
                  hasDrift = true;
                } else if (baseCnt !== null && tCnt !== null && baseCnt !== tCnt) {
                  hasDrift = true;
                } else if (baseCell?.dataHash && tc?.dataHash && baseCell.dataHash !== tc.dataHash) {
                  hasDrift = true;
                }
              }
              if (hasDrift) driftCount++;
              else parityCount++;
              return { row: r, baseCnt, baseCell, hasDrift };
            });

            const displayedAudit = auditDriftOnly ? auditItems.filter((a) => a.hasDrift) : auditItems;

            return (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                    <span className="rbac-stat-pill rbac-mono">Tables Audited: {auditItems.length}</span>
                    <span className="rbac-stat-pill rbac-mono" style={{ color: '#34d399', borderColor: 'rgba(16, 185, 129, 0.4)' }}>
                      Exact Parity: {parityCount}
                    </span>
                    <span className="rbac-stat-pill rbac-mono" style={{ color: driftCount > 0 ? '#fbbf24' : '#94a3b8', borderColor: driftCount > 0 ? 'rgba(245, 158, 11, 0.45)' : undefined }}>
                      Row Drift: {driftCount}
                    </span>
                    {hasAnyCounts && (
                      <span className="rbac-stat-pill rbac-mono">
                        Baseline Total: {totalBaseRows.toLocaleString()} rows
                      </span>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11.5, color: 'var(--text-muted)', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={auditDriftOnly}
                        onChange={(e) => setAuditDriftOnly(e.target.checked)}
                      />
                      <span>Drift Only</span>
                    </label>
                    <button
                      type="button"
                      className="rbac-btn rbac-btn-primary"
                      disabled={running}
                      onClick={() => handleRunCompare({ ...options, rowCountMode: 'exact' })}
                      title="Re-run comparison with Exact COUNT(*) on every table across all compared DBs"
                    >
                      <RefreshCw size={12} className={running ? 'pgb-spin' : ''} />
                      <span>{hasAnyCounts ? 'Refresh Exact Counts' : 'Run Exact Row Count Audit'}</span>
                    </button>
                  </div>
                </div>

                {!hasAnyCounts && (
                  <div
                    style={{
                      padding: '10px 12px',
                      borderRadius: 8,
                      background: 'rgba(56, 189, 248, 0.08)',
                      border: '1px solid rgba(56, 189, 248, 0.3)',
                      fontSize: 12,
                      color: 'var(--text-muted)',
                    }}
                  >
                    Row counts were set to <strong>Off (Schema Only)</strong> for this run. Click{' '}
                    <strong>Run Exact Row Count Audit</strong> to compute exact <code>COUNT(*)</code> across all compared databases.
                  </div>
                )}

                <div className="pgc-matrix-wrap">
                  <table className="pgc-matrix-table">
                    <thead>
                      <tr>
                        <th style={{ minWidth: 210 }}>Schema.Table</th>
                        {report.summaries.map((s) => (
                          <th key={s.targetId} style={{ minWidth: 150 }}>
                            <div className="pgc-th-db">
                              <div className="pgc-th-title">
                                {s.isBaseline && (
                                  <Star size={11} style={{ color: 'var(--accent-amber)' }} fill="currentColor" />
                                )}
                                <span>{s.label}</span>
                              </div>
                              <span className="pgc-th-sub">{s.isBaseline ? 'Baseline Count' : 'Count (Δ vs Base)'}</span>
                            </div>
                          </th>
                        ))}
                        <th style={{ minWidth: 110 }}>Audit Status</th>
                        <th style={{ minWidth: 100 }}>Data Diff</th>
                      </tr>
                    </thead>
                    <tbody>
                      {displayedAudit.length === 0 ? (
                        <tr>
                          <td colSpan={report.summaries.length + 3} style={{ textAlign: 'center', padding: 28, color: 'var(--text-muted)' }}>
                            {auditDriftOnly ? 'No row count or checksum drift detected across audited tables.' : 'No tables in current scope.'}
                          </td>
                        </tr>
                      ) : (
                        displayedAudit.map(({ row: r, baseCnt, baseCell, hasDrift }) => (
                          <tr key={r.key} className="pgc-matrix-row">
                            <td className="rbac-mono pgc-obj-name">
                              {r.schema ? `${r.schema}.${r.name}` : r.name}
                            </td>
                            {report.summaries.map((s) => {
                              const c = r.cells[s.targetId];
                              if (!c || c.status === 'absent' || c.status === 'missing') {
                                return (
                                  <td key={s.targetId} className="rbac-mono" style={{ color: 'var(--accent-red)' }}>
                                    MISSING
                                  </td>
                                );
                              }
                              const cnt = typeof c.rowCount === 'number' ? c.rowCount : null;
                              const delta = !s.isBaseline && baseCnt !== null && cnt !== null ? cnt - baseCnt : null;
                              const hashDiff = !s.isBaseline && baseCell?.dataHash && c.dataHash && baseCell.dataHash !== c.dataHash;
                              return (
                                <td key={s.targetId} className="rbac-mono" style={{ fontSize: 11.5 }}>
                                  <span>{cnt !== null ? cnt.toLocaleString() : '—'}</span>
                                  {delta !== null && delta !== 0 && (
                                    <span style={{ marginLeft: 6, color: delta > 0 ? '#38bdf8' : '#fb7185', fontWeight: 700 }}>
                                      ({delta > 0 ? `+${delta.toLocaleString()}` : delta.toLocaleString()})
                                    </span>
                                  )}
                                  {hashDiff && (
                                    <span style={{ marginLeft: 6, fontSize: 10, color: '#fbbf24' }} title="Data MD5 checksum differs">
                                      MD5≠
                                    </span>
                                  )}
                                </td>
                              );
                            })}
                            <td>
                              <span className={`pgc-status-pill ${hasDrift ? 'pgc-status-mismatch' : 'pgc-status-match'}`}>
                                {hasDrift ? 'ROW DRIFT' : 'PARITY'}
                              </span>
                            </td>
                            <td>
                              {targets.filter((t) => !t.snapshotId).length >= 2 ? (
                                <button
                                  type="button"
                                  className="rbac-btn"
                                  style={{ fontSize: 10.5, padding: '3px 8px' }}
                                  onClick={() => setRowDiffTarget({ schema: r.schema || 'public', table: r.name })}
                                >
                                  Diff Rows
                                </button>
                              ) : (
                                <span style={{ color: 'var(--text-dim)', fontSize: 11 }}>Live DBs only</span>
                              )}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            );
          })() : (
            <div className="pgc-main-split">
            <div className="pgc-matrix-wrap">
              <table className="pgc-matrix-table">
                <thead>
                  <tr>
                    <th style={{ width: 32, textAlign: 'center' }} title="Select objects for partial / cherry-picked Sync SQL">
                      <input
                        type="checkbox"
                        checked={allVisibleActionableSelected}
                        disabled={actionableVisibleKeys.length === 0}
                        onChange={toggleSelectAllVisible}
                        title="Select/deselect all differing visible rows"
                      />
                    </th>
                    <th style={{ width: 105 }} title="Overall comparison result relative to Baseline">
                      Parity Status
                    </th>
                    <th style={{ width: 88 }} title="Deployment risk of applying generated Sync SQL">
                      Risk
                    </th>
                    <th style={{ width: 92 }} title="PostgreSQL object type">
                      Object Type
                    </th>
                    <th style={{ minWidth: 210 }} title="Qualified schema and object name">
                      Schema · Object
                    </th>
                    {report.summaries.map((s) => (
                      <th
                        key={s.targetId}
                        style={{ minWidth: 155 }}
                        title={
                          s.isBaseline
                            ? `Baseline (Source of Truth): ${s.label}`
                            : `Target DB compared against Baseline: ${s.label}`
                        }
                      >
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                            {s.isBaseline && (
                              <Star size={11} style={{ color: 'var(--accent-amber)' }} fill="currentColor" />
                            )}
                            <span>{s.label}</span>
                          </div>
                          <span className="pgc-th-sub">
                            {s.isBaseline ? '★ Source of Truth' : 'Target vs Baseline'}
                          </span>
                        </div>
                      </th>
                    ))}
                    <th style={{ minWidth: 210 }} title="Exact columns, types, constraints, or properties that differ">
                      What Differs
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {filteredRows.length === 0 ? (
                    <tr>
                      <td
                        colSpan={report.summaries.length + 6}
                        style={{ textAlign: 'center', padding: 36, color: 'var(--text-muted)' }}
                      >
                        {statusFilter === 'issues' && report.totalObjects > 0 ? (
                          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
                            <CheckCircle2 size={26} style={{ color: 'var(--accent-emerald)' }} />
                            <strong style={{ color: 'var(--text-main)' }}>
                              100% Exact Match across all reachable databases!
                            </strong>
                            <span>
                              Switch filter to <strong>All ({report.totalObjects})</strong> to browse every matched object.
                            </span>
                          </div>
                        ) : (
                          'No objects match the current filter criteria.'
                        )}
                      </td>
                    </tr>
                  ) : (
                    groupedRows.map((grp) => (
                      <React.Fragment key={grp.group || 'all'}>
                        {grp.group && (
                          <tr className="pgc-group-row">
                            <td colSpan={report.summaries.length + 6}>
                              <strong>{grp.group}</strong> ({grp.rows.length})
                            </td>
                          </tr>
                        )}
                        {grp.rows.map((r) => {
                          const isSelected = selectedRow?.key === r.key;
                          const isChecked = selectedKeys.has(r.key);
                          const canCheck = r.overallStatus !== 'match';
                          const risk = r.overallStatus === 'match' ? '' : r.riskLevel || 'safe';
                          const objLabel = r.parentTable
                            ? `${r.parentTable} → ${r.name}`
                            : r.schema && r.schema !== r.name
                              ? `${r.schema}.${r.name}`
                              : r.name;
                          return (
                            <tr
                              key={r.key}
                              className={`pgc-matrix-row pgc-row-${r.overallStatus} ${isSelected ? 'selected' : ''}`}
                              onClick={() => setSelectedRow(r)}
                            >
                              <td
                                style={{ textAlign: 'center' }}
                                onClick={(e) => {
                                  e.stopPropagation();
                                }}
                              >
                                <input
                                  type="checkbox"
                                  checked={isChecked}
                                  disabled={!canCheck}
                                  onChange={() => toggleRowCheck(r.key)}
                                  title={canCheck ? 'Include in selective Sync SQL' : 'Matched objects need no sync'}
                                />
                              </td>
                              <td>
                                <span className={`pgc-status-pill pgc-status-${r.overallStatus}`}>
                                  {r.overallStatus.toUpperCase()}
                                </span>
                              </td>
                              <td>
                                {risk ? (
                                  <span className={`pgc-risk-pill pgc-risk-${risk}`}>
                                    {risk.toUpperCase()}
                                  </span>
                                ) : (
                                  <span style={{ color: 'var(--text-dim)', fontSize: 11 }}>—</span>
                                )}
                              </td>
                              <td>
                                <span className="pgc-cat-pill">{r.category}</span>
                              </td>
                              <td className="rbac-mono pgc-obj-name" title={objLabel}>
                                {objLabel}
                              </td>
                              {report.summaries.map((s) => {
                                const c = r.cells[s.targetId];
                                if (!c) return <td key={s.targetId}>—</td>;
                                return (
                                  <td key={s.targetId}>
                                    <span className={`pgc-cell-pill pgc-status-${c.status}`}>
                                      {c.summary}
                                    </span>
                                  </td>
                                );
                              })}
                              <td className="pgc-diff-desc" title={r.diffSummary}>
                                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                                  <span>
                                    {r.isBreaking && (
                                      <AlertTriangle
                                        size={12}
                                        style={{ color: 'var(--accent-red)', marginRight: 5, verticalAlign: '-2px' }}
                                      />
                                    )}
                                    {r.diffSummary}
                                  </span>
                                  {r.category === 'table' && targets.filter((t) => !t.snapshotId).length >= 2 && (
                                    <button
                                      type="button"
                                      className="rbac-btn"
                                      style={{ fontSize: 10.5, padding: '2px 7px', flexShrink: 0 }}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setRowDiffTarget({ schema: r.schema || 'public', table: r.name });
                                      }}
                                      title="Compare actual table rows by primary key & generate data sync SQL"
                                    >
                                      Diff Rows
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </React.Fragment>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            {selectedRow && (
              <CompareDiffInspector
                row={selectedRow}
                summaries={report.summaries}
                baselineId={report.baselineId}
                onClose={() => setSelectedRow(null)}
              />
            )}
          </div>
          )}
        </div>
      )}

      {/* ─── Custom Modal 1: Save Compare Preset (and Manage Presets) ─── */}
      {showSavePresetModal && (
        <div className="rbac-modal-backdrop" onClick={() => setShowSavePresetModal(false)}>
          <div
            className="rbac-modal"
            style={{ maxWidth: 520, padding: 20, gap: 12 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Bookmark size={16} style={{ color: 'var(--accent-cyan)' }} />
                <h3 style={{ margin: 0, fontSize: 15, fontWeight: 700 }}>
                  Save &amp; Manage Compare Presets
                </h3>
              </div>
              <button type="button" className="pgc-icon-btn" onClick={() => setShowSavePresetModal(false)}>
                <X size={15} />
              </button>
            </div>

            <div className="pgb-field">
              <span className="pgb-field-label">Preset Name</span>
              <input
                type="text"
                className="rbac-input"
                autoFocus
                value={presetNameInput}
                onChange={(e) => setPresetNameInput(e.target.value)}
                placeholder="e.g. Release Check: DEV → QA → PROD"
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && presetNameInput.trim()) handleSavePresetConfirm();
                }}
              />
            </div>

            <div className="pgb-field">
              <span className="pgb-field-label">Description (Optional)</span>
              <input
                type="text"
                className="rbac-input"
                value={presetDescInput}
                onChange={(e) => setPresetDescInput(e.target.value)}
                placeholder="e.g. Billing + Auth schemas pre-deployment parity"
              />
            </div>

            {presets.length > 0 && (
              <div className="pgc-section-box" style={{ maxHeight: 160, overflowY: 'auto' }}>
                <div className="pgc-section-head">
                  <span>Existing Saved Presets ({presets.length})</span>
                </div>
                <div className="pgc-vault-list">
                  {presets.map((p) => (
                    <div key={p.id} className="pgc-vault-row">
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontWeight: 700, fontSize: 12 }}>{p.name}</div>
                        {p.description && (
                          <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{p.description}</div>
                        )}
                      </div>
                      <button
                        type="button"
                        className="rbac-btn"
                        style={{ padding: '2px 8px', fontSize: 11 }}
                        onClick={() => {
                          handleLoadPreset(p.id);
                          setShowSavePresetModal(false);
                        }}
                      >
                        Load
                      </button>
                      <button
                        type="button"
                        className="pgc-icon-btn"
                        title="Delete preset"
                        onClick={async () => {
                          await DeletePgComparePreset(p.id);
                          if (selectedPresetId === p.id) setSelectedPresetId('');
                          loadPresetsAndSnapshots();
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="rbac-btn" onClick={() => setShowSavePresetModal(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="rbac-btn rbac-btn-primary"
                disabled={savingPreset || !presetNameInput.trim()}
                onClick={handleSavePresetConfirm}
              >
                <Save size={13} />
                <span>{savingPreset ? 'Saving…' : 'Save Preset'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ─── Custom Modal 2: Capture Point-in-Time Schema Snapshot ─── */}
      {showCaptureSnapModal && (
        <div className="rbac-modal-backdrop" onClick={() => setShowCaptureSnapModal(false)}>
          <div
            className="rbac-modal"
            style={{ maxWidth: 500, padding: 20, gap: 12 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Camera size={16} style={{ color: 'var(--accent-cyan)' }} />
                <h3 style={{ margin: 0, fontSize: 15, fontWeight: 700 }}>
                  Capture Schema Snapshot (Time-Travel)
                </h3>
              </div>
              <button type="button" className="pgc-icon-btn" onClick={() => setShowCaptureSnapModal(false)}>
                <X size={15} />
              </button>
            </div>

            <p style={{ margin: 0, fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.45 }}>
              Saves full structural metadata (schemas, tables, columns, comments, constraints, indexes,
              views, routines, triggers, sequences, enums, grants &amp; RLS) to local SQLite so you can compare
              against it anytime later.
            </p>

            <div className="pgb-field-grid">
              <div className="pgb-field">
                <span className="pgb-field-label">Source Server</span>
                <select
                  className="rbac-select"
                  value={snapSourceProfileId}
                  onChange={(e) => {
                    const pid = e.target.value;
                    setSnapSourceProfileId(pid);
                    const meta = getProfileMeta(pid);
                    setSnapSourceDb(meta.defaultDb);
                    fetchDatabasesForProfile(pid);
                  }}
                >
                  {liveStatus?.connected && (
                    <option value="__active__">Active Server ({liveStatus.serverName || 'Connected'})</option>
                  )}
                  {savedPgProfiles.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}{p.environment ? ` [${p.environment}]` : ''}
                    </option>
                  ))}
                </select>
              </div>
              <div className="pgb-field">
                <span className="pgb-field-label">Database</span>
                {(dbListCache[snapSourceProfileId]?.length ?? 0) > 0 ? (
                  <select
                    className="rbac-select rbac-mono"
                    value={snapSourceDb}
                    onChange={(e) => setSnapSourceDb(e.target.value)}
                  >
                    {dbListCache[snapSourceProfileId].map((d) => (
                      <option key={d} value={d}>{d}</option>
                    ))}
                  </select>
                ) : (
                  <input
                    type="text"
                    className="rbac-input rbac-mono"
                    value={snapSourceDb}
                    onChange={(e) => setSnapSourceDb(e.target.value)}
                  />
                )}
              </div>
            </div>

            <div className="pgb-field">
              <span className="pgb-field-label">Snapshot Name</span>
              <input
                type="text"
                className="rbac-input"
                value={snapNameInput}
                onChange={(e) => setSnapNameInput(e.target.value)}
                placeholder="e.g. PROD_app_db_2026-12-02"
              />
            </div>

            <div className="pgb-field">
              <span className="pgb-field-label">Release / Audit Tag (Optional)</span>
              <input
                type="text"
                className="rbac-input"
                value={snapTagInput}
                onChange={(e) => setSnapTagInput(e.target.value)}
                placeholder="e.g. pre-release v2.5, baseline-dec"
              />
            </div>

            {captureSnapErr && <div className="pgc-err-banner">{captureSnapErr}</div>}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="rbac-btn" onClick={() => setShowCaptureSnapModal(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="rbac-btn rbac-btn-primary"
                disabled={capturingSnap || !snapSourceDb.trim() || !snapNameInput.trim()}
                onClick={handleConfirmCaptureSnapshot}
              >
                <Camera size={13} />
                <span>{capturingSnap ? 'Capturing Snapshot…' : 'Capture & Save'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ─── Custom Modal 3: Snapshot Vault & Time-Travel Launcher ─── */}
      {showSnapVaultModal && (
        <div className="rbac-modal-backdrop" onClick={() => setShowSnapVaultModal(false)}>
          <div
            className="rbac-modal"
            style={{ maxWidth: 740, width: '92vw', padding: 20, gap: 12 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <History size={17} style={{ color: 'var(--accent-cyan)' }} />
                <h3 style={{ margin: 0, fontSize: 15, fontWeight: 700 }}>
                  Saved Schema Snapshot Vault ({snapshots.length})
                </h3>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <button
                  type="button"
                  className="rbac-btn rbac-btn-primary"
                  style={{ fontSize: 11.5 }}
                  onClick={() => {
                    setShowSnapVaultModal(false);
                    openCaptureSnapshotModal();
                  }}
                >
                  <Camera size={12} />
                  <span>New Snapshot</span>
                </button>
                <button type="button" className="pgc-icon-btn" onClick={() => setShowSnapVaultModal(false)}>
                  <X size={15} />
                </button>
              </div>
            </div>

            <div className="pgc-search-inline">
              <Search size={13} />
              <input
                type="text"
                value={snapSearch}
                onChange={(e) => setSnapSearch(e.target.value)}
                placeholder="Search snapshots by name, tag, environment, or database…"
              />
            </div>

            <div className="pgc-vault-scroll">
              {snapshots.length === 0 ? (
                <div style={{ textAlign: 'center', padding: 28, color: 'var(--text-muted)', fontSize: 12.5 }}>
                  No schema snapshots saved yet. Click <strong>Capture Snapshot</strong> to freeze a point-in-time
                  schema state for Time-Travel drift detection!
                </div>
              ) : (
                snapshots
                  .filter((s) => {
                    const q = snapSearch.trim().toLowerCase();
                    if (!q) return true;
                    return `${s.name} ${s.tag || ''} ${s.environment || ''} ${s.databaseName}`.toLowerCase().includes(q);
                  })
                  .map((s) => (
                    <div key={s.id} className="pgc-vault-row">
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <strong style={{ fontSize: 12.5 }}>{s.name}</strong>
                          {s.environment && (
                            <span className={`pgc-env-badge ${envBadgeClass(s.environment)}`}>
                              {s.environment}
                            </span>
                          )}
                          {s.tag && <span className="pgc-cat-pill">{s.tag}</span>}
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 3 }}>
                          DB: <code className="rbac-mono">{s.databaseName}</code> · {s.schemaCount} schemas ·{' '}
                          {s.tableCount} tables · {s.objectCount} objects · {(s.sizeBytes / 1024).toFixed(1)} KB ·{' '}
                          {formatLocalDateTime(s.createdAt)}
                        </div>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                        <button
                          type="button"
                          className="rbac-btn"
                          style={{ fontSize: 11, padding: '4px 9px' }}
                          onClick={() => {
                            handleAddSnapshotTarget(s, false);
                            setShowSnapVaultModal(false);
                          }}
                          title="Add this snapshot as a target/baseline in your current comparison"
                        >
                          <Plus size={11} />
                          <span>Add</span>
                        </button>
                        <button
                          type="button"
                          className="rbac-btn rbac-btn-primary"
                          style={{ fontSize: 11, padding: '4px 9px' }}
                          onClick={() => handleStartTimeTravelVsLive(s)}
                          title="Set this historical snapshot as ★ Baseline vs the live database today"
                        >
                          <Clock size={11} />
                          <span>Time-Travel vs Live</span>
                        </button>
                        <button
                          type="button"
                          className="pgc-icon-btn"
                          title="Delete snapshot"
                          onClick={async () => {
                            await DeletePgCompareSnapshot(s.id);
                            loadPresetsAndSnapshots();
                          }}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>
                  ))
              )}
            </div>
          </div>
        </div>
      )}
      {rowDiffTarget && (() => {
        const liveTargets = targets.filter((t) => !t.snapshotId);
        const baseT = liveTargets.find((t) => t.isBaseline) || liveTargets[0];
        const others = liveTargets.filter((t) => t.id !== baseT?.id);
        if (!baseT || others.length === 0) return null;
        return (
          <RowDataDiffModal
            schema={rowDiffTarget.schema}
            table={rowDiffTarget.table}
            baselineTarget={baseT}
            candidateTargets={others}
            initialTargetId={focusDbId !== 'all' ? focusDbId : syncTargetId}
            onClose={() => setRowDiffTarget(null)}
          />
        );
      })()}
    </div>
  );
};

import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  Activity,
  Zap,
  Play,
  Pause,
  RefreshCw,
  Clock,
  Database,
  Cpu,
  Layers,
  ShieldAlert,
  Server,
  AlertTriangle,
  ArrowRight,
  TrendingUp,
  FileCode2,
  HardDrive,
  Eye,
  CheckCircle2,
  KeyRound,
  Filter,
  Plus,
  X,
  Search,
  ChevronDown,
  SlidersHorizontal,
  Copy,
  Check,
  AlertOctagon,
  Terminal,
  ListFilter,
  Flame,
  GitCommit,
  Sparkles,
  Info,
  Moon,
  BarChart3,
  BarChart2,
  HelpCircle,
  FolderTree,
  Trash2,
  Network,
  Gauge,
  Download
} from 'lucide-react';
import {
  ActiveSession,
  QueryStoreEntry,
  LiveDeadlockReport,
  ServerVitals,
  ConnectionStatus,
  LiveWaitStat,
  LiveBlockingSession,
  LiveMissingIndex,
  LiveTempDBUsage,
  ColumnFilter,
  IdleSession,
  PerformanceAdvisor,
  WaitTimeHistoryPoint,
  BufferPoolConsumer,
  UnusedIndex,
  DuplicateIndex,
  EngineInternalsReport,
  CPUSchedulerInfo,
  NUMANodeInfo,
  PLEReport,
  NUMAPLENode,
  PLECulpritQuery,
  TableEvictionImpact,
  PLEDoctorInsight,
  PgConfigReport,
  SqlServerConfigReport
} from '../types/livedb';
import {
  GetLiveActiveSessions,
  GetLiveSessionPlan,
  GetLiveQueryStore,
  GetLiveDeadlocks,
  GetLiveServerVitals,
  GetLiveEngineInternals,
  GetLivePLEReport,
  GetRadarPagePollingConfig,
  SetRadarPagePolling
} from '../../wailsjs/go/main/App';
import { DPAWaitAnalyzer } from './DPAWaitAnalyzer';
import { DPAQueryWaitChart } from './DPAQueryWaitChart';
import { QueryStoreStudio } from './QueryStoreStudio';
import { PgSharedBuffersView } from './pg/PgSharedBuffersView';
import { PgVitalsView } from './pg/PgVitalsView';
import { PgConfigsView } from './pg/PgConfigsView';
import { SqlServerConfigsView } from './SqlServerConfigsView';
import { formatAdvisorMetricString } from '../utils/durationFormatter';
import { downloadCapturedPlanFile } from '../utils/planExports';

interface LiveRadarTabProps {
  status: ConnectionStatus | null;
  engine?: 'sqlserver' | 'postgresql';
  onOpenConnectModal: () => void;
  onLoadPlanXML: (xml: string, name: string) => void;
  onLoadDeadlockXML: (xml: string) => void;
}

type SubTabType =
  | 'advisors'
  | 'sessions'
  | 'sleeping'
  | 'waithistory'
  | 'blocking'
  | 'waits'
  | 'querystore'
  | 'bufferpool'
  | 'indexes'
  | 'deadlocks'
  | 'tempdb'
  | 'vitals'
  | 'configs';

interface ColumnDef {
  id: string;
  label: string;
  defaultVisible: boolean;
  type: 'text' | 'number' | 'category';
}

const SESSION_COLUMNS: ColumnDef[] = [
  { id: 'spid', label: 'SPID', defaultVisible: true, type: 'number' },
  { id: 'status', label: 'Status', defaultVisible: true, type: 'category' },
  { id: 'command', label: 'Command', defaultVisible: true, type: 'category' },
  { id: 'databaseName', label: 'Database', defaultVisible: false, type: 'category' },
  { id: 'elapsed', label: 'Elapsed', defaultVisible: true, type: 'number' },
  { id: 'waitType', label: 'Wait Type', defaultVisible: true, type: 'category' },
  { id: 'cpu', label: 'CPU Time', defaultVisible: true, type: 'number' },
  { id: 'readsWrites', label: 'Reads / Writes', defaultVisible: true, type: 'number' },
  { id: 'memory', label: 'Memory Grant', defaultVisible: false, type: 'number' },
  { id: 'programHost', label: 'Program / Host', defaultVisible: true, type: 'text' },
  { id: 'login', label: 'Login User', defaultVisible: false, type: 'text' },
  { id: 'progress', label: 'Progress %', defaultVisible: false, type: 'number' },
  { id: 'queryPreview', label: 'Query Preview', defaultVisible: true, type: 'text' },
  { id: 'action', label: 'Action', defaultVisible: true, type: 'text' }
];

export const LiveRadarTab: React.FC<LiveRadarTabProps> = ({
  status,
  engine = 'sqlserver',
  onOpenConnectModal,
  onLoadPlanXML,
  onLoadDeadlockXML,
}) => {
  const isPg = engine === 'postgresql' || status?.serverType === 'postgresql';
  const isConnected = !!(status && status.connected);
  const [activeSubTab, setActiveSubTab] = useState<SubTabType>('sessions');
  const [radarCategory, setRadarCategory] = useState<'all' | 'activity' | 'waits' | 'engine'>('all');

  // Live Data States
  const [sessions, setSessions] = useState<ActiveSession[]>([]);
  const [queryStoreEntries, setQueryStoreEntries] = useState<QueryStoreEntry[]>([]);
  const [deadlocks, setDeadlocks] = useState<LiveDeadlockReport[]>([]);
  const [vitals, setVitals] = useState<ServerVitals | null>(null);
  const [waitStats, setWaitStats] = useState<LiveWaitStat[]>([]);
  const [blockingSessions, setBlockingSessions] = useState<LiveBlockingSession[]>([]);
  const [missingIndexes, setMissingIndexes] = useState<LiveMissingIndex[]>([]);
  const [tempDbUsage, setTempDbUsage] = useState<LiveTempDBUsage[]>([]);
  const [idleSessions, setIdleSessions] = useState<IdleSession[]>([]);

  // Enterprise Observability States (SolarWinds DPA Engine)
  const [advisors, setAdvisors] = useState<PerformanceAdvisor[]>([]);

  useEffect(() => {
    if (!isConnected) {
      setAdvisors([]);
      setPgConfigReport(null);
      setSqlConfigReport(null);
    }
  }, [isPg, isConnected]);
  const [advisorFilter, setAdvisorFilter] = useState<'all' | 'critical' | 'warning' | 'info'>('all');
  const [advisorCategoryFilter, setAdvisorCategoryFilter] = useState<string>('all');
  const [advisorViewMode, setAdvisorViewMode] = useState<'hourly' | 'daily'>('hourly');
  const [advisorSelectedDay, setAdvisorSelectedDay] = useState<string>('all');
  const [advisorSelectedHour, setAdvisorSelectedHour] = useState<string>('all');
  const [expandedAdvisorId, setExpandedAdvisorId] = useState<string | null>(null);
  const [openWaitGraphAdvisorId, setOpenWaitGraphAdvisorId] = useState<string | null>(null);
  const [advisorTableView, setAdvisorTableView] = useState<'cards' | 'table'>('cards');

  const [waitHistory, setWaitHistory] = useState<WaitTimeHistoryPoint[]>([]);
  const [waitGranularity, setWaitGranularity] = useState<'hourly' | 'daily'>('hourly');
  const [selectedHistoryPoint, setSelectedHistoryPoint] = useState<WaitTimeHistoryPoint | null>(null);

  const [bufferPool, setBufferPool] = useState<BufferPoolConsumer[]>([]);
  const [bufferPoolError, setBufferPoolError] = useState<string | null>(null);
  const [bufferLimit, setBufferLimit] = useState<number>(() => {
    const saved = localStorage.getItem('planiq_radar_buffer_limit');
    return saved ? parseInt(saved, 10) : 50;
  });
  const [bufferLimitInput, setBufferLimitInput] = useState<string>(bufferLimit.toString());

  // Page Life Expectancy (PLE) & NUMA Heatmap
  const [pleReport, setPleReport] = useState<PLEReport | null>(null);
  const [pleLoading, setPleLoading] = useState<boolean>(false);
  const [bufferTabMode, setBufferTabMode] = useState<'ple' | 'tables'>('ple');
  const [culpritFilter, setCulpritFilter] = useState<string>('');
  const [culpritSeverity, setCulpritSeverity] = useState<'all' | 'critical' | 'high'>('all');
  const [copiedQueryId, setCopiedQueryId] = useState<string | null>(null);

  const handleCopyQuery = (text: string, id: string) => {
    if (navigator?.clipboard?.writeText) {
      navigator.clipboard.writeText(text);
      setCopiedQueryId(id);
      setTimeout(() => setCopiedQueryId(null), 2000);
    }
  };

  const formatSecondsReadable = (sec: number): string => {
    if (!sec || sec <= 0) return '0s';
    if (sec < 60) return `${sec.toFixed(0)}s`;
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    if (m < 60) return `${m}m ${s > 0 ? s + 's' : ''}`;
    const h = Math.floor(m / 60);
    const remM = m % 60;
    return `${h}h ${remM > 0 ? remM + 'm' : ''}`;
  };

  const filteredCulprits = useMemo(() => {
    if (!pleReport || !pleReport.culpritQueries) return [];
    return pleReport.culpritQueries.filter((q) => {
      if (culpritSeverity === 'critical' && q.impactSeverity !== 'CRITICAL') return false;
      if (culpritSeverity === 'high' && q.impactSeverity !== 'CRITICAL' && q.impactSeverity !== 'HIGH') return false;
      if (culpritFilter.trim()) {
        const needle = culpritFilter.toLowerCase();
        const matchesText = q.queryText.toLowerCase().includes(needle);
        const matchesHash = q.queryHash.toLowerCase().includes(needle);
        const matchesId = String(q.queryId).includes(needle) || String(q.planId).includes(needle);
        return matchesText || matchesHash || matchesId;
      }
      return true;
    });
  }, [pleReport, culpritFilter, culpritSeverity]);

  const [indexSubTab, setIndexSubTab] = useState<'missing' | 'unused' | 'duplicate'>('missing');
  const [unusedIndexes, setUnusedIndexes] = useState<UnusedIndex[]>([]);
  const [duplicateIndexes, setDuplicateIndexes] = useState<DuplicateIndex[]>([]);
  const [unusedLimit, setUnusedLimit] = useState<number>(() => {
    const saved = localStorage.getItem('planiq_radar_unused_limit');
    return saved ? parseInt(saved, 10) : 30;
  });
  const [unusedLimitInput, setUnusedLimitInput] = useState<string>(unusedLimit.toString());

  // Deep Engine Internals (Erik Darling sp_PressureDetector parity)
  const [engineInternals, setEngineInternals] = useState<EngineInternalsReport | null>(null);
  const [pgConfigReport, setPgConfigReport] = useState<PgConfigReport | null>(null);
  const [sqlConfigReport, setSqlConfigReport] = useState<SqlServerConfigReport | null>(null);
  const [vitalsSubTab, setVitalsSubTab] = useState<'overview' | 'schedulers' | 'attribution' | 'numa'>('overview');
  const [schedulerFilter, setSchedulerFilter] = useState<'all' | 'warning' | 'active'>('all');
  const [taskSearch, setTaskSearch] = useState<string>('');
  const [taskStateFilter, setTaskStateFilter] = useState<'all' | 'RUNNING' | 'RUNNABLE'>('all');

  // Sorting & Controls
  const [qsOrderBy, setQsOrderBy] = useState<'cpu' | 'duration' | 'reads' | 'spills'>('cpu');
  const [isAutoRefresh, setIsAutoRefresh] = useState<boolean>(true);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [lastUpdated, setLastUpdated] = useState<Date>(new Date());
  const [selectedPlanLoading, setSelectedPlanLoading] = useState<string | null>(null);

  // Column Visibility State for Active Sessions
  const [visibleColumns, setVisibleColumns] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {};
    SESSION_COLUMNS.forEach((c) => {
      init[c.id] = c.defaultVisible;
    });
    return init;
  });
  const [showColPicker, setShowColPicker] = useState<boolean>(false);

  // Dynamic Multi-Column Filters for Active Sessions
  const [sessionFilters, setSessionFilters] = useState<ColumnFilter[]>([
    { id: 'f-1', columnId: 'status', operator: 'contains', value: '' }
  ]);

  // Dynamic Filters for Sleeping / Idle Sessions
  const [idleFilters, setIdleFilters] = useState<ColumnFilter[]>([
    { id: 'idl-1', columnId: 'status', operator: 'contains', value: '' }
  ]);

  // Dynamic Multi-Column Filters for Query Store
  const [qsFilters, setQsFilters] = useState<ColumnFilter[]>([
    { id: 'qs-1', columnId: 'queryText', operator: 'contains', value: '' }
  ]);

  // Dynamic Filters for Wait Stats
  const [waitCategoryFilter, setWaitCategoryFilter] = useState<string>('all');
  const [waitSearch, setWaitSearch] = useState<string>('');

  // Selected Session for 360° Detail Modal
  const [inspectSession, setInspectSession] = useState<any | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!inspectSession) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setInspectSession(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [inspectSession]);

  // Persistent SQLite Page Polling Configuration (for 12 Live Radar subtabs)
  const [pagePollingConfig, setPagePollingConfig] = useState<Record<string, boolean>>({
    advisors: true,
    sessions: true,
    sleeping: true,
    waithistory: true,
    blocking: true,
    waits: true,
    querystore: true,
    bufferpool: true,
    indexes: true,
    deadlocks: true,
    tempdb: true,
    vitals: true,
    configs: true,
  });

  // Load polling config from SQLite on component mount
  useEffect(() => {
    let isMounted = true;
    const loadConfig = async () => {
      try {
        const app = (window as any).go?.main?.App;
        if (app?.GetRadarPagePollingConfig) {
          const cfg = await app.GetRadarPagePollingConfig();
          if (cfg && typeof cfg === 'object' && isMounted) {
            setPagePollingConfig((prev) => ({ ...prev, ...cfg }));
          }
        }
      } catch (err) {
        console.error('Failed to load page polling config from SQLite:', err);
      }
    };
    loadConfig();
    return () => {
      isMounted = false;
    };
  }, []);

  // Persist enable/disable state for a page to SQLite DB
  const togglePagePolling = async (pageId: SubTabType) => {
    const current = pagePollingConfig[pageId] !== false;
    const nextVal = !current;

    // Optimistic UI update
    setPagePollingConfig((prev) => ({ ...prev, [pageId]: nextVal }));

    // Persist to SQLite DB
    try {
      const app = (window as any).go?.main?.App;
      if (app?.SetRadarPagePolling) {
        await app.SetRadarPagePolling(pageId, nextVal);
      }
    } catch (err) {
      console.error(`Failed to save polling config for ${pageId} to SQLite:`, err);
    }
  };

  // Beautiful modern toggle switch for the top-right corner of each Live Radar page
  const renderPagePollingToggle = (pageId: SubTabType) => {
    const isEnabled = pagePollingConfig[pageId] !== false;
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          togglePagePolling(pageId);
        }}
        className={`radar-page-poll-toggle ${isEnabled ? 'enabled' : 'disabled'}`}
        title={`Click to ${isEnabled ? 'pause' : 'resume'} live background polling for this page (Saved to SQLite config)`}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
          <span
            style={{
              width: '7px',
              height: '7px',
              borderRadius: '50%',
              background: isEnabled ? '#10b981' : '#64748b',
              boxShadow: isEnabled ? '0 0 6px #10b981' : 'none',
              display: 'inline-block',
            }}
          />
          <span style={{ fontSize: '11px', fontWeight: 700, letterSpacing: '0.02em' }}>
            {isEnabled ? 'Live Polling' : 'Polling Paused'}
          </span>
        </span>

        <div className="radar-poll-toggle-track" style={{ background: isEnabled ? '#10b981' : 'rgba(255, 255, 255, 0.16)' }}>
          <div
            className="radar-poll-toggle-thumb"
            style={{
              transform: isEnabled ? 'translateX(13px)' : 'translateX(0px)',
            }}
          />
        </div>
      </button>
    );
  };

  // Helper to extract Day and Hour from advisor timestamp
  const parseAdvisorTimestamp = (ts: string) => {
    if (!ts) return { day: 'Today', hour: 'Current Hour', raw: '' };
    if (/^\d{4}-\d{2}-\d{2}/.test(ts)) {
      const parts = ts.split(' ');
      const datePart = parts[0];
      const timePart = parts[1] || '00:00';
      const hourPart = timePart.split(':')[0] + ':00';
      return { day: datePart, hour: hourPart, raw: ts };
    }
    if (ts.includes(' as of ')) {
      const [d, h] = ts.split(' as of ');
      return { day: d.trim(), hour: h.trim(), raw: ts };
    }
    return { day: 'Today', hour: ts, raw: ts };
  };

  const { uniqueAdvisorDays, uniqueAdvisorHours } = useMemo(() => {
    const daysSet = new Set<string>();
    const hoursSet = new Set<string>();
    advisors.forEach((adv) => {
      const { day, hour } = parseAdvisorTimestamp(adv.timestamp || '');
      if (day) daysSet.add(day);
      if (hour) hoursSet.add(hour);
    });
    return {
      uniqueAdvisorDays: Array.from(daysSet).sort().reverse(),
      uniqueAdvisorHours: Array.from(hoursSet).sort().reverse(),
    };
  }, [advisors]);

  // Aggregated wait points for Hourly vs Daily Wait Trend
  const displayWaitPoints = useMemo(() => {
    if (waitGranularity === 'hourly') return waitHistory;
    const dayMap: Record<string, WaitTimeHistoryPoint> = {};
    waitHistory.forEach((pt) => {
      const dayKey = pt.intervalLabel.split(' ')[0] || pt.intervalLabel;
      if (!dayMap[dayKey]) {
        dayMap[dayKey] = {
          intervalLabel: dayKey,
          totalWaitMs: 0,
          cpuWaitMs: 0,
          lockWaitMs: 0,
          ioWaitMs: 0,
          memoryWaitMs: 0,
          otherWaitMs: 0,
          executionCount: 0,
          isAnomaly: false,
          anomalyReason: ''
        };
      }
      dayMap[dayKey].totalWaitMs += pt.totalWaitMs;
      dayMap[dayKey].cpuWaitMs += pt.cpuWaitMs;
      dayMap[dayKey].lockWaitMs += pt.lockWaitMs;
      dayMap[dayKey].ioWaitMs += pt.ioWaitMs;
      dayMap[dayKey].memoryWaitMs += pt.memoryWaitMs;
      dayMap[dayKey].otherWaitMs += pt.otherWaitMs;
      dayMap[dayKey].executionCount += pt.executionCount;
      if (pt.isAnomaly) {
        dayMap[dayKey].isAnomaly = true;
        dayMap[dayKey].anomalyReason = pt.anomalyReason;
      }
    });
    return Object.values(dayMap);
  }, [waitHistory, waitGranularity]);

  const timerRef = useRef<any>(null);

  const handleCopy = (text: string, key: string) => {
    navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1800);
  };

  const formatDuration = (seconds?: number) => {
    const totalSec = Math.max(0, Math.floor(seconds ?? 0));
    if (totalSec < 60) return `${totalSec}s`;
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    if (m < 60) return `${m}m ${s}s`;
    const h = Math.floor(m / 60);
    const remM = m % 60;
    return `${h}h ${remM}m`;
  };

  // Configurable Row Limits with LocalStorage Persistence
  const [activeLimit, setActiveLimit] = useState<number>(() => {
    const saved = localStorage.getItem('planiq_radar_active_limit');
    return saved ? parseInt(saved, 10) : 200;
  });
  const [activeLimitInput, setActiveLimitInput] = useState<string>(activeLimit.toString());

  const [idleLimit, setIdleLimit] = useState<number>(() => {
    const saved = localStorage.getItem('planiq_radar_idle_limit');
    return saved ? parseInt(saved, 10) : 500;
  });
  const [idleLimitInput, setIdleLimitInput] = useState<string>(idleLimit.toString());

  const [qsLimit, setQsLimit] = useState<number>(() => {
    const saved = localStorage.getItem('planiq_radar_qs_limit');
    return saved ? parseInt(saved, 10) : 25;
  });
  const [qsLimitInput, setQsLimitInput] = useState<string>(qsLimit.toString());

  const [waitsLimit, setWaitsLimit] = useState<number>(() => {
    const saved = localStorage.getItem('planiq_radar_waits_limit');
    return saved ? parseInt(saved, 10) : 50;
  });
  const [waitsLimitInput, setWaitsLimitInput] = useState<string>(waitsLimit.toString());

  const [deadlocksLimit, setDeadlocksLimit] = useState<number>(() => {
    const saved = localStorage.getItem('planiq_radar_deadlocks_limit');
    return saved ? parseInt(saved, 10) : 15;
  });
  const [deadlocksLimitInput, setDeadlocksLimitInput] = useState<string>(deadlocksLimit.toString());

  const [indexesLimit, setIndexesLimit] = useState<number>(() => {
    const saved = localStorage.getItem('planiq_radar_indexes_limit');
    return saved ? parseInt(saved, 10) : 30;
  });
  const [indexesLimitInput, setIndexesLimitInput] = useState<string>(indexesLimit.toString());

  const [tempDbLimit, setTempDbLimit] = useState<number>(() => {
    const saved = localStorage.getItem('planiq_radar_tempdb_limit');
    return saved ? parseInt(saved, 10) : 100;
  });
  const [tempDbLimitInput, setTempDbLimitInput] = useState<string>(tempDbLimit.toString());

  // Limit Apply Handlers
  const applyActiveLimit = (val: number | string) => {
    const parsed = typeof val === 'number' ? val : parseInt(val, 10);
    const valid = isNaN(parsed) || parsed < 1 ? 200 : Math.min(5000, parsed);
    setActiveLimit(valid);
    setActiveLimitInput(valid.toString());
    localStorage.setItem('planiq_radar_active_limit', valid.toString());
  };

  const applyIdleLimit = (val: number | string) => {
    const parsed = typeof val === 'number' ? val : parseInt(val, 10);
    const valid = isNaN(parsed) || parsed < 1 ? 500 : Math.min(10000, parsed);
    setIdleLimit(valid);
    setIdleLimitInput(valid.toString());
    localStorage.setItem('planiq_radar_idle_limit', valid.toString());
  };

  const applyQsLimit = (val: number | string) => {
    const parsed = typeof val === 'number' ? val : parseInt(val, 10);
    const valid = isNaN(parsed) || parsed < 1 ? 25 : Math.min(500, parsed);
    setQsLimit(valid);
    setQsLimitInput(valid.toString());
    localStorage.setItem('planiq_radar_qs_limit', valid.toString());
  };

  const applyWaitsLimit = (val: number | string) => {
    const parsed = typeof val === 'number' ? val : parseInt(val, 10);
    const valid = isNaN(parsed) || parsed < 1 ? 50 : Math.min(500, parsed);
    setWaitsLimit(valid);
    setWaitsLimitInput(valid.toString());
    localStorage.setItem('planiq_radar_waits_limit', valid.toString());
  };

  const applyDeadlocksLimit = (val: number | string) => {
    const parsed = typeof val === 'number' ? val : parseInt(val, 10);
    const valid = isNaN(parsed) || parsed < 1 ? 15 : Math.min(100, parsed);
    setDeadlocksLimit(valid);
    setDeadlocksLimitInput(valid.toString());
    localStorage.setItem('planiq_radar_deadlocks_limit', valid.toString());
  };

  const applyIndexesLimit = (val: number | string) => {
    const parsed = typeof val === 'number' ? val : parseInt(val, 10);
    const valid = isNaN(parsed) || parsed < 1 ? 30 : Math.min(200, parsed);
    setIndexesLimit(valid);
    setIndexesLimitInput(valid.toString());
    localStorage.setItem('planiq_radar_indexes_limit', valid.toString());
  };

  const applyTempDbLimit = (val: number | string) => {
    const parsed = typeof val === 'number' ? val : parseInt(val, 10);
    const valid = isNaN(parsed) || parsed < 1 ? 100 : Math.min(1000, parsed);
    setTempDbLimit(valid);
    setTempDbLimitInput(valid.toString());
    localStorage.setItem('planiq_radar_tempdb_limit', valid.toString());
  };

  const applyBufferLimit = (val: number | string) => {
    const parsed = typeof val === 'number' ? val : parseInt(val, 10);
    const valid = isNaN(parsed) || parsed < 1 ? 50 : Math.min(200, parsed);
    setBufferLimit(valid);
    setBufferLimitInput(valid.toString());
    localStorage.setItem('planiq_radar_buffer_limit', valid.toString());
  };

  const applyUnusedLimit = (val: number | string) => {
    const parsed = typeof val === 'number' ? val : parseInt(val, 10);
    const valid = isNaN(parsed) || parsed < 1 ? 30 : Math.min(200, parsed);
    setUnusedLimit(valid);
    setUnusedLimitInput(valid.toString());
    localStorage.setItem('planiq_radar_unused_limit', valid.toString());
  };

  // Fetch data
  const fetchData = async (trigger?: boolean | React.SyntheticEvent) => {
    if (!isConnected) return;
    const isManual = trigger === true || (trigger && typeof trigger === 'object');
    if (!isManual && pagePollingConfig[activeSubTab] === false) {
      return; // Polling disabled for this page in SQLite config
    }
    setIsLoading(true);
    try {
      const app = (window as any).go?.main?.App;
      if (typeof window !== 'undefined' && app) {
        if (activeSubTab === 'advisors') {
          if (app.GetLiveAdvisors) {
            const adv = await app.GetLiveAdvisors();
            setAdvisors(adv || []);
          }
        } else if (activeSubTab === 'sessions') {
          const res = await app.GetLiveActiveSessions(activeLimit);
          setSessions(res || []);
          if (app.GetLiveIdleSessions) {
            app.GetLiveIdleSessions(idleLimit).then((idles: any) => setIdleSessions(idles || []));
          }
        } else if (activeSubTab === 'sleeping') {
          if (app.GetLiveIdleSessions) {
            const idles = await app.GetLiveIdleSessions(idleLimit);
            setIdleSessions(idles || []);
          }
        } else if (activeSubTab === 'waithistory') {
          if (app.GetLiveWaitHistory) {
            const hist = await app.GetLiveWaitHistory();
            setWaitHistory(hist || []);
            if (hist && hist.length > 0 && !selectedHistoryPoint) {
              setSelectedHistoryPoint(hist[hist.length - 1]);
            }
          }
          // Preload Real SQL Queries, Wait Stats and Sessions for DPA Response Time Analyzer
          if (app.GetLiveQueryStore) {
            try {
              const qs = await app.GetLiveQueryStore(qsOrderBy, 25);
              if (qs && qs.length > 0) setQueryStoreEntries(qs);
            } catch (qsErr) {
              console.warn('[DPA] Preload query store info:', qsErr);
            }
          }
          if (app.GetLiveWaitStats) {
            try {
              const w = await app.GetLiveWaitStats(50);
              if (w && w.length > 0) setWaitStats(w);
            } catch (wErr) {
              console.warn('[DPA] Preload wait stats info:', wErr);
            }
          }
          if (app.GetLiveActiveSessions) {
            try {
              const res = await app.GetLiveActiveSessions(activeLimit);
              if (res && res.length > 0) setSessions(res);
            } catch (sErr) {
              console.warn('[DPA] Preload sessions info:', sErr);
            }
          }
          if (app.GetLiveBlockingSessions) {
            try {
              const blk = await app.GetLiveBlockingSessions();
              if (blk) setBlockingSessions(blk);
            } catch (bErr) {
              console.warn('[DPA] Preload blocking info:', bErr);
            }
          }
        } else if (activeSubTab === 'blocking') {
          if (app.GetLiveBlockingSessions) {
            const blk = await app.GetLiveBlockingSessions();
            setBlockingSessions(blk || []);
          }
          const res = await app.GetLiveActiveSessions(activeLimit);
          setSessions(res || []);
        } else if (activeSubTab === 'waits') {
          if (app.GetLiveWaitStats) {
            const w = await app.GetLiveWaitStats(waitsLimit);
            setWaitStats(w || []);
          }
        } else if (activeSubTab === 'querystore') {
          const qs = await app.GetLiveQueryStore(qsOrderBy, qsLimit);
          setQueryStoreEntries(qs || []);
        } else if (activeSubTab === 'bufferpool') {
          if (app.GetLivePLEReport) {
            try {
              const rep = await app.GetLivePLEReport();
              if (rep) setPleReport(rep);
            } catch (pErr) {
              console.warn('[PLE] Error fetching PLE report:', pErr);
            }
          }
          if (app.GetLiveBufferPool) {
            setBufferPoolError(null);
            try {
              const bp = await app.GetLiveBufferPool(bufferLimit);
              setBufferPool(bp || []);
            } catch (err: any) {
              console.error('Buffer pool query failed:', err);
              setBufferPoolError(err?.message || String(err));
              setBufferPool([]);
            }
          }
        } else if (activeSubTab === 'indexes') {
          if (app.GetLiveMissingIndexes) {
            const idxs = await app.GetLiveMissingIndexes(indexesLimit);
            setMissingIndexes(idxs || []);
          }
          if (app.GetLiveUnusedIndexes) {
            const unused = await app.GetLiveUnusedIndexes(unusedLimit);
            setUnusedIndexes(unused || []);
          }
          if (app.GetLiveDuplicateIndexes) {
            const dups = await app.GetLiveDuplicateIndexes();
            setDuplicateIndexes(dups || []);
          }
        } else if (activeSubTab === 'deadlocks') {
          const dls = await app.GetLiveDeadlocks(deadlocksLimit);
          setDeadlocks(dls || []);
        } else if (activeSubTab === 'tempdb') {
          if (app.GetLiveTempDBUsage) {
            const tdb = await app.GetLiveTempDBUsage(tempDbLimit);
            setTempDbUsage(tdb || []);
          }
        } else if (activeSubTab === 'vitals') {
          const v = await app.GetLiveServerVitals();
          setVitals(v);
          if (app.GetLiveEngineInternals) {
            try {
              const ei = await app.GetLiveEngineInternals();
              setEngineInternals(ei || null);
            } catch (eiErr) {
              console.error('Failed to fetch engine internals:', eiErr);
            }
          }
        } else if (activeSubTab === 'configs') {
          if (isPg && app.GetLivePgConfigReport) {
            try {
              const cfgRep = await app.GetLivePgConfigReport();
              setPgConfigReport(cfgRep || null);
            } catch (cfgErr) {
              console.error('Failed to fetch PostgreSQL config report:', cfgErr);
            }
          } else if (!isPg && app.GetLiveSqlServerConfigReport) {
            try {
              const sqlCfg = await app.GetLiveSqlServerConfigReport();
              setSqlConfigReport(sqlCfg || null);
            } catch (cfgErr) {
              console.error('Failed to fetch SQL Server config report:', cfgErr);
            }
          }
        }

        // Background preload advisors count once if empty
        if (advisors.length === 0 && app.GetLiveAdvisors) {
          app.GetLiveAdvisors().then((adv: any) => {
            if (adv) setAdvisors(adv);
          });
        }
      }
      setLastUpdated(new Date());
    } catch (err) {
      console.error('Failed to fetch live data:', err);
    } finally {
      setIsLoading(false);
    }
  };

  // Auto-refresh interval (respects per-page SQLite toggle)
  useEffect(() => {
    if (pagePollingConfig[activeSubTab] !== false) {
      fetchData();
    }

    if (!isAutoRefresh || !isConnected || pagePollingConfig[activeSubTab] === false) {
      if (timerRef.current) clearInterval(timerRef.current);
      return;
    }

    const interval = activeSubTab === 'sessions' || activeSubTab === 'blocking' ? 2500 : 5000;
    timerRef.current = setInterval(() => {
      if (document.visibilityState === 'visible') {
        if (pagePollingConfig[activeSubTab] !== false) {
          fetchData();
        }
      }
    }, interval);

    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [isConnected, isAutoRefresh, activeSubTab, pagePollingConfig, qsOrderBy, activeLimit, idleLimit, qsLimit, waitsLimit, deadlocksLimit, indexesLimit, tempDbLimit]);

  // Handle Inspect or Export Live Plan
  const handleInspectPlan = async (session: ActiveSession, exportOnly = false) => {
    if (!session.planHandle && !session.spid && !session.queryText) {
      alert('This query does not have a cached plan handle, active PID/SPID, or SQL text available.');
      return;
    }
    const targetKey = `${session.spid}:${session.planHandle || ''}`;
    const loadKey = `${exportOnly ? 'exp:' : ''}${session.planHandle || session.spid}`;
    setSelectedPlanLoading(loadKey);
    try {
      const app = (window as any).go?.main?.App;
      let planPayload = '';
      let firstErr: any = null;
      if (typeof window !== 'undefined' && app?.GetLiveSessionPlan && (session.planHandle || session.spid)) {
        try {
          planPayload = (await app.GetLiveSessionPlan(targetKey)) || '';
        } catch (err) {
          firstErr = err;
        }
      }
      // Fallback: capture execution plan directly from SQL query text (e.g. EXPLAIN FORMAT JSON or SHOWPLAN_XML)
      if (!planPayload.trim() && session.queryText?.trim() && app?.GetLiveQueryPlan) {
        planPayload = (await app.GetLiveQueryPlan(session.queryText)) || '';
      }

      if (planPayload.trim()) {
        const label = `Live ${isPg ? 'PID' : 'SPID'} #${session.spid} (${session.databaseName || 'db'})`;
        if (exportOnly) {
          downloadCapturedPlanFile(planPayload, label, isPg ? 'postgresql' : 'sqlserver');
        } else {
          onLoadPlanXML(planPayload, label);
        }
      } else {
        throw firstErr || new Error('Unable to extract execution plan from live engine.');
      }
    } catch (e: any) {
      alert(`Failed to retrieve live plan: ${e?.message || e}`);
    } finally {
      setSelectedPlanLoading(null);
    }
  };

  const handleCaptureAdvisorPlan = async (adv: PerformanceAdvisor, exportOnly = false) => {
    if (!adv.queryText?.trim()) {
      alert('No SQL text available on this advisor finding.');
      return;
    }
    setSelectedPlanLoading(`adv:${adv.id}:${exportOnly ? 'exp' : 'load'}`);
    try {
      const app = (window as any).go?.main?.App;
      if (!app?.GetLiveQueryPlan) {
        alert('Live query plan capture backend is unavailable.');
        return;
      }
      const planPayload = await app.GetLiveQueryPlan(adv.queryText);
      if (planPayload?.trim()) {
        const label = `Advisor_${adv.id}`;
        if (exportOnly) {
          downloadCapturedPlanFile(planPayload, label, isPg ? 'postgresql' : 'sqlserver');
        } else {
          onLoadPlanXML(planPayload, `${adv.title.slice(0, 48)}`);
        }
      } else {
        alert('Engine returned an empty execution plan.');
      }
    } catch (e: any) {
      alert(`Failed to capture live plan: ${e?.message || e}`);
    } finally {
      setSelectedPlanLoading(null);
    }
  };

  // Handle Query Store Open
  const handleOpenQueryStorePlan = (entry: QueryStoreEntry) => {
    if (entry.planXml) {
      onLoadPlanXML(entry.planXml, `QueryStore Query #${entry.queryId} (Plan #${entry.planId})`);
    } else {
      alert('Plan XML is not available for this Query Store entry.');
    }
  };

  // Handle Deadlock Open
  const handleOpenDeadlock = (dl: LiveDeadlockReport) => {
    if (dl.deadlockGraphXml) {
      onLoadDeadlockXML(dl.deadlockGraphXml);
    }
  };

  // Dynamic Filter Logic for Active Sessions
  const addSessionFilter = () => {
    // When adding next filter, intelligently pick the first column NOT already selected
    const usedCols = new Set(sessionFilters.map((f) => f.columnId));
    const nextCol = SESSION_COLUMNS.find((c) => !usedCols.has(c.id) && c.id !== 'action') || SESSION_COLUMNS[0];
    const newFilter: ColumnFilter = {
      id: `filter-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      columnId: nextCol.id,
      operator: nextCol.type === 'number' ? 'gte' : 'contains',
      value: ''
    };
    setSessionFilters([...sessionFilters, newFilter]);
  };

  const updateSessionFilter = (id: string, updates: Partial<ColumnFilter>) => {
    setSessionFilters((prev) =>
      prev.map((f) => {
        if (f.id === id) {
          const updated = { ...f, ...updates };
          // If column changed, reset operator default based on type
          if (updates.columnId && updates.columnId !== f.columnId) {
            const colDef = SESSION_COLUMNS.find((c) => c.id === updates.columnId);
            updated.operator = colDef?.type === 'number' ? 'gte' : 'contains';
            updated.value = '';
          }
          return updated;
        }
        return f;
      })
    );
  };

  const removeSessionFilter = (id: string) => {
    setSessionFilters((prev) => prev.filter((f) => f.id !== id));
  };

  const applyQuickPreset = (preset: string) => {
    if (preset === 'clear') {
      setSessionFilters([]);
      return;
    }
    if (preset === 'blocked') {
      setSessionFilters([
        { id: `f-${Date.now()}`, columnId: 'status', operator: 'contains', value: 'BLOCKED' }
      ]);
    } else if (preset === 'running') {
      setSessionFilters([
        { id: `f-${Date.now()}`, columnId: 'status', operator: 'equals', value: 'running' }
      ]);
    } else if (preset === 'highcpu') {
      setSessionFilters([
        { id: `f-${Date.now()}`, columnId: 'cpu', operator: 'gte', value: '5000' }
      ]);
    } else if (preset === 'longrunning') {
      setSessionFilters([
        { id: `f-${Date.now()}`, columnId: 'elapsed', operator: 'gte', value: '10' }
      ]);
    } else if (preset === 'locks') {
      setSessionFilters([
        { id: `f-${Date.now()}`, columnId: 'waitType', operator: 'contains', value: isPg ? 'Lock:' : 'LCK_' }
      ]);
    } else if (preset === 'pageio') {
      setSessionFilters([
        { id: `f-${Date.now()}`, columnId: 'waitType', operator: 'contains', value: isPg ? 'IO:' : 'PAGEIO' }
      ]);
    }
  };

  // Filtered Sessions Memo
  const filteredSessions = useMemo(() => {
    if (sessionFilters.length === 0) return sessions;

    return sessions.filter((s) => {
      const isBlocked = (s.blockingSpid ?? 0) > 0;
      return sessionFilters.every((filter) => {
        if (!filter.value || filter.value.trim() === '') return true;
        const val = filter.value.trim().toLowerCase();

        switch (filter.columnId) {
          case 'spid': {
            const targetSpid = parseInt(val, 10);
            if (isNaN(targetSpid)) return true;
            if (filter.operator === 'gte') return (s.spid ?? 0) >= targetSpid;
            if (filter.operator === 'lte') return (s.spid ?? 0) <= targetSpid;
            return s.spid === targetSpid;
          }
          case 'status': {
            if (val === 'blocked') return isBlocked;
            const statusStr = (s.status || '').toLowerCase();
            if (filter.operator === 'equals') return statusStr === val;
            return statusStr.includes(val) || (isBlocked && 'blocked'.includes(val));
          }
          case 'command':
            return (s.command || '').toLowerCase().includes(val);
          case 'databaseName':
            return (s.databaseName || '').toLowerCase().includes(val);
          case 'elapsed': {
            const sec = parseFloat(val);
            if (isNaN(sec)) return true;
            const elapsedSec = (s.totalElapsedTimeMs ?? 0) / 1000.0;
            if (filter.operator === 'gte') return elapsedSec >= sec;
            if (filter.operator === 'lte') return elapsedSec <= sec;
            return elapsedSec >= sec;
          }
          case 'waitType':
            return (
              (s.waitType || '').toLowerCase().includes(val) ||
              (s.lastWaitType || '').toLowerCase().includes(val)
            );
          case 'cpu': {
            const targetCpu = parseFloat(val);
            if (isNaN(targetCpu)) return true;
            const cpu = s.cpuTimeMs ?? 0;
            if (filter.operator === 'gte') return cpu >= targetCpu;
            if (filter.operator === 'lte') return cpu <= targetCpu;
            return cpu >= targetCpu;
          }
          case 'readsWrites': {
            const targetReads = parseInt(val, 10);
            if (isNaN(targetReads)) return true;
            const reads = s.logicalReads ?? 0;
            if (filter.operator === 'gte') return reads >= targetReads;
            if (filter.operator === 'lte') return reads <= targetReads;
            return reads >= targetReads;
          }
          case 'memory': {
            const targetMem = parseFloat(val);
            if (isNaN(targetMem)) return true;
            const mem = s.grantedMemoryMb ?? 0;
            if (filter.operator === 'gte') return mem >= targetMem;
            if (filter.operator === 'lte') return mem <= targetMem;
            return mem >= targetMem;
          }
          case 'programHost':
            return (
              (s.programName || '').toLowerCase().includes(val) ||
              (s.hostName || '').toLowerCase().includes(val)
            );
          case 'login':
            return (s.loginName || '').toLowerCase().includes(val);
          case 'progress': {
            const targetProg = parseFloat(val);
            if (isNaN(targetProg)) return true;
            return (s.percentComplete ?? 0) >= targetProg;
          }
          case 'queryPreview':
            return (s.queryText || '').toLowerCase().includes(val);
          default:
            return true;
        }
      });
    });
  }, [sessions, sessionFilters]);

  // Idle filter helpers
  const addIdleFilter = () => {
    setIdleFilters([
      ...idleFilters,
      { id: `idl-${Date.now()}`, columnId: 'programName', operator: 'contains', value: '' }
    ]);
  };

  const updateIdleFilter = (id: string, updates: Partial<ColumnFilter>) => {
    setIdleFilters((prev) => prev.map((f) => (f.id === id ? { ...f, ...updates } : f)));
  };

  const removeIdleFilter = (id: string) => {
    setIdleFilters((prev) => prev.filter((f) => f.id !== id));
  };

  // Dynamic Filters for Sleeping / Idle Sessions
  const filteredIdleSessions = useMemo(() => {
    if (idleFilters.length === 0) return idleSessions;
    return idleSessions.filter((s) => {
      return idleFilters.every((filter) => {
        if (!filter.value || filter.value.trim() === '') return true;
        const val = filter.value.trim().toLowerCase();
        switch (filter.columnId) {
          case 'spid':
            return (s.spid ?? '').toString().includes(val);
          case 'status':
            return (s.status || '').toLowerCase().includes(val);
          case 'openTransactions': {
            const num = parseInt(val, 10);
            return isNaN(num) || (s.openTransactions ?? 0) >= num;
          }
          case 'idleSeconds': {
            const sec = parseFloat(val);
            return isNaN(sec) || (s.idleSeconds ?? 0) >= sec;
          }
          case 'programName':
            return (s.programName || '').toLowerCase().includes(val);
          case 'loginName':
            return (s.loginName || '').toLowerCase().includes(val);
          case 'hostName':
            return (s.hostName || '').toLowerCase().includes(val);
          case 'databaseName':
            return (s.databaseName || '').toLowerCase().includes(val);
          case 'lastQueryText':
            return (s.lastQueryText || '').toLowerCase().includes(val);
          default:
            return true;
        }
      });
    });
  }, [idleSessions, idleFilters]);

  // Dynamic Filters for Query Store
  const filteredQueryStore = useMemo(() => {
    return queryStoreEntries.filter((q) => {
      return qsFilters.every((f) => {
        if (!f.value || f.value.trim() === '') return true;
        const val = f.value.trim().toLowerCase();
        if (f.columnId === 'queryText') {
          return (q.queryText || '').toLowerCase().includes(val);
        }
        if (f.columnId === 'queryId') {
          return (q.queryId ?? '').toString().includes(val) || (q.planId ?? '').toString().includes(val);
        }
        if (f.columnId === 'minCpu') {
          const cpu = parseFloat(val);
          return isNaN(cpu) || ((q.totalCpuMs ?? 0) / 1000.0) >= cpu;
        }
        if (f.columnId === 'spillsOnly') {
          return (q.totalSpillsMb ?? 0) > 0;
        }
        return true;
      });
    });
  }, [queryStoreEntries, qsFilters]);

  // Filtered Wait Stats
  const filteredWaitStats = useMemo(() => {
    return waitStats.filter((w) => {
      const matchCat =
        waitCategoryFilter === 'all' ||
        (w.waitCategory || '').toLowerCase() === waitCategoryFilter.toLowerCase();
      const matchText =
        !waitSearch ||
        (w.waitType || '').toLowerCase().includes(waitSearch.toLowerCase()) ||
        (w.description || '').toLowerCase().includes(waitSearch.toLowerCase());
      return matchCat && matchText;
    });
  }, [waitStats, waitCategoryFilter, waitSearch]);

  if (!isConnected) {
    return (
      <div className="tab-scroll-container">
        <div
          className="glass-panel"
          style={{
            maxWidth: '640px',
            margin: '40px auto',
            padding: '40px 30px',
            textAlign: 'center',
            borderRadius: '12px',
          }}
        >
          <div
            style={{
              width: '56px',
              height: '56px',
              borderRadius: '12px',
              background: 'linear-gradient(135deg, rgba(56, 189, 248, 0.2), rgba(129, 140, 248, 0.2))',
              border: '1px solid rgba(56, 189, 248, 0.4)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              margin: '0 auto 16px',
            }}
          >
            <Zap size={28} color="#38bdf8" />
          </div>
          <h2 style={{ fontSize: '20px', fontWeight: 800, margin: '0 0 8px', color: '#f8fafc' }}>
            {isPg ? 'Live PostgreSQL Radar Disconnected' : 'Live SQL Server Radar Disconnected'}
          </h2>
          <p style={{ color: '#94a3b8', fontSize: '13px', lineHeight: '1.5', margin: '0 0 24px' }}>
            {isPg
              ? 'Connect to PostgreSQL with strict read-only safety to monitor active backends in real-time (pg_stat_activity), inspect lock contention (pg_locks), analyze wait events, review pg_stat_statements bottlenecks, and track shared_buffers memory.'
              : 'Connect to Microsoft SQL Server with strict read-only safety to monitor active queries in real-time, diagnose blocking cascades, analyze instance wait stats, inspect Query Store bottlenecks, and stream deadlocks.'}
          </p>

          <div style={{ display: 'flex', justifyContent: 'center', gap: '12px' }}>
            <button type="button" className="btn btn-primary" onClick={onOpenConnectModal}>
              <Zap size={14} />
              <span>{isPg ? 'Connect to PostgreSQL' : 'Connect to SQL Server'}</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  const blockedCount = sessions.filter((s) => (s.blockingSpid ?? 0) > 0).length;

  // Render Functions for Subtab Filters (Fixed / Sticky Header Area)
  const renderActiveSessionsFilters = () => (
    <div className="radar-filter-bar-container">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          <Filter size={13} color="#38bdf8" />
          <span style={{ fontSize: '11.5px', fontWeight: 700, color: '#f1f5f9' }}>
            Dynamic Multi-Column Filters:
          </span>
          <span style={{ fontSize: '11px', color: '#94a3b8' }}>
            Showing <strong style={{ color: '#38bdf8' }}>{filteredSessions.length}</strong> of {sessions.length} sessions (Limit: {activeLimit})
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          {renderPagePollingToggle('sessions')}
          {/* Row Limit Control for Active Sessions */}
          <div className="radar-limit-ctrl" title={isPg ? "Configure maximum active backends fetched from PostgreSQL (Default: 200)" : "Configure maximum active sessions fetched from SQL Server (Default: 200)"}>
            <span style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 600 }}>Limit:</span>
            <input
              type="number"
              min={1}
              max={5000}
              className="radar-limit-input"
              value={activeLimitInput}
              onChange={(e) => setActiveLimitInput(e.target.value)}
              onBlur={() => applyActiveLimit(activeLimitInput)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') applyActiveLimit(activeLimitInput);
              }}
              title="Type custom limit and press Enter (Default: 200)"
            />
            <div className="radar-limit-presets">
              {[50, 100, 200, 500, 1000].map((val) => (
                <button
                  key={val}
                  type="button"
                  className={`radar-limit-pill ${activeLimit === val ? 'active' : ''}`}
                  onClick={() => applyActiveLimit(val)}
                  title={`Set limit to ${val}`}
                >
                  {val}
                </button>
              ))}
            </div>
          </div>

          {/* Column Visibility Toggle Dropdown */}
          <div style={{ position: 'relative' }}>
            <button
              type="button"
              className="btn btn-secondary btn-sm radar-ctrl-btn"
              onClick={() => setShowColPicker(!showColPicker)}
              title="Configure displayed columns"
            >
              <SlidersHorizontal size={11} />
              <span>Columns ({Object.values(visibleColumns).filter(Boolean).length})</span>
              <ChevronDown size={10} />
            </button>

          {showColPicker && (
            <div className="radar-col-picker-menu">
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '6px', borderBottom: '1px solid rgba(255,255,255,0.08)', paddingBottom: '4px' }}>
                <span style={{ fontSize: '11px', fontWeight: 700, color: '#f1f5f9' }}>Toggle Table Columns</span>
                <div style={{ display: 'flex', gap: '6px' }}>
                  <button
                    type="button"
                    style={{ background: 'none', border: 'none', color: '#38bdf8', fontSize: '10px', cursor: 'pointer', padding: 0 }}
                    onClick={() => {
                      const all: Record<string, boolean> = {};
                      SESSION_COLUMNS.forEach((c) => (all[c.id] = true));
                      setVisibleColumns(all);
                    }}
                  >
                    All
                  </button>
                  <span style={{ color: '#475569' }}>•</span>
                  <button
                    type="button"
                    style={{ background: 'none', border: 'none', color: '#94a3b8', fontSize: '10px', cursor: 'pointer', padding: 0 }}
                    onClick={() => {
                      const defs: Record<string, boolean> = {};
                      SESSION_COLUMNS.forEach((c) => (defs[c.id] = c.defaultVisible));
                      setVisibleColumns(defs);
                    }}
                  >
                    Reset
                  </button>
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '4px 10px' }}>
                {SESSION_COLUMNS.map((col) => (
                  <label
                    key={col.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '5px',
                      fontSize: '10.5px',
                      color: visibleColumns[col.id] ? '#f1f5f9' : '#64748b',
                      cursor: 'pointer'
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={!!visibleColumns[col.id]}
                      onChange={(e) =>
                        setVisibleColumns({ ...visibleColumns, [col.id]: e.target.checked })
                      }
                      style={{ cursor: 'pointer', accentColor: '#38bdf8' }}
                    />
                    <span>{col.id === 'spid' ? (isPg ? 'PID' : 'SPID') : col.label}</span>
                  </label>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>

      {/* Filter Row: side-by-side chips */}
      <div className="radar-filter-row">
        {sessionFilters.map((filter) => {
          const colDef = SESSION_COLUMNS.find((c) => c.id === filter.columnId);
          const usedCols = new Set(sessionFilters.map((f) => f.columnId));

          return (
            <div key={filter.id} className="radar-filter-chip">
              {/* Column selector */}
              <select
                className="radar-filter-select"
                value={filter.columnId}
                onChange={(e) => {
                  const newCol = e.target.value;
                  const newColDef = SESSION_COLUMNS.find((c) => c.id === newCol);
                  updateSessionFilter(filter.id, {
                    columnId: newCol,
                    operator: newColDef?.type === 'number' ? 'gte' : 'contains',
                    value: ''
                  });
                }}
              >
                <optgroup label="Available Columns">
                  {SESSION_COLUMNS.filter((c) => !usedCols.has(c.id) || c.id === filter.columnId).map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.id === 'spid' ? (isPg ? 'PID' : 'SPID') : c.label}
                    </option>
                  ))}
                </optgroup>
                {SESSION_COLUMNS.filter((c) => usedCols.has(c.id) && c.id !== filter.columnId).length > 0 && (
                  <optgroup label="Already Filtered">
                    {SESSION_COLUMNS.filter((c) => usedCols.has(c.id)).map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.id === 'spid' ? (isPg ? 'PID' : 'SPID') : c.label} (in use)
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>

              {/* Operator */}
              {colDef?.type === 'number' ? (
                <select
                  className="radar-filter-operator"
                  value={filter.operator}
                  onChange={(e) =>
                    updateSessionFilter(filter.id, { operator: e.target.value as any })
                  }
                >
                  <option value="gte">&gt;=</option>
                  <option value="lte">&lt;=</option>
                  <option value="equals">=</option>
                </select>
              ) : (
                <select
                  className="radar-filter-operator"
                  value={filter.operator}
                  onChange={(e) =>
                    updateSessionFilter(filter.id, { operator: e.target.value as any })
                  }
                >
                  <option value="contains">contains</option>
                  <option value="equals">equals</option>
                </select>
              )}

              {/* Dynamic Value Input with Suggestions */}
              {filter.columnId === 'status' ? (
                <div style={{ display: 'flex', gap: '3px' }}>
                  <input
                    type="text"
                    className="radar-filter-input"
                    placeholder="e.g. running, blocked..."
                    value={filter.value}
                    onChange={(e) => updateSessionFilter(filter.id, { value: e.target.value })}
                    list={`list-status-${filter.id}`}
                  />
                  <datalist id={`list-status-${filter.id}`}>
                    <option value="running" />
                    <option value="suspended" />
                    <option value="sleeping" />
                    <option value="blocked" />
                    <option value="active" />
                    <option value="idle" />
                    <option value="idle in transaction" />
                  </datalist>
                </div>
              ) : filter.columnId === 'waitType' ? (
                <div style={{ display: 'flex', gap: '3px' }}>
                  <input
                    type="text"
                    className="radar-filter-input"
                    placeholder={isPg ? "e.g. IO, Lock, LWLock..." : "e.g. PAGEIO, LCK, CX..."}
                    value={filter.value}
                    onChange={(e) => updateSessionFilter(filter.id, { value: e.target.value })}
                    list={`list-wait-${filter.id}`}
                  />
                  <datalist id={`list-wait-${filter.id}`}>
                    {isPg ? (
                      <>
                        <option value="IO:DataFileRead" />
                        <option value="IO:DataFileWrite" />
                        <option value="IO:WALWrite" />
                        <option value="Lock:relation" />
                        <option value="Lock:transactionid" />
                        <option value="LWLock:buffer_content" />
                        <option value="Client:ClientRead" />
                        <option value="IPC:MessageQueue" />
                      </>
                    ) : (
                      <>
                        <option value="PAGEIOLATCH_SH" />
                        <option value="LCK_M_X" />
                        <option value="LCK_M_S" />
                        <option value="CXPACKET" />
                        <option value="SOS_SCHEDULER_YIELD" />
                        <option value="ASYNC_NETWORK_IO" />
                        <option value="WRITELOG" />
                      </>
                    )}
                  </datalist>
                </div>
              ) : filter.columnId === 'command' ? (
                <div style={{ display: 'flex', gap: '3px' }}>
                  <input
                    type="text"
                    className="radar-filter-input"
                    placeholder="SELECT, UPDATE..."
                    value={filter.value}
                    onChange={(e) => updateSessionFilter(filter.id, { value: e.target.value })}
                    list={`list-cmd-${filter.id}`}
                  />
                  <datalist id={`list-cmd-${filter.id}`}>
                    <option value="SELECT" />
                    <option value="UPDATE" />
                    <option value="INSERT" />
                    <option value="DELETE" />
                    <option value="VACUUM" />
                    <option value="ANALYZE" />
                    <option value="COPY" />
                    <option value="BACKUP DATABASE" />
                    <option value="ALTER INDEX" />
                  </datalist>
                </div>
              ) : (
                <input
                  type={colDef?.type === 'number' ? 'number' : 'text'}
                  className="radar-filter-input"
                  placeholder={
                    colDef?.type === 'number' ? 'Enter value...' : `Search ${colDef?.label}...`
                  }
                  value={filter.value}
                  onChange={(e) => updateSessionFilter(filter.id, { value: e.target.value })}
                />
              )}

              {/* Remove Filter Button */}
              <button
                type="button"
                className="radar-filter-remove-btn"
                onClick={() => removeSessionFilter(filter.id)}
                title="Remove this filter"
              >
                <X size={10} />
              </button>
            </div>
          );
        })}

        {/* Add New Filter Button (Chains to Next Unselected Column) */}
        <button
          type="button"
          className="radar-add-filter-btn"
          onClick={addSessionFilter}
          title="Add new column filter side-by-side"
        >
          <Plus size={12} />
          <span>Add Column Filter</span>
        </button>
      </div>

      {/* Quick 1-Click Presets */}
      <div className="radar-presets-row">
        <span style={{ fontSize: '10.5px', color: '#64748b', fontWeight: 600 }}>Quick Presets:</span>
        <button
          type="button"
          className="radar-preset-chip"
          onClick={() => applyQuickPreset('blocked')}
        >
          <AlertOctagon size={10} color="#f43f5e" />
          <span>Blocked Sessions</span>
        </button>
        <button
          type="button"
          className="radar-preset-chip"
          onClick={() => applyQuickPreset('running')}
        >
          <Activity size={10} color="#34d399" />
          <span>Active Running</span>
        </button>
        <button
          type="button"
          className="radar-preset-chip"
          onClick={() => applyQuickPreset('highcpu')}
        >
          <Flame size={10} color="#fbbf24" />
          <span>High CPU (&gt;5s)</span>
        </button>
        <button
          type="button"
          className="radar-preset-chip"
          onClick={() => applyQuickPreset('longrunning')}
        >
          <Clock size={10} color="#38bdf8" />
          <span>Long Running (&gt;10s)</span>
        </button>
        <button
          type="button"
          className="radar-preset-chip"
          onClick={() => applyQuickPreset('locks')}
        >
          <ShieldAlert size={10} color="#f43f5e" />
          <span>{isPg ? 'Lock Waits (Lock:*)' : 'Lock Waits (LCK_*)'}</span>
        </button>
        <button
          type="button"
          className="radar-preset-chip"
          onClick={() => applyQuickPreset('pageio')}
        >
          <HardDrive size={10} color="#a78bfa" />
          <span>{isPg ? 'Disk I/O (IO:*)' : 'Disk I/O (PAGEIO*)'}</span>
        </button>
        {sessionFilters.length > 0 && (
          <button
            type="button"
            className="radar-preset-chip danger"
            onClick={() => applyQuickPreset('clear')}
            title="Clear all column filters"
          >
            <X size={10} />
            <span>Clear All</span>
          </button>
        )}
      </div>
    </div>
  );

  const renderSleepingFilters = () => (
    <>
      {/* Open Transaction Warning Alert */}
      {idleSessions.filter((s) => (s.openTransactions ?? 0) > 0).length > 0 && (
        <div
          style={{
            background: 'rgba(245, 158, 11, 0.12)',
            border: '1px solid rgba(245, 158, 11, 0.35)',
            borderRadius: '8px',
            padding: '10px 14px',
            marginBottom: '0px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <div className="sleeping-sessions-warning" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <AlertTriangle size={16} color="#fbbf24" />
            <span style={{ fontSize: '12px', color: '#fef3c7' }}>
              <strong>High Severity Warning:</strong> {idleSessions.filter((s) => (s.openTransactions ?? 0) > 0).length}{' '}
              {isPg
                ? 'idle-in-transaction backend(s) detected! These hold locks on catalog and table rows, block autovacuum cleanup, and increase transaction ID wraparound risk.'
                : 'sleeping connection(s) have uncommitted open transactions! These hold exclusive locks on data pages, block other queries, and prevent transaction log truncation.'}
            </span>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() =>
              setIdleFilters([
                { id: 'open-xact', columnId: 'openTransactions', operator: 'gte', value: '1' }
              ])
            }
            style={{ fontSize: '11px', borderColor: 'rgba(245, 158, 11, 0.4)', color: '#fbbf24' }}
          >
            {isPg ? 'Isolate Idle in Transaction' : 'Isolate Open Transactions'}
          </button>
        </div>
      )}

      {/* Dynamic Side-by-Side Multi-Column Filter Row for Sleeping Connections */}
      <div className="radar-filter-bar-container">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <Moon size={13} color="#818cf8" />
            <span style={{ fontSize: '11.5px', fontWeight: 700, color: '#f1f5f9' }}>
              {isPg ? 'Idle in Transaction & Dormant Backends (pg_stat_activity):' : 'Sleeping & Idle Connections (sys.dm_exec_sessions):'}
            </span>
            <span style={{ fontSize: '11px', color: '#94a3b8' }}>
              Showing <strong style={{ color: '#818cf8' }}>{filteredIdleSessions.length}</strong> of {idleSessions.length} (Limit: {idleLimit})
            </span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            {renderPagePollingToggle('sleeping')}
            {/* Limit Control for Sleeping Sessions */}
            <div className="radar-limit-ctrl" title={isPg ? "Configure maximum idle connections fetched from PostgreSQL (Default: 500)" : "Configure maximum sleeping connections fetched from SQL Server (Default: 500)"}>
              <span style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 600 }}>Limit:</span>
              <input
                type="number"
                min={1}
                max={10000}
                className="radar-limit-input"
                value={idleLimitInput}
                onChange={(e) => setIdleLimitInput(e.target.value)}
                onBlur={() => applyIdleLimit(idleLimitInput)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') applyIdleLimit(idleLimitInput);
                }}
                title="Type custom limit and press Enter (Default: 500)"
              />
              <div className="radar-limit-presets">
                {[100, 250, 500, 1000, 2500].map((val) => (
                  <button
                    key={val}
                    type="button"
                    className={`radar-limit-pill ${idleLimit === val ? 'active' : ''}`}
                    onClick={() => applyIdleLimit(val)}
                    title={`Set limit to ${val}`}
                  >
                    {val}
                  </button>
                ))}
              </div>
            </div>

            <button
              type="button"
              className="btn btn-secondary btn-sm radar-ctrl-btn"
              onClick={fetchData}
              disabled={isLoading}
              title={isPg ? "Poll idle connections from PostgreSQL" : "Poll sleeping sessions from SQL Server"}
            >
              <RefreshCw size={11} className={isLoading ? 'spin' : ''} />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        <div className="radar-filter-row">
          {idleFilters.map((filter) => (
            <div key={filter.id} className="radar-filter-chip">
              <select
                className="radar-filter-select"
                value={filter.columnId}
                onChange={(e) => updateIdleFilter(filter.id, { columnId: e.target.value })}
              >
                <option value="programName">Program / App Pool</option>
                <option value="status">Status</option>
                <option value="loginName">Login User</option>
                <option value="hostName">Host Machine</option>
                <option value="databaseName">Database</option>
                <option value="openTransactions">Open Transactions</option>
                <option value="idleSeconds">Min Idle Seconds</option>
                <option value="lastQueryText">Last Executed SQL</option>
                <option value="spid">SPID</option>
              </select>

              <select
                className="radar-filter-operator"
                value={filter.operator}
                onChange={(e) => updateIdleFilter(filter.id, { operator: e.target.value as any })}
              >
                {['openTransactions', 'idleSeconds', 'spid'].includes(filter.columnId) ? (
                  <>
                    <option value="gte">&gt;=</option>
                    <option value="lte">&lt;=</option>
                    <option value="equals">=</option>
                  </>
                ) : (
                  <>
                    <option value="contains">contains</option>
                    <option value="equals">equals</option>
                  </>
                )}
              </select>

              <input
                type={['openTransactions', 'idleSeconds', 'spid'].includes(filter.columnId) ? 'number' : 'text'}
                className="radar-filter-input"
                placeholder="Filter value..."
                value={filter.value}
                onChange={(e) => updateIdleFilter(filter.id, { value: e.target.value })}
              />

              <button
                type="button"
                className="radar-filter-remove-btn"
                onClick={() => removeIdleFilter(filter.id)}
                title="Remove this filter"
              >
                <X size={10} />
              </button>
            </div>
          ))}

          <button
            type="button"
            className="radar-add-filter-btn"
            onClick={addIdleFilter}
            title="Add another sleeping filter condition"
          >
            <Plus size={12} />
            <span>Add Filter</span>
          </button>
        </div>

        {/* Quick presets for sleeping sessions */}
        <div className="radar-presets-row">
          <span style={{ fontSize: '10.5px', color: '#64748b', fontWeight: 600 }}>Quick Presets:</span>
          <button
            type="button"
            className={`radar-preset-chip ${idleFilters.some((f) => f.columnId === 'openTransactions') ? 'active' : ''}`}
            onClick={() =>
              setIdleFilters([
                { id: 'open-xact', columnId: 'openTransactions', operator: 'gte', value: '1' }
              ])
            }
          >
            <AlertTriangle size={10} color="#fbbf24" />
            <span>Open Transactions (&gt;0)</span>
          </button>
          <button
            type="button"
            className={`radar-preset-chip ${idleFilters.some((f) => f.columnId === 'idleSeconds') ? 'active' : ''}`}
            onClick={() =>
              setIdleFilters([
                { id: 'idle-long', columnId: 'idleSeconds', operator: 'gte', value: '600' }
              ])
            }
          >
            <Clock size={10} color="#38bdf8" />
            <span>Idle &gt; 10 Mins</span>
          </button>
          <button
            type="button"
            className={`radar-preset-chip ${idleFilters.some((f) => f.columnId === 'programName') ? 'active' : ''}`}
            onClick={() =>
              setIdleFilters([
                { id: 'ef-pools', columnId: 'programName', operator: 'contains', value: 'EntityFramework' }
              ])
            }
          >
            <Activity size={10} color="#a78bfa" />
            <span>EntityFramework Pools</span>
          </button>
          {idleFilters.length > 0 && (
            <button
              type="button"
              className="radar-preset-chip danger"
              onClick={() => setIdleFilters([])}
            >
              <X size={10} />
              <span>Clear Filters</span>
            </button>
          )}
        </div>
      </div>
    </>
  );

  const renderQueryStoreFilters = () => (
    <div className="radar-filter-bar-container">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <TrendingUp size={14} color="#818cf8" />
          <span style={{ fontSize: '12px', fontWeight: 700, color: '#f1f5f9' }}>
            {isPg ? 'pg_stat_statements Bottlenecks (Top Queries)' : 'Query Store Bottlenecks (Last 24 Hours)'}
          </span>
          <span style={{ fontSize: '11px', color: '#94a3b8' }}>
            Showing {filteredQueryStore.length} of {queryStoreEntries.length} queries (Top {qsLimit})
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          {renderPagePollingToggle('querystore')}
          {/* Limit Control for Query Store */}
          <div className="radar-limit-ctrl" title={isPg ? "Configure top queries fetched from pg_stat_statements (Default: 25)" : "Configure top queries fetched from Query Store (Default: 25)"}>
            <span style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 600 }}>Limit:</span>
            <input
              type="number"
              min={1}
              max={500}
              className="radar-limit-input"
              value={qsLimitInput}
              onChange={(e) => setQsLimitInput(e.target.value)}
              onBlur={() => applyQsLimit(qsLimitInput)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') applyQsLimit(qsLimitInput);
              }}
              title="Type custom limit and press Enter (Default: 25)"
            />
            <div className="radar-limit-presets">
              {[15, 25, 50, 100].map((val) => (
                <button
                  key={val}
                  type="button"
                  className={`radar-limit-pill ${qsLimit === val ? 'active' : ''}`}
                  onClick={() => applyQsLimit(val)}
                >
                  {val}
                </button>
              ))}
            </div>
          </div>

          {/* Order By Metric */}
          <div style={{ display: 'flex', gap: '4px' }}>
            {(['cpu', 'duration', 'reads', 'spills'] as const).map((metric) => (
              <button
                key={metric}
                type="button"
                className={`btn btn-sm ${qsOrderBy === metric ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setQsOrderBy(metric)}
                style={{ textTransform: 'uppercase', fontSize: '10.5px' }}
              >
                Top {metric}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Side-by-Side Filter Row for Query Store */}
      <div className="radar-filter-row" style={{ marginTop: '4px' }}>
        <div className="radar-filter-chip">
          <span style={{ fontSize: '11px', color: '#38bdf8', fontWeight: 600 }}>Filter Query Text:</span>
          <input
            type="text"
            className="radar-filter-input"
            style={{ width: '180px' }}
            placeholder="Contains SQL text..."
            value={qsFilters.find((f) => f.columnId === 'queryText')?.value || ''}
            onChange={(e) =>
              setQsFilters([
                { id: 'qs-1', columnId: 'queryText', operator: 'contains', value: e.target.value }
              ])
            }
          />
        </div>

        <button
          type="button"
          className={`radar-preset-chip ${qsFilters.some((f) => f.columnId === 'spillsOnly') ? 'active' : ''}`}
          onClick={() => {
            const hasSpills = qsFilters.some((f) => f.columnId === 'spillsOnly');
            if (hasSpills) {
              setQsFilters(qsFilters.filter((f) => f.columnId !== 'spillsOnly'));
            } else {
              setQsFilters([...qsFilters, { id: 'spills', columnId: 'spillsOnly', operator: 'gte', value: '1' }]);
            }
          }}
        >
          <HardDrive size={10} color="#f43f5e" />
          <span>Spills &gt; 0 MB</span>
        </button>
      </div>
    </div>
  );

  const renderWaitStatsFilters = () => (
    <div className="radar-filter-bar-container">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <Clock size={14} color="#fbbf24" />
          <span style={{ fontSize: '12px', fontWeight: 700, color: '#f1f5f9' }}>
            {isPg
              ? 'Instance-Wide Wait Event Statistics (pg_stat_database_conflicts & pg_stat_activity)'
              : 'Instance-Wide Wait Statistics Breakdown (sys.dm_os_wait_stats)'}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          {renderPagePollingToggle('waits')}
          {/* Limit Control for Wait Stats */}
          <div className="radar-limit-ctrl" title={isPg ? "Configure top wait events fetched from pg_stat_activity" : "Configure top wait types fetched from sys.dm_os_wait_stats (Default: 50)"}>
            <span style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 600 }}>Limit:</span>
            <input
              type="number"
              min={1}
              max={500}
              className="radar-limit-input"
              value={waitsLimitInput}
              onChange={(e) => setWaitsLimitInput(e.target.value)}
              onBlur={() => applyWaitsLimit(waitsLimitInput)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') applyWaitsLimit(waitsLimitInput);
              }}
              title="Type custom limit and press Enter (Default: 50)"
            />
            <div className="radar-limit-presets">
              {[25, 50, 100].map((val) => (
                <button
                  key={val}
                  type="button"
                  className={`radar-limit-pill ${waitsLimit === val ? 'active' : ''}`}
                  onClick={() => applyWaitsLimit(val)}
                >
                  {val}
                </button>
              ))}
            </div>
          </div>

          {/* Category Filter Pills */}
          <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
            {(isPg
              ? ['all', 'IO', 'Lock', 'LWLock', 'Client', 'IPC', 'CPU', 'BufferPin']
              : ['all', 'Disk I/O', 'Locking', 'Parallelism', 'CPU Scheduler', 'Network', 'Memory']
            ).map((cat) => (
              <button
                key={cat}
                type="button"
                className={`btn btn-sm ${waitCategoryFilter === cat ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setWaitCategoryFilter(cat)}
                style={{ fontSize: '10px', padding: '2px 8px' }}
              >
                {cat === 'all' ? 'All Categories' : cat}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div style={{ display: 'flex', gap: '8px', alignItems: 'center', marginTop: '6px' }}>
        <Search size={12} color="#64748b" />
        <input
          type="text"
          className="radar-filter-input"
          style={{ width: '260px' }}
          placeholder={isPg ? "Search wait event (e.g. IO:DataFileRead, Lock:relation)..." : "Search wait type (e.g. PAGEIO, CXPACKET, LCK)..."}
          value={waitSearch}
          onChange={(e) => setWaitSearch(e.target.value)}
        />
      </div>
    </div>
  );

  if (!isConnected || !status) {
    return (
      <div className="tab-scroll-container radar-tab-container" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '65vh', padding: '40px 20px' }}>
        <div className="glass-panel" style={{ maxWidth: '540px', width: '100%', padding: '40px 32px', textAlign: 'center', borderRadius: '14px', border: '1px solid var(--border-medium)', background: 'var(--bg-canvas)' }}>
          <div style={{ display: 'inline-flex', padding: '16px', borderRadius: '50%', background: 'rgba(56, 189, 248, 0.1)', border: '1px solid rgba(56, 189, 248, 0.25)', marginBottom: '18px' }}>
            <Database size={40} color="#38bdf8" />
          </div>
          <h2 style={{ fontSize: '18px', fontWeight: 800, color: 'var(--text-main)', marginBottom: '8px' }}>
            {isPg ? 'Connect to PostgreSQL for Live Telemetry' : 'Connect to SQL Server for Live Telemetry'}
          </h2>
          <p style={{ fontSize: '13px', color: 'var(--text-muted)', lineHeight: '1.6', marginBottom: '22px' }}>
            {isPg
              ? 'Live Radar streams real-time telemetry directly from PostgreSQL pg_stat_activity, pg_stat_statements, pg_locks, and wait events. Connect to a live database instance to monitor active backends, wait states, and engine health.'
              : 'Live Radar streams real-time telemetry directly from SQL Server DMVs, Query Store, and waiting tasks. Connect to a live database instance to monitor active sessions, wait states, and engine health.'}
          </p>
          <button
            type="button"
            className="btn btn-primary btn-lg"
            onClick={onOpenConnectModal}
            style={{ margin: '0 auto', display: 'inline-flex', alignItems: 'center', gap: '8px' }}
          >
            <Zap size={16} />
            <span>{isPg ? 'Connect to PostgreSQL' : 'Connect to SQL Server'}</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="tab-scroll-container radar-tab-container">
      {/* ========================================================
          STICKY TOP HEADER (RED MARKED AREA)
          Includes:
          1. Server Info + Sub-navigation ribbon + Pause/Poll controls
          2. Dynamic Multi-Column Filters & Quick Presets & Column Picker
          ======================================================== */}
      <div className="radar-sticky-header">
        {/* Top Live Control Ribbon */}
        <div
          className="glass-panel radar-top-ribbon"
          style={{
            padding: '8px 14px',
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
            borderRadius: '10px',
            width: '100%',
            boxSizing: 'border-box'
          }}
        >
          {/* Tier 1: Instance Info (Left) & Polling Controls (Right) */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%', gap: '8px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span
                style={{
                  width: '8px',
                  height: '8px',
                  borderRadius: '50%',
                  background: '#34d399',
                  boxShadow: '0 0 8px #34d399',
                }}
              />
              <span style={{ fontSize: '12px', fontWeight: 700, color: '#f1f5f9' }}>
                {status.serverName}
              </span>
              <span
                style={{
                  fontSize: '10px',
                  padding: '1px 6px',
                  borderRadius: '4px',
                  background: 'rgba(56, 189, 248, 0.15)',
                  color: '#38bdf8',
                  border: '1px solid rgba(56, 189, 248, 0.3)',
                }}
              >
                {status.databaseName}
              </span>
            </div>

            {/* Right: Controls */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
              <span style={{ fontSize: '11px', color: '#64748b' }}>
                Updated: {lastUpdated.toLocaleTimeString()}
              </span>

              <button
                type="button"
                className="btn btn-secondary btn-sm radar-ctrl-btn"
                onClick={() => setIsAutoRefresh(!isAutoRefresh)}
                title={isAutoRefresh ? 'Pause polling' : 'Resume live polling'}
              >
                {isAutoRefresh ? (
                  <>
                    <Pause size={11} color="#fbbf24" />
                    <span>Pause</span>
                  </>
                ) : (
                  <>
                    <Play size={11} color="#34d399" />
                    <span>Auto</span>
                  </>
                )}
              </button>

              <button
                type="button"
                className="btn btn-secondary btn-sm radar-ctrl-btn"
                onClick={fetchData}
                disabled={isLoading}
                title="Poll DMVs now"
              >
                <RefreshCw size={11} className={isLoading ? 'spin' : ''} />
                <span>Poll</span>
              </button>
            </div>
          </div>

          {/* Tier 2: Categorized & Compact Sub Navigation Bar */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', width: '100%', minWidth: 0 }}>
            {/* Category Filter Pills (Categorized Navigation) */}
            <div className="radar-category-pills">
              <button
                type="button"
                className={`radar-cat-pill ${radarCategory === 'all' ? 'active' : ''}`}
                onClick={() => setRadarCategory('all')}
                title="Show all 12 Live Radar subtabs in compact view"
              >
                <span>All (13)</span>
              </button>
              <button
                type="button"
                className={`radar-cat-pill ${radarCategory === 'activity' ? 'active' : ''}`}
                onClick={() => {
                  setRadarCategory('activity');
                  if (!['sessions', 'sleeping', 'blocking', 'deadlocks'].includes(activeSubTab)) {
                    setActiveSubTab('sessions');
                  }
                }}
                title="Active Sessions, Sleeping Connections, Blocking Tree & Deadlocks"
              >
                <span>⚡ Activity</span>
                {blockedCount > 0 && <span className="radar-cat-badge blocked">{blockedCount}</span>}
              </button>
              <button
                type="button"
                className={`radar-cat-pill ${radarCategory === 'waits' ? 'active' : ''}`}
                onClick={() => {
                  setRadarCategory('waits');
                  if (!['advisors', 'waithistory', 'waits', 'querystore'].includes(activeSubTab)) {
                    setActiveSubTab('advisors');
                  }
                }}
                title="Advisors, Wait Trend History, Wait Stats & Query Store Top"
              >
                <span>⏱ Performance</span>
                {advisors.length > 0 && <span className="radar-cat-badge">{advisors.length}</span>}
              </button>
              <button
                type="button"
                className={`radar-cat-pill ${radarCategory === 'engine' ? 'active' : ''}`}
                onClick={() => {
                  setRadarCategory('engine');
                  if (!['bufferpool', 'indexes', 'tempdb', 'vitals', 'configs'].includes(activeSubTab)) {
                    setActiveSubTab('bufferpool');
                  }
                }}
                title="Buffer Pool RAM, Index Hygiene Waste, TempDB & Server Vitals"
              >
                <span>💽 Engine</span>
                {unusedIndexes.length > 0 && <span className="radar-cat-badge waste">{unusedIndexes.length}</span>}
              </button>
            </div>

            <div style={{ width: '1px', height: '18px', background: 'rgba(255,255,255,0.1)', flexShrink: 0 }} />

            {/* Sub Navigation Bar - Stays 100% inside container */}
            <div className="radar-subnav-scroll-wrap" style={{ overflowX: 'auto', flex: 1, minWidth: 0, scrollbarWidth: 'none', display: 'flex' }}>
              <div className="radar-subnav-bar">
                {/* 0. Advisors */}
                {(radarCategory === 'all' || radarCategory === 'waits') && (
                  <button
                    type="button"
                    className={`radar-subnav-btn ${activeSubTab === 'advisors' ? 'active active-advisors' : ''}`}
                    onClick={() => setActiveSubTab('advisors')}
                    title={isPg ? "Automated PostgreSQL Performance Advisors (pg_stat_statements & wait events)" : "Automated SolarWinds DPA Performance Advisors & Anomaly Alerts"}
                  >
                    <Sparkles size={12} className="radar-subnav-icon" color="#818cf8" />
                    <span>{isPg ? 'PG Advisors' : 'Advisors'}</span>
                    {pagePollingConfig['advisors'] === false && <span className="radar-subnav-paused-pill">Paused</span>}
                    {advisors.length > 0 && (
                      <span className="radar-count-pill" style={{ background: 'rgba(129, 140, 248, 0.25)', color: '#818cf8', fontWeight: 800 }}>
                        {advisors.length}
                      </span>
                    )}
                  </button>
                )}

                {/* 1. Active Sessions */}
                {(radarCategory === 'all' || radarCategory === 'activity') && (
                  <button
                    type="button"
                    className={`radar-subnav-btn ${activeSubTab === 'sessions' ? 'active active-sessions' : ''}`}
                    onClick={() => setActiveSubTab('sessions')}
                    title={isPg ? "Active executing PostgreSQL backends (pg_stat_activity)" : "Active executing SQL requests (sys.dm_exec_requests)"}
                  >
                    <Activity size={12} className="radar-subnav-icon" />
                    <span>{isPg ? (radarCategory === 'all' ? 'Active' : 'Active Backends') : (radarCategory === 'all' ? 'Active' : 'Active Sessions')}</span>
                    {pagePollingConfig['sessions'] === false && <span className="radar-subnav-paused-pill">Paused</span>}
                    <span className="radar-count-pill">{sessions.length}</span>
                    {blockedCount > 0 && (
                      <span className="radar-blocked-pill">
                        {blockedCount} Blocked
                      </span>
                    )}
                  </button>
                )}

                {/* 2. Sleeping & Idle */}
                {(radarCategory === 'all' || radarCategory === 'activity') && (
                  <button
                    type="button"
                    className={`radar-subnav-btn ${activeSubTab === 'sleeping' ? 'active active-sleeping' : ''}`}
                    onClick={() => setActiveSubTab('sleeping')}
                    title={isPg ? "Idle and Idle in Transaction backends from pg_stat_activity" : "Sleeping, connection-pool, and dormant sessions from sys.dm_exec_sessions"}
                  >
                    <Moon size={12} className="radar-subnav-icon" />
                    <span>{isPg ? (radarCategory === 'all' ? 'Idle' : 'Idle in Transaction') : (radarCategory === 'all' ? 'Idle' : 'Sleeping & Idle')}</span>
                    {pagePollingConfig['sleeping'] === false && <span className="radar-subnav-paused-pill">Paused</span>}
                    <span className="radar-count-pill">{idleSessions.length}</span>
                    {idleSessions.filter((s) => (s.openTransactions ?? 0) > 0).length > 0 && (
                      <span className="radar-blocked-pill" style={{ background: '#f59e0b' }}>
                        {idleSessions.filter((s) => (s.openTransactions ?? 0) > 0).length} {isPg ? 'Idle in Xact' : 'Open Xact'}
                      </span>
                    )}
                  </button>
                )}

                {/* 3. DPA Wait & Timeslice Response Time */}
                {(radarCategory === 'all' || radarCategory === 'waits') && (
                  <button
                    type="button"
                    className={`radar-subnav-btn ${activeSubTab === 'waithistory' ? 'active' : ''}`}
                    onClick={() => setActiveSubTab('waithistory')}
                    title={isPg ? "PostgreSQL Wait Event Response Time Analysis" : "SolarWinds DPA Response Time Analysis (Timeslice & Top Waits)"}
                  >
                    <BarChart3 size={12} className="radar-subnav-icon" color="#10b981" />
                    <span>{isPg ? 'PG Response Time' : 'DPA Response Time'}</span>
                    <span className="badge badge-info" style={{ fontSize: '9px', padding: '1px 5px', marginLeft: '3px' }}>{isPg ? 'PG' : 'DPA'}</span>
                    {pagePollingConfig['waithistory'] === false && <span className="radar-subnav-paused-pill">Paused</span>}
                  </button>
                )}

                {/* 4. Blocking Tree */}
                {(radarCategory === 'all' || radarCategory === 'activity') && (
                  <button
                    type="button"
                    className={`radar-subnav-btn ${activeSubTab === 'blocking' ? 'active active-blocking' : ''}`}
                    onClick={() => setActiveSubTab('blocking')}
                    title={isPg ? "Lock wait tree and blocker backends (pg_locks & pg_stat_activity)" : "Head-blocker hierarchy and victim sessions (sys.dm_os_waiting_tasks)"}
                  >
                    <GitCommit size={12} className="radar-subnav-icon" />
                    <span>{isPg ? (radarCategory === 'all' ? 'Locks' : 'Lock Waiting Tree') : (radarCategory === 'all' ? 'Blocking' : 'Blocking Tree')}</span>
                    {pagePollingConfig['blocking'] === false && <span className="radar-subnav-paused-pill">Paused</span>}
                    {blockedCount > 0 && (
                      <span className="radar-blocked-pill" style={{ background: '#ef4444' }}>
                        {blockedCount}
                      </span>
                    )}
                  </button>
                )}

                {/* 5. Wait Stats */}
                {(radarCategory === 'all' || radarCategory === 'waits') && (
                  <button
                    type="button"
                    className={`radar-subnav-btn ${activeSubTab === 'waits' ? 'active active-waits' : ''}`}
                    onClick={() => setActiveSubTab('waits')}
                    title={isPg ? "Cumulative PostgreSQL wait event statistics (pg_stat_database_conflicts & wait events)" : "Cumulative SQL Server engine wait stats (sys.dm_os_wait_stats)"}
                  >
                    <Clock size={12} className="radar-subnav-icon" />
                    <span>{isPg ? 'PG Wait Events' : 'Wait Stats'}</span>
                    {pagePollingConfig['waits'] === false && <span className="radar-subnav-paused-pill">Paused</span>}
                  </button>
                )}

                {/* 6. Query Store */}
                {(radarCategory === 'all' || radarCategory === 'waits') && (
                  <button
                    type="button"
                    className={`radar-subnav-btn ${activeSubTab === 'querystore' ? 'active active-querystore' : ''}`}
                    onClick={() => setActiveSubTab('querystore')}
                    title={isPg ? "pg_stat_statements top CPU, duration, and disk buffer bottlenecks" : "Query Store top CPU/Duration/IO bottlenecks"}
                  >
                    <TrendingUp size={12} className="radar-subnav-icon" />
                    <span>{isPg ? (radarCategory === 'all' ? 'Statements' : 'pg_stat_statements') : (radarCategory === 'all' ? 'Query Store' : 'Query Store Top')}</span>
                    {pagePollingConfig['querystore'] === false && <span className="radar-subnav-paused-pill">Paused</span>}
                  </button>
                )}

                {/* 7. Buffer Pool */}
                {(radarCategory === 'all' || radarCategory === 'engine') && (
                  <button
                    type="button"
                    className={`radar-subnav-btn ${activeSubTab === 'bufferpool' ? 'active' : ''}`}
                    onClick={() => setActiveSubTab('bufferpool')}
                    title={isPg ? "shared_buffers Inspector: relations and indexes caching RAM (pg_buffercache)" : "Buffer Pool RAM Inspector: tables and indexes caching RAM (sys.dm_os_buffer_descriptors)"}
                  >
                    <Layers size={12} className="radar-subnav-icon" color="#38bdf8" />
                    <span>{isPg ? 'shared_buffers' : 'Buffer Pool'}</span>
                    {pagePollingConfig['bufferpool'] === false && <span className="radar-subnav-paused-pill">Paused</span>}
                  </button>
                )}

                {/* 8. Index Hygiene */}
                {(radarCategory === 'all' || radarCategory === 'engine') && (
                  <button
                    type="button"
                    className={`radar-subnav-btn ${activeSubTab === 'indexes' ? 'active active-indexes' : ''}`}
                    onClick={() => setActiveSubTab('indexes')}
                    title={isPg ? "PostgreSQL Index Hygiene: Unused, Redundant, and Bloated Indexes (pg_stat_user_indexes)" : "Index Hygiene: Missing, Unused Waste, and Redundant Indexes"}
                  >
                    <FolderTree size={12} className="radar-subnav-icon" />
                    <span>{isPg ? (radarCategory === 'all' ? 'Indexes' : 'PG Index Hygiene') : (radarCategory === 'all' ? 'Indexes' : 'Index Hygiene')}</span>
                    {pagePollingConfig['indexes'] === false && <span className="radar-subnav-paused-pill">Paused</span>}
                    {unusedIndexes.length > 0 && (
                      <span className="radar-count-pill" style={{ background: 'rgba(244, 63, 94, 0.2)', color: '#f43f5e' }}>
                        {unusedIndexes.length} Waste
                      </span>
                    )}
                  </button>
                )}

                {/* 9. Deadlocks */}
                {(radarCategory === 'all' || radarCategory === 'activity') && (
                  <button
                    type="button"
                    className={`radar-subnav-btn ${activeSubTab === 'deadlocks' ? 'active active-deadlocks' : ''}`}
                    onClick={() => setActiveSubTab('deadlocks')}
                    title={isPg ? "Recent deadlocks and lock conflicts from PostgreSQL log" : "Recent deadlocks captured by system_health XE ring buffer"}
                  >
                    <ShieldAlert size={12} className="radar-subnav-icon" />
                    <span>Deadlocks</span>
                    {pagePollingConfig['deadlocks'] === false && <span className="radar-subnav-paused-pill">Paused</span>}
                  </button>
                )}

                {/* 10. TempDB */}
                {(radarCategory === 'all' || radarCategory === 'engine') && (
                  <button
                    type="button"
                    className={`radar-subnav-btn ${activeSubTab === 'tempdb' ? 'active active-tempdb' : ''}`}
                    onClick={() => setActiveSubTab('tempdb')}
                    title={isPg ? "Temporary Files (pgsql_tmp) & work_mem spills per backend" : "TempDB allocation per active session & internal spills"}
                  >
                    <HardDrive size={12} className="radar-subnav-icon" />
                    <span>{isPg ? (radarCategory === 'all' ? 'Temp Files' : 'Temp Files & work_mem') : (radarCategory === 'all' ? 'TempDB' : 'TempDB Usage')}</span>
                    {pagePollingConfig['tempdb'] === false && <span className="radar-subnav-paused-pill">Paused</span>}
                  </button>
                )}

                {/* 11. Server Vitals */}
                {(radarCategory === 'all' || radarCategory === 'engine') && (
                  <button
                    type="button"
                    className={`radar-subnav-btn ${activeSubTab === 'vitals' ? 'active active-vitals' : ''}`}
                    onClick={() => setActiveSubTab('vitals')}
                    title={isPg ? "PostgreSQL Vitals: TPS, Active Backends, Cache Hit Ratio, Checkpoint activity" : "CPU queue, memory grants pending, and batch requests/sec"}
                  >
                    <Cpu size={12} className="radar-subnav-icon" />
                    <span>{isPg ? (radarCategory === 'all' ? 'PG Vitals' : 'PostgreSQL Vitals') : (radarCategory === 'all' ? 'Vitals' : 'Server Vitals')}</span>
                    {pagePollingConfig['vitals'] === false && <span className="radar-subnav-paused-pill">Paused</span>}
                  </button>
                )}

                {/* 12. Server Configs (PostgreSQL conf/hba/settings OR SQL Server sys.configurations / scoped / DB options) */}
                {(radarCategory === 'all' || radarCategory === 'engine') && (
                  <button
                    type="button"
                    className={`radar-subnav-btn ${activeSubTab === 'configs' ? 'active' : ''}`}
                    onClick={() => setActiveSubTab('configs')}
                    title={isPg
                      ? 'Inspect postgresql.conf, pg_hba.conf, pg_ident.conf, pg_settings, overrides & extensions'
                      : 'Inspect sys.configurations, database-scoped configs (SQL 2022/2025), DB & Query Store options, files & trace flags'}
                  >
                    <SlidersHorizontal size={12} className="radar-subnav-icon" color="#38bdf8" />
                    <span>{isPg ? 'PG Configs' : 'SQL Configs'}</span>
                    {pagePollingConfig['configs'] === false && <span className="radar-subnav-paused-pill">Paused</span>}
                    {isPg && pgConfigReport && pgConfigReport.pendingRestartCount > 0 && (
                      <span className="radar-blocked-pill" style={{ background: '#f59e0b' }}>
                        {pgConfigReport.pendingRestartCount} Restart
                      </span>
                    )}
                    {!isPg && sqlConfigReport && sqlConfigReport.pendingReconfigureCount > 0 && (
                      <span className="radar-blocked-pill" style={{ background: '#f59e0b' }}>
                        {sqlConfigReport.pendingReconfigureCount} Pending
                      </span>
                    )}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>

      {/* Dynamic Filters Bar for the Current Active Sub-Tab (Sticky Header) */}
      {activeSubTab === 'sessions' && renderActiveSessionsFilters()}
      {activeSubTab === 'sleeping' && renderSleepingFilters()}
      {activeSubTab === 'waits' && renderWaitStatsFilters()}
    </div>

    {/* ========================================================
        SCROLLABLE CONTENT AREA (TABLES, HIERARCHIES, VITALS)
        ======================================================== */}
    <div className="radar-content-area">
      {/* ========================================================
          PAGE 0: SOLARWINDS DPA PERFORMANCE ADVISORS
          ======================================================== */}
      {activeSubTab === 'advisors' && (
        <div className="section-block radar-subtab-section" style={{ overflowY: 'auto', overflowX: 'hidden', flex: 1, minHeight: 0, paddingRight: '4px' }}>
          {/* Top Banner Matching SolarWinds Screenshot */}
          <div
            className="glass-panel"
            style={{
              flexShrink: 0,
              padding: '16px 20px',
              borderRadius: '10px',
              marginBottom: '16px',
              borderLeft: '4px solid #818cf8',
              background: 'rgba(30, 41, 59, 0.75)'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px', flexWrap: 'wrap', gap: '8px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <div style={{ width: '28px', height: '28px', borderRadius: '6px', background: 'rgba(129, 140, 248, 0.2)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <Sparkles size={16} color="#818cf8" />
                </div>
                <h3 style={{ margin: 0, fontSize: '15px', fontWeight: 800, color: '#f1f5f9' }}>
                  Advisors
                </h3>
              </div>
              {renderPagePollingToggle('advisors')}
            </div>
            <p style={{ margin: '0 0 12px', fontSize: '12.5px', color: '#cbd5e1', lineHeight: '1.5' }}>
              PlanIQ employs proprietary heuristics inspired by SolarWinds DPA to provide you with rich real-time analysis of top queries. 
              Identifies potentially harmful aspects of query execution, in-memory CPU burners, execution volume spikes, and plan regressions relative to baseline patterns.
            </p>
            {/* Row 1: Severity, Category & Re-Analyze */}
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', marginBottom: '10px' }}>
              <span style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 600 }}>Filter Severity:</span>
              {(['all', 'critical', 'warning', 'info'] as const).map((sev) => (
                <button
                  key={sev}
                  type="button"
                  className={`btn btn-sm ${advisorFilter === sev ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={() => setAdvisorFilter(sev)}
                  style={{ fontSize: '10.5px', padding: '2px 8px', textTransform: 'capitalize' }}
                >
                  {sev}
                </button>
              ))}

              <div style={{ width: '1px', height: '14px', background: 'rgba(255,255,255,0.1)', margin: '0 4px' }} />

              <span style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 600 }}>Category:</span>
              <select
                className="radar-filter-select"
                value={advisorCategoryFilter}
                onChange={(e) => setAdvisorCategoryFilter(e.target.value)}
                style={{ width: '135px', padding: '2px 8px', fontSize: '11px' }}
              >
                <option value="all">All Categories</option>
                <option value="CPU/Memory">CPU / Memory</option>
                <option value="Executions">Executions</option>
                <option value="Plan Regression">Plan Regression</option>
                <option value="TempDB Spill">{isPg ? 'Temp File Spill (pgsql_tmp)' : 'TempDB Spill'}</option>
                <option value="Tuning Advice">Tuning Advice</option>
                <option value="Blocking">Blocking</option>
              </select>

              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={fetchData}
                disabled={isLoading}
                style={{ marginLeft: 'auto', fontSize: '11px' }}
              >
                <RefreshCw size={11} className={isLoading ? 'spin' : ''} />
                <span>Re-Analyze</span>
              </button>
            </div>

            {/* Row 2: Day-Wise vs Hourly Granularity & Date/Hour Filters (SolarWinds DPA Style) */}
            <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center', paddingTop: '8px', borderTop: '1px solid rgba(255, 255, 255, 0.08)' }}>
              <span style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 600 }}>Granularity:</span>
              <div className="radar-limit-presets" style={{ background: 'rgba(0,0,0,0.3)', padding: '2px', borderRadius: '4px' }}>
                <button
                  type="button"
                  className={`radar-limit-pill ${advisorViewMode === 'hourly' ? 'active' : ''}`}
                  onClick={() => setAdvisorViewMode('hourly')}
                  style={{ fontSize: '10.5px', padding: '2px 8px' }}
                  title="Group findings by individual hour"
                >
                  Hourly Breakdown
                </button>
                <button
                  type="button"
                  className={`radar-limit-pill ${advisorViewMode === 'daily' ? 'active' : ''}`}
                  onClick={() => setAdvisorViewMode('daily')}
                  style={{ fontSize: '10.5px', padding: '2px 8px' }}
                  title="Group findings by calendar day"
                >
                  Day-Wise Summary
                </button>
              </div>

              <div style={{ width: '1px', height: '14px', background: 'rgba(255,255,255,0.1)', margin: '0 2px' }} />

              <span style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 600 }}>Layout:</span>
              <div className="radar-limit-presets" style={{ background: 'rgba(0,0,0,0.3)', padding: '2px', borderRadius: '4px' }}>
                <button
                  type="button"
                  className={`radar-limit-pill ${advisorTableView === 'cards' ? 'active' : ''}`}
                  onClick={() => setAdvisorTableView('cards')}
                  style={{ fontSize: '10.5px', padding: '2px 8px' }}
                  title="Display findings as visual cards"
                >
                  Cards
                </button>
                <button
                  type="button"
                  className={`radar-limit-pill ${advisorTableView === 'table' ? 'active' : ''}`}
                  onClick={() => setAdvisorTableView('table')}
                  style={{ fontSize: '10.5px', padding: '2px 8px' }}
                  title="Display findings in Advisor Table"
                >
                  Advisor Table
                </button>
              </div>

              <div style={{ width: '1px', height: '14px', background: 'rgba(255,255,255,0.1)', margin: '0 2px' }} />

              <span style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 600 }}>Day:</span>
              <select
                className="radar-filter-select"
                value={advisorSelectedDay}
                onChange={(e) => setAdvisorSelectedDay(e.target.value)}
                style={{ minWidth: '130px', padding: '2px 8px', fontSize: '11px' }}
              >
                <option value="all">All Days ({uniqueAdvisorDays.length})</option>
                {uniqueAdvisorDays.map((day) => (
                  <option key={day} value={day}>{day}</option>
                ))}
              </select>

              <span style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 600 }}>Hour:</span>
              <select
                className="radar-filter-select"
                value={advisorSelectedHour}
                onChange={(e) => setAdvisorSelectedHour(e.target.value)}
                style={{ minWidth: '110px', padding: '2px 8px', fontSize: '11px' }}
              >
                <option value="all">All Hours ({uniqueAdvisorHours.length})</option>
                {uniqueAdvisorHours.map((hr) => (
                  <option key={hr} value={hr}>{hr}</option>
                ))}
              </select>

              {(advisorSelectedDay !== 'all' || advisorSelectedHour !== 'all') && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => {
                    setAdvisorSelectedDay('all');
                    setAdvisorSelectedHour('all');
                  }}
                  style={{ fontSize: '10px', padding: '2px 7px', color: '#f87171' }}
                  title="Reset date and hour filters"
                >
                  Clear Time Filters
                </button>
              )}
            </div>
          </div>

          {/* Grouped by Date Headers (Matching SolarWinds Screenshot!) */}
          {(() => {
            const filteredAdvisors = advisors.filter((adv) => {
              if (advisorFilter !== 'all' && adv.severity !== advisorFilter) return false;
              if (advisorCategoryFilter !== 'all' && adv.category !== advisorCategoryFilter) return false;
              const { day, hour } = parseAdvisorTimestamp(adv.timestamp || '');
              if (advisorSelectedDay !== 'all' && day !== advisorSelectedDay) return false;
              if (advisorSelectedHour !== 'all' && hour !== advisorSelectedHour) return false;
              return true;
            });

            if (filteredAdvisors.length === 0) {
              return (
                <div className="glass-panel" style={{ padding: '36px', textAlign: 'center', borderRadius: '10px' }}>
                  <CheckCircle2 size={36} color="#34d399" style={{ margin: '0 auto 12px' }} />
                  <h4 style={{ margin: '0 0 6px', fontSize: '15px', color: '#f1f5f9' }}>No Findings Match Filter Criteria</h4>
                  <p style={{ margin: 0, fontSize: '12px', color: '#94a3b8' }}>
                    Try selecting "All Days" or "All Hours" above, or change severity filters.
                  </p>
                </div>
              );
            }

            // If Table View is selected, render findings as an Advisor Table with "Wait Type" action button on each issue
            if (advisorTableView === 'table') {
              return (
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '12px',
                    width: '100%',
                    paddingBottom: '32px'
                  }}
                >
                  <div className="glass-panel" style={{ borderRadius: '8px', overflow: 'visible', border: '1px solid rgba(255, 255, 255, 0.1)' }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11.5px', textAlign: 'left' }}>
                      <thead>
                        <tr style={{ background: 'rgba(15, 23, 42, 0.85)', borderBottom: '1px solid rgba(255, 255, 255, 0.12)', color: '#94a3b8' }}>
                          <th style={{ padding: '8px 12px', width: '85px' }}>Severity</th>
                          <th style={{ padding: '8px 12px' }}>SQL Query / Advisor Finding</th>
                          <th style={{ padding: '8px 12px', width: '120px' }}>Category</th>
                          <th style={{ padding: '8px 12px', width: '190px' }}>Metric / Peak Delay</th>
                          <th style={{ padding: '8px 12px', width: '110px' }}>Timestamp</th>
                          <th style={{ padding: '8px 12px', textAlign: 'center', width: '120px' }}>Wait Type Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredAdvisors.map((adv) => {
                          const isChartOpen = openWaitGraphAdvisorId === adv.id;
                          return (
                            <React.Fragment key={adv.id}>
                              <tr
                                style={{
                                  borderBottom: '1px solid rgba(255, 255, 255, 0.06)',
                                  background: isChartOpen ? 'rgba(2, 132, 199, 0.1)' : 'transparent',
                                  transition: 'background 0.15s ease'
                                }}
                              >
                                <td style={{ padding: '8px 12px' }}>
                                  <span
                                    className={`advisor-metric-badge ${adv.severity}`}
                                    style={{
                                      fontSize: '10px',
                                      fontWeight: 800,
                                      padding: '2px 7px',
                                      borderRadius: '4px',
                                      textTransform: 'uppercase'
                                    }}
                                  >
                                    {adv.severity}
                                  </span>
                                </td>
                                <td style={{ padding: '8px 12px' }}>
                                  <div style={{ fontWeight: 600, color: '#f1f5f9' }}>{adv.title}</div>
                                  <div style={{ fontSize: '10.5px', color: '#94a3b8', marginTop: '2px' }}>
                                    {adv.description.slice(0, 115)}...
                                  </div>
                                </td>
                                <td style={{ padding: '8px 12px' }}>
                                  <span style={{ fontSize: '11px', color: '#cbd5e1' }}>{adv.category}</span>
                                </td>
                                <td
                                  style={{ padding: '8px 12px', fontFamily: 'monospace', fontWeight: 700, color: adv.severity === 'critical' ? '#f87171' : '#f59e0b' }}
                                  title={adv.metricValue}
                                >
                                  {formatAdvisorMetricString(adv.metricValue)}
                                </td>
                                <td style={{ padding: '8px 12px', fontSize: '11px', color: '#94a3b8' }}>
                                  {adv.timestamp}
                                </td>
                                <td style={{ padding: '8px 12px', textAlign: 'center' }}>
                                  <button
                                    type="button"
                                    className={`btn btn-sm ${isChartOpen ? 'btn-primary' : 'btn-secondary'}`}
                                    onClick={() => setOpenWaitGraphAdvisorId(isChartOpen ? null : adv.id)}
                                    style={{
                                      fontSize: '11px',
                                      padding: '3px 9px',
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      gap: '4px',
                                      background: isChartOpen ? 'linear-gradient(135deg, #0284c7, #2563eb)' : undefined
                                    }}
                                    title="View SolarWinds DPA Top Waits (Minutes) Chart for this issue"
                                  >
                                    <BarChart2 size={12} />
                                    <span>Wait Type</span>
                                  </button>
                                </td>
                              </tr>

                              {/* Accordion Row for Wait Type Graph */}
                              {isChartOpen && (
                                <tr>
                                  <td colSpan={6} style={{ padding: '8px 14px 16px', background: 'transparent' }}>
                                    <DPAQueryWaitChart
                                      advisor={adv}
                                      serverName={status?.serverName || ''}
                                      dbName={status?.databaseName || ''}
                                      onClose={() => setOpenWaitGraphAdvisorId(null)}
                                      onCopySQL={(sql) => handleCopy(sql, `adv-tbl-sql-${adv.id}`)}
                                      onAnalyzeAI={(sql) => {
                                        handleCopy(sql, `adv-tbl-ai-${adv.id}`);
                                        alert("SQL query copied to clipboard! Switch to the 'AI Advisor' tab to run full diagnosis.");
                                      }}
                                    />
                                  </td>
                                </tr>
                              )}
                            </React.Fragment>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              );
            }

            // Group by Day or Hour based on advisorViewMode
            const groups: Record<string, PerformanceAdvisor[]> = {};
            filteredAdvisors.forEach((adv) => {
              const { day, hour } = parseAdvisorTimestamp(adv.timestamp || '');
              let groupKey = adv.timestamp || 'Recent Findings';
              if (advisorViewMode === 'daily') {
                groupKey = day || 'Recent Date';
              } else {
                groupKey = day === 'Today' ? hour : `${day} as of ${hour}`;
              }
              if (!groups[groupKey]) groups[groupKey] = [];
              groups[groupKey].push(adv);
            });

            const sortedGroupEntries = Object.entries(groups).sort(([keyA], [keyB]) => {
              if (keyA.startsWith('Today') && !keyB.startsWith('Today')) return -1;
              if (keyB.startsWith('Today') && !keyA.startsWith('Today')) return 1;
              return keyB.localeCompare(keyA);
            });

            return (
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '16px',
                  width: '100%',
                  paddingBottom: '32px'
                }}
              >
                {sortedGroupEntries.map(([dateLabel, items]) => {
                  const sortedItems = [...items].sort((a, b) => {
                    const sevWeight: Record<string, number> = { critical: 3, warning: 2, info: 1 };
                    const wA = sevWeight[a.severity] ?? 0;
                    const wB = sevWeight[b.severity] ?? 0;
                    if (wB !== wA) return wB - wA;
                    return (b.timestamp || '').localeCompare(a.timestamp || '');
                  });

                  return (
                    <div key={dateLabel} className="advisor-date-group">
                      <div className="advisor-date-header">
                        <Clock size={12} color="#94a3b8" />
                        <span>{dateLabel}</span>
                        <span style={{ fontSize: '10.5px', color: '#64748b' }}>({items.length} finding{items.length > 1 ? 's' : ''})</span>
                      </div>

                      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        {sortedItems.map((adv) => {
                          const isExpanded = expandedAdvisorId === adv.id;
                          return (
                          <div
                            key={adv.id}
                            className={`advisor-card ${adv.severity}`}
                          >
                            <div className="advisor-header-row">
                              <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', flex: 1 }}>
                                <div className={`advisor-info-icon-badge ${adv.severity}`}>
                                  {adv.severity === 'critical' ? '!' : 'i'}
                                </div>
                                <div style={{ flex: 1 }}>
                                  <div className="advisor-title-text" style={{ fontSize: '13px', fontWeight: 600, lineHeight: '1.4' }}>
                                    {adv.title}{' '}
                                    <button
                                      type="button"
                                      className="advisor-read-more-btn"
                                      onClick={() => setExpandedAdvisorId(isExpanded ? null : adv.id)}
                                      style={{
                                        background: 'none',
                                        border: 'none',
                                        cursor: 'pointer',
                                        padding: 0,
                                        fontSize: '12px',
                                        fontWeight: 600,
                                        textDecoration: 'underline'
                                      }}
                                    >
                                      {isExpanded ? 'show less' : 'read more...'}
                                    </button>
                                  </div>
                                </div>
                              </div>

                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
                                <span
                                  className={`advisor-metric-badge ${adv.severity}`}
                                  style={{
                                    fontSize: '10.5px',
                                    fontWeight: 700,
                                    padding: '2px 8px',
                                    borderRadius: '4px'
                                  }}
                                  title={adv.metricValue}
                                >
                                  {formatAdvisorMetricString(adv.metricValue)}
                                </span>
                                <button
                                  type="button"
                                  className={`btn btn-sm ${openWaitGraphAdvisorId === adv.id ? 'btn-primary' : 'btn-secondary'}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setOpenWaitGraphAdvisorId(openWaitGraphAdvisorId === adv.id ? null : adv.id);
                                  }}
                                  style={{
                                    fontSize: '11px',
                                    padding: '2px 9px',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '4px',
                                    background: openWaitGraphAdvisorId === adv.id ? 'linear-gradient(135deg, #0284c7, #2563eb)' : undefined
                                  }}
                                  title="View 24-Hour SolarWinds DPA Top Waits Timeline for this issue"
                                >
                                  <BarChart2 size={12} />
                                  <span>Wait Type</span>
                                </button>
                              </div>
                            </div>

                            {/* SolarWinds DPA 24-Hour Wait Type Chart */}
                            {openWaitGraphAdvisorId === adv.id && (
                              <DPAQueryWaitChart
                                advisor={adv}
                                serverName={status?.serverName || ''}
                                dbName={status?.databaseName || ''}
                                onClose={() => setOpenWaitGraphAdvisorId(null)}
                                onCopySQL={(sql) => handleCopy(sql, `adv-card-sql-${adv.id}`)}
                                onAnalyzeAI={(sql) => {
                                  handleCopy(sql, `adv-card-ai-${adv.id}`);
                                  alert("SQL query copied to clipboard! Switch to the 'AI Advisor' tab to run full multi-dimensional LLM diagnosis.");
                                }}
                              />
                            )}

                            {/* Expandable Deep-Dive Details */}
                            {isExpanded && (
                              <div
                                style={{
                                  marginTop: '8px',
                                  paddingTop: '10px',
                                  borderTop: '1px solid rgba(255, 255, 255, 0.08)',
                                  display: 'flex',
                                  flexDirection: 'column',
                                  gap: '8px'
                                }}
                              >
                                <p className="advisor-desc-text" style={{ margin: 0, fontSize: '12px' }}>
                                  {adv.description}
                                </p>

                                {adv.queryText && (
                                  <div className="advisor-sql-box" style={{ padding: '10px 12px', borderRadius: '6px' }}>
                                    <div className="advisor-sql-label" style={{ fontSize: '10.5px', fontWeight: 700, marginBottom: '4px' }}>
                                      EXECUTING SQL STATEMENT:
                                    </div>
                                    <pre
                                      className="advisor-sql-pre"
                                      style={{
                                        margin: 0,
                                        fontSize: '11px',
                                        fontFamily: 'Consolas, monospace',
                                        whiteSpace: 'pre-wrap',
                                        maxHeight: '120px',
                                        overflowY: 'auto'
                                      }}
                                    >
                                      {adv.queryText}
                                    </pre>
                                  </div>
                                )}

                                <div className="advisor-tip-box" style={{ padding: '8px 12px', borderRadius: '6px' }}>
                                  <div className="advisor-tip-title" style={{ fontSize: '11px', fontWeight: 700, marginBottom: '2px' }}>
                                    💡 Tuning Advice & Recommendation:
                                  </div>
                                  <div className="advisor-tip-text" style={{ fontSize: '11.5px' }}>
                                    {adv.recommendation}
                                  </div>
                                </div>

                                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '4px', flexWrap: 'wrap' }}>
                                  <button
                                    type="button"
                                    className={`btn btn-sm ${openWaitGraphAdvisorId === adv.id ? 'btn-primary' : 'btn-secondary'}`}
                                    onClick={() => setOpenWaitGraphAdvisorId(openWaitGraphAdvisorId === adv.id ? null : adv.id)}
                                    style={{
                                      fontSize: '11px',
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      gap: '4px',
                                      background: openWaitGraphAdvisorId === adv.id ? 'linear-gradient(135deg, #0284c7, #2563eb)' : undefined
                                    }}
                                  >
                                    <BarChart2 size={11} />
                                    <span>{openWaitGraphAdvisorId === adv.id ? 'Hide Wait Chart' : 'Wait Type Trend'}</span>
                                  </button>
                                  {adv.queryText && (
                                    <>
                                      <button
                                        type="button"
                                        className="btn btn-secondary btn-sm"
                                        onClick={() => handleCopy(adv.queryText!, `adv-sql-${adv.id}`)}
                                        style={{ fontSize: '11px' }}
                                      >
                                        {copiedKey === `adv-sql-${adv.id}` ? <Check size={11} /> : <Copy size={11} />}
                                        <span>Copy SQL</span>
                                      </button>
                                      <button
                                        type="button"
                                        className="btn btn-secondary btn-sm"
                                        disabled={selectedPlanLoading === `adv:${adv.id}:load`}
                                        onClick={() => handleCaptureAdvisorPlan(adv, false)}
                                        style={{ fontSize: '11px' }}
                                        title={isPg ? 'Capture EXPLAIN (FORMAT JSON) plan for this query' : 'Capture ShowPlan XML for this query'}
                                      >
                                        {selectedPlanLoading === `adv:${adv.id}:load` ? <RefreshCw size={11} className="spin" /> : <Eye size={11} color="#38bdf8" />}
                                        <span>Live Plan</span>
                                      </button>
                                      <button
                                        type="button"
                                        className="btn btn-secondary btn-sm"
                                        disabled={selectedPlanLoading === `adv:${adv.id}:exp`}
                                        onClick={() => handleCaptureAdvisorPlan(adv, true)}
                                        style={{ fontSize: '11px' }}
                                        title={isPg ? 'Capture & download .json plan' : 'Capture & download .sqlplan'}
                                      >
                                        {selectedPlanLoading === `adv:${adv.id}:exp` ? <RefreshCw size={11} className="spin" /> : <Download size={11} color="#34d399" />}
                                        <span>{isPg ? '.json' : '.sqlplan'}</span>
                                      </button>
                                    </>
                                  )}
                                  <button
                                    type="button"
                                    className="btn btn-primary btn-sm"
                                    onClick={() => {
                                      if (adv.queryText) {
                                        handleCopy(adv.queryText, `adv-ai-${adv.id}`);
                                        alert("SQL query copied to clipboard! Switch to the 'AI Advisor' tab to run full multi-dimensional LLM diagnosis.");
                                      }
                                    }}
                                    style={{ fontSize: '11px', background: 'linear-gradient(135deg, #6366f1, #8b5cf6)' }}
                                  >
                                    <Sparkles size={11} />
                                    <span>Analyze with AI Advisor</span>
                                  </button>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
              </div>
            );
          })()}
        </div>
      )}

      {/* ========================================================
          PAGE 1: ACTIVE SESSIONS
          ======================================================== */}
      {activeSubTab === 'sessions' && (
        <div className="section-block radar-subtab-section">
          {/* Sessions Data Table */}
          {filteredSessions.length === 0 ? (
            <div className="glass-panel" style={{ padding: '32px', textAlign: 'center', borderRadius: '10px' }}>
              <CheckCircle2 size={32} color="#34d399" style={{ margin: '0 auto 12px' }} />
              <h3 style={{ fontSize: '15px', color: '#e2e8f0', margin: '0 0 6px' }}>
                {sessions.length === 0 ? 'Zero User Requests Currently Active' : 'No Sessions Match Active Filters'}
              </h3>
              <p style={{ fontSize: '12px', color: '#94a3b8', margin: 0 }}>
                {sessions.length === 0
                  ? isPg
                    ? 'The PostgreSQL engine is idle. In-flight queries from client apps or background workers will appear here.'
                    : 'The SQL Server engine is idle. In-flight requests from client apps or background jobs will appear here.'
                  : 'Try broadening your filter criteria or click "Clear All" above.'}
              </p>
            </div>
          ) : (
            <div className="glass-panel radar-table-scroll-panel">
              <table className="radar-sticky-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                <thead>
                  <tr style={{ background: 'rgba(15, 23, 42, 0.95)', borderBottom: '1px solid rgba(255, 255, 255, 0.08)' }}>
                    {visibleColumns.spid && (
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8', fontWeight: 600 }}>{isPg ? 'PID' : 'SPID'}</th>
                    )}
                    {visibleColumns.status && (
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8', fontWeight: 600 }}>Status</th>
                    )}
                    {visibleColumns.command && (
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8', fontWeight: 600 }}>Command</th>
                    )}
                    {visibleColumns.databaseName && (
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8', fontWeight: 600 }}>Database</th>
                    )}
                    {visibleColumns.elapsed && (
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8', fontWeight: 600 }}>Elapsed</th>
                    )}
                    {visibleColumns.waitType && (
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8', fontWeight: 600 }}>Wait Type / Last Wait</th>
                    )}
                    {visibleColumns.cpu && (
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8', fontWeight: 600 }}>CPU Time</th>
                    )}
                    {visibleColumns.readsWrites && (
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8', fontWeight: 600 }}>Logical Reads / Writes</th>
                    )}
                    {visibleColumns.memory && (
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8', fontWeight: 600 }}>Memory</th>
                    )}
                    {visibleColumns.programHost && (
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8', fontWeight: 600 }}>Program / Host</th>
                    )}
                    {visibleColumns.login && (
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8', fontWeight: 600 }}>Login</th>
                    )}
                    {visibleColumns.progress && (
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8', fontWeight: 600 }}>Progress</th>
                    )}
                    {visibleColumns.queryPreview && (
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8', fontWeight: 600 }}>Query Preview</th>
                    )}
                    {visibleColumns.action && (
                      <th style={{ padding: '8px 12px', textAlign: 'right', color: '#94a3b8', fontWeight: 600 }}>Actions</th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {filteredSessions.map((s) => {
                    const isBlocked = (s.blockingSpid ?? 0) > 0;
                    const elapsedSec = (s.totalElapsedTimeMs ?? 0) / 1000;
                    const isBlocker = sessions.some((other) => other.blockingSpid === s.spid);

                    return (
                      <tr
                        key={s.spid}
                        className={`radar-data-row ${isBlocked ? 'is-blocked' : ''}`}
                        style={{
                          borderBottom: '1px solid rgba(255, 255, 255, 0.05)',
                        }}
                      >
                        {/* SPID */}
                        {visibleColumns.spid && (
                          <td style={{ padding: '10px 12px', fontWeight: 700 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                              <span style={{ color: isBlocked ? '#f43f5e' : isBlocker ? '#fbbf24' : '#38bdf8' }}>
                                #{s.spid}
                              </span>
                              {isBlocker && (
                                <span
                                  style={{
                                    fontSize: '9px',
                                    padding: '1px 4px',
                                    borderRadius: '3px',
                                    background: 'rgba(251, 191, 36, 0.2)',
                                    color: '#fbbf24',
                                    border: '1px solid rgba(251, 191, 36, 0.4)',
                                    fontWeight: 700
                                  }}
                                  title={`${isPg ? 'PID' : 'SPID'} #${s.spid} is blocking other sessions`}
                                >
                                  BLOCKER
                                </span>
                              )}
                            </div>
                          </td>
                        )}

                        {/* Status */}
                        {visibleColumns.status && (
                          <td style={{ padding: '10px 12px' }}>
                            <span
                              style={{
                                fontSize: '10px',
                                padding: '2px 6px',
                                borderRadius: '4px',
                                fontWeight: 700,
                                textTransform: 'uppercase',
                                background: isBlocked
                                  ? 'rgba(244, 63, 94, 0.2)'
                                  : s.status === 'running'
                                  ? 'rgba(52, 211, 153, 0.2)'
                                  : 'rgba(251, 191, 36, 0.2)',
                                color: isBlocked ? '#f43f5e' : s.status === 'running' ? '#34d399' : '#fbbf24',
                                border: `1px solid ${isBlocked ? 'rgba(244, 63, 94, 0.35)' : 'transparent'}`
                              }}
                            >
                              {isBlocked ? `BLOCKED BY #${s.blockingSpid}` : (s.status || 'running')}
                            </span>
                          </td>
                        )}

                        {/* Command */}
                        {visibleColumns.command && (
                          <td style={{ padding: '10px 12px' }}>
                            <span
                              style={{
                                fontSize: '10.5px',
                                fontWeight: 600,
                                padding: '2px 6px',
                                borderRadius: '4px',
                                background: 'rgba(255, 255, 255, 0.06)',
                                color: '#e2e8f0',
                                border: '1px solid rgba(255, 255, 255, 0.08)'
                              }}
                            >
                              {s.command || 'BATCH'}
                            </span>
                          </td>
                        )}

                        {/* Database */}
                        {visibleColumns.databaseName && (
                          <td style={{ padding: '10px 12px' }}>
                            <span style={{ color: '#38bdf8', fontSize: '11px', fontWeight: 600 }}>
                              {s.databaseName || 'master'}
                            </span>
                          </td>
                        )}

                        {/* Elapsed Duration */}
                        {visibleColumns.elapsed && (
                          <td style={{ padding: '10px 12px' }}>
                            <span
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '4px',
                                fontWeight: 600,
                                color: elapsedSec > 30 ? '#f43f5e' : elapsedSec > 5 ? '#fbbf24' : '#cbd5e1'
                              }}
                            >
                              <Clock size={11} color={elapsedSec > 30 ? '#f43f5e' : '#94a3b8'} />
                              {(elapsedSec ?? 0).toFixed(1)}s
                            </span>
                          </td>
                        )}

                        {/* Wait Type & Last Wait */}
                        {visibleColumns.waitType && (
                          <td style={{ padding: '10px 12px' }}>
                            {s.waitType ? (
                              <div>
                                <span style={{ color: '#fbbf24', fontWeight: 600 }}>{s.waitType}</span>
                                <div style={{ fontSize: '10px', color: '#94a3b8' }}>
                                  {((s.waitTimeMs ?? 0) / 1000).toFixed(1)}s wait
                                  {s.lastWaitType && s.lastWaitType !== s.waitType && (
                                    <span style={{ color: '#64748b' }}> • Prev: {s.lastWaitType}</span>
                                  )}
                                </div>
                              </div>
                            ) : (
                              <span style={{ color: '#64748b', fontSize: '11px' }}>None (Active on CPU)</span>
                            )}
                          </td>
                        )}

                        {/* CPU Time */}
                        {visibleColumns.cpu && (
                          <td style={{ padding: '10px 12px' }}>
                            <div style={{ color: '#e2e8f0', fontWeight: 600 }}>
                              {((s.cpuTimeMs ?? 0) / 1000).toFixed(1)}s
                            </div>
                            <div style={{ fontSize: '10px', color: '#64748b' }}>
                              {(s.cpuTimeMs ?? 0).toLocaleString()} ms
                            </div>
                          </td>
                        )}

                        {/* Logical Reads / Writes */}
                        {visibleColumns.readsWrites && (
                          <td style={{ padding: '10px 12px' }}>
                            <div style={{ color: '#cbd5e1' }}>
                              {(s.logicalReads ?? 0).toLocaleString()} reads
                            </div>
                            {(s.writes ?? 0) > 0 && (
                              <div style={{ fontSize: '10px', color: '#94a3b8' }}>
                                {(s.writes ?? 0).toLocaleString()} writes
                              </div>
                            )}
                          </td>
                        )}

                        {/* Memory Grant */}
                        {visibleColumns.memory && (
                          <td style={{ padding: '10px 12px' }}>
                            <span style={{ color: (s.grantedMemoryMb ?? 0) > 512 ? '#fbbf24' : '#94a3b8', fontWeight: 600 }}>
                              {(s.grantedMemoryMb ?? 0).toFixed(0)} MB
                            </span>
                          </td>
                        )}

                        {/* Program / Host */}
                        {visibleColumns.programHost && (
                          <td style={{ padding: '10px 12px' }}>
                            <div
                              style={{
                                color: '#e2e8f0',
                                maxWidth: '140px',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap'
                              }}
                              title={s.programName}
                            >
                              {s.programName || 'SQL Client'}
                            </div>
                            <div style={{ fontSize: '10px', color: '#64748b' }}>
                              {s.hostName || 'local'}
                            </div>
                          </td>
                        )}

                        {/* Login */}
                        {visibleColumns.login && (
                          <td style={{ padding: '10px 12px', color: '#cbd5e1', fontSize: '11px' }}>
                            {s.loginName || 'system'}
                          </td>
                        )}

                        {/* Progress */}
                        {visibleColumns.progress && (
                          <td style={{ padding: '10px 12px' }}>
                            {(s.percentComplete ?? 0) > 0 ? (
                              <div style={{ width: '80px' }}>
                                <div style={{ fontSize: '10px', color: '#38bdf8', fontWeight: 600, marginBottom: '2px' }}>
                                  {(s.percentComplete ?? 0).toFixed(1)}%
                                </div>
                                <div style={{ height: '4px', background: 'rgba(255,255,255,0.1)', borderRadius: '2px', overflow: 'hidden' }}>
                                  <div
                                    style={{
                                      width: `${Math.min(s.percentComplete ?? 0, 100)}%`,
                                      height: '100%',
                                      background: '#38bdf8'
                                    }}
                                  />
                                </div>
                              </div>
                            ) : (
                              <span style={{ color: '#475569', fontSize: '10.5px' }}>-</span>
                            )}
                          </td>
                        )}

                        {/* Query Preview */}
                        {visibleColumns.queryPreview && (
                          <td style={{ padding: '10px 12px', maxWidth: '280px' }}>
                            <div
                              style={{
                                fontFamily: 'Consolas, monospace',
                                fontSize: '11px',
                                color: '#94a3b8',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                                cursor: 'pointer'
                              }}
                              title="Click to view complete details"
                              onClick={() => setInspectSession(s)}
                            >
                              {s.queryText || 'Query text unavailable'}
                            </div>
                          </td>
                        )}

                        {/* Actions */}
                        {visibleColumns.action && (
                          <td style={{ padding: '10px 12px', textAlign: 'right' }}>
                            <div style={{ display: 'inline-flex', gap: '6px' }}>
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => setInspectSession(s)}
                                style={{ fontSize: '11px', padding: '3px 7px' }}
                                title="Open full 360° diagnostics for this session"
                              >
                                <Info size={11} color="#94a3b8" />
                                <span>Details</span>
                              </button>

                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => handleInspectPlan(s, false)}
                                disabled={selectedPlanLoading === `${s.planHandle || s.spid}`}
                                style={{ fontSize: '11px', padding: '3px 8px' }}
                                title={isPg ? 'Capture EXPLAIN (FORMAT JSON) & visualize in PlanIQ' : 'Inspect ShowPlan XML in PlanIQ visualizer'}
                              >
                                {selectedPlanLoading === `${s.planHandle || s.spid}` ? (
                                  <RefreshCw size={11} className="spin" />
                                ) : (
                                  <Eye size={11} color="#38bdf8" />
                                )}
                                <span>Plan</span>
                              </button>

                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => handleInspectPlan(s, true)}
                                disabled={selectedPlanLoading === `exp:${s.planHandle || s.spid}`}
                                style={{ fontSize: '11px', padding: '3px 6px' }}
                                title={isPg ? 'Capture & export .json execution plan' : 'Capture & export .sqlplan execution plan'}
                              >
                                {selectedPlanLoading === `exp:${s.planHandle || s.spid}` ? (
                                  <RefreshCw size={11} className="spin" />
                                ) : (
                                  <Download size={11} color="#34d399" />
                                )}
                              </button>
                            </div>
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* ========================================================
          PAGE: SLEEPING & IDLE SESSIONS (SYS.DM_EXEC_SESSIONS)
          ======================================================== */}
      {activeSubTab === 'sleeping' && (
        <div className="section-block radar-subtab-section">
          {/* Sleeping Sessions Table */}
          {filteredIdleSessions.length === 0 ? (
            <div className="glass-panel" style={{ padding: '32px', textAlign: 'center', borderRadius: '10px' }}>
              <CheckCircle2 size={32} color="#34d399" style={{ margin: '0 auto 12px' }} />
              <h3 style={{ fontSize: '15px', color: '#e2e8f0', margin: '0 0 6px' }}>
                {idleSessions.length === 0 ? (isPg ? 'Zero Idle / In-Transaction Backends' : 'Zero Sleeping Sessions') : (isPg ? 'No Idle Backends Match Filters' : 'No Sleeping Sessions Match Filters')}
              </h3>
              <p style={{ fontSize: '12px', color: '#94a3b8', margin: 0 }}>
                {idleSessions.length === 0
                  ? isPg
                    ? 'All user connections are actively processing or disconnected.'
                    : 'All user connections are actively executing requests.'
                  : 'Try adjusting your filter values or click "Clear Filters".'}
              </p>
            </div>
          ) : (
            <div className="glass-panel radar-table-scroll-panel">
              <table className="radar-sticky-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                <thead>
                  <tr style={{ background: 'rgba(15, 23, 42, 0.85)', borderBottom: '1px solid rgba(255, 255, 255, 0.08)' }}>
                    <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>{isPg ? 'PID' : 'SPID'}</th>
                    <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>Status</th>
                    <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>Open Xacts</th>
                    <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>Idle Duration</th>
                    <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>Program / App Pool</th>
                    <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>Database</th>
                    <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>Login / Host</th>
                    <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>Last Executed Statement</th>
                    <th style={{ padding: '8px 12px', textAlign: 'right', color: '#94a3b8' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredIdleSessions.map((s) => {
                    const hasOpenXact = s.openTransactions > 0;
                    return (
                      <tr
                        key={s.spid}
                        className={`radar-data-row ${hasOpenXact ? 'is-blocked' : ''}`}
                        style={{ borderBottom: '1px solid rgba(255, 255, 255, 0.05)' }}
                      >
                        <td style={{ padding: '10px 12px', fontWeight: 700, color: hasOpenXact ? '#f59e0b' : '#818cf8' }}>
                          #{s.spid}
                        </td>
                        <td style={{ padding: '10px 12px' }}>
                          <span
                            style={{
                              fontSize: '10px',
                              padding: '2px 6px',
                              borderRadius: '4px',
                              fontWeight: 700,
                              textTransform: 'uppercase',
                              background: hasOpenXact ? 'rgba(245, 158, 11, 0.2)' : 'rgba(148, 163, 184, 0.15)',
                              color: hasOpenXact ? '#fbbf24' : '#94a3b8',
                              border: `1px solid ${hasOpenXact ? 'rgba(245, 158, 11, 0.4)' : 'rgba(255, 255, 255, 0.1)'}`
                            }}
                          >
                            {hasOpenXact ? (isPg ? 'IDLE IN TRANSACTION' : 'OPEN TRANSACTION') : (isPg && s.status === 'sleeping' ? 'IDLE' : s.status)}
                          </span>
                        </td>
                        <td style={{ padding: '10px 12px' }}>
                          <span style={{ fontWeight: 700, color: hasOpenXact ? '#f43f5e' : '#64748b' }}>
                            {s.openTransactions}
                          </span>
                        </td>
                        <td style={{ padding: '10px 12px', color: '#cbd5e1' }}>
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                            <Clock size={11} color="#94a3b8" />
                            {formatDuration(s.idleSeconds)}
                          </span>
                        </td>
                        <td style={{ padding: '10px 12px' }}>
                          <div style={{ color: '#e2e8f0', maxWidth: '160px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={s.programName}>
                            {s.programName || (isPg ? 'PostgreSQL Client' : 'SQL Client')}
                          </div>
                        </td>
                        <td style={{ padding: '10px 12px' }}>
                          <span style={{ color: '#38bdf8', fontSize: '11px', fontWeight: 600 }}>
                            {s.databaseName || (isPg ? 'postgres' : 'master')}
                          </span>
                        </td>
                        <td style={{ padding: '10px 12px' }}>
                          <div style={{ color: '#cbd5e1', fontSize: '11px' }}>{s.loginName}</div>
                          <div style={{ fontSize: '10px', color: '#64748b' }}>{s.hostName}</div>
                        </td>
                        <td style={{ padding: '10px 12px', maxWidth: '320px' }}>
                          <div
                            style={{
                              fontFamily: 'Consolas, monospace',
                              fontSize: '11px',
                              color: '#94a3b8',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                              cursor: 'pointer'
                            }}
                            title="Click to view details"
                            onClick={() => setInspectSession(s)}
                          >
                            {s.lastQueryText || (isPg ? 'Last query not captured in pg_stat_activity' : 'Last statement not cached in DMV')}
                          </div>
                        </td>
                        <td style={{ padding: '10px 12px', textAlign: 'right' }}>
                          <div style={{ display: 'inline-flex', gap: '6px' }}>
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => setInspectSession(s)}
                              style={{ fontSize: '11px', padding: '3px 7px' }}
                            >
                              <Info size={11} color="#94a3b8" />
                              <span>Details</span>
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => handleCopy(isPg ? `SELECT pg_terminate_backend(${s.spid});` : `KILL ${s.spid};`, `kill-${s.spid}`)}
                              style={{ fontSize: '11px', borderColor: hasOpenXact ? 'rgba(239, 68, 68, 0.4)' : undefined, color: hasOpenXact ? '#f87171' : undefined }}
                              title={isPg ? "Copy SELECT pg_terminate_backend statement" : "Copy KILL statement to clipboard"}
                            >
                              {copiedKey === `kill-${s.spid}` ? <Check size={11} /> : <Terminal size={11} />}
                              <span>{isPg ? 'TERMINATE' : 'KILL'}</span>
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* ========================================================
          PAGE: SOLARWINDS DPA RESPONSE TIME ANALYZER
          ======================================================== */}
      {activeSubTab === 'waithistory' && (
        <div className="section-block radar-subtab-section radar-scrollable-block" style={{ overflowY: 'auto' }}>
          <DPAWaitAnalyzer
            status={status}
            queryStore={queryStoreEntries}
            waitStats={waitStats}
            activeSessions={sessions}
            waitHistory={waitHistory}
            blockingSessions={blockingSessions}
            deadlocks={deadlocks}
            onLoadPlanXML={onLoadPlanXML}
            onLoadDeadlockXML={onLoadDeadlockXML}
            onNavigateTab={(tab) => setActiveSubTab(tab as any)}
          />
        </div>
      )}

      {/* ========================================================
          PAGE 4: VISUAL BLOCKING TREE & LOCK HIERARCHY
          ======================================================== */}
      {activeSubTab === 'blocking' && (
        <div className="section-block radar-subtab-section">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', flexShrink: 0 }}>
            <div>
              <h3 style={{ fontSize: '14px', fontWeight: 700, margin: '0 0 2px', color: '#f1f5f9' }}>
                {isPg ? 'PostgreSQL Blocking Tree & Lock Wait Analysis' : 'Head-Blocker Hierarchy & Lock Wait Analysis'}
              </h3>
              <p style={{ margin: 0, fontSize: '11.5px', color: '#94a3b8' }}>
                {isPg ? (
                  <>Extracted from <code>pg_stat_activity</code>, <code>pg_blocking_pids()</code>, and <code>pg_locks</code>. Identifies root blocker PID and blocked backends.</>
                ) : (
                  <>Extracted from <code>sys.dm_os_waiting_tasks</code> and <code>sys.dm_tran_locks</code>. Identifies root blocker SPID and victim cascade.</>
                )}
              </p>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              {renderPagePollingToggle('blocking')}
              <button type="button" className="btn btn-secondary btn-sm radar-ctrl-btn" onClick={() => fetchData(true)} disabled={isLoading}>
                <RefreshCw size={11} className={isLoading ? 'spin' : ''} />
                <span>Poll Locks</span>
              </button>
            </div>
          </div>

          {blockingSessions.length === 0 ? (
            <div className="glass-panel" style={{ padding: '36px', textAlign: 'center', borderRadius: '10px' }}>
              <CheckCircle2 size={36} color="#34d399" style={{ margin: '0 auto 12px' }} />
              <h3 style={{ fontSize: '15px', color: '#e2e8f0', margin: '0 0 6px' }}>
                Zero Blocking Lock Contention Detected
              </h3>
              <p style={{ fontSize: '12px', color: '#94a3b8', margin: 0 }}>
                No active processes are currently blocked or waiting on resource locks.
              </p>
            </div>
          ) : (
            <div className="radar-scrollable-block" style={{ flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '16px', paddingRight: '6px' }}>
              {(() => {
                const rootGroups: Record<number, LiveBlockingSession[]> = {};
                blockingSessions.forEach((b) => {
                  if (!rootGroups[b.rootBlockerSpid]) rootGroups[b.rootBlockerSpid] = [];
                  rootGroups[b.rootBlockerSpid].push(b);
                });

                return Object.entries(rootGroups).map(([rootSpidStr, victims]) => {
                  const rootSpid = parseInt(rootSpidStr, 10);
                  const first = victims[0];
                  const rootIdle = idleSessions.find((s) => s.spid === rootSpid);
                  const hasOpenXact = (rootIdle?.openTransactions ?? 0) > 0;

                  return (
                    <div key={rootSpid} className="blocking-tree-card">
                      {/* Root Blocker Node */}
                      <div className="blocking-tree-root">
                        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                          <span
                            style={{
                              background: '#ef4444',
                              color: '#ffffff',
                              padding: '3px 9px',
                              borderRadius: '4px',
                              fontSize: '12px',
                              fontWeight: 800,
                              letterSpacing: '0.4px',
                              boxShadow: '0 0 10px rgba(239, 68, 68, 0.4)'
                            }}
                          >
                            {isPg ? `ROOT BLOCKER PID #${rootSpid}` : `ROOT BLOCKER SPID #${rootSpid}`}
                          </span>
                          <span className="blocking-root-meta" style={{ fontSize: '11.5px', color: '#cbd5e1' }}>
                            Status: <strong className="blocking-status-val" style={{ color: '#f1f5f9' }}>{first.rootBlockerStatus}</strong> • App: <strong className="blocking-app-val">{first.rootBlockerProgram || (isPg ? 'PostgreSQL Client' : 'SQL Client')}</strong> • User: <span className="blocking-user-val">{first.rootBlockerLogin || 'System'}</span>
                          </span>
                          <span
                            className="blocking-lock-badge"
                            style={{
                              fontSize: '10.5px',
                              fontWeight: 700,
                              padding: '2px 7px',
                              borderRadius: '4px',
                              background: 'rgba(251, 191, 36, 0.2)',
                              color: '#fbbf24',
                              border: '1px solid rgba(251, 191, 36, 0.4)'
                            }}
                          >
                            Holding {first.lockMode} on {first.lockResource}
                          </span>
                        </div>

                        <div style={{ display: 'flex', gap: '6px' }}>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => handleCopy(isPg ? `SELECT pg_terminate_backend(${rootSpid});` : `KILL ${rootSpid};`, `kill-${rootSpid}`)}
                            style={{ fontSize: '11px', borderColor: 'rgba(239, 68, 68, 0.5)', color: '#f87171' }}
                            title={isPg ? "Copy SELECT pg_terminate_backend statement for root blocker" : "Copy KILL statement for root blocker"}
                          >
                            {copiedKey === `kill-${rootSpid}` ? <Check size={11} /> : <Terminal size={11} />}
                            <span>{isPg ? `TERMINATE #${rootSpid}` : `KILL #${rootSpid}`}</span>
                          </button>
                        </div>
                      </div>

                      {hasOpenXact && (
                        <div className="blocking-rollback-alert" style={{ background: 'rgba(245, 158, 11, 0.15)', border: '1px solid rgba(245, 158, 11, 0.35)', padding: '6px 12px', borderRadius: '4px', margin: '8px 0', fontSize: '11.5px', color: '#fef3c7', display: 'flex', alignItems: 'center', gap: '6px' }}>
                          <AlertTriangle size={13} color="#fbbf24" />
                          <span>
                            <strong>Rollback Alert:</strong> This backend has uncommitted open transactions.{' '}
                            {isPg
                              ? 'If terminated, PostgreSQL will roll back all in-flight changes.'
                              : 'If killed, SQL Server will roll back all in-flight row modifications.'}
                          </span>
                        </div>
                      )}

                      {first.rootBlockerQuery && (
                        <div className="blocking-root-query" style={{ margin: '8px 0', background: 'rgba(0,0,0,0.3)', padding: '8px 12px', borderRadius: '6px', fontSize: '11px', fontFamily: 'Consolas, monospace', color: '#94a3b8' }}>
                          {first.rootBlockerQuery}
                        </div>
                      )}

                      {/* Tree Branch Connecting Victims */}
                      <div className="blocking-tree-children">
                        <div className="blocking-branch-title" style={{ fontSize: '11px', fontWeight: 700, color: '#fbbf24', textTransform: 'uppercase', letterSpacing: '0.5px', marginBottom: '2px' }}>
                          └─► Blocked Victim Sessions ({victims.length} Waiting):
                        </div>
                        {victims.map((vic, vIdx) => (
                          <div key={vIdx} className="blocking-victim-node">
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px', flexWrap: 'wrap', gap: '8px' }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                <span className="blocking-victim-badge" style={{ fontSize: '11.5px', fontWeight: 700, color: '#fbbf24' }}>
                                  {isPg ? `Victim PID #${vic.blockedSpid}` : `Victim SPID #${vic.blockedSpid}`}
                                </span>
                                <span className="blocking-victim-wait" style={{ fontSize: '11px', color: '#94a3b8' }}>
                                  Waiting <strong style={{ color: '#f43f5e' }}>{((vic.blockedWaitTimeMs || 0) / 1000).toFixed(1)}s</strong> on <code>{vic.blockedWaitType}</code>
                                </span>
                                <span className="blocking-victim-program" style={{ fontSize: '10.5px', color: '#64748b' }}>
                                  ({vic.blockedLogin} @ {vic.blockedProgram})
                                </span>
                              </div>

                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => handleCopy(isPg ? `SELECT pg_cancel_backend(${vic.blockedSpid});` : `KILL ${vic.blockedSpid};`, `kill-${vic.blockedSpid}`)}
                                style={{ fontSize: '10px', padding: '2px 6px' }}
                                title={isPg ? "Copy SELECT pg_cancel_backend statement" : "Copy KILL statement"}
                              >
                                {copiedKey === `kill-${vic.blockedSpid}` ? <Check size={10} /> : <Terminal size={10} />}
                                <span>{isPg ? `CANCEL #${vic.blockedSpid}` : `KILL #${vic.blockedSpid}`}</span>
                              </button>
                            </div>

                            <div className="blocking-victim-query" style={{ fontSize: '10.5px', fontFamily: 'Consolas, monospace', color: '#cbd5e1', background: 'rgba(0,0,0,0.25)', padding: '6px 10px', borderRadius: '4px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {vic.blockedQuery || 'Query text unavailable'}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                });
              })()}
            </div>
          )}
        </div>
      )}

      {/* ========================================================
          PAGE 3: WAIT STATISTICS ENGINE (SYS.DM_OS_WAIT_STATS)
          ======================================================== */}
      {activeSubTab === 'waits' && (
        <div className="section-block radar-subtab-section">
          <div className="glass-panel radar-table-scroll-panel">
            <table className="radar-sticky-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
              <thead>
                <tr style={{ background: 'rgba(15, 23, 42, 0.85)', borderBottom: '1px solid rgba(255, 255, 255, 0.08)' }}>
                  <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>Wait Type</th>
                  <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>Category</th>
                  <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>Wait Time (sec)</th>
                  <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>% of Total Waits</th>
                  <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>Waiting Tasks</th>
                  <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>Prescription & Tuning Advice</th>
                </tr>
              </thead>
              <tbody>
                {filteredWaitStats.map((w) => (
                  <tr key={w.waitType} style={{ borderBottom: '1px solid rgba(255, 255, 255, 0.05)' }}>
                    <td style={{ padding: '10px 12px', fontWeight: 700, color: '#fbbf24' }}>
                      {w.waitType}
                    </td>
                    <td style={{ padding: '10px 12px' }}>
                      <span
                        style={{
                          fontSize: '10px',
                          padding: '2px 6px',
                          borderRadius: '4px',
                          background: 'rgba(56, 189, 248, 0.15)',
                          color: '#38bdf8',
                          border: '1px solid rgba(56, 189, 248, 0.3)'
                        }}
                      >
                        {w.waitCategory}
                      </span>
                    </td>
                    <td style={{ padding: '10px 12px', color: '#e2e8f0', fontWeight: 600 }}>
                      {((w.waitTimeMs ?? 0) / 1000).toFixed(1)}s
                    </td>
                    <td style={{ padding: '10px 12px', width: '160px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <div style={{ flex: 1, height: '6px', background: 'rgba(255,255,255,0.1)', borderRadius: '3px', overflow: 'hidden' }}>
                          <div
                            style={{
                              width: `${Math.min(w.percentage ?? 0, 100)}%`,
                              height: '100%',
                              background: (w.percentage ?? 0) > 25 ? '#f43f5e' : (w.percentage ?? 0) > 10 ? '#fbbf24' : '#38bdf8'
                            }}
                          />
                        </div>
                        <span style={{ fontSize: '11px', fontWeight: 700, color: '#f1f5f9', minWidth: '40px' }}>
                          {(w.percentage ?? 0).toFixed(1)}%
                        </span>
                      </div>
                    </td>
                    <td style={{ padding: '10px 12px', color: '#94a3b8' }}>
                      {(w.waitingTasksCount ?? 0).toLocaleString()}
                    </td>
                    <td style={{ padding: '10px 12px', maxWidth: '380px' }}>
                      <div style={{ fontSize: '11px', color: '#cbd5e1', marginBottom: '2px' }}>
                        {w.description}
                      </div>
                      <div style={{ fontSize: '10.5px', color: '#34d399' }}>
                        💡 {w.recommendation}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ========================================================
          PAGE 4: QUERY STORE PERFORMANCE STUDIO
          ======================================================== */}
      {activeSubTab === 'querystore' && (
        <div className="section-block radar-subtab-section" style={{ overflowY: 'auto', flex: 1, minHeight: 0 }}>
          <QueryStoreStudio
            entries={queryStoreEntries}
            status={status}
            onRefresh={async (orderBy, topN, hours) => {
              setIsLoading(true);
              try {
                const app = (window as any).go?.main?.App;
                if (app?.GetLiveQueryStoreWindow) {
                  const res = await app.GetLiveQueryStoreWindow(orderBy, topN, hours);
                  setQueryStoreEntries(res || []);
                } else if (app?.GetLiveQueryStore) {
                  const res = await app.GetLiveQueryStore(orderBy, topN);
                  setQueryStoreEntries(res || []);
                }
              } catch (e) {
                console.warn('Failed to refresh Query Store:', e);
              } finally {
                setIsLoading(false);
              }
            }}
            isLoading={isLoading}
            onLoadPlanXML={onLoadPlanXML}
            pollingPaused={pagePollingConfig['querystore'] === false}
            onTogglePolling={() => togglePagePolling('querystore')}
          />
        </div>
      )}

      {/* ========================================================
          PAGE 5: LIVE DEADLOCKS
          ======================================================== */}
      {activeSubTab === 'deadlocks' && (
        <div className="section-block radar-subtab-section">
          <div style={{ marginBottom: '12px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', flexShrink: 0 }}>
            <span style={{ fontSize: '13px', fontWeight: 600, color: '#f1f5f9' }}>
              {isPg
                ? `PostgreSQL Deadlock Monitor (pg_stat_database & Error 40P01 Logs) — Showing ${deadlocks.length}`
                : `Recent Deadlocks from \`system_health\` Extended Events Buffer (Showing ${deadlocks.length})`}
            </span>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              {renderPagePollingToggle('deadlocks')}
              <div className="radar-limit-ctrl" title="Configure maximum deadlocks retrieved (Default: 15)">
                <span style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 600 }}>Limit:</span>
                <input
                  type="number"
                  min={1}
                  max={100}
                  className="radar-limit-input"
                  value={deadlocksLimitInput}
                  onChange={(e) => setDeadlocksLimitInput(e.target.value)}
                  onBlur={() => applyDeadlocksLimit(deadlocksLimitInput)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') applyDeadlocksLimit(deadlocksLimitInput);
                  }}
                  title="Type custom limit and press Enter (Default: 15)"
                />
                <div className="radar-limit-presets">
                  {[10, 15, 25, 50].map((val) => (
                    <button
                      key={val}
                      type="button"
                      className={`radar-limit-pill ${deadlocksLimit === val ? 'active' : ''}`}
                      onClick={() => applyDeadlocksLimit(val)}
                    >
                      {val}
                    </button>
                  ))}
                </div>
              </div>
              <button type="button" className="btn btn-secondary btn-sm" onClick={fetchData} disabled={isLoading}>
                <RefreshCw size={11} className={isLoading ? 'spin' : ''} />
                <span>Poll Buffer</span>
              </button>
            </div>
          </div>

          {deadlocks.length === 0 ? (
            <div className="glass-panel" style={{ padding: '32px', textAlign: 'center', borderRadius: '10px' }}>
              <CheckCircle2 size={32} color="#34d399" style={{ margin: '0 auto 12px' }} />
              <h3 style={{ fontSize: '15px', color: '#e2e8f0', margin: '0 0 6px' }}>
                {isPg ? 'No Live Deadlock Graphs Captured' : 'Zero Deadlocks in system_health Buffer'}
              </h3>
              <p style={{ fontSize: '12px', color: '#94a3b8', margin: 0 }}>
                {isPg
                  ? 'PostgreSQL writes detailed deadlock cycle graphs to server logs (enable log_lock_waits = on). Open a PostgreSQL deadlock log in the PG Deadlocks tab to visualize lock cycles.'
                  : 'No deadlock events found in the ring buffer target for the active session window.'}
              </p>
            </div>
          ) : (
            <div className="radar-scrollable-block" style={{ flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '10px', paddingRight: '6px' }}>
              {deadlocks.map((dl, idx) => (
                <div
                  key={idx}
                  className="glass-panel"
                  style={{
                    padding: '14px 18px',
                    borderRadius: '8px',
                    borderLeft: '4px solid #f43f5e',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                  }}
                >
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '4px' }}>
                      <span
                        style={{
                          background: 'rgba(244, 63, 94, 0.2)',
                          color: '#f43f5e',
                          padding: '2px 6px',
                          borderRadius: '4px',
                          fontSize: '11px',
                          fontWeight: 700,
                        }}
                      >
                        {isPg ? `Victim PID #${dl.victimSpid}` : `Victim SPID #${dl.victimSpid}`}
                      </span>
                      <span style={{ fontSize: '12px', color: '#38bdf8', fontWeight: 600 }}>
                        {dl.deadlockType || 'Reverse Order Lock Acquisition'}
                      </span>
                      <span style={{ fontSize: '11px', color: '#64748b' }}>
                        {dl.timestamp}
                      </span>
                    </div>
                    <p style={{ margin: 0, fontSize: '12px', color: '#cbd5e1' }}>
                      {dl.summary}
                    </p>
                  </div>

                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => handleOpenDeadlock(dl)}
                    style={{ background: '#f43f5e', borderColor: '#f43f5e', fontSize: '11.5px' }}
                  >
                    <ShieldAlert size={12} />
                    <span>View Deadlock Graph</span>
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ========================================================
          PAGE: BUFFER POOL RAM INSPECTOR
          ======================================================== */}
      {/* ========================================================
          PAGE: BUFFER POOL & PAGE LIFE EXPECTANCY (PLE)
          Features:
          - Feature C: NUMA-Aware PLE Heatmap (Per-Socket Topology)
          - Feature A: "PLE Crash Correlator" (Timeline + Culprit Attribution)
          - Cache Resident Tables & Indexes
          ======================================================== */}
      {activeSubTab === 'bufferpool' && isPg && (
        <PgSharedBuffersView
          pleReport={pleReport}
          bufferPool={bufferPool}
          isLoading={isLoading}
          onRefresh={() => fetchData(true)}
          pollingToggle={renderPagePollingToggle('bufferpool')}
        />
      )}

      {activeSubTab === 'bufferpool' && !isPg && (
        <div className="section-block radar-subtab-section">
          {/* Top Header & Sub-View Switcher */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', flexWrap: 'wrap', gap: '10px', flexShrink: 0 }}>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <h3 style={{ fontSize: '15px', fontWeight: 800, margin: '0 0 2px', color: '#f1f5f9' }}>
                  Buffer Pool & Page Life Expectancy (PLE)
                </h3>
                <span className="radar-badge-darling" title="Hardware-aware memory diagnostics including per-socket NUMA PLE and query buffer eviction correlation">
                  RAM Telemetry
                </span>
              </div>
              <p style={{ margin: 0, fontSize: '11.5px', color: '#94a3b8' }}>
                Monitor cache churn, per-socket NUMA memory imbalance, and identify queries flushing clean pages from RAM.
              </p>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              {renderPagePollingToggle('bufferpool')}

              {/* 2-Way View Switcher */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', background: 'rgba(15, 23, 42, 0.7)', padding: '3px', borderRadius: '8px', border: '1px solid rgba(255, 255, 255, 0.08)' }}>
                <button
                  type="button"
                  className={`btn btn-sm ${bufferTabMode === 'ple' ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={() => setBufferTabMode('ple')}
                  style={{ fontSize: '11px', padding: '3px 10px', display: 'flex', alignItems: 'center', gap: '6px' }}
                >
                  <Activity size={12} />
                  <span>Page Life Expectancy & NUMA</span>
                  {pleReport && (
                    <span className={`radar-pill-${pleReport.status === 'CRITICAL' ? 'danger' : pleReport.status === 'WARNING' ? 'warn' : 'success'}`} style={{ fontSize: '10px', padding: '1px 5px', borderRadius: '10px' }}>
                      {pleReport.overallPle.toFixed(0)}s
                    </span>
                  )}
                </button>

                <button
                  type="button"
                  className={`btn btn-sm ${bufferTabMode === 'tables' ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={() => setBufferTabMode('tables')}
                  style={{ fontSize: '11px', padding: '3px 10px', display: 'flex', alignItems: 'center', gap: '6px' }}
                >
                  <Database size={12} />
                  <span>Resident Objects</span>
                  <span style={{ fontSize: '10px', opacity: 0.8 }}>({bufferPool.length})</span>
                </button>
              </div>

              {bufferTabMode === 'tables' && (
                <div className="radar-limit-ctrl" title="Configure maximum cached objects shown (Default: 50)">
                  <span style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 600 }}>Limit:</span>
                  <input
                    type="number"
                    min={1}
                    max={200}
                    className="radar-limit-input"
                    value={bufferLimitInput}
                    onChange={(e) => setBufferLimitInput(e.target.value)}
                    onBlur={() => applyBufferLimit(bufferLimitInput)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') applyBufferLimit(bufferLimitInput);
                    }}
                    title="Type custom limit and press Enter (Default: 50)"
                  />
                  <div className="radar-limit-presets">
                    {[25, 50, 100, 200].map((val) => (
                      <button
                        key={val}
                        type="button"
                        className={`radar-limit-pill ${bufferLimit === val ? 'active' : ''}`}
                        onClick={() => applyBufferLimit(val)}
                      >
                        {val}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <button type="button" className="btn btn-secondary btn-sm radar-ctrl-btn" onClick={fetchData} disabled={isLoading}>
                <RefreshCw size={11} className={isLoading ? 'spin' : ''} />
                <span>Poll Metrics</span>
              </button>
            </div>
          </div>

          {/* VIEW 1: PAGE LIFE EXPECTANCY (PLE) & NUMA HEATMAP & CULPRIT ATTRIBUTION */}
          {bufferTabMode === 'ple' && (
            <div className="radar-scrollable-block" style={{ flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '16px', paddingRight: '4px' }}>
              {/* Top KPI Summary Cards */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '12px' }}>
                {/* 1. Overall Instance PLE */}
                <div className="glass-panel" style={{ padding: '14px', borderRadius: '10px', border: pleReport?.status === 'CRITICAL' ? '1px solid rgba(239, 68, 68, 0.45)' : pleReport?.status === 'WARNING' ? '1px solid rgba(245, 158, 11, 0.4)' : '1px solid rgba(16, 185, 129, 0.35)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '8px' }}>
                    <span style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                      Overall Instance PLE
                    </span>
                    <span className={`badge ${pleReport?.status === 'CRITICAL' ? 'badge-critical' : pleReport?.status === 'WARNING' ? 'badge-warning' : 'badge-success'}`} style={{ fontSize: '10px' }}>
                      {pleReport?.status || 'HEALTHY'}
                    </span>
                  </div>
                  <div style={{ fontSize: '26px', fontWeight: 800, color: pleReport?.status === 'CRITICAL' ? '#f87171' : pleReport?.status === 'WARNING' ? '#fbbf24' : '#34d399', letterSpacing: '-0.02em', lineHeight: 1 }}>
                    {(pleReport?.overallPle || 0).toLocaleString()}s
                  </div>
                  <div style={{ fontSize: '11.5px', color: '#cbd5e1', marginTop: '6px', fontWeight: 500 }}>
                    ~{formatSecondsReadable(pleReport?.overallPle || 0)} retention time
                  </div>
                  <div style={{ fontSize: '10.5px', color: '#64748b', marginTop: '2px' }}>
                    Time a data page stays in memory before eviction
                  </div>
                </div>

                {/* 2. Calculated Baseline Target */}
                <div className="glass-panel" style={{ padding: '14px', borderRadius: '10px', border: '1px solid rgba(255, 255, 255, 0.08)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '8px' }}>
                    <span style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                      Dynamic Target PLE
                    </span>
                    <span className="badge badge-info" style={{ fontSize: '10px' }}>
                      (RAM/4) * 300
                    </span>
                  </div>
                  <div style={{ fontSize: '26px', fontWeight: 800, color: '#38bdf8', letterSpacing: '-0.02em', lineHeight: 1 }}>
                    {(pleReport?.targetPle || 4800).toLocaleString()}s
                  </div>
                  <div style={{ fontSize: '11.5px', color: '#cbd5e1', marginTop: '6px', fontWeight: 500 }}>
                    ~{formatSecondsReadable(pleReport?.targetPle || 4800)} baseline
                  </div>
                  <div style={{ fontSize: '10.5px', color: '#64748b', marginTop: '2px' }}>
                    Calculated for {pleReport?.totalMemoryGb || 64} GB Server RAM
                  </div>
                </div>

                {/* 3. NUMA Topology & Balance */}
                <div className="glass-panel" style={{ padding: '14px', borderRadius: '10px', border: '1px solid rgba(255, 255, 255, 0.08)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '8px' }}>
                    <span style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                      NUMA Socket Topology
                    </span>
                    <span className={`badge ${pleReport?.isNuma ? (pleReport.summary.includes('imbalance') ? 'badge-warning' : 'badge-success') : 'badge-info'}`} style={{ fontSize: '10px' }}>
                      {pleReport?.isNuma ? `${pleReport.nodeCount} Sockets` : 'Single Socket'}
                    </span>
                  </div>
                  <div style={{ fontSize: '24px', fontWeight: 800, color: '#f1f5f9', letterSpacing: '-0.02em', lineHeight: 1.1 }}>
                    {pleReport?.isNuma ? `${pleReport.nodeCount} NUMA Nodes` : 'SMP (Non-NUMA)'}
                  </div>
                  <div style={{ fontSize: '11.5px', color: pleReport?.summary.includes('imbalance') ? '#fbbf24' : '#34d399', marginTop: '6px', fontWeight: 600 }}>
                    {pleReport?.summary.includes('imbalance') ? '⚠️ Severe Socket Imbalance' : '✅ Balanced Allocation'}
                  </div>
                  <div style={{ fontSize: '10.5px', color: '#64748b', marginTop: '2px' }}>
                    Evaluated per physical memory node
                  </div>
                </div>

                {/* 4. Eviction Threat Status */}
                <div className="glass-panel" style={{ padding: '14px', borderRadius: '10px', border: '1px solid rgba(255, 255, 255, 0.08)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '8px' }}>
                    <span style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                      Buffer Churn Threat
                    </span>
                    <span className="badge badge-info" style={{ fontSize: '10px' }}>
                      Working Set
                    </span>
                  </div>
                  <div style={{ fontSize: '24px', fontWeight: 800, color: pleReport?.status === 'CRITICAL' ? '#f87171' : pleReport?.status === 'WARNING' ? '#fbbf24' : '#34d399', letterSpacing: '-0.02em', lineHeight: 1.1 }}>
                    {pleReport?.status === 'CRITICAL' ? 'High Eviction Churn' : pleReport?.status === 'WARNING' ? 'Elevated Pressure' : 'Healthy Working Set'}
                  </div>
                  <div style={{ fontSize: '11.5px', color: '#cbd5e1', marginTop: '6px', fontWeight: 500 }}>
                    {pleReport?.culpritQueries.length || 0} Flush Culprits Identified
                  </div>
                  <div style={{ fontSize: '10.5px', color: '#64748b', marginTop: '2px' }}>
                    Correlated with cold physical reads
                  </div>
                </div>
              </div>

              {/* Synthesis Diagnosis Summary Banner */}
              {pleReport?.summary && (
                <div style={{
                  padding: '12px 16px',
                  borderRadius: '8px',
                  background: pleReport.status === 'CRITICAL' ? 'rgba(239, 68, 68, 0.12)' : pleReport.status === 'WARNING' ? 'rgba(245, 158, 11, 0.12)' : 'rgba(16, 185, 129, 0.1)',
                  border: pleReport.status === 'CRITICAL' ? '1px solid rgba(239, 68, 68, 0.3)' : pleReport.status === 'WARNING' ? '1px solid rgba(245, 158, 11, 0.3)' : '1px solid rgba(16, 185, 129, 0.25)',
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '12px'
                }}>
                  {pleReport.status === 'CRITICAL' ? (
                    <AlertTriangle size={20} color="#f87171" style={{ flexShrink: 0, marginTop: '2px' }} />
                  ) : pleReport.status === 'WARNING' ? (
                    <AlertTriangle size={20} color="#fbbf24" style={{ flexShrink: 0, marginTop: '2px' }} />
                  ) : (
                    <CheckCircle2 size={20} color="#34d399" style={{ flexShrink: 0, marginTop: '2px' }} />
                  )}
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: '13px', fontWeight: 700, color: pleReport.status === 'CRITICAL' ? '#f87171' : pleReport.status === 'WARNING' ? '#fbbf24' : '#34d399', marginBottom: '2px' }}>
                      Buffer Pool Synthesis Verdict
                    </div>
                    <div style={{ fontSize: '12px', color: '#e2e8f0', lineHeight: 1.5 }}>
                      {pleReport.summary}
                    </div>
                  </div>
                </div>
              )}

              {/* ========================================================
                  DEEP MEMORY PRESSURE GAUGES & PLE BURN VELOCITY
                  ======================================================== */}
              <div className="glass-panel" style={{ padding: '16px', borderRadius: '10px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', flexWrap: 'wrap', gap: '8px' }}>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <Gauge size={16} color="#ec4899" />
                      <h4 style={{ margin: 0, fontSize: '14px', fontWeight: 700, color: '#f1f5f9' }}>
                        Deep Memory Pressure Gauges & PLE Burn Velocity
                      </h4>
                      <span className="badge badge-info" style={{ fontSize: '10px' }}>
                        Buffer Engine Telemetry
                      </span>
                    </div>
                    <p style={{ margin: '3px 0 0', fontSize: '11px', color: '#94a3b8' }}>
                      Instantaneous signals of buffer cache distress: Lazy writer emergency flushing, worker free list stalls, and PLE drop speed.
                    </p>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <span className="radar-badge-darling" style={{ fontSize: '10.5px' }}>
                      Max Server RAM: {pleReport?.maxServerMemoryMb && pleReport.maxServerMemoryMb >= 2147483647 ? '⚠️ Uncapped (2 TB default)' : `${pleReport?.maxServerMemoryMb?.toLocaleString() || 'N/A'} MB`}
                    </span>
                  </div>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '12px' }}>
                  {/* Gauge 1: PLE Burn Velocity */}
                  <div className={`radar-pressure-gauge ${(pleReport?.pleBurnRateSecondsPerMin || 0) < -60 ? 'gauge-critical' : (pleReport?.pleBurnRateSecondsPerMin || 0) < -15 ? 'gauge-warning' : 'gauge-normal'}`}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                      <span className="radar-gauge-title">PLE Burn Velocity</span>
                      <Flame size={14} color={(pleReport?.pleBurnRateSecondsPerMin || 0) < -15 ? '#f87171' : '#38bdf8'} />
                    </div>
                    <div style={{ fontSize: '22px', fontWeight: 800, color: (pleReport?.pleBurnRateSecondsPerMin || 0) < -60 ? '#f87171' : (pleReport?.pleBurnRateSecondsPerMin || 0) < -15 ? '#fbbf24' : '#34d399', letterSpacing: '-0.02em' }}>
                      {(pleReport?.pleBurnRateSecondsPerMin || 0) > 0 ? `+${pleReport?.pleBurnRateSecondsPerMin}` : (pleReport?.pleBurnRateSecondsPerMin || 0)}s <span style={{ fontSize: '11px', fontWeight: 500, opacity: 0.8 }}>/ min</span>
                    </div>
                    <div style={{ marginTop: '5px' }}>
                      <span className={`badge ${pleReport?.pleBurnVerdict === 'ACTIVE CACHE COLLAPSE' ? 'badge-critical' : pleReport?.pleBurnVerdict === 'EVICTION SURGE' ? 'badge-warning' : 'badge-success'}`} style={{ fontSize: '9.5px' }}>
                        {pleReport?.pleBurnVerdict || 'STEADY STATE'}
                      </span>
                    </div>
                    <div className="radar-gauge-desc">
                      Cache lifetime change velocity per minute.
                    </div>
                  </div>

                  {/* Gauge 2: Lazy Writes / sec */}
                  <div className={`radar-pressure-gauge ${(pleReport?.lazyWritesPerSec || 0) > 20 ? 'gauge-critical' : (pleReport?.lazyWritesPerSec || 0) > 0 ? 'gauge-warning' : 'gauge-normal'}`}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                      <span className="radar-gauge-title">Lazy Writes / sec</span>
                      <Activity size={14} color={(pleReport?.lazyWritesPerSec || 0) > 20 ? '#f87171' : '#34d399'} />
                    </div>
                    <div style={{ fontSize: '22px', fontWeight: 800, color: (pleReport?.lazyWritesPerSec || 0) > 20 ? '#f87171' : (pleReport?.lazyWritesPerSec || 0) > 0 ? '#fbbf24' : '#34d399', letterSpacing: '-0.02em' }}>
                      {(pleReport?.lazyWritesPerSec || 0).toFixed(1)} <span style={{ fontSize: '11px', fontWeight: 500, opacity: 0.8 }}>/ sec</span>
                    </div>
                    <div style={{ marginTop: '5px' }}>
                      <span className={`badge ${(pleReport?.lazyWritesPerSec || 0) > 20 ? 'badge-critical' : (pleReport?.lazyWritesPerSec || 0) > 0 ? 'badge-warning' : 'badge-success'}`} style={{ fontSize: '9.5px' }}>
                        {(pleReport?.lazyWritesPerSec || 0) > 20 ? 'EMERGENCY FLUSH' : (pleReport?.lazyWritesPerSec || 0) > 0 ? 'ACTIVE FLUSHING' : 'IDLE (CLEAN)'}
                      </span>
                    </div>
                    <div className="radar-gauge-desc">
                      Lazy Writer flushing dirty pages when free memory drops below threshold (&gt;20 indicates severe stress).
                    </div>
                  </div>

                  {/* Gauge 3: Free List Stalls / sec */}
                  <div className={`radar-pressure-gauge ${(pleReport?.freeListStallsPerSec || 0) > 2 ? 'gauge-critical' : (pleReport?.freeListStallsPerSec || 0) > 0 ? 'gauge-warning' : 'gauge-normal'}`}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                      <span className="radar-gauge-title">Free List Stalls / sec</span>
                      <Clock size={14} color={(pleReport?.freeListStallsPerSec || 0) > 2 ? '#f87171' : '#34d399'} />
                    </div>
                    <div style={{ fontSize: '22px', fontWeight: 800, color: (pleReport?.freeListStallsPerSec || 0) > 2 ? '#f87171' : (pleReport?.freeListStallsPerSec || 0) > 0 ? '#fbbf24' : '#34d399', letterSpacing: '-0.02em' }}>
                      {(pleReport?.freeListStallsPerSec || 0).toFixed(1)} <span style={{ fontSize: '11px', fontWeight: 500, opacity: 0.8 }}>/ sec</span>
                    </div>
                    <div style={{ marginTop: '5px' }}>
                      <span className={`badge ${(pleReport?.freeListStallsPerSec || 0) > 2 ? 'badge-critical' : (pleReport?.freeListStallsPerSec || 0) > 0 ? 'badge-warning' : 'badge-success'}`} style={{ fontSize: '9.5px' }}>
                        {(pleReport?.freeListStallsPerSec || 0) > 2 ? 'WORKER STARVATION' : (pleReport?.freeListStallsPerSec || 0) > 0 ? 'ELEVATED WAITS' : 'OPTIMAL (0)'}
                      </span>
                    </div>
                    <div className="radar-gauge-desc">
                      Worker threads suspended waiting for a clean page. Any value &gt; 2 indicates urgent RAM exhaustion.
                    </div>
                  </div>

                  {/* Gauge 4: Cold Disk Read Bandwidth */}
                  <div className="radar-pressure-gauge gauge-normal">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                      <span className="radar-gauge-title">Cold Disk Read I/O</span>
                      <HardDrive size={14} color="#38bdf8" />
                    </div>
                    <div style={{ fontSize: '22px', fontWeight: 800, color: '#38bdf8', letterSpacing: '-0.02em' }}>
                      {(pleReport?.pageReadsMbPerSec || 0).toFixed(1)} <span style={{ fontSize: '11px', fontWeight: 500, opacity: 0.8 }}>MB/sec</span>
                    </div>
                    <div style={{ marginTop: '5px', fontSize: '11px', fontWeight: 600 }}>
                      {(pleReport?.pageReadsPerSec || 0).toLocaleString()} pages/sec
                    </div>
                    <div className="radar-gauge-desc">
                      Physical I/O throughput streaming unbuffered table data directly from storage.
                    </div>
                  </div>

                  {/* Gauge 5: Buffer Cache Hit Ratio Reality Check */}
                  <div className="radar-pressure-gauge gauge-normal">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                      <span className="radar-gauge-title">Buffer Cache Hit Ratio</span>
                      <BarChart2 size={14} color="#a855f7" />
                    </div>
                    <div style={{ fontSize: '22px', fontWeight: 800, color: '#c084fc', letterSpacing: '-0.02em' }}>
                      {(pleReport?.bufferCacheHitRatio || 99.0).toFixed(1)}%
                    </div>
                    <div style={{ marginTop: '5px' }}>
                      <span className="badge badge-info" style={{ fontSize: '9px', background: 'rgba(168, 85, 247, 0.15)', color: '#d8b4fe', border: '1px solid rgba(168, 85, 247, 0.3)' }}>
                        Cumulative Average
                      </span>
                    </div>
                    <div className="radar-gauge-desc">
                      ⚠️ <strong>BCHR Myth:</strong> Often stays 99% during PLE crashes because newly read pages are hit once before eviction.
                    </div>
                  </div>

                  {/* Gauge 6: Memory Grants & Workspace Steal */}
                  <div className={`radar-pressure-gauge ${(pleReport?.memoryGrantsPendingCount || 0) > 0 ? 'gauge-critical' : 'gauge-normal'}`}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                      <span className="radar-gauge-title">Workspace Stealing</span>
                      <ShieldAlert size={14} color={(pleReport?.memoryGrantsPendingCount || 0) > 0 ? '#f87171' : '#34d399'} />
                    </div>
                    <div style={{ fontSize: '22px', fontWeight: 800, color: (pleReport?.memoryGrantsPendingCount || 0) > 0 ? '#f87171' : undefined, letterSpacing: '-0.02em' }}>
                      {pleReport?.memoryGrantsPendingCount || 0} <span style={{ fontSize: '11px', fontWeight: 500, opacity: 0.8 }}>Queued Grants</span>
                    </div>
                    <div style={{ marginTop: '5px', fontSize: '11px' }}>
                      RAM: {((pleReport?.totalServerMemoryMb || 0) / 1024).toFixed(1)} GB / {((pleReport?.targetServerMemoryMb || 0) / 1024).toFixed(1)} GB
                    </div>
                    <div className="radar-gauge-desc">
                      Sort/Hash workspace grants cannibalizing data buffer pool (RESOURCE_SEMAPHORE).
                    </div>
                  </div>
                </div>
              </div>

              {/* ========================================================
                  FEATURE C: NUMA-AWARE PLE HEATMAP
                  ======================================================== */}
              <div className="glass-panel" style={{ padding: '16px', borderRadius: '10px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', flexWrap: 'wrap', gap: '8px' }}>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <Network size={16} color="#38bdf8" />
                      <h4 style={{ margin: 0, fontSize: '14px', fontWeight: 700, color: '#f1f5f9' }}>
                        Feature C: NUMA-Aware Page Life Expectancy Heatmap
                      </h4>
                      <span className="badge badge-info" style={{ fontSize: '10px' }}>
                        Per-Socket Memory Nodes
                      </span>
                    </div>
                    <p style={{ margin: '3px 0 0', fontSize: '11px', color: '#94a3b8' }}>
                      Instance-wide PLE can conceal dangerous localized memory exhaustion. This heatmap tracks Page Life Expectancy per NUMA socket.
                    </p>
                  </div>
                  <div style={{ fontSize: '11px', color: '#64748b' }}>
                    Evaluated: {pleReport?.lastEvaluatedAt || 'Just now'}
                  </div>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '14px' }}>
                  {(pleReport?.numaNodes || []).map((node) => {
                    const ratio = node.targetPle > 0 ? (node.pleSeconds / node.targetPle) : 1;
                    const pct = Math.min(100, Math.round(ratio * 100));
                    const isCrit = node.status === 'CRITICAL' || node.pleSeconds < 300;
                    const isDeg = node.status === 'DEGRADED';

                    return (
                      <div
                        key={node.nodeId}
                        style={{
                          padding: '16px',
                          borderRadius: '8px',
                          background: isCrit
                            ? 'linear-gradient(135deg, rgba(239, 68, 68, 0.15), rgba(15, 23, 42, 0.8))'
                            : isDeg
                            ? 'linear-gradient(135deg, rgba(245, 158, 11, 0.12), rgba(15, 23, 42, 0.8))'
                            : 'linear-gradient(135deg, rgba(16, 185, 129, 0.1), rgba(15, 23, 42, 0.8))',
                          border: isCrit
                            ? '1px solid rgba(239, 68, 68, 0.45)'
                            : isDeg
                            ? '1px solid rgba(245, 158, 11, 0.35)'
                            : '1px solid rgba(16, 185, 129, 0.3)',
                          position: 'relative',
                          overflow: 'hidden'
                        }}
                      >
                        {/* Top Node Header */}
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                            <HardDrive size={15} color={isCrit ? '#f87171' : isDeg ? '#fbbf24' : '#34d399'} />
                            <strong style={{ fontSize: '13px', color: '#f1f5f9' }}>{node.nodeName}</strong>
                          </div>
                          <span className={`badge ${isCrit ? 'badge-critical' : isDeg ? 'badge-warning' : 'badge-success'}`} style={{ fontSize: '10px' }}>
                            {node.status}
                          </span>
                        </div>

                        {/* Metric Value */}
                        <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px', marginBottom: '8px' }}>
                          <span style={{ fontSize: '28px', fontWeight: 800, color: isCrit ? '#f87171' : isDeg ? '#fbbf24' : '#34d399', letterSpacing: '-0.02em' }}>
                            {node.pleSeconds.toLocaleString()}s
                          </span>
                          <span style={{ fontSize: '12px', color: '#94a3b8', fontWeight: 600 }}>
                            (~{formatSecondsReadable(node.pleSeconds)})
                          </span>
                        </div>

                        {/* Gauge / Progress Bar */}
                        <div style={{ marginBottom: '12px' }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '10.5px', color: '#94a3b8', marginBottom: '4px' }}>
                            <span>Retention vs Socket Target</span>
                            <span style={{ fontWeight: 600, color: isCrit ? '#f87171' : isDeg ? '#fbbf24' : '#34d399' }}>
                              {pct}% of Target ({node.targetPle.toLocaleString()}s)
                            </span>
                          </div>
                          <div style={{ height: '7px', background: 'rgba(255,255,255,0.08)', borderRadius: '4px', overflow: 'hidden' }}>
                            <div
                              style={{
                                width: `${pct}%`,
                                height: '100%',
                                background: isCrit
                                  ? 'linear-gradient(90deg, #ef4444, #f87171)'
                                  : isDeg
                                  ? 'linear-gradient(90deg, #f59e0b, #fbbf24)'
                                  : 'linear-gradient(90deg, #10b981, #34d399)',
                                borderRadius: '4px',
                                transition: 'width 0.4s ease'
                              }}
                            />
                          </div>
                        </div>

                        {/* Node Specs & Foreign Page Details */}
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', paddingTop: '10px', borderTop: '1px solid rgba(255,255,255,0.06)', fontSize: '11px' }}>
                          <div>
                            <span style={{ color: '#64748b' }}>Allocated RAM:</span>
                            <div style={{ fontWeight: 700, color: '#e2e8f0', marginTop: '1px' }}>
                              {(node.memoryAllocatedMb / 1024).toFixed(1)} GB
                            </div>
                          </div>
                          <div>
                            <span style={{ color: '#64748b' }}>Foreign Page Ratio:</span>
                            <div style={{ fontWeight: 700, color: node.foreignPageRatio > 2.0 ? '#f59e0b' : '#38bdf8', marginTop: '1px' }}>
                              {node.foreignPageRatio.toFixed(2)}%
                            </div>
                          </div>
                        </div>

                        {isCrit && (
                          <div style={{ marginTop: '10px', padding: '6px 8px', borderRadius: '4px', background: 'rgba(239, 68, 68, 0.15)', border: '1px solid rgba(239, 68, 68, 0.3)', color: '#fca5a5', fontSize: '10.5px', lineHeight: 1.4 }}>
                            ⚠️ Severe Buffer Cache Starvation: Queries assigned to this socket are flushing clean pages prematurely.
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* ========================================================
                  FEATURE A: "PLE CRASH CORRELATOR" (CULPRIT ATTRIBUTION)
                  ======================================================== */}
              <div className="glass-panel" style={{ padding: '16px', borderRadius: '10px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', flexWrap: 'wrap', gap: '10px' }}>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <Zap size={16} color="#f59e0b" />
                      <h4 style={{ margin: 0, fontSize: '14px', fontWeight: 700, color: '#f1f5f9' }}>
                        Feature A: "PLE Crash Correlator" (Buffer Pool Eviction Culprits)
                      </h4>
                      <span className="badge badge-warning" style={{ fontSize: '10px' }}>
                        Query Store & DMV Attribution
                      </span>
                    </div>
                    <p style={{ margin: '3px 0 0', fontSize: '11px', color: '#94a3b8' }}>
                      Correlating PLE drops with top queries forcing cold physical reads and evicting data pages from the buffer cache.
                    </p>
                  </div>

                  {/* Filter & Search Controls */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', background: 'rgba(15, 23, 42, 0.8)', padding: '2px 8px', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.08)' }}>
                      <Search size={12} color="#64748b" />
                      <input
                        type="text"
                        placeholder="Search text, ID, hash..."
                        value={culpritFilter}
                        onChange={(e) => setCulpritFilter(e.target.value)}
                        style={{ background: 'transparent', border: 'none', color: '#f1f5f9', fontSize: '11px', outline: 'none', width: '150px' }}
                      />
                      {culpritFilter && (
                        <button type="button" onClick={() => setCulpritFilter('')} style={{ background: 'none', border: 'none', color: '#64748b', cursor: 'pointer', padding: 0 }}>
                          <X size={11} />
                        </button>
                      )}
                    </div>

                    <div style={{ display: 'flex', gap: '4px', background: 'rgba(15, 23, 42, 0.6)', padding: '2px', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.08)' }}>
                      <button
                        type="button"
                        className={`btn btn-sm ${culpritSeverity === 'all' ? 'btn-primary' : 'btn-secondary'}`}
                        onClick={() => setCulpritSeverity('all')}
                        style={{ fontSize: '10.5px', padding: '2px 8px' }}
                      >
                        All ({pleReport?.culpritQueries.length || 0})
                      </button>
                      <button
                        type="button"
                        className={`btn btn-sm ${culpritSeverity === 'critical' ? 'btn-primary' : 'btn-secondary'}`}
                        onClick={() => setCulpritSeverity('critical')}
                        style={{ fontSize: '10.5px', padding: '2px 8px', background: culpritSeverity === 'critical' ? '#ef4444' : undefined, borderColor: culpritSeverity === 'critical' ? '#ef4444' : undefined }}
                      >
                        Critical
                      </button>
                      <button
                        type="button"
                        className={`btn btn-sm ${culpritSeverity === 'high' ? 'btn-primary' : 'btn-secondary'}`}
                        onClick={() => setCulpritSeverity('high')}
                        style={{ fontSize: '10.5px', padding: '2px 8px', background: culpritSeverity === 'high' ? '#f59e0b' : undefined, borderColor: culpritSeverity === 'high' ? '#f59e0b' : undefined }}
                      >
                        High
                      </button>
                    </div>
                  </div>
                </div>

                {filteredCulprits.length === 0 ? (
                  <div style={{ padding: '36px 16px', textAlign: 'center', color: '#94a3b8' }}>
                    <CheckCircle2 size={24} color="#34d399" style={{ margin: '0 auto 8px' }} />
                    <div style={{ fontSize: '13px', color: '#e2e8f0', fontWeight: 600 }}>No Buffer Pool Eviction Culprits Found</div>
                    <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>
                      Query cache hit ratio is optimal with minimal cold physical page reads.
                    </div>
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                    {filteredCulprits.map((q, idx) => {
                      const isCrit = q.impactSeverity === 'CRITICAL';
                      const isHigh = q.impactSeverity === 'HIGH';

                      return (
                        <div
                          key={idx}
                          style={{
                            padding: '14px',
                            borderRadius: '8px',
                            background: 'rgba(15, 23, 42, 0.7)',
                            border: isCrit ? '1px solid rgba(239, 68, 68, 0.4)' : isHigh ? '1px solid rgba(245, 158, 11, 0.3)' : '1px solid rgba(255, 255, 255, 0.07)'
                          }}
                        >
                          {/* Top Identity Row */}
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', flexWrap: 'wrap', gap: '6px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                              <span style={{ fontSize: '12px', fontWeight: 700, color: '#f1f5f9' }}>
                                #{idx + 1} {q.queryId > 0 ? `Query ID #${q.queryId}` : 'DMV Query'}
                              </span>
                              {q.planId > 0 && (
                                <span className="badge badge-info" style={{ fontSize: '10px' }}>
                                  Plan #{q.planId}
                                </span>
                              )}
                              {q.queryHash && (
                                <code style={{ fontSize: '10px', color: '#94a3b8', background: 'rgba(255,255,255,0.06)', padding: '1px 5px', borderRadius: '3px' }}>
                                  Hash: {q.queryHash.length > 18 ? q.queryHash.slice(0, 18) + '...' : q.queryHash}
                                </code>
                              )}
                              <span className={`badge ${isCrit ? 'badge-critical' : isHigh ? 'badge-warning' : 'badge-info'}`} style={{ fontSize: '10px' }}>
                                {q.impactSeverity} PLE THREAT
                              </span>
                            </div>

                            <div style={{ fontSize: '11px', color: '#64748b' }}>
                              Last Run: {q.lastExecutionTime || 'Recent'}
                            </div>
                          </div>

                          {/* Buffer Pool Flush Risk Statement */}
                          <div style={{
                            padding: '6px 10px',
                            borderRadius: '4px',
                            background: isCrit ? 'rgba(239, 68, 68, 0.12)' : isHigh ? 'rgba(245, 158, 11, 0.12)' : 'rgba(56, 189, 248, 0.1)',
                            border: isCrit ? '1px solid rgba(239, 68, 68, 0.25)' : isHigh ? '1px solid rgba(245, 158, 11, 0.25)' : '1px solid rgba(56, 189, 248, 0.2)',
                            color: isCrit ? '#fca5a5' : isHigh ? '#fde68a' : '#bae6fd',
                            fontSize: '11px',
                            fontWeight: 600,
                            marginBottom: '10px',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '6px'
                          }}>
                            <AlertTriangle size={13} style={{ flexShrink: 0 }} />
                            <span>{q.bufferPoolFlushRisk}</span>
                          </div>

                          {/* Key Telemetry Grid */}
                          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: '8px', marginBottom: '10px', padding: '8px', borderRadius: '6px', background: 'rgba(0,0,0,0.25)' }}>
                            <div>
                              <span style={{ fontSize: '10px', color: '#64748b', textTransform: 'uppercase' }}>Avg Physical Reads</span>
                              <div style={{ fontSize: '13px', fontWeight: 800, color: '#f87171', marginTop: '1px' }}>
                                {q.avgPhysicalReadsMb.toFixed(1)} MB / run
                              </div>
                            </div>
                            <div>
                              <span style={{ fontSize: '10px', color: '#64748b', textTransform: 'uppercase' }}>Total Cold Reads</span>
                              <div style={{ fontSize: '13px', fontWeight: 800, color: '#fbbf24', marginTop: '1px' }}>
                                {q.totalPhysicalReadsMb > 1024 ? `${(q.totalPhysicalReadsMb / 1024).toFixed(1)} GB` : `${q.totalPhysicalReadsMb.toFixed(0)} MB`}
                              </div>
                            </div>
                            <div>
                              <span style={{ fontSize: '10px', color: '#64748b', textTransform: 'uppercase' }}>Executions</span>
                              <div style={{ fontSize: '13px', fontWeight: 800, color: '#f1f5f9', marginTop: '1px' }}>
                                {q.executionCount.toLocaleString()} runs
                              </div>
                            </div>
                            <div>
                              <span style={{ fontSize: '10px', color: '#64748b', textTransform: 'uppercase' }}>Avg Logical Reads</span>
                              <div style={{ fontSize: '13px', fontWeight: 800, color: '#38bdf8', marginTop: '1px' }}>
                                {q.avgLogicalReadsMb.toFixed(1)} MB
                              </div>
                            </div>
                            <div>
                              <span style={{ fontSize: '10px', color: '#64748b', textTransform: 'uppercase' }}>Avg Duration / CPU</span>
                              <div style={{ fontSize: '13px', fontWeight: 700, color: '#cbd5e1', marginTop: '1px' }}>
                                {q.avgDurationMs.toFixed(0)}ms ({q.avgCpuMs.toFixed(0)}ms)
                              </div>
                            </div>
                          </div>

                          {/* T-SQL Query Text & Copy Button */}
                          <div style={{ position: 'relative' }}>
                            <div style={{
                              maxHeight: '75px',
                              overflowY: 'auto',
                              fontSize: '11px',
                              fontFamily: 'Consolas, monospace',
                              padding: '8px 45px 8px 10px',
                              borderRadius: '4px',
                              background: '#090d16',
                              border: '1px solid rgba(255,255,255,0.06)',
                              color: '#cbd5e1',
                              lineHeight: 1.4,
                              wordBreak: 'break-all',
                              whiteSpace: 'pre-wrap'
                            }}>
                              {q.queryText}
                            </div>
                            <button
                              type="button"
                              onClick={() => handleCopyQuery(q.queryText, `culprit-${idx}`)}
                              className="btn-copy-sm"
                              style={{ position: 'absolute', right: '6px', top: '6px', padding: '3px 7px', fontSize: '10px' }}
                            >
                              {copiedQueryId === `culprit-${idx}` ? (
                                <>
                                  <Check size={11} color="#34d399" />
                                  <span style={{ color: '#34d399' }}>Copied</span>
                                </>
                              ) : (
                                <>
                                  <Copy size={11} />
                                  <span>Copy</span>
                                </>
                              )}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* ========================================================
                  TABLE EVICTION IMPACT TRACKER
                  ======================================================== */}
              <div className="glass-panel" style={{ padding: '16px', borderRadius: '10px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', flexWrap: 'wrap', gap: '8px' }}>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <FolderTree size={16} color="#38bdf8" />
                      <h4 style={{ margin: 0, fontSize: '14px', fontWeight: 700, color: '#f1f5f9' }}>
                        Table Eviction Impact Tracker
                      </h4>
                      <span className="badge badge-info" style={{ fontSize: '10px' }}>
                        Active Buffer Evictions
                      </span>
                    </div>
                    <p style={{ margin: '3px 0 0', fontSize: '11px', color: '#94a3b8' }}>
                      Live tracking of which cached tables and indexes in the buffer pool are under displacement pressure and which queries are pushing them out.
                    </p>
                  </div>
                  <div style={{ fontSize: '11px', color: '#64748b' }}>
                    {pleReport?.tableEvictionImpacts?.length || 0} Objects Evaluated
                  </div>
                </div>

                {(!pleReport?.tableEvictionImpacts || pleReport.tableEvictionImpacts.length === 0) ? (
                  <div style={{ padding: '24px 16px', textAlign: 'center', color: '#94a3b8' }}>
                    <CheckCircle2 size={22} color="#34d399" style={{ margin: '0 auto 6px' }} />
                    <div style={{ fontSize: '12px', color: '#e2e8f0', fontWeight: 600 }}>No Cached Tables Suffering Eviction</div>
                    <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>
                      Buffer pool retention is stable and working sets remain resident in RAM.
                    </div>
                  </div>
                ) : (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: '12px' }}>
                    {pleReport.tableEvictionImpacts.map((t, idx) => {
                      const isCrit = t.evictionRisk === 'CRITICAL';
                      const isHigh = t.evictionRisk === 'HIGH';

                      return (
                        <div
                          key={idx}
                          style={{
                            padding: '14px',
                            borderRadius: '8px',
                            background: isCrit
                              ? 'linear-gradient(135deg, rgba(239, 68, 68, 0.12), rgba(15, 23, 42, 0.75))'
                              : isHigh
                              ? 'linear-gradient(135deg, rgba(245, 158, 11, 0.1), rgba(15, 23, 42, 0.75))'
                              : 'rgba(15, 23, 42, 0.65)',
                            border: isCrit
                              ? '1px solid rgba(239, 68, 68, 0.4)'
                              : isHigh
                              ? '1px solid rgba(245, 158, 11, 0.3)'
                              : '1px solid rgba(255, 255, 255, 0.08)'
                          }}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '8px', gap: '8px' }}>
                            <div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                <Database size={13} color={isCrit ? '#f87171' : isHigh ? '#fbbf24' : '#38bdf8'} />
                                <strong style={{ fontSize: '13px', color: '#f1f5f9' }}>
                                  {t.schemaName}.{t.tableName}
                                </strong>
                              </div>
                              <div style={{ fontSize: '10.5px', color: '#94a3b8', marginTop: '2px' }}>
                                DB: <code>{t.databaseName}</code> | Index: <code>{t.indexName}</code>
                              </div>
                            </div>
                            <span className={`badge ${isCrit ? 'badge-critical' : isHigh ? 'badge-warning' : 'badge-success'}`} style={{ fontSize: '10px' }}>
                              {t.evictionRisk} RISK
                            </span>
                          </div>

                          {/* Cached Volume & % Bar */}
                          <div style={{ marginBottom: '10px' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11px', marginBottom: '4px' }}>
                              <span style={{ color: '#cbd5e1', fontWeight: 600 }}>
                                {(t.currentCachedMb || 0).toLocaleString()} MB Resident
                              </span>
                              <span style={{ color: '#94a3b8', fontSize: '10.5px' }}>
                                {t.bufferPoolPercent}% of Buffer Pool
                              </span>
                            </div>
                            <div style={{ height: '5px', background: 'rgba(255,255,255,0.08)', borderRadius: '3px', overflow: 'hidden' }}>
                              <div
                                style={{
                                  width: `${Math.min(100, t.bufferPoolPercent * 2)}%`,
                                  height: '100%',
                                  background: isCrit ? '#ef4444' : isHigh ? '#f59e0b' : '#38bdf8',
                                  borderRadius: '3px'
                                }}
                              />
                            </div>
                          </div>

                          {/* Displacement Reason */}
                          <div style={{ fontSize: '11px', color: isCrit ? '#fca5a5' : isHigh ? '#fde68a' : '#cbd5e1', lineHeight: 1.4, marginBottom: '8px' }}>
                            {t.displacementReason || `Working set evicted by memory pressure.`}
                          </div>

                          {/* Culprit Query Attribution */}
                          {t.pushedOutByQuery && t.pushedOutByQuery !== 'N/A' && (
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '10.5px', color: '#94a3b8', background: 'rgba(0,0,0,0.3)', padding: '4px 8px', borderRadius: '4px' }}>
                              <Zap size={11} color="#f59e0b" />
                              <span>Displacement Trigger:</span>
                              <code style={{ color: '#fbbf24', fontWeight: 600 }}>
                                {t.pushedOutByQuery.length > 24 ? t.pushedOutByQuery.slice(0, 24) + '...' : t.pushedOutByQuery}
                              </code>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* ========================================================
                  AI PLE DOCTOR & REMEDIATION ADVISOR
                  ======================================================== */}
              <div className="glass-panel" style={{ padding: '16px', borderRadius: '10px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', flexWrap: 'wrap', gap: '8px' }}>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <Sparkles size={16} color="#a855f7" />
                      <h4 style={{ margin: 0, fontSize: '14px', fontWeight: 700, color: '#f1f5f9' }}>
                        AI PLE Doctor & Remediation Advisor
                      </h4>
                      <span className="badge badge-info" style={{ fontSize: '10px', background: 'rgba(168, 85, 247, 0.2)', color: '#d8b4fe', border: '1px solid rgba(168, 85, 247, 0.4)' }}>
                        Automated Root-Cause Diagnostic
                      </span>
                    </div>
                    <p style={{ margin: '3px 0 0', fontSize: '11px', color: '#94a3b8' }}>
                      Automated root-cause analysis detecting configuration bottlenecks, workspace starvation, and delivering 1-click executable {isPg ? 'remediation scripts' : 'T-SQL fixes'}.
                    </p>
                  </div>
                  <div style={{ fontSize: '11px', color: '#64748b' }}>
                    {pleReport?.doctorInsights?.length || 0} Prescriptions Generated
                  </div>
                </div>

                {(!pleReport?.doctorInsights || pleReport.doctorInsights.length === 0) ? (
                  <div style={{ padding: '28px 16px', textAlign: 'center', color: '#94a3b8' }}>
                    <CheckCircle2 size={24} color="#34d399" style={{ margin: '0 auto 8px' }} />
                    <div style={{ fontSize: '13px', color: '#e2e8f0', fontWeight: 600 }}>Memory Health Optimal</div>
                    <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>
                      No memory configuration faults or worker starvation patterns detected.
                    </div>
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                    {pleReport.doctorInsights.map((insight, idx) => {
                      const isCrit = insight.severity === 'CRITICAL';
                      const isWarn = insight.severity === 'WARNING';

                      return (
                        <div
                          key={idx}
                          style={{
                            padding: '16px',
                            borderRadius: '8px',
                            background: isCrit
                              ? 'linear-gradient(135deg, rgba(239, 68, 68, 0.14), rgba(15, 23, 42, 0.8))'
                              : isWarn
                              ? 'linear-gradient(135deg, rgba(245, 158, 11, 0.12), rgba(15, 23, 42, 0.8))'
                              : 'rgba(15, 23, 42, 0.7)',
                            border: isCrit
                              ? '1px solid rgba(239, 68, 68, 0.45)'
                              : isWarn
                              ? '1px solid rgba(245, 158, 11, 0.35)'
                              : '1px solid rgba(16, 185, 129, 0.35)'
                          }}
                        >
                          {/* Header Line */}
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', flexWrap: 'wrap', gap: '6px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                              <span className={`badge ${isCrit ? 'badge-critical' : isWarn ? 'badge-warning' : 'badge-success'}`} style={{ fontSize: '10px' }}>
                                {insight.severity}
                              </span>
                              <span className="badge badge-info" style={{ fontSize: '10px' }}>
                                {insight.category.replace('_', ' ')}
                              </span>
                              <strong style={{ fontSize: '13.5px', color: '#f1f5f9' }}>
                                {insight.title}
                              </strong>
                            </div>
                          </div>

                          {/* Diagnosis */}
                          <div style={{ fontSize: '12px', color: '#cbd5e1', lineHeight: 1.5, marginBottom: '8px' }}>
                            {insight.diagnosis}
                          </div>

                          {/* Actionable Remedy */}
                          <div style={{ padding: '8px 10px', borderRadius: '6px', background: 'rgba(0,0,0,0.3)', border: '1px solid rgba(255,255,255,0.06)', marginBottom: '10px' }}>
                            <span style={{ fontSize: '10px', color: '#34d399', fontWeight: 700, textTransform: 'uppercase' }}>
                              Actionable Remedy:
                            </span>
                            <div style={{ fontSize: '11px', color: '#a7f3d0', marginTop: '2px', lineHeight: 1.35 }}>
                              {insight.actionableRemedy}
                            </div>
                          </div>

                          {/* Copyable T-SQL Script */}
                          {insight.suggestedTsql && (
                            <div style={{ position: 'relative', marginTop: '8px' }}>
                              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '4px' }}>
                                <span style={{ fontSize: '10.5px', color: '#94a3b8', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '4px' }}>
                                  <Terminal size={12} color="#38bdf8" />
                                  <span>{isPg ? 'Prescribed PostgreSQL Remediation:' : 'Prescribed T-SQL Remediation:'}</span>
                                </span>
                              </div>
                              <div style={{
                                maxHeight: '120px',
                                overflowY: 'auto',
                                fontSize: '11px',
                                fontFamily: 'Consolas, monospace',
                                padding: '8px 80px 8px 10px',
                                borderRadius: '4px',
                                background: '#090d16',
                                border: '1px solid rgba(255,255,255,0.08)',
                                color: '#7dd3fc',
                                lineHeight: 1.45,
                                whiteSpace: 'pre-wrap'
                              }}>
                                {insight.suggestedTsql}
                              </div>
                              <button
                                type="button"
                                onClick={() => handleCopyQuery(insight.suggestedTsql, `ple-doc-${idx}`)}
                                className="btn-copy-sm"
                                style={{ position: 'absolute', right: '6px', top: '24px', padding: '3px 8px', fontSize: '10px' }}
                              >
                                {copiedQueryId === `ple-doc-${idx}` ? (
                                  <>
                                    <Check size={11} color="#34d399" />
                                    <span style={{ color: '#34d399' }}>Copied</span>
                                  </>
                                ) : (
                                  <>
                                    <Copy size={11} />
                                    <span>Copy Script</span>
                                  </>
                                )}
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* VIEW 2: CACHE RESIDENT TABLES & INDEXES */}
          {bufferTabMode === 'tables' && (
            <div className="radar-subview-container" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
              {bufferPoolError && (
                <div style={{ padding: '12px 16px', background: 'rgba(239, 68, 68, 0.12)', border: '1px solid rgba(239, 68, 68, 0.3)', borderRadius: '6px', color: '#fca5a5', fontSize: '12px', marginBottom: '12px', display: 'flex', alignItems: 'flex-start', gap: '10px' }}>
                  <AlertTriangle size={18} style={{ color: '#ef4444', flexShrink: 0, marginTop: '2px' }} />
                  <div>
                    <strong style={{ color: '#f87171' }}>Buffer Pool Query Error:</strong> {bufferPoolError}
                    <div style={{ marginTop: '4px', color: '#cbd5e1', fontSize: '11px' }}>
                      {isPg
                        ? 'Note: Inspecting pg_buffercache requires the pg_buffercache extension installed in PostgreSQL.'
                        : <>Note: Inspecting <code>sys.dm_os_buffer_descriptors</code> requires <code>VIEW SERVER STATE</code> (SQL Server 2019 and earlier) or <code>VIEW SERVER PERFORMANCE STATE</code> (SQL Server 2022) permission for this login.</>}
                    </div>
                  </div>
                </div>
              )}

              <div className="glass-panel radar-table-scroll-panel">
                <table className="radar-sticky-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                  <thead>
                    <tr style={{ background: 'rgba(15, 23, 42, 0.95)', borderBottom: '1px solid rgba(255, 255, 255, 0.08)' }}>
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>Database & Object</th>
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>Index & Type</th>
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>Cached RAM (MB)</th>
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>% of Buffer Cache</th>
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>Clean vs Dirty Ratio</th>
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>Row Count</th>
                    </tr>
                  </thead>
                  <tbody>
                    {bufferPool.length === 0 ? (
                      <tr>
                        <td colSpan={6} style={{ padding: '48px 16px', textAlign: 'center', color: '#94a3b8' }}>
                          {isLoading ? (
                            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '8px' }}>
                              <RefreshCw size={22} className="spin" style={{ color: '#38bdf8' }} />
                              <span style={{ fontSize: '13px', color: '#e2e8f0', fontWeight: 600 }}>
                                {isPg ? 'Scanning pg_buffercache RAM descriptors...' : 'Scanning SQL Server RAM buffer descriptors...'}
                              </span>
                              <span style={{ fontSize: '11px', color: '#64748b' }}>
                                {isPg
                                  ? 'Inspecting shared_buffers resident relations (typically takes 5–15s)'
                                  : 'Inspecting in-memory cache allocation units (typically takes 15–25s on large production servers)'}
                              </span>
                            </div>
                          ) : bufferPoolError ? (
                            <div style={{ color: '#fca5a5' }}>
                              Unable to retrieve buffer pool metrics. Please verify{' '}
                              {isPg ? 'pg_buffercache extension is installed' : 'SQL Server permissions above'}.
                            </div>
                          ) : (
                            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '6px' }}>
                              <Database size={24} style={{ color: '#64748b' }} />
                              <span style={{ fontSize: '13px', color: '#e2e8f0', fontWeight: 600 }}>No cached tables currently resident in Buffer Pool</span>
                              <span style={{ fontSize: '11px', color: '#64748b' }}>
                                Click "Poll Metrics" to rescan in-memory data pages for this database.
                              </span>
                            </div>
                          )}
                        </td>
                      </tr>
                    ) : (
                      bufferPool.map((b, idx) => (
                        <tr key={idx} style={{ borderBottom: '1px solid rgba(255, 255, 255, 0.05)' }}>
                          <td style={{ padding: '10px 12px' }}>
                            <div style={{ fontWeight: 700, color: '#f1f5f9' }}>
                              {b.schemaName}.{b.objectName}
                            </div>
                            <div style={{ fontSize: '10.5px', color: '#64748b' }}>
                              {b.databaseName}
                            </div>
                          </td>
                          <td style={{ padding: '10px 12px' }}>
                            <div style={{ color: '#38bdf8', fontWeight: 600 }}>{b.indexName}</div>
                            <span style={{ fontSize: '10px', color: '#94a3b8', background: 'rgba(255,255,255,0.06)', padding: '1px 5px', borderRadius: '3px' }}>
                              {b.indexType}
                            </span>
                          </td>
                          <td style={{ padding: '10px 12px', fontWeight: 700, color: '#e2e8f0' }}>
                            {b.bufferSizeMb.toFixed(1)} MB
                          </td>
                          <td style={{ padding: '10px 12px', width: '140px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                              <div style={{ flex: 1, height: '6px', background: 'rgba(255,255,255,0.1)', borderRadius: '3px', overflow: 'hidden' }}>
                                <div style={{ width: `${Math.min(b.percentageOfBuffer || 0, 100)}%`, height: '100%', background: '#38bdf8' }} />
                              </div>
                              <span style={{ fontSize: '11px', fontWeight: 700, color: '#38bdf8', minWidth: '36px' }}>
                                {(b.percentageOfBuffer || 0).toFixed(1)}%
                              </span>
                            </div>
                          </td>
                          <td style={{ padding: '10px 12px', minWidth: '160px' }}>
                            <div style={{ fontSize: '11px', color: '#94a3b8', display: 'flex', justifyContent: 'space-between', marginBottom: '2px' }}>
                              <span style={{ color: '#38bdf8' }}>Clean: {b.cleanPagesMb.toFixed(1)} MB</span>
                              <span style={{ color: '#f59e0b' }}>Dirty: {b.dirtyPagesMb.toFixed(1)} MB</span>
                            </div>
                            <div className="buffer-ratio-bar">
                              <div className="buffer-clean-seg" style={{ width: `${(b.cleanPagesMb / (b.bufferSizeMb || 1)) * 100}%` }} />
                              <div className="buffer-dirty-seg" style={{ width: `${(b.dirtyPagesMb / (b.bufferSizeMb || 1)) * 100}%` }} />
                            </div>
                          </td>
                          <td style={{ padding: '10px 12px', color: '#94a3b8' }}>
                            {b.rowCount > 0 ? b.rowCount.toLocaleString() : 'N/A'}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ========================================================
          PAGE 8: INDEX HYGIENE & WASTE ANALYZER
          Includes:
          1. Missing Indexes (DMVs)
          2. Unused Indexes (Zero Seeks, High Writes)
          3. Duplicate & Redundant Indexes (Overlapping Prefix)
          ======================================================== */}
      {activeSubTab === 'indexes' && (
        <div className="section-block radar-subtab-section">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', flexWrap: 'wrap', gap: '10px', flexShrink: 0 }}>
            <div>
              <h3 style={{ fontSize: '15px', fontWeight: 800, margin: '0 0 2px', color: '#f1f5f9' }}>
                {isPg ? 'PostgreSQL Index Hygiene & Waste Analyzer' : 'Index Hygiene & Waste Engine'}
              </h3>
              <p style={{ margin: 0, fontSize: '11.5px', color: '#94a3b8' }}>
                {isPg ? (
                  <>Harvested from <code>pg_stat_user_tables</code>, <code>pg_stat_user_indexes</code>, and <code>pg_index</code>: High seq-scan candidates, unused indexes, and duplicate indexes.</>
                ) : (
                  <>Comprehensive multi-dimensional analysis: Missing indexes, write-burden unused indexes, and duplicate indexes.</>
                )}
              </p>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              {renderPagePollingToggle('indexes')}
              {/* 3-Way Sub-Segment Switcher */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', background: 'rgba(15, 23, 42, 0.7)', padding: '3px', borderRadius: '8px', border: '1px solid rgba(255, 255, 255, 0.08)' }}>
              <button
                type="button"
                className={`btn btn-sm ${indexSubTab === 'missing' ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setIndexSubTab('missing')}
                style={{ fontSize: '11px', padding: '3px 10px' }}
              >
                <span>Missing Indexes</span>
                <span style={{ fontSize: '10px', opacity: 0.8 }}>({missingIndexes.length})</span>
              </button>

              <button
                type="button"
                className={`btn btn-sm ${indexSubTab === 'unused' ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setIndexSubTab('unused')}
                style={{ fontSize: '11px', padding: '3px 10px', background: indexSubTab === 'unused' ? '#f43f5e' : undefined, borderColor: indexSubTab === 'unused' ? '#f43f5e' : undefined }}
              >
                <span>Unused Indexes</span>
                <span style={{ fontSize: '10px', opacity: 0.8 }}>({unusedIndexes.length})</span>
              </button>

              <button
                type="button"
                className={`btn btn-sm ${indexSubTab === 'duplicate' ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setIndexSubTab('duplicate')}
                style={{ fontSize: '11px', padding: '3px 10px' }}
              >
                <span>Duplicates</span>
                <span style={{ fontSize: '10px', opacity: 0.8 }}>({duplicateIndexes.length})</span>
              </button>
            </div>
            </div>
          </div>

          {/* VIEW A: MISSING INDEXES */}
          {indexSubTab === 'missing' && (
            <div className="radar-subview-container" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
              <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: '8px', flexShrink: 0 }}>
                <div className="radar-limit-ctrl" title="Configure maximum missing indexes harvested (Default: 30)">
                  <span style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 600 }}>Limit:</span>
                  <input
                    type="number"
                    min={1}
                    max={200}
                    className="radar-limit-input"
                    value={indexesLimitInput}
                    onChange={(e) => setIndexesLimitInput(e.target.value)}
                    onBlur={() => applyIndexesLimit(indexesLimitInput)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') applyIndexesLimit(indexesLimitInput);
                    }}
                    title="Type custom limit and press Enter (Default: 30)"
                  />
                  <div className="radar-limit-presets">
                    {[15, 30, 50, 100].map((val) => (
                      <button
                        key={val}
                        type="button"
                        className={`radar-limit-pill ${indexesLimit === val ? 'active' : ''}`}
                        onClick={() => applyIndexesLimit(val)}
                      >
                        {val}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="radar-scrollable-block" style={{ flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '12px', paddingRight: '6px' }}>
                {missingIndexes.map((idx, i) => (
                  <div
                    key={i}
                    className="glass-panel"
                    style={{
                      padding: '16px',
                      borderRadius: '10px',
                      borderLeft: '4px solid #34d399'
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '8px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <span className="radar-missing-idx-title" style={{ fontSize: '13px', fontWeight: 700 }}>
                          {idx.tableName}
                        </span>
                        <span
                          className="radar-missing-idx-impact"
                          style={{
                            fontSize: '11px',
                            fontWeight: 700,
                            padding: '2px 8px',
                            borderRadius: '4px',
                          }}
                        >
                          Impact: {(idx.impactScore ?? 0).toFixed(1)}% Cost Reduction
                        </span>
                        <span className="radar-missing-idx-meta" style={{ fontSize: '11px' }}>
                          Seeks: {(idx.userSeeks ?? 0).toLocaleString()} • Scans: {(idx.userScans ?? 0).toLocaleString()}
                        </span>
                      </div>

                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => handleCopy(idx.createIndexStatement, `idx-${i}`)}
                        style={{ fontSize: '11px' }}
                      >
                        {copiedKey === `idx-${i}` ? <Check size={11} /> : <Copy size={11} />}
                        <span>Copy CREATE INDEX</span>
                      </button>
                    </div>

                    <div className="radar-missing-idx-cols" style={{ fontSize: '11.5px', marginBottom: '8px' }}>
                      Equality: <strong>{idx.equalityColumns || 'None'}</strong> • Inequality: <strong>{idx.inequalityColumns || 'None'}</strong> • Include: <strong>{idx.includedColumns || 'None'}</strong>
                    </div>

                    <pre
                      className="missing-idx-sql-box"
                      style={{
                        padding: '8px 12px',
                        borderRadius: '6px',
                        fontSize: '11px',
                        fontFamily: 'Consolas, monospace',
                        margin: 0,
                        overflowX: 'auto'
                      }}
                    >
                      {idx.createIndexStatement}
                    </pre>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* VIEW B: UNUSED INDEXES (WRITE & STORAGE WASTE) */}
          {indexSubTab === 'unused' && (
            <div className="radar-subview-container" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
              <div className="unused-index-warning" style={{ background: 'rgba(244, 63, 94, 0.12)', border: '1px solid rgba(244, 63, 94, 0.3)', padding: '10px 14px', borderRadius: '8px', marginBottom: '12px', flexShrink: 0 }}>
                <span style={{ fontSize: '12px', color: '#fecdd3' }}>
                  <strong>Write Overhead Warning:</strong> These indexes receive continuous writes (INSERT, UPDATE, DELETE) but have recorded <strong>0 user seeks, scans, or lookups</strong>. They slow down database write operations and consume RAM and disk space needlessly.
                </span>
              </div>

              <div className="glass-panel radar-table-scroll-panel">
                <table className="radar-sticky-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                  <thead>
                    <tr style={{ background: 'rgba(15, 23, 42, 0.95)', borderBottom: '1px solid rgba(255, 255, 255, 0.08)' }}>
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>Table</th>
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>Unused Index Name</th>
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>Index Size (MB)</th>
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>User Writes</th>
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>User Reads</th>
                      <th style={{ padding: '8px 12px', textAlign: 'right', color: '#94a3b8' }}>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {unusedIndexes.map((u, i) => (
                      <tr key={i} style={{ borderBottom: '1px solid rgba(255, 255, 255, 0.05)' }}>
                        <td style={{ padding: '10px 12px', fontWeight: 700, color: '#f1f5f9' }}>
                          {u.schemaName}.{u.tableName}
                        </td>
                        <td style={{ padding: '10px 12px', color: '#f43f5e', fontWeight: 600 }}>
                          {u.indexName}
                        </td>
                        <td style={{ padding: '10px 12px', color: '#e2e8f0' }}>
                          {u.indexSizeMb.toFixed(1)} MB
                        </td>
                        <td style={{ padding: '10px 12px', color: '#f59e0b', fontWeight: 700 }}>
                          {u.userWrites.toLocaleString()} writes
                        </td>
                        <td style={{ padding: '10px 12px', color: '#94a3b8' }}>
                          0 seeks / 0 scans
                        </td>
                        <td style={{ padding: '10px 12px', textAlign: 'right' }}>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => handleCopy(u.dropStatement, `drop-unused-${i}`)}
                            style={{ fontSize: '11px', borderColor: 'rgba(244, 63, 94, 0.4)', color: '#f43f5e' }}
                            title="Copy DROP INDEX statement"
                          >
                            {copiedKey === `drop-unused-${i}` ? <Check size={11} /> : <Trash2 size={11} />}
                            <span>Copy DROP INDEX</span>
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* VIEW C: DUPLICATE & REDUNDANT INDEXES */}
          {indexSubTab === 'duplicate' && (
            <div className="radar-subview-container" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
              <div className="duplicate-index-warning" style={{ background: 'rgba(56, 189, 248, 0.12)', border: '1px solid rgba(56, 189, 248, 0.3)', padding: '10px 14px', borderRadius: '8px', marginBottom: '12px', flexShrink: 0 }}>
                <span style={{ fontSize: '12px', color: '#e0f2fe' }}>
                  <strong>Redundancy Detection:</strong> These indexes share identical left-prefix key columns with other existing indexes on the same table, making them redundant and wasting storage.
                </span>
              </div>

              <div className="glass-panel radar-table-scroll-panel">
                <table className="radar-sticky-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                  <thead>
                    <tr style={{ background: 'rgba(15, 23, 42, 0.95)', borderBottom: '1px solid rgba(255, 255, 255, 0.08)' }}>
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>Table</th>
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>Redundant Index</th>
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>Duplicate / Subsumed By</th>
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>Key Columns</th>
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>Overlap Type</th>
                      <th style={{ padding: '8px 12px', textAlign: 'right', color: '#94a3b8' }}>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {duplicateIndexes.map((d, i) => (
                      <tr key={i} style={{ borderBottom: '1px solid rgba(255, 255, 255, 0.05)' }}>
                        <td style={{ padding: '10px 12px', fontWeight: 700, color: '#f1f5f9' }}>
                          {d.tableName}
                        </td>
                        <td style={{ padding: '10px 12px', color: '#fbbf24', fontWeight: 600 }}>
                          {d.indexName}
                        </td>
                        <td style={{ padding: '10px 12px', color: '#38bdf8' }}>
                          {d.duplicateOf}
                        </td>
                        <td style={{ padding: '10px 12px', fontFamily: 'monospace', fontSize: '11px', color: '#cbd5e1' }}>
                          {d.indexCols}
                        </td>
                        <td style={{ padding: '10px 12px' }}>
                          <span
                            style={{
                              fontSize: '10px',
                              padding: '2px 6px',
                              borderRadius: '4px',
                              background: d.overlapType === 'Exact Duplicate' ? 'rgba(244, 63, 94, 0.2)' : 'rgba(251, 191, 36, 0.2)',
                              color: d.overlapType === 'Exact Duplicate' ? '#f43f5e' : '#fbbf24'
                            }}
                          >
                            {d.overlapType}
                          </span>
                        </td>
                        <td style={{ padding: '10px 12px', textAlign: 'right' }}>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => handleCopy(d.dropStatement, `drop-dup-${i}`)}
                            style={{ fontSize: '11px', borderColor: 'rgba(251, 191, 36, 0.4)', color: '#fbbf24' }}
                            title="Copy DROP INDEX statement"
                          >
                            {copiedKey === `drop-dup-${i}` ? <Check size={11} /> : <Trash2 size={11} />}
                            <span>Copy DROP</span>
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

      {/* ========================================================
          PAGE 7: TEMPDB ALLOCATION & MEMORY USAGE
          ======================================================== */}
      {activeSubTab === 'tempdb' && (
        <div className="section-block radar-subtab-section">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', flexShrink: 0 }}>
            <div>
              <h3 style={{ fontSize: '14px', fontWeight: 700, margin: '0 0 2px', color: '#f1f5f9' }}>
                {isPg ? 'PostgreSQL Temporary Files & work_mem Usage' : 'TempDB Space Allocation per Active Request'}
              </h3>
              <p style={{ margin: 0, fontSize: '11.5px', color: '#94a3b8' }}>
                {isPg ? (
                  <>Harvested from <code>pg_stat_database</code> temp bytes and <code>pgsql_tmp</code>. Shows temporary relations and hash/sort work_mem spills.</>
                ) : (
                  <>Harvested from <code>sys.dm_db_task_space_usage</code>. Shows user temporary tables (#tables) and internal hash/sort spill workspace.</>
                )}
              </p>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              {renderPagePollingToggle('tempdb')}
              <div className="radar-limit-ctrl" title="Configure maximum active tasks analyzed for TempDB workspace (Default: 100)">
                <span style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 600 }}>Limit:</span>
                <input
                  type="number"
                  min={1}
                  max={1000}
                  className="radar-limit-input"
                  value={tempDbLimitInput}
                  onChange={(e) => setTempDbLimitInput(e.target.value)}
                  onBlur={() => applyTempDbLimit(tempDbLimitInput)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') applyTempDbLimit(tempDbLimitInput);
                  }}
                  title="Type custom limit and press Enter (Default: 100)"
                />
                <div className="radar-limit-presets">
                  {[50, 100, 200, 500].map((val) => (
                    <button
                      key={val}
                      type="button"
                      className={`radar-limit-pill ${tempDbLimit === val ? 'active' : ''}`}
                      onClick={() => applyTempDbLimit(val)}
                    >
                      {val}
                    </button>
                  ))}
                </div>
              </div>
              <button type="button" className="btn btn-secondary btn-sm radar-ctrl-btn" onClick={fetchData} disabled={isLoading}>
                <RefreshCw size={11} className={isLoading ? 'spin' : ''} />
                <span>{isPg ? 'Poll Temp Files' : 'Poll TempDB'}</span>
              </button>
            </div>
          </div>

          <div className="glass-panel radar-table-scroll-panel">
            <table className="radar-sticky-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
              <thead>
                <tr style={{ background: 'rgba(15, 23, 42, 0.95)', borderBottom: '1px solid rgba(255, 255, 255, 0.08)' }}>
                  <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>{isPg ? 'PID' : 'SPID'}</th>
                  <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>{isPg ? 'Temp Tables Alloc (MB)' : 'User #Temp Alloc (MB)'}</th>
                  <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>{isPg ? 'pgsql_tmp Spill (MB)' : 'Internal Spill Alloc (MB)'}</th>
                  <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>User / Program</th>
                  <th style={{ padding: '8px 12px', textAlign: 'left', color: '#94a3b8' }}>Active Statement</th>
                </tr>
              </thead>
              <tbody>
                {tempDbUsage.map((tdb) => (
                  <tr key={tdb.spid} style={{ borderBottom: '1px solid rgba(255, 255, 255, 0.05)' }}>
                    <td style={{ padding: '10px 12px', fontWeight: 700, color: '#38bdf8' }}>
                      #{tdb.spid}
                    </td>
                    <td style={{ padding: '10px 12px', color: '#cbd5e1' }}>
                      {(tdb.userObjectsAllocMb ?? 0).toFixed(1)} MB
                    </td>
                    <td style={{ padding: '10px 12px', color: (tdb.internalObjectsAllocMb ?? 0) > 100 ? '#f43f5e' : '#fbbf24', fontWeight: 600 }}>
                      {(tdb.internalObjectsAllocMb ?? 0).toFixed(1)} MB
                    </td>
                    <td style={{ padding: '10px 12px', color: '#94a3b8' }}>
                      {tdb.loginName} @ {tdb.programName}
                    </td>
                    <td style={{ padding: '10px 12px', maxWidth: '380px' }}>
                      <div
                        style={{
                          fontFamily: 'Consolas, monospace',
                          fontSize: '11px',
                          color: '#94a3b8',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap'
                        }}
                      >
                        {tdb.queryText || 'Query text unavailable'}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ========================================================
          PAGE 8: SERVER VITALS & DEEP ENGINE INTERNALS (DARLING PARITY)
          ======================================================== */}
      {activeSubTab === 'vitals' && isPg && (
        <PgVitalsView
          vitals={vitals}
          engineInternals={engineInternals}
          pollingToggle={renderPagePollingToggle('vitals')}
        />
      )}

      {activeSubTab === 'configs' && isPg && (
        <PgConfigsView
          report={pgConfigReport}
          isLoading={isLoading}
          pollingToggle={renderPagePollingToggle('configs')}
          onRefresh={() => fetchData(true)}
        />
      )}

      {activeSubTab === 'configs' && !isPg && (
        <SqlServerConfigsView
          report={sqlConfigReport}
          isLoading={isLoading}
          pollingToggle={renderPagePollingToggle('configs')}
          onRefresh={() => fetchData(true)}
        />
      )}

      {activeSubTab === 'vitals' && !isPg && (
        <div className="section-block radar-subtab-section">
          {/* Header & Sub-Navigation */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', flexWrap: 'wrap', gap: '10px', flexShrink: 0 }}>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <h3 style={{ margin: 0, fontSize: '15px', fontWeight: 700, color: '#f1f5f9' }}>
                  Server Vitals & Engine Internals
                </h3>
                <span className="radar-badge-darling" title="Deep engine-internals diagnostics modeled after Erik Darling's sp_PressureDetector">
                  Darling Engine
                </span>
              </div>
              <p style={{ margin: '3px 0 0', fontSize: '11.5px', color: '#64748b' }}>
                Real-time scheduler quantum contention (4ms slice exhaustion), worker pool starvation, and cross-socket NUMA memory latency.
              </p>
            </div>

            {/* Sub-view switcher & Polling Toggle */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              {renderPagePollingToggle('vitals')}
              <div style={{ display: 'flex', gap: '6px', background: 'rgba(15, 23, 42, 0.6)', padding: '3px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.08)' }}>
              <button
                type="button"
                className={`btn btn-sm ${vitalsSubTab === 'overview' ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setVitalsSubTab('overview')}
                style={{ fontSize: '11px', padding: '4px 10px', display: 'flex', alignItems: 'center', gap: '6px' }}
              >
                <Activity size={13} />
                <span>Overview</span>
              </button>

              <button
                type="button"
                className={`btn btn-sm ${vitalsSubTab === 'schedulers' ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setVitalsSubTab('schedulers')}
                style={{ fontSize: '11px', padding: '4px 10px', display: 'flex', alignItems: 'center', gap: '6px' }}
              >
                <Cpu size={13} />
                <span>CPU Schedulers & Quantum</span>
                {engineInternals && engineInternals.totalRunnableTasks > 0 && (
                  <span className="radar-pill-warn" style={{ fontSize: '10px', padding: '1px 5px', borderRadius: '10px' }}>
                    {engineInternals.totalRunnableTasks} queued
                  </span>
                )}
              </button>

              <button
                type="button"
                className={`btn btn-sm ${vitalsSubTab === 'attribution' ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setVitalsSubTab('attribution')}
                style={{ fontSize: '11px', padding: '4px 10px', display: 'flex', alignItems: 'center', gap: '6px' }}
              >
                <Terminal size={13} color="#38bdf8" />
                <span>SPID Task Attribution</span>
                {engineInternals && (engineInternals.activeTasks?.length || 0) > 0 && (
                  <span className="radar-pill-info" style={{ fontSize: '10px', padding: '1px 5px', borderRadius: '10px' }}>
                    {engineInternals.activeTasks?.length} active
                  </span>
                )}
              </button>

              <button
                type="button"
                className={`btn btn-sm ${vitalsSubTab === 'numa' ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setVitalsSubTab('numa')}
                style={{ fontSize: '11px', padding: '4px 10px', display: 'flex', alignItems: 'center', gap: '6px' }}
              >
                <Network size={13} />
                <span>NUMA Memory Balancing</span>
                {engineInternals && engineInternals.numaSkewDetected && (
                  <span className="radar-pill-danger" style={{ fontSize: '10px', padding: '1px 5px', borderRadius: '10px' }}>
                    Skew
                  </span>
                )}
              </button>
            </div>
            </div>
          </div>

          {/* VIEW 1: SERVER OVERVIEW */}
          {vitalsSubTab === 'overview' && (
            <div className="radar-scrollable-block" style={{ flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '16px' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '14px' }}>
                {/* CPU Queue */}
                <div className="glass-panel" style={{ padding: '16px', borderRadius: '10px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px', color: '#94a3b8', fontSize: '12px' }}>
                    <Cpu size={16} color="#38bdf8" />
                    <span>CPU Queue & Scheduler</span>
                  </div>
                  <div style={{ fontSize: '24px', fontWeight: 800, color: (vitals?.cpuQueueTasks || 0) > 0 ? '#fbbf24' : '#34d399' }}>
                    {vitals?.cpuQueueTasks ?? 0}
                  </div>
                  <p style={{ margin: '4px 0 0', fontSize: '11px', color: '#64748b' }}>
                    Runnable tasks waiting for CPU slice. Signal wait: {(vitals?.signalWaitPct ?? 0).toFixed(1)}%
                  </p>
                </div>

                {/* Memory Grants */}
                <div className="glass-panel" style={{ padding: '16px', borderRadius: '10px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px', color: '#94a3b8', fontSize: '12px' }}>
                    <Activity size={16} color="#818cf8" />
                    <span>Memory Grants Pending</span>
                  </div>
                  <div style={{ fontSize: '24px', fontWeight: 800, color: (vitals?.memoryGrantsPending || 0) > 0 ? '#f43f5e' : '#34d399' }}>
                    {vitals?.memoryGrantsPending ?? 0}
                  </div>
                  <p style={{ margin: '4px 0 0', fontSize: '11px', color: '#64748b' }}>
                    Queries stalled waiting for workspace memory grants on RESOURCE_SEMAPHORE.
                  </p>
                </div>

                {/* TempDB Space */}
                <div className="glass-panel" style={{ padding: '16px', borderRadius: '10px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px', color: '#94a3b8', fontSize: '12px' }}>
                    <HardDrive size={16} color="#fbbf24" />
                    <span>TempDB Physical Space</span>
                  </div>
                  <div style={{ fontSize: '24px', fontWeight: 800, color: '#f1f5f9' }}>
                    {((vitals?.tempDbUserObjectsMb ?? 0) + (vitals?.tempDbInternalMb ?? 0)).toFixed(1)} MB
                  </div>
                  <p style={{ margin: '4px 0 0', fontSize: '11px', color: '#64748b' }}>
                    User #temp tables: {(vitals?.tempDbUserObjectsMb ?? 0).toFixed(1)} MB • Hash/Sort spills: {(vitals?.tempDbInternalMb ?? 0).toFixed(1)} MB
                  </p>
                </div>

                {/* Batch Requests */}
                <div className="glass-panel" style={{ padding: '16px', borderRadius: '10px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px', color: '#94a3b8', fontSize: '12px' }}>
                    <TrendingUp size={16} color="#34d399" />
                    <span>{isPg ? 'Transactions / Sec (TPS)' : 'Batch Requests / Sec'}</span>
                  </div>
                  <div style={{ fontSize: '24px', fontWeight: 800, color: '#34d399' }}>
                    {(vitals?.batchRequestsPerSec ?? 0).toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}
                  </div>
                  <p style={{ margin: '4px 0 0', fontSize: '11px', color: '#64748b' }}>
                    {isPg ? 'Instantaneous PostgreSQL transaction throughput rate across all active backends.' : 'Instantaneous SQL Server throughput rate across all active connections.'}
                  </p>
                </div>
              </div>

              {/* Quick Engine Internals Summary banner */}
              {engineInternals && (
                <div className="glass-panel" style={{ padding: '18px', borderRadius: '10px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <Gauge size={18} color="#c084fc" />
                      <span style={{ fontSize: '13px', fontWeight: 700, color: '#f1f5f9' }}>
                        {isPg ? 'PostgreSQL Backend Telemetry Snapshot' : 'Darling Engine Telemetry Snapshot'}
                      </span>
                    </div>
                    <div style={{ display: 'flex', gap: '8px' }}>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => setVitalsSubTab('schedulers')}
                        style={{ fontSize: '11px', padding: '3px 8px' }}
                      >
                        CPU Schedulers ({engineInternals.schedulers?.length || 0}) →
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => setVitalsSubTab('attribution')}
                        style={{ fontSize: '11px', padding: '3px 8px', color: '#38bdf8' }}
                      >
                        {isPg ? 'PID Attribution' : 'SPID Attribution'} ({engineInternals.activeTasks?.length || 0}) →
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => setVitalsSubTab('numa')}
                        style={{ fontSize: '11px', padding: '3px 8px' }}
                      >
                        NUMA Nodes ({engineInternals.numaNodes?.length || 0}) →
                      </button>
                    </div>
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '12px' }}>
                    <div className="telemetry-stat-card" style={{ background: 'rgba(255,255,255,0.03)', padding: '12px', borderRadius: '8px' }}>
                      <div className="telemetry-stat-lbl" style={{ fontSize: '11px', color: '#94a3b8' }}>Worker Thread Pool</div>
                      <div className="telemetry-stat-val" style={{ fontSize: '16px', fontWeight: 700, color: engineInternals.threadPoolStarvation ? '#f43f5e' : '#34d399', margin: '4px 0' }}>
                        {engineInternals.totalActiveWorkers} / {engineInternals.maxWorkersCount} ({engineInternals.threadPoolUtilization.toFixed(1)}%)
                      </div>
                      <div className="telemetry-stat-sub" style={{ fontSize: '10.5px', color: engineInternals.threadPoolStarvation ? '#f87171' : '#64748b' }}>
                        {engineInternals.threadPoolStarvation ? 'THREADPOOL Starvation Alert!' : 'No starved work queues'}
                      </div>
                    </div>

                    <div className="telemetry-stat-card" style={{ background: 'rgba(255,255,255,0.03)', padding: '12px', borderRadius: '8px' }}>
                      <div className="telemetry-stat-lbl" style={{ fontSize: '11px', color: '#94a3b8' }}>Quantum Contention (4ms)</div>
                      <div className="telemetry-stat-val" style={{ fontSize: '16px', fontWeight: 700, color: engineInternals.totalRunnableTasks > 0 ? '#fbbf24' : '#34d399', margin: '4px 0' }}>
                        {engineInternals.totalRunnableTasks} Queued Tasks
                      </div>
                      <div className="telemetry-stat-sub" style={{ fontSize: '10.5px', color: '#64748b' }}>
                        {engineInternals.quantumPressureStatus}
                      </div>
                    </div>

                    <div className="telemetry-stat-card" style={{ background: 'rgba(255,255,255,0.03)', padding: '12px', borderRadius: '8px' }}>
                      <div className="telemetry-stat-lbl" style={{ fontSize: '11px', color: '#94a3b8' }}>NUMA Foreign Pages</div>
                      <div className="telemetry-stat-val" style={{ fontSize: '16px', fontWeight: 700, color: engineInternals.numaSkewDetected ? '#f43f5e' : '#38bdf8', margin: '4px 0' }}>
                        {engineInternals.totalForeignPages.toLocaleString()} Pages ({((engineInternals.totalForeignPages * 8) / 1024).toFixed(1)} MB)
                      </div>
                      <div className="telemetry-stat-sub" style={{ fontSize: '10.5px', color: '#64748b' }}>
                        Cross-socket risk: {engineInternals.crossNumaLatencyRisk}
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* VIEW 2: CPU SCHEDULERS & QUANTUM ANALYSIS */}
          {vitalsSubTab === 'schedulers' && (
            <div className="radar-subview-container" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
              {/* Schedulers KPI Row */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px', marginBottom: '14px', flexShrink: 0 }}>
                {/* Threadpool utilization */}
                <div className="glass-panel" style={{ padding: '14px', borderRadius: '10px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                    <span style={{ fontSize: '11.5px', color: '#94a3b8', fontWeight: 600 }}>Worker Thread Pool</span>
                    {engineInternals?.threadPoolStarvation ? (
                      <span className="radar-pill-danger" style={{ fontSize: '10px', padding: '2px 6px', borderRadius: '4px', fontWeight: 700 }}>
                        STARVED
                      </span>
                    ) : (
                      <span className="radar-pill-success" style={{ fontSize: '10px', padding: '2px 6px', borderRadius: '4px', fontWeight: 600 }}>
                        HEALTHY
                      </span>
                    )}
                  </div>
                  <div style={{ fontSize: '20px', fontWeight: 800, color: '#f1f5f9' }}>
                    {engineInternals?.totalActiveWorkers ?? 0} <span style={{ fontSize: '12px', color: '#64748b', fontWeight: 500 }}>/ {engineInternals?.maxWorkersCount ?? 512} max</span>
                  </div>
                  <div style={{ height: '4px', background: 'rgba(255,255,255,0.08)', borderRadius: '2px', overflow: 'hidden', margin: '8px 0 4px' }}>
                    <div style={{ width: `${Math.min(100, engineInternals?.threadPoolUtilization ?? 0)}%`, height: '100%', background: (engineInternals?.threadPoolUtilization ?? 0) > 80 ? '#f43f5e' : '#38bdf8' }} />
                  </div>
                  <div style={{ fontSize: '10.5px', color: '#94a3b8' }}>
                    {(engineInternals?.threadPoolUtilization ?? 0).toFixed(1)}% pool capacity allocated
                  </div>
                </div>

                {/* Quantum contention */}
                <div className="glass-panel" style={{ padding: '14px', borderRadius: '10px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                    <span style={{ fontSize: '11.5px', color: '#94a3b8', fontWeight: 600 }}>Quantum Contention</span>
                    <span style={{ fontSize: '10px', padding: '2px 6px', borderRadius: '4px', fontWeight: 600, background: (engineInternals?.totalRunnableTasks ?? 0) > 0 ? 'rgba(245, 158, 11, 0.18)' : 'rgba(16, 185, 129, 0.18)', color: (engineInternals?.totalRunnableTasks ?? 0) > 0 ? '#fbbf24' : '#34d399' }}>
                      {engineInternals?.quantumPressureStatus || 'Normal'}
                    </span>
                  </div>
                  <div style={{ fontSize: '20px', fontWeight: 800, color: (engineInternals?.totalRunnableTasks ?? 0) > 0 ? '#fbbf24' : '#34d399' }}>
                    {engineInternals?.totalRunnableTasks ?? 0} <span style={{ fontSize: '12px', color: '#64748b', fontWeight: 500 }}>runnable in queue</span>
                  </div>
                  <div style={{ fontSize: '10.5px', color: '#94a3b8', marginTop: '8px' }}>
                    Tasks starved waiting for their 4ms CPU slice via SOS_SCHEDULER_YIELD
                  </div>
                </div>

                {/* Scheduler Topology */}
                <div className="glass-panel" style={{ padding: '14px', borderRadius: '10px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                    <span style={{ fontSize: '11.5px', color: '#94a3b8', fontWeight: 600 }}>Visible Online Schedulers</span>
                    <span style={{ fontSize: '10px', color: '#38bdf8', fontFamily: 'monospace' }}>
                      sys.dm_os_schedulers
                    </span>
                  </div>
                  <div style={{ fontSize: '20px', fontWeight: 800, color: '#38bdf8' }}>
                    {engineInternals?.schedulers?.filter((s) => s.isOnline).length ?? 0} <span style={{ fontSize: '12px', color: '#64748b', fontWeight: 500 }}>Active Online Cores</span>
                  </div>
                  <div style={{ fontSize: '10.5px', color: '#94a3b8', marginTop: '8px' }}>
                    {engineInternals?.schedulers?.filter((s) => s.isIdle).length ?? 0} idle • {engineInternals?.schedulers?.filter((s) => !s.isOnline).length ?? 0} hidden/DAC
                  </div>
                </div>
              </div>

              {/* Filter Bar */}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px', flexShrink: 0 }}>
                <div style={{ display: 'flex', gap: '6px' }}>
                  <button
                    type="button"
                    className={`btn btn-sm ${schedulerFilter === 'all' ? 'btn-primary' : 'btn-secondary'}`}
                    onClick={() => setSchedulerFilter('all')}
                    style={{ fontSize: '11px', padding: '3px 8px' }}
                  >
                    All Schedulers ({engineInternals?.schedulers?.length || 0})
                  </button>
                  <button
                    type="button"
                    className={`btn btn-sm ${schedulerFilter === 'active' ? 'btn-primary' : 'btn-secondary'}`}
                    onClick={() => setSchedulerFilter('active')}
                    style={{ fontSize: '11px', padding: '3px 8px' }}
                  >
                    Active / Busy Only ({engineInternals?.schedulers?.filter((s) => s.isOnline && !s.isIdle).length || 0})
                  </button>
                  <button
                    type="button"
                    className={`btn btn-sm ${schedulerFilter === 'warning' ? 'btn-primary' : 'btn-secondary'}`}
                    onClick={() => setSchedulerFilter('warning')}
                    style={{ fontSize: '11px', padding: '3px 8px' }}
                  >
                    Quantum Pressure ({engineInternals?.schedulers?.filter((s) => s.quantumHealth !== 'Healthy' || s.workQueueCount > 0).length || 0})
                  </button>
                </div>
                <div style={{ fontSize: '11px', color: '#64748b' }}>
                  Erik Darling 4ms Quantum Contention Matrix
                </div>
              </div>

              {/* Schedulers Matrix Cards Scrollable */}
              <div className="radar-scrollable-block" style={{ flex: 1, minHeight: 0, overflowY: 'auto', paddingRight: '4px' }}>
                <div className="scheduler-matrix-grid">
                  {(engineInternals?.schedulers || [])
                    .filter((s) => {
                      if (schedulerFilter === 'warning') return s.quantumHealth !== 'Healthy' || s.workQueueCount > 0;
                      if (schedulerFilter === 'active') return s.isOnline && !s.isIdle;
                      return true;
                    })
                    .map((s) => {
                      const healthClass =
                        s.quantumHealth === 'Critical' || s.workQueueCount > 0
                          ? 'health-critical'
                          : s.quantumHealth === 'Warning'
                          ? 'health-warning'
                          : 'health-healthy';

                      return (
                        <div key={s.schedulerId} className={`scheduler-card ${healthClass} ${!s.isOnline ? 'is-offline' : ''}`}>
                          <div className="scheduler-card-header">
                            <div>
                              <div className="scheduler-card-title" style={{ fontSize: '13px', fontWeight: 700, color: '#f1f5f9' }}>
                                Scheduler #{s.schedulerId}
                              </div>
                              <div className="scheduler-numa-tag">
                                CPU #{s.cpuId} • NUMA Node #{s.parentNodeId}
                              </div>
                            </div>
                            <span
                              className={`scheduler-health-badge ${s.workQueueCount > 0 ? 'critical' : s.quantumHealth.toLowerCase()}`}
                              style={{
                                fontSize: '10px',
                                padding: '2px 6px',
                                borderRadius: '4px',
                                fontWeight: 700,
                                background:
                                  s.quantumHealth === 'Critical'
                                    ? 'rgba(244, 63, 94, 0.25)'
                                    : s.quantumHealth === 'Warning'
                                    ? 'rgba(245, 158, 11, 0.25)'
                                    : 'rgba(16, 185, 129, 0.2)',
                                color:
                                  s.quantumHealth === 'Critical'
                                    ? '#f43f5e'
                                    : s.quantumHealth === 'Warning'
                                    ? '#fbbf24'
                                    : '#34d399'
                              }}
                            >
                              {s.workQueueCount > 0 ? 'WORK QUEUE > 0' : s.quantumHealth.toUpperCase()}
                            </span>
                          </div>

                          {/* Primary Queue Metric */}
                          <div className="scheduler-primary-metric-box" style={{ background: 'rgba(255,255,255,0.03)', padding: '8px 10px', borderRadius: '6px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <div>
                              <div className="scheduler-metric-lbl" style={{ fontSize: '10.5px', color: '#94a3b8' }}>Runnable Tasks Queue</div>
                              <div className={`scheduler-queue-val ${s.runnableTasksCount > 2 ? 'critical' : s.runnableTasksCount > 0 ? 'warning' : 'healthy'}`} style={{ fontSize: '18px', fontWeight: 800, color: s.runnableTasksCount > 2 ? '#f43f5e' : s.runnableTasksCount > 0 ? '#fbbf24' : '#34d399' }}>
                                {s.runnableTasksCount}
                              </div>
                            </div>
                            <div style={{ textAlign: 'right' }}>
                              <div className="scheduler-metric-lbl" style={{ fontSize: '10.5px', color: '#94a3b8' }}>Active Workers</div>
                              <div className="scheduler-workers-val" style={{ fontSize: '14px', fontWeight: 700, color: '#38bdf8' }}>
                                {s.activeWorkersCount}
                              </div>
                            </div>
                          </div>

                          {/* Metrics Rows */}
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                            <div className="scheduler-metric-row">
                              <span className="scheduler-metric-label">Yield Rate (Delta/s):</span>
                              <span className={`scheduler-metric-val ${ (s.yieldsPerSec || 0) > 1000 ? 'critical' : (s.yieldsPerSec || 0) > 200 ? 'warning' : 'healthy' }`} style={{ color: (s.yieldsPerSec || 0) > 1000 ? '#f43f5e' : (s.yieldsPerSec || 0) > 200 ? '#fbbf24' : '#34d399', fontWeight: 700 }}>
                                {(s.yieldsPerSec || 0) > 0 ? `${(s.yieldsPerSec || 0).toFixed(1)} /s` : '0.0 /s'}
                              </span>
                            </div>
                            <div className="scheduler-metric-row">
                              <span className="scheduler-metric-label">Context Switch Rate:</span>
                              <span className="scheduler-metric-val">
                                {(s.contextSwitchesPerSec || 0) > 0 ? `${(s.contextSwitchesPerSec || 0).toLocaleString(undefined, { maximumFractionDigits: 0 })} /s` : '0 /s'}
                              </span>
                            </div>
                            <div className="scheduler-metric-row">
                              <span className="scheduler-metric-label">Work Queue (Starvation):</span>
                              <span className={`scheduler-metric-val ${s.workQueueCount > 0 ? 'critical' : ''}`} style={{ color: s.workQueueCount > 0 ? '#f43f5e' : '#cbd5e1' }}>
                                {s.workQueueCount} {s.workQueueCount > 0 && '⚠️'}
                              </span>
                            </div>
                            <div className="scheduler-metric-row">
                              <span className="scheduler-metric-label">Preemptive Switches:</span>
                              <span className="scheduler-metric-val">{s.preemptiveSwitches.toLocaleString()}</span>
                            </div>

                            {/* Active Task Link */}
                            {engineInternals?.activeTasks && (
                              <div
                                className="scheduler-bound-tasks-row"
                                style={{
                                  marginTop: '4px',
                                  paddingTop: '6px',
                                  borderTop: '1px solid rgba(255,255,255,0.06)',
                                  display: 'flex',
                                  justifyContent: 'space-between',
                                  alignItems: 'center',
                                  fontSize: '10.5px'
                                }}
                              >
                                <span className="scheduler-bound-label" style={{ color: '#94a3b8' }}>Bound Tasks:</span>
                                <button
                                  type="button"
                                  className="scheduler-bound-btn"
                                  onClick={() => {
                                    setTaskSearch(`Scheduler #${s.schedulerId}`);
                                    setVitalsSubTab('attribution');
                                  }}
                                  style={{
                                    background: 'none',
                                    border: 'none',
                                    padding: 0,
                                    cursor: 'pointer',
                                    color: '#38bdf8',
                                    fontWeight: 700,
                                    textDecoration: 'underline'
                                  }}
                                >
                                  {engineInternals.activeTasks.filter((t) => t.schedulerId === s.schedulerId).length} SPIDs →
                                </button>
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                </div>

                {/* Erik Darling Diagnostic Insights Box */}
                <div className="engine-insight-box">
                  <Info size={18} color="#c084fc" style={{ flexShrink: 0, marginTop: '2px' }} />
                  <div>
                    <div style={{ fontSize: '12px', fontWeight: 700, color: '#f1f5f9', marginBottom: '4px' }}>
                      Erik Darling Engine Internals Insight: 4ms Quantum & Cooperative Scheduling
                    </div>
                    <p style={{ margin: 0, fontSize: '11px', color: '#94a3b8', lineHeight: 1.5 }}>
                      SQL Server executes queries non-preemptively. Every worker thread gets a <strong>4ms quantum</strong> before it must yield the CPU via <code>SOS_SCHEDULER_YIELD</code>.
                      When <code>runnable_tasks_count &gt; 1</code> on visible online schedulers, multiple queries are queued waiting for a CPU slice, accumulating signal wait time.
                      If <code>work_queue_count &gt; 0</code>, all worker threads are exhausted and SQL Server is actively stalling requests with <code>THREADPOOL</code> waits.
                    </p>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* VIEW 3: SPID-TO-SCHEDULER ATTRIBUTION (Erik Darling sp_PressureDetector parity) */}
          {vitalsSubTab === 'attribution' && (
            <div className="radar-subview-container" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
              {/* Controls bar */}
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  marginBottom: '12px',
                  flexWrap: 'wrap',
                  gap: '10px',
                  flexShrink: 0,
                }}
              >
                <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                  <div style={{ position: 'relative', width: '280px' }}>
                    <Search size={14} color="#64748b" style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)' }} />
                    <input
                      type="text"
                      className="radar-filter-input"
                      placeholder="Filter by SQL, SPID, Wait, or Core..."
                      value={taskSearch}
                      onChange={(e) => setTaskSearch(e.target.value)}
                      style={{ paddingLeft: '32px', width: '100%', fontSize: '11.5px', height: '30px' }}
                    />
                    {taskSearch && (
                      <button
                        type="button"
                        onClick={() => setTaskSearch('')}
                        style={{ position: 'absolute', right: '8px', top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', color: '#94a3b8', cursor: 'pointer' }}
                      >
                        ✕
                      </button>
                    )}
                  </div>

                  <div className="spid-state-filter-group" style={{ display: 'flex', gap: '4px', background: 'rgba(15, 23, 42, 0.5)', padding: '2px', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.06)' }}>
                    <button
                      type="button"
                      className={`btn btn-sm ${taskStateFilter === 'all' ? 'btn-primary' : 'btn-secondary'}`}
                      onClick={() => setTaskStateFilter('all')}
                      style={{ fontSize: '11px', padding: '3px 8px' }}
                    >
                      All ({engineInternals?.activeTasks?.length || 0})
                    </button>
                    <button
                      type="button"
                      className={`btn btn-sm ${taskStateFilter === 'RUNNING' ? 'btn-primary' : 'btn-secondary'}`}
                      onClick={() => setTaskStateFilter('RUNNING')}
                      style={{ fontSize: '11px', padding: '3px 8px' }}
                    >
                      RUNNING ({engineInternals?.activeTasks?.filter((t) => t.taskState === 'RUNNING').length || 0})
                    </button>
                    <button
                      type="button"
                      className={`btn btn-sm ${taskStateFilter === 'RUNNABLE' ? 'btn-primary' : 'btn-secondary'}`}
                      onClick={() => setTaskStateFilter('RUNNABLE')}
                      style={{ fontSize: '11px', padding: '3px 8px' }}
                    >
                      RUNNABLE ({engineInternals?.activeTasks?.filter((t) => t.taskState === 'RUNNABLE').length || 0})
                    </button>
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span style={{ fontSize: '11.5px', color: '#94a3b8' }}>
                    Bound Cores: <strong style={{ color: '#38bdf8' }}>{new Set(engineInternals?.activeTasks?.map((t) => t.schedulerId)).size} Schedulers</strong>
                  </span>
                </div>
              </div>

              {/* Attribution Table Container */}
              <div className="radar-scrollable-block" style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
                {(() => {
                  const filteredTasks = (engineInternals?.activeTasks || []).filter((task) => {
                    if (taskStateFilter !== 'all' && task.taskState !== taskStateFilter) return false;
                    if (!taskSearch) return true;
                    const q = taskSearch.toLowerCase();
                    return (
                      task.sessionId.toString().includes(q) ||
                      task.schedulerId.toString().includes(q) ||
                      `scheduler #${task.schedulerId}`.toLowerCase().includes(q) ||
                      `cpu #${task.cpuId}`.toLowerCase().includes(q) ||
                      task.command.toLowerCase().includes(q) ||
                      task.databaseName.toLowerCase().includes(q) ||
                      task.waitType.toLowerCase().includes(q) ||
                      task.queryText.toLowerCase().includes(q)
                    );
                  });

                  if (filteredTasks.length === 0) {
                    return (
                      <div className="glass-panel" style={{ padding: '36px', textAlign: 'center', borderRadius: '10px' }}>
                        <Terminal size={36} color="#38bdf8" style={{ margin: '0 auto 12px', opacity: 0.8 }} />
                        <h4 style={{ margin: '0 0 6px', color: '#f1f5f9' }}>No Active Queries Monopolizing Schedulers</h4>
                        <p style={{ margin: 0, fontSize: '12px', color: '#94a3b8' }}>
                          {taskSearch
                            ? `No active task matches "${taskSearch}".`
                            : 'All visible online CPU schedulers are currently idle with zero RUNNING or queued RUNNABLE requests.'}
                        </p>
                      </div>
                    );
                  }

                  return (
                    <div className="glass-panel radar-table-scroll-panel" style={{ borderRadius: '10px', overflow: 'hidden' }}>
                      <table className="radar-table radar-sticky-table">
                        <thead>
                          <tr>
                            <th style={{ width: '130px' }}>Scheduler & Core</th>
                            <th style={{ width: '80px' }}>{isPg ? 'PID' : 'SPID'}</th>
                            <th style={{ width: '100px' }}>Task State</th>
                            <th style={{ width: '100px' }}>CPU Burn</th>
                            <th style={{ width: '90px' }}>Elapsed</th>
                            <th style={{ width: '140px' }}>Wait Type</th>
                            <th style={{ width: '120px' }}>Database / Cmd</th>
                            <th>Executing SQL Query Text</th>
                            <th style={{ width: '70px', textAlign: 'center' }}>Action</th>
                          </tr>
                        </thead>
                        <tbody>
                          {filteredTasks.map((t, idx) => {
                            const isYield = t.waitType === 'SOS_SCHEDULER_YIELD';
                            const isRunning = t.taskState === 'RUNNING';

                            return (
                              <tr key={`${t.schedulerId}-${t.sessionId}-${t.requestId}-${idx}`}>
                                <td>
                                  <div style={{ display: 'flex', flexDirection: 'column' }}>
                                    <span style={{ fontWeight: 700, color: '#f1f5f9', fontSize: '12px' }}>
                                      Scheduler #{t.schedulerId}
                                    </span>
                                    <span style={{ fontSize: '10.5px', color: '#94a3b8' }}>
                                      CPU #{t.cpuId} • NUMA #{t.parentNodeId}
                                    </span>
                                  </div>
                                </td>
                                <td>
                                  <span style={{ fontWeight: 700, color: '#38bdf8', fontSize: '12px' }}>
                                    #{t.sessionId}
                                  </span>
                                  {t.requestId > 0 && (
                                    <span style={{ fontSize: '10px', color: '#64748b', marginLeft: '3px' }}>
                                      (req {t.requestId})
                                    </span>
                                  )}
                                </td>
                                <td>
                                  <span
                                    style={{
                                      fontSize: '10px',
                                      fontWeight: 800,
                                      padding: '2px 7px',
                                      borderRadius: '4px',
                                      display: 'inline-block',
                                      background: isRunning
                                        ? 'rgba(16, 185, 129, 0.2)'
                                        : t.taskState === 'RUNNABLE'
                                        ? 'rgba(245, 158, 11, 0.2)'
                                        : 'rgba(56, 189, 248, 0.2)',
                                      color: isRunning
                                        ? '#34d399'
                                        : t.taskState === 'RUNNABLE'
                                        ? '#fbbf24'
                                        : '#38bdf8',
                                      border: isRunning
                                        ? '1px solid rgba(16, 185, 129, 0.4)'
                                        : t.taskState === 'RUNNABLE'
                                        ? '1px solid rgba(245, 158, 11, 0.4)'
                                        : '1px solid rgba(56, 189, 248, 0.4)',
                                    }}
                                  >
                                    {t.taskState}
                                  </span>
                                </td>
                                <td>
                                  <span style={{ fontWeight: 700, color: t.cpuTimeMs > 2000 ? '#f43f5e' : '#f1f5f9', fontSize: '12px' }}>
                                    {t.cpuTimeMs.toLocaleString()} ms
                                  </span>
                                </td>
                                <td>
                                  <span style={{ color: '#cbd5e1', fontSize: '11.5px' }}>
                                    {t.totalElapsedTime.toLocaleString()} ms
                                  </span>
                                </td>
                                <td>
                                  {t.waitType ? (
                                    <div style={{ display: 'flex', flexDirection: 'column' }}>
                                      <span
                                        style={{
                                          fontSize: '11px',
                                          fontWeight: 600,
                                          color: isYield ? '#f43f5e' : '#fbbf24',
                                        }}
                                      >
                                        {t.waitType}
                                      </span>
                                      {t.waitTimeMs > 0 && (
                                        <span style={{ fontSize: '10px', color: '#64748b' }}>
                                          {t.waitTimeMs} ms wait
                                        </span>
                                      )}
                                    </div>
                                  ) : (
                                    <span style={{ color: '#64748b', fontSize: '11px' }}>—</span>
                                  )}
                                </td>
                                <td>
                                  <div style={{ display: 'flex', flexDirection: 'column' }}>
                                    <span style={{ fontSize: '11.5px', color: '#e2e8f0', fontWeight: 600 }}>
                                      {t.databaseName || '—'}
                                    </span>
                                    <span style={{ fontSize: '10.5px', color: '#94a3b8' }}>
                                      {t.command || 'TASK'}
                                    </span>
                                  </div>
                                </td>
                                <td>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                    <span
                                      style={{
                                        fontFamily: 'monospace',
                                        fontSize: '11px',
                                        color: '#cbd5e1',
                                        maxWidth: '460px',
                                        overflow: 'hidden',
                                        textOverflow: 'ellipsis',
                                        whiteSpace: 'nowrap',
                                      }}
                                      title={t.queryText}
                                    >
                                      {t.queryText || '<No query text available>'}
                                    </span>
                                    {t.queryText && (
                                      <button
                                        type="button"
                                        className="btn-icon-subtle"
                                        onClick={() => handleCopy(t.queryText, `task-${t.sessionId}-${idx}`)}
                                        title="Copy query SQL"
                                      >
                                        {copiedKey === `task-${t.sessionId}-${idx}` ? <Check size={12} color="#34d399" /> : <Copy size={12} />}
                                      </button>
                                    )}
                                  </div>
                                </td>
                                <td style={{ textAlign: 'center' }}>
                                  <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    onClick={() => {
                                      const found = sessions.find((s) => s.spid === t.sessionId);
                                      if (found) {
                                        setInspectSession(found);
                                      } else {
                                        setInspectSession({
                                          spid: t.sessionId,
                                          status: t.taskState.toLowerCase(),
                                          command: t.command,
                                          cpuTimeMs: t.cpuTimeMs,
                                          totalElapsedTimeMs: t.totalElapsedTime,
                                          waitType: t.waitType,
                                          waitTimeMs: t.waitTimeMs,
                                          databaseName: t.databaseName,
                                          sqlText: t.queryText,
                                          loginName: 'Active Task',
                                          hostName: `CPU #${t.cpuId}`,
                                          programName: `Scheduler #${t.schedulerId}`,
                                          blockingSpid: 0,
                                          lastWaitType: t.waitType,
                                          logicalReads: 0,
                                          writes: 0,
                                          openTransactionCount: 0,
                                        } as any);
                                      }
                                    }}
                                    style={{ fontSize: '10.5px', padding: '2px 6px' }}
                                    title="View full 360° Session Details"
                                  >
                                    <Eye size={12} />
                                  </button>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  );
                })()}

                {/* Insight Footer */}
                <div className="engine-insight-box" style={{ marginTop: '14px' }}>
                  <Info size={18} color="#38bdf8" style={{ flexShrink: 0, marginTop: '2px' }} />
                  <div>
                    <div style={{ fontSize: '12px', fontWeight: 700, color: '#f1f5f9', marginBottom: '4px' }}>
                      Erik Darling Engine Internals Parity: sys.dm_os_tasks &rarr; sys.dm_os_schedulers Cross-Reference
                    </div>
                    <p style={{ margin: 0, fontSize: '11px', color: '#94a3b8', lineHeight: 1.5 }}>
                      When a query consumes its entire 4ms slice on a core without voluntary I/O or lock waits, SQLOS moves it to <code>RUNNABLE</code> on <code>SOS_SCHEDULER_YIELD</code>.
                      This table exposes the <strong>exact SPID and query text</strong> currently bound to that core, allowing you to instantly isolate runaway cursor loops, unindexed scans, or CPU-intensive hash matches without guessing.
                    </p>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* VIEW 4: NUMA MEMORY BALANCING & INTERCONNECT */}
          {vitalsSubTab === 'numa' && (
            <div className="radar-subview-container" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
              {/* NUMA Skew Diagnostic Banner */}
              {engineInternals?.numaSkewSummary && (
                <div
                  className={`numa-telemetry-banner ${engineInternals.numaSkewDetected ? 'skew' : 'normal'}`}
                  style={{
                    marginBottom: '12px',
                    padding: '10px 14px',
                    borderRadius: '8px',
                    background: engineInternals.numaSkewDetected ? 'rgba(244, 63, 94, 0.12)' : 'rgba(56, 189, 248, 0.08)',
                    border: `1px solid ${engineInternals.numaSkewDetected ? 'rgba(244, 63, 94, 0.35)' : 'rgba(56, 189, 248, 0.25)'}`,
                    display: 'flex',
                    alignItems: 'center',
                    gap: '10px',
                    flexShrink: 0,
                  }}
                >
                  <Network size={16} className="numa-telemetry-icon" color={engineInternals.numaSkewDetected ? '#f43f5e' : '#38bdf8'} style={{ flexShrink: 0 }} />
                  <span className="numa-telemetry-text" style={{ fontSize: '12px', color: engineInternals.numaSkewDetected ? '#fca5a5' : '#bae6fd' }}>
                    <strong>NUMA Topology Telemetry:</strong> {engineInternals.numaSkewSummary}
                  </span>
                </div>
              )}

              {/* NUMA KPI Row */}
              <div className="numa-kpi-row" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px', marginBottom: '14px', flexShrink: 0 }}>
                {/* Node Balance */}
                <div className="glass-panel numa-kpi-card" style={{ padding: '14px', borderRadius: '10px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                    <span className="numa-kpi-lbl" style={{ fontSize: '11.5px', color: '#94a3b8', fontWeight: 600 }}>Memory Balance</span>
                    {engineInternals?.numaSkewDetected ? (
                      <span className="radar-pill-danger" style={{ fontSize: '10px', padding: '2px 6px', borderRadius: '4px', fontWeight: 700 }}>
                        SKEW DETECTED
                      </span>
                    ) : (
                      <span className="radar-pill-success" style={{ fontSize: '10px', padding: '2px 6px', borderRadius: '4px', fontWeight: 600 }}>
                        BALANCED
                      </span>
                    )}
                  </div>
                  <div className="numa-kpi-val" style={{ fontSize: '20px', fontWeight: 800, color: engineInternals?.numaSkewDetected ? '#f43f5e' : '#34d399' }}>
                    {engineInternals?.numaNodesCount ?? 0} <span className="numa-kpi-unit" style={{ fontSize: '12px', color: '#64748b', fontWeight: 500 }}>Physical NUMA Nodes</span>
                  </div>
                  <div className="numa-kpi-desc" style={{ fontSize: '10.5px', color: '#94a3b8', marginTop: '8px' }}>
                    {engineInternals?.numaSkewDetected
                      ? 'Memory distribution skew (>35%) between sockets'
                      : 'Uniform buffer pool & grant distribution'}
                  </div>
                </div>

                {/* Cross-Socket Interconnect Penalty */}
                <div className="glass-panel numa-kpi-card" style={{ padding: '14px', borderRadius: '10px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                    <span className="numa-kpi-lbl" style={{ fontSize: '11.5px', color: '#94a3b8', fontWeight: 600 }}>Interconnect Latency Risk</span>
                    <span
                      className={`numa-risk-badge ${engineInternals?.crossNumaLatencyRisk?.toLowerCase().includes('high') ? 'high' : engineInternals?.crossNumaLatencyRisk?.toLowerCase().includes('mod') ? 'mod' : 'low'}`}
                      style={{
                        fontSize: '10px',
                        padding: '2px 6px',
                        borderRadius: '4px',
                        fontWeight: 600,
                        background:
                          engineInternals?.crossNumaLatencyRisk.includes('High')
                            ? 'rgba(244, 63, 94, 0.2)'
                            : engineInternals?.crossNumaLatencyRisk.includes('Moderate')
                            ? 'rgba(245, 158, 11, 0.2)'
                            : 'rgba(16, 185, 129, 0.18)',
                        color:
                          engineInternals?.crossNumaLatencyRisk.includes('High')
                            ? '#f43f5e'
                            : engineInternals?.crossNumaLatencyRisk.includes('Moderate')
                            ? '#fbbf24'
                            : '#34d399'
                      }}
                    >
                      {engineInternals?.crossNumaLatencyRisk || 'Low'}
                    </span>
                  </div>
                  <div className="numa-kpi-val" style={{ fontSize: '20px', fontWeight: 800, color: '#f1f5f9' }}>
                    {engineInternals?.totalForeignPages?.toLocaleString() ?? 0} <span className="numa-kpi-unit" style={{ fontSize: '12px', color: '#64748b', fontWeight: 500 }}>Foreign Pages</span>
                  </div>
                  <div className="numa-kpi-desc" style={{ fontSize: '10.5px', color: '#94a3b8', marginTop: '8px' }}>
                    {(((engineInternals?.totalForeignPages ?? 0) * 8) / 1024).toFixed(1)} MB remote memory traffic across QPI/UPI bus
                  </div>
                </div>

                {/* Worker Distribution */}
                <div className="glass-panel numa-kpi-card" style={{ padding: '14px', borderRadius: '10px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                    <span className="numa-kpi-lbl" style={{ fontSize: '11.5px', color: '#94a3b8', fontWeight: 600 }}>Cross-Node Worker Balancing</span>
                    <span style={{ fontSize: '10px', color: '#38bdf8', fontFamily: 'monospace' }}>
                      sys.dm_os_nodes
                    </span>
                  </div>
                  <div className="numa-kpi-val worker-count" style={{ fontSize: '20px', fontWeight: 800, color: '#38bdf8' }}>
                    {engineInternals?.numaNodes?.reduce((acc, n) => acc + n.activeWorkerCount, 0) ?? 0} <span className="numa-kpi-unit" style={{ fontSize: '12px', color: '#64748b', fontWeight: 500 }}>Active Workers</span>
                  </div>
                  <div className="numa-kpi-desc" style={{ fontSize: '10.5px', color: '#94a3b8', marginTop: '8px' }}>
                    Across {engineInternals?.numaNodes?.reduce((acc, n) => acc + n.onlineSchedulerCount, 0) ?? 0} online schedulers
                  </div>
                </div>
              </div>

              {/* NUMA Nodes Cards Scrollable */}
              <div className="radar-scrollable-block" style={{ flex: 1, minHeight: 0, overflowY: 'auto', paddingRight: '4px' }}>
                <div className="numa-grid">
                  {(engineInternals?.numaNodes || []).map((node) => {
                    const isSkew = node.foreignPageRatio > 20;

                    return (
                      <div key={node.nodeId} className={`numa-card ${isSkew ? 'skew-alert' : ''}`}>
                        <div className="numa-card-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid rgba(255,255,255,0.06)', paddingBottom: '10px' }}>
                          <div>
                            <div className="numa-card-title" style={{ fontSize: '14px', fontWeight: 700, color: '#f1f5f9' }}>
                              NUMA Node #{node.nodeId}
                            </div>
                            <div className="numa-card-subtitle" style={{ fontSize: '11px', color: '#94a3b8' }}>
                              Memory Node #{node.memoryNodeId} • {node.nodeStateDesc}
                            </div>
                          </div>
                          <span
                            className={`numa-affinity-badge ${node.foreignPageRatio < 5 ? 'optimal' : node.foreignPageRatio < 20 ? 'moderate' : 'high'}`}
                            style={{
                              fontSize: '10px',
                              padding: '2px 8px',
                              borderRadius: '4px',
                              fontWeight: 700,
                              background:
                                node.foreignPageRatio < 5
                                  ? 'rgba(16, 185, 129, 0.2)'
                                  : node.foreignPageRatio < 20
                                  ? 'rgba(245, 158, 11, 0.2)'
                                  : 'rgba(244, 63, 94, 0.25)',
                              color:
                                node.foreignPageRatio < 5
                                  ? '#34d399'
                                  : node.foreignPageRatio < 20
                                  ? '#fbbf24'
                                  : '#f43f5e'
                            }}
                          >
                            {node.foreignPageRatio < 5
                              ? 'OPTIMAL AFFINITY'
                              : node.foreignPageRatio < 20
                              ? 'MODERATE REMOTE SPILL'
                              : 'HIGH INTERCONNECT PENALTY'}
                          </span>
                        </div>

                        {/* Memory Allocation Bar */}
                        <div className="numa-mem-bar-wrapper">
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11.5px' }}>
                            <span className="numa-mem-bar-lbl" style={{ color: '#94a3b8' }}>Memory Allocated / Target:</span>
                            <span className="numa-mem-bar-val" style={{ fontWeight: 700, color: '#f1f5f9', fontFamily: 'monospace' }}>
                              {node.memoryAllocatedMb.toFixed(1)} MB / {node.memoryTargetMb.toFixed(1)} MB
                            </span>
                          </div>
                          <div className="numa-mem-bar-track">
                            <div
                              className="numa-mem-bar-fill-local"
                              style={{
                                width: `${Math.max(
                                  0,
                                  Math.min(100, ((node.memoryAllocatedMb - node.foreignMemoryMb) / (node.memoryTargetMb || 1)) * 100)
                                )}%`
                              }}
                              title="Local Socket Memory Allocation"
                            />
                            <div
                              className="numa-mem-bar-fill-foreign"
                              style={{
                                width: `${Math.max(
                                  0,
                                  Math.min(100, (node.foreignMemoryMb / (node.memoryTargetMb || 1)) * 100)
                                )}%`
                              }}
                              title="Foreign Cross-Socket Memory Allocation"
                            />
                          </div>
                          <div className="numa-mem-legend" style={{ display: 'flex', justifyContent: 'space-between', fontSize: '10px', color: '#64748b' }}>
                            <span className="numa-legend-local">● Local Memory</span>
                            <span className="numa-legend-foreign" style={{ color: '#f87171' }}>● Foreign (Cross-Socket): {node.foreignMemoryMb.toFixed(1)} MB</span>
                          </div>
                        </div>

                        {/* Detailed Metrics Grid */}
                        <div className="numa-metrics-grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '10px', background: 'rgba(255,255,255,0.02)', padding: '12px', borderRadius: '8px' }}>
                          <div>
                            <div className="numa-metric-lbl" style={{ fontSize: '10.5px', color: '#94a3b8' }}>Foreign Pages Count</div>
                            <div className={`numa-metric-val ${node.foreignPageCount > 0 ? 'warning' : 'healthy'}`} style={{ fontSize: '14px', fontWeight: 700, color: node.foreignPageCount > 0 ? '#fbbf24' : '#34d399' }}>
                              {node.foreignPageCount.toLocaleString()}
                            </div>
                          </div>
                          <div>
                            <div className="numa-metric-lbl" style={{ fontSize: '10.5px', color: '#94a3b8' }}>Foreign Page Ratio</div>
                            <div className={`numa-metric-val ${node.foreignPageRatio > 20 ? 'critical' : node.foreignPageRatio > 5 ? 'warning' : 'healthy'}`} style={{ fontSize: '14px', fontWeight: 700, color: node.foreignPageRatio > 20 ? '#f43f5e' : node.foreignPageRatio > 5 ? '#fbbf24' : '#34d399' }}>
                              {node.foreignPageRatio.toFixed(2)}%
                            </div>
                          </div>
                          <div>
                            <div className="numa-metric-lbl" style={{ fontSize: '10.5px', color: '#94a3b8' }}>Online Schedulers</div>
                            <div className="numa-metric-val schedulers" style={{ fontSize: '14px', fontWeight: 700, color: '#38bdf8' }}>
                              {node.onlineSchedulerCount} ({node.idleSchedulerCount} idle)
                            </div>
                          </div>
                          <div>
                            <div className="numa-metric-lbl" style={{ fontSize: '10.5px', color: '#94a3b8' }}>Active Workers / Load</div>
                            <div className="numa-metric-val workers" style={{ fontSize: '14px', fontWeight: 700, color: '#f1f5f9' }}>
                              {node.activeWorkerCount} (Load: {node.avgLoadBalance})
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Erik Darling Diagnostic Insights Box for NUMA */}
                <div className="engine-insight-box">
                  <Info size={18} color="#c084fc" style={{ flexShrink: 0, marginTop: '2px' }} />
                  <div>
                    <div style={{ fontSize: '12px', fontWeight: 700, color: '#f1f5f9', marginBottom: '4px' }}>
                      Erik Darling Engine Internals Insight: NUMA Foreign Pages & Interconnect Bottlenecks
                    </div>
                    <p style={{ margin: 0, fontSize: '11px', color: '#94a3b8', lineHeight: 1.5 }}>
                      On modern NUMA hardware, access to local RAM attached to the same CPU socket takes ~60-80ns, whereas access to remote RAM on another socket across the <strong>UPI/QPI interconnect bus takes ~100-140ns</strong>.
                      A high <code>foreign_page_count</code> indicates that memory allocations for queries on this NUMA node had to be satisfied by borrowing pages from another node because the local buffer pool was exhausted.
                      Severe NUMA memory skew leads to asymmetric buffer cache churn and cross-socket memory bus contention.
                    </p>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
      </div> {/* Closing radar-content-area */}

      {/* ========================================================
          SESSION 360° INSPECTION MODAL (FULL METRICS + KILL SCRIPT)
          ======================================================== */}
      {inspectSession && (() => {
        const modalQueryText = inspectSession.queryText || inspectSession.lastQueryText || '';
        const statusUpper = (inspectSession.status || '').toUpperCase() || 'UNKNOWN';
        const commandText = (inspectSession.command || '').trim();
        const isIdleModal = inspectSession.idleDurationSec !== undefined;
        const formatModalIdle = (sec: number) => {
          if (sec < 60) return `${sec}s`;
          if (sec < 3600) return `${Math.floor(sec / 60)}m ${sec % 60}s`;
          const hrs = Math.floor(sec / 3600);
          const mins = Math.floor((sec % 3600) / 60);
          return `${hrs}h ${mins}m`;
        };

        return (
          <div className="radar-modal-overlay" onClick={() => setInspectSession(null)}>
            <div className="radar-modal-card" onClick={(e) => e.stopPropagation()}>
              <div className="radar-modal-header">
                <div className="radar-modal-title-group">
                  <div className="radar-modal-icon-badge">
                    <Activity size={17} />
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <h3 className="radar-modal-title">
                      Live Session Diagnostic Inspector: {isPg ? 'PID #' : 'SPID #'}{inspectSession.spid}
                    </h3>
                    <div className="radar-modal-subtitle">
                      {isIdleModal ? 'Dormant / Idle Session Snapshot' : 'Real-Time Session Execution Telemetry'}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  className="radar-modal-close-btn"
                  onClick={() => setInspectSession(null)}
                  title="Close (Esc)"
                >
                  <X size={15} />
                </button>
              </div>

              <div className="radar-modal-body">
                {/* Session Context Pills */}
                <div className="radar-modal-meta-strip">
                  {inspectSession.databaseName && (
                    <span className="radar-modal-meta-pill">
                      Database: <strong>{inspectSession.databaseName}</strong>
                    </span>
                  )}
                  {(inspectSession.loginName || inspectSession.hostName) && (
                    <span className="radar-modal-meta-pill">
                      Login / Host: <strong>{inspectSession.loginName || '—'}{inspectSession.hostName ? ` @ ${inspectSession.hostName}` : ''}</strong>
                    </span>
                  )}
                  {inspectSession.programName && (
                    <span className="radar-modal-meta-pill">
                      Program: <strong>{inspectSession.programName}</strong>
                    </span>
                  )}
                </div>

                {/* Metrics Grid */}
                <div className="radar-modal-metrics-grid">
                  <div className="radar-modal-metric">
                    <div className="radar-modal-metric-label">Status / Command</div>
                    <div className="radar-modal-metric-val">
                      {commandText ? `${statusUpper} · ${commandText}` : statusUpper}
                    </div>
                  </div>
                  {isIdleModal ? (
                    <>
                      <div className="radar-modal-metric">
                        <div className="radar-modal-metric-label">Idle Duration</div>
                        <div className="radar-modal-metric-val cyan">
                          {formatModalIdle(inspectSession.idleDurationSec ?? 0)}
                        </div>
                      </div>
                      <div className="radar-modal-metric">
                        <div className="radar-modal-metric-label">Open Xacts</div>
                        <div className={`radar-modal-metric-val ${(inspectSession.openTranCount ?? 0) > 0 ? 'rose' : 'emerald'}`}>
                          {inspectSession.openTranCount ?? 0}
                        </div>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="radar-modal-metric">
                        <div className="radar-modal-metric-label">Elapsed Duration</div>
                        <div className="radar-modal-metric-val cyan">
                          {((inspectSession.totalElapsedTimeMs ?? 0) / 1000).toFixed(2)} seconds
                        </div>
                      </div>
                      <div className="radar-modal-metric">
                        <div className="radar-modal-metric-label">CPU Time</div>
                        <div className="radar-modal-metric-val amber">
                          {((inspectSession.cpuTimeMs ?? 0) / 1000).toFixed(2)} seconds
                        </div>
                      </div>
                      <div className="radar-modal-metric">
                        <div className="radar-modal-metric-label">Logical Reads / Writes</div>
                        <div className="radar-modal-metric-val">
                          {(inspectSession.logicalReads ?? 0).toLocaleString()} / {(inspectSession.writes ?? 0).toLocaleString()}
                        </div>
                      </div>
                      <div className="radar-modal-metric">
                        <div className="radar-modal-metric-label">Memory Grant</div>
                        <div className="radar-modal-metric-val indigo">
                          {(inspectSession.grantedMemoryMb ?? 0).toFixed(1)} MB
                        </div>
                      </div>
                    </>
                  )}
                  <div className="radar-modal-metric">
                    <div className="radar-modal-metric-label">{isPg ? 'Blocking PID' : 'Blocking SPID'}</div>
                    <div className={`radar-modal-metric-val ${(inspectSession.blockingSpid ?? 0) > 0 ? 'rose' : 'emerald'}`}>
                      {(inspectSession.blockingSpid ?? 0) > 0 ? `Blocked by #${inspectSession.blockingSpid}` : 'None (Not Blocked)'}
                    </div>
                  </div>
                </div>

                {/* Wait Info */}
                <div className="radar-modal-wait-box">
                  <div className="radar-modal-wait-title">Wait State Details</div>
                  <div className="radar-modal-wait-body">
                    Current Wait: <strong>{inspectSession.waitType || 'None (Active on CPU)'}</strong> • Wait Duration:{' '}
                    <strong>{((inspectSession.waitTimeMs ?? 0) / 1000).toFixed(2)}s</strong> • Last Wait:{' '}
                    {inspectSession.lastWaitType || 'None'}
                  </div>
                </div>

                {/* Query Text */}
                <div>
                  <div className="radar-modal-section-head">
                    <span className="radar-modal-section-title">
                      {inspectSession.queryText
                        ? isPg
                          ? 'Active PostgreSQL Query Text'
                          : 'Active T-SQL Query Text'
                        : isPg
                          ? 'Last Executed PostgreSQL Query'
                          : 'Last Executed T-SQL Statement'}
                    </span>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => handleCopy(modalQueryText, 'modal-qtext')}
                      disabled={!modalQueryText}
                      style={{ fontSize: '11px' }}
                    >
                      {copiedKey === 'modal-qtext' ? <Check size={11} /> : <Copy size={11} />}
                      <span>{copiedKey === 'modal-qtext' ? 'Copied' : 'Copy Query'}</span>
                    </button>
                  </div>
                  <pre className="radar-modal-code-box">
                    {modalQueryText || 'Query text not available'}
                  </pre>
                </div>

                {/* Plan Handle & Handles */}
                <div className="radar-modal-handles">
                  <div className="radar-modal-handle-row">
                    <span className="radar-modal-handle-label">Plan Handle:</span>
                    <span className="radar-modal-handle-val">{inspectSession.planHandle || 'N/A'}</span>
                  </div>
                  <div className="radar-modal-handle-row">
                    <span className="radar-modal-handle-label">SQL Handle:</span>
                    <span className="radar-modal-handle-val muted">{inspectSession.sqlHandle || 'N/A'}</span>
                  </div>
                </div>

                {/* Modal Actions */}
                <div className="radar-modal-footer">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm radar-modal-btn-danger"
                    onClick={() =>
                      handleCopy(
                        isPg ? `SELECT pg_terminate_backend(${inspectSession.spid});` : `KILL ${inspectSession.spid};`,
                        'kill-modal',
                      )
                    }
                  >
                    {copiedKey === 'kill-modal' ? <Check size={11} /> : <Terminal size={11} />}
                    <span>
                      {isPg ? `Copy pg_terminate_backend(${inspectSession.spid});` : `Copy KILL ${inspectSession.spid};`}
                    </span>
                  </button>

                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => setInspectSession(null)}
                    >
                      Close
                    </button>

                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => {
                        const s = inspectSession;
                        handleInspectPlan(s, true);
                      }}
                    >
                      <Download size={12} color="#10b981" />
                      <span>{isPg ? 'Export .json Plan' : 'Export .sqlplan'}</span>
                    </button>

                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => {
                        const s = inspectSession;
                        setInspectSession(null);
                        handleInspectPlan(s, false);
                      }}
                    >
                      <Eye size={12} />
                      <span>Inspect Plan in PlanIQ Visualizer</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
};

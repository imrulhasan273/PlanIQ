import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toPng, toSvg } from 'html-to-image';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Copy,
  Database,
  Download,
  Eye,
  Focus,
  Key,
  Layers,
  Link2,
  Lock,
  Maximize2,
  Network,
  RefreshCw,
  Search,
  Shield,
  ShieldAlert,
  Sparkles,
  Table2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { DDLOperation, PgRole } from '../../../../types/rbac';
import {
  PgERGraph,
  PgERRelation,
  PgERTable,
} from '../../../../types/erDiagram';
import { GetPgSchemaERGraph } from '../../../../../wailsjs/go/main/App';
import {
  CARD_WIDTH,
  ERBox,
  ERDensity,
  ERLayoutMode,
  buildCreateIndexForFK,
  collectParentChainIds,
  computeERLayout,
  estimateCardHeight,
  formatERBytes,
  formatERRowCount,
  generateDBML,
  generateMermaidERD,
  getGraphBounds,
  getNeighborhoodIds,
  getVisibleColumns,
} from '../utils/erLayoutAndExport';

interface SchemaErDiagramProps {
  role: PgRole;
  activeDatabase?: string;
  onAddOp: (op: DDLOperation) => void;
  globalSearch: string;
  refreshKey?: number;
}

type EdgeEndpoint = { x: number; y: number; side: 'left' | 'right' };

function computeEdgeGeometry(
  rel: PgERRelation,
  srcBox: ERBox,
  tgtBox: ERBox,
  parallelIndex: number,
  parallelCount: number,
): {
  path: string;
  labelX: number;
  labelY: number;
  srcEnd: EdgeEndpoint;
  tgtEnd: EdgeEndpoint;
} {
  const offset = (parallelIndex - (parallelCount - 1) / 2) * 18;

  if (rel.isSelfRef) {
    const sx = srcBox.x + srcBox.width;
    const sy = srcBox.y + 42;
    const tx = srcBox.x + srcBox.width;
    const ty = Math.min(srcBox.y + srcBox.height - 16, srcBox.y + 84);
    const loopW = 54 + parallelIndex * 16;
    return {
      path: `M ${sx} ${sy} C ${sx + loopW} ${sy - 20}, ${tx + loopW} ${ty + 20}, ${tx} ${ty}`,
      labelX: sx + loopW - 8,
      labelY: (sy + ty) / 2,
      srcEnd: { x: sx, y: sy, side: 'right' },
      tgtEnd: { x: tx, y: ty, side: 'right' },
    };
  }

  const srcCenterX = srcBox.x + srcBox.width / 2;
  const tgtCenterX = tgtBox.x + tgtBox.width / 2;
  const srcCenterY = srcBox.y + srcBox.height / 2 + offset;
  const tgtCenterY = tgtBox.y + tgtBox.height / 2 + offset;

  let sx: number;
  let tx: number;
  let sSide: 'left' | 'right';
  let tSide: 'left' | 'right';

  if (tgtCenterX + 40 < srcCenterX) {
    // Target (Parent) is to the left of Source (Child)
    tx = tgtBox.x + tgtBox.width;
    tSide = 'right';
    sx = srcBox.x;
    sSide = 'left';
  } else if (srcCenterX + 40 < tgtCenterX) {
    // Source (Child) is to the left of Target (Parent)
    sx = srcBox.x + srcBox.width;
    sSide = 'right';
    tx = tgtBox.x;
    tSide = 'left';
  } else {
    // Vertically stacked -> connect both from right side cleanly
    sx = srcBox.x + srcBox.width;
    sSide = 'right';
    tx = tgtBox.x + tgtBox.width;
    tSide = 'right';
  }

  const sy = Math.max(srcBox.y + 24, Math.min(srcBox.y + srcBox.height - 14, srcCenterY));
  const ty = Math.max(tgtBox.y + 24, Math.min(tgtBox.y + tgtBox.height - 14, tgtCenterY));
  const dx = Math.max(46, Math.abs(tx - sx) * 0.48);

  const cx1 = sSide === 'right' ? sx + dx : sx - dx;
  const cx2 = tSide === 'right' ? tx + dx : tx - dx;

  return {
    path: `M ${sx} ${sy} C ${cx1} ${sy}, ${cx2} ${ty}, ${tx} ${ty}`,
    labelX: (sx + tx) / 2 + (sSide === tSide ? dx * 0.55 : 0),
    labelY: (sy + ty) / 2,
    srcEnd: { x: sx, y: sy, side: sSide },
    tgtEnd: { x: tx, y: ty, side: tSide },
  };
}

function renderCrowFootMarkers(
  rel: PgERRelation,
  srcEnd: EdgeEndpoint,
  tgtEnd: EdgeEndpoint,
  stroke: string,
): React.ReactNode {
  const dirSrc = srcEnd.side === 'right' ? 1 : -1;
  const dirTgt = tgtEnd.side === 'right' ? 1 : -1;

  // Target (Parent) end: '1' bar, plus optionality circle if 0..1:N
  const tBarX = tgtEnd.x + dirTgt * 10;
  const tOptX = tgtEnd.x + dirTgt * 18;

  // Source (Child / FK) end: if 1:1 -> bar '1', else crow's foot '<'
  const sBarX = srcEnd.x + dirSrc * 11;

  return (
    <g stroke={stroke} strokeWidth={1.7} fill="none">
      {/* Parent side (always ONE, or 0..1 when nullable) */}
      <line x1={tBarX} y1={tgtEnd.y - 6} x2={tBarX} y2={tgtEnd.y + 6} />
      {rel.cardinality === '0..1:N' ? (
        <circle cx={tOptX} cy={tgtEnd.y} r={3.6} fill="var(--bg-canvas)" stroke={stroke} />
      ) : (
        <line x1={tgtEnd.x + dirTgt * 5} y1={tgtEnd.y - 6} x2={tgtEnd.x + dirTgt * 5} y2={tgtEnd.y + 6} />
      )}

      {/* Child side (ONE for 1:1, MANY crow's foot for 1:N and 0..1:N) */}
      {rel.cardinality === '1:1' ? (
        <line x1={sBarX} y1={srcEnd.y - 6} x2={sBarX} y2={srcEnd.y + 6} />
      ) : (
        <>
          <line x1={sBarX} y1={srcEnd.y} x2={srcEnd.x} y2={srcEnd.y - 6.5} />
          <line x1={sBarX} y1={srcEnd.y} x2={srcEnd.x} y2={srcEnd.y + 6.5} />
          <line x1={sBarX} y1={srcEnd.y - 5.5} x2={sBarX} y2={srcEnd.y + 5.5} />
        </>
      )}
    </g>
  );
}

function accessLevelMeta(level: PgERTable['roleAccessLevel']) {
  switch (level) {
    case 'owner_or_super':
      return { label: 'OWNER / SUPER', cls: 'erd-acc-rw' };
    case 'read_write':
      return { label: 'READ + WRITE', cls: 'erd-acc-rw' };
    case 'read_only':
      return { label: 'READ ONLY', cls: 'erd-acc-ro' };
    case 'partial':
      return { label: 'RLS / PARTIAL', cls: 'erd-acc-partial' };
    default:
      return { label: 'NO ACCESS', cls: 'erd-acc-none' };
  }
}

export const SchemaErDiagram: React.FC<SchemaErDiagramProps> = ({
  role,
  activeDatabase,
  onAddOp,
  globalSearch,
  refreshKey = 0,
}) => {
  const [graph, setGraph] = useState<PgERGraph | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // View & Filter Controls
  const [selectedSchema, setSelectedSchema] = useState<string>('all');
  const [localSearch, setLocalSearch] = useState<string>('');
  const [density, setDensity] = useState<ERDensity>('standard');
  const [layoutMode, setLayoutMode] = useState<ERLayoutMode>('hierarchical');
  const [showRbacOverlay, setShowRbacOverlay] = useState<boolean>(true);
  const [onlyConnected, setOnlyConnected] = useState<boolean>(false);
  const [onlyAccessible, setOnlyAccessible] = useState<boolean>(false);
  const [onlyUnindexedFk, setOnlyUnindexedFk] = useState<boolean>(false);
  const [focusState, setFocusState] = useState<{ tableId: string; hops: 1 | 2 } | null>(null);

  // Canvas & Positions
  const [positions, setPositions] = useState<Record<string, ERBox>>({});
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 24, y: 24 });
  const [zoom, setZoom] = useState<number>(0.92);
  const [selectedTableId, setSelectedTableId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const worldRef = useRef<HTMLDivElement | null>(null);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const panRef = useRef(pan);
  panRef.current = pan;
  const dragRef = useRef<
    | { kind: 'pan'; startX: number; startY: number; origPanX: number; origPanY: number }
    | { kind: 'node'; tableId: string; startX: number; startY: number; origX: number; origY: number }
    | null
  >(null);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    setTimeout(() => setToastMsg((prev) => (prev === msg ? null : prev)), 2500);
  }, []);

  const fetchGraph = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = (await GetPgSchemaERGraph(role.name)) as unknown as PgERGraph;
      setGraph(data);
    } catch (e: any) {
      setError(e?.message || String(e));
    } finally {
      setLoading(false);
    }
  }, [role.name, activeDatabase, refreshKey]);

  useEffect(() => {
    fetchGraph();
  }, [fetchGraph]);

  // Reset schema filter / focus only when database changes
  useEffect(() => {
    setSelectedSchema('all');
    setFocusState(null);
    setSelectedTableId(null);
    setSelectedEdgeId(null);
  }, [activeDatabase]);

  // Visible tables after schema, search, focus & quick filter toggles
  const { visibleTables, visibleRelations } = useMemo(() => {
    if (!graph) return { visibleTables: [] as PgERTable[], visibleRelations: [] as PgERRelation[] };
    const allTables = graph.tables ?? [];
    const allRels = graph.relations ?? [];

    const connectedIds = new Set<string>();
    const unindexedTableIds = new Set<string>();
    for (const r of allRels) {
      connectedIds.add(r.sourceTable);
      connectedIds.add(r.targetTable);
      if (!r.isIndexedFk) {
        unindexedTableIds.add(r.sourceTable);
        unindexedTableIds.add(r.targetTable);
      }
    }

    const focusSet = focusState
      ? getNeighborhoodIds(focusState.tableId, allRels, focusState.hops)
      : null;

    const q = (localSearch || globalSearch).trim().toLowerCase();

    const filtered = allTables.filter((t) => {
      if (selectedSchema !== 'all' && t.schema !== selectedSchema) return false;
      if (focusSet && !focusSet.has(t.id)) return false;
      if (onlyConnected && !connectedIds.has(t.id)) return false;
      if (onlyAccessible && t.roleAccessLevel === 'none') return false;
      if (onlyUnindexedFk && !unindexedTableIds.has(t.id)) return false;
      if (q) {
        const inTable = `${t.schema}.${t.name} ${t.owner}`.toLowerCase().includes(q);
        const inCol = t.columns.some(
          (c) => c.name.toLowerCase().includes(q) || c.dataType.toLowerCase().includes(q),
        );
        if (!inTable && !inCol) return false;
      }
      return true;
    });

    const visibleIdSet = new Set(filtered.map((t) => t.id));
    const filteredRels = allRels.filter(
      (r) =>
        visibleIdSet.has(r.sourceTable) &&
        visibleIdSet.has(r.targetTable) &&
        (!onlyUnindexedFk || !r.isIndexedFk),
    );

    return { visibleTables: filtered, visibleRelations: filteredRels };
  }, [
    graph,
    selectedSchema,
    focusState,
    onlyConnected,
    onlyAccessible,
    onlyUnindexedFk,
    localSearch,
    globalSearch,
  ]);

  const handleFitView = useCallback((boxesOverride?: Record<string, ERBox>) => {
    const boxes = boxesOverride || positions;
    const vp = viewportRef.current;
    if (!vp || Object.keys(boxes).length === 0) {
      setPan({ x: 24, y: 24 });
      setZoom(0.92);
      return;
    }
    const bounds = getGraphBounds(boxes);
    const vpW = vp.clientWidth;
    const vpH = vp.clientHeight;
    if (vpW <= 0 || vpH <= 0) return;

    const scale = Math.max(0.28, Math.min(1.05, Math.min((vpW - 48) / bounds.width, (vpH - 48) / bounds.height)));
    setZoom(Number(scale.toFixed(2)));
    setPan({
      x: Math.round((vpW - bounds.width * scale) / 2 - bounds.minX * scale + 24),
      y: Math.round((vpH - bounds.height * scale) / 2 - bounds.minY * scale + 24),
    });
  }, [positions]);

  const recomputeLayout = useCallback(
    (fit = true) => {
      const next = computeERLayout(visibleTables, visibleRelations, layoutMode, density);
      setPositions(next);
      if (fit) {
        setTimeout(() => handleFitView(next), 10);
      }
    },
    [visibleTables, visibleRelations, layoutMode, density, handleFitView],
  );

  // Auto-recompute layout when filters, mode, or loaded database change
  const visibleFingerprint = useMemo(
    () => `${graph?.database || ''}:${layoutMode}:${visibleTables.map((t) => t.id).join(',')}`,
    [graph?.database, layoutMode, visibleTables],
  );
  useEffect(() => {
    recomputeLayout(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleFingerprint]);

  // Adjust card height cleanly when density changes without scrambling dragged x/y
  useEffect(() => {
    setPositions((prev) => {
      const next: Record<string, ERBox> = {};
      for (const t of visibleTables) {
        const cur = prev[t.id];
        const h = estimateCardHeight(t, density);
        if (cur) next[t.id] = { ...cur, height: h };
      }
      return next;
    });
  }, [density, visibleTables]);

  // Dragging & Panning listeners
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const d = dragRef.current;
      if (!d) return;
      if (d.kind === 'pan') {
        setPan({
          x: d.origPanX + (e.clientX - d.startX),
          y: d.origPanY + (e.clientY - d.startY),
        });
      } else if (d.kind === 'node') {
        const dx = (e.clientX - d.startX) / zoom;
        const dy = (e.clientY - d.startY) / zoom;
        setPositions((prev) => {
          const cur = prev[d.tableId];
          if (!cur) return prev;
          return {
            ...prev,
            [d.tableId]: {
              ...cur,
              x: Math.round(d.origX + dx),
              y: Math.round(d.origY + dy),
            },
          };
        });
      }
    };
    const onUp = () => {
      dragRef.current = null;
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [zoom]);

  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;

    const onWheel = (e: WheelEvent) => {
      // Prevent WebView2 / browser native Ctrl+Wheel or trackpad pinch page zoom
      e.preventDefault();
      e.stopPropagation();

      if (e.deltaY === 0) return;

      const curZoom = zoomRef.current;
      const curPan = panRef.current;
      const rect = vp.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;

      // Smooth exponential zoom for both mouse wheel ticks and fine trackpad/pinch deltas
      const intensity = e.ctrlKey ? 0.008 : 0.0022;
      const delta = Math.max(-120, Math.min(120, e.deltaY));
      const factor = Math.exp(-delta * intensity);
      const nextZoom = Number(Math.max(0.25, Math.min(2.2, curZoom * factor)).toFixed(3));
      if (nextZoom === curZoom) return;

      const worldX = (mx - curPan.x) / curZoom;
      const worldY = (my - curPan.y) / curZoom;

      setZoom(nextZoom);
      setPan({
        x: Math.round(mx - worldX * nextZoom),
        y: Math.round(my - worldY * nextZoom),
      });
    };

    vp.addEventListener('wheel', onWheel, { passive: false });
    return () => vp.removeEventListener('wheel', onWheel);
  }, [Boolean(graph)]);

  // Precompute parallel edge grouping so multi-FK edges between same table pair separate cleanly
  const edgeGeometries = useMemo(() => {
    const pairTotals = new Map<string, number>();
    const pairCursor = new Map<string, number>();
    for (const r of visibleRelations) {
      const pairKey = [r.sourceTable, r.targetTable].sort().join('<->');
      pairTotals.set(pairKey, (pairTotals.get(pairKey) || 0) + 1);
    }

    return visibleRelations
      .map((rel) => {
        const srcBox = positions[rel.sourceTable];
        const tgtBox = positions[rel.targetTable];
        if (!srcBox || !tgtBox) return null;
        const pairKey = [rel.sourceTable, rel.targetTable].sort().join('<->');
        const idx = pairCursor.get(pairKey) || 0;
        pairCursor.set(pairKey, idx + 1);
        const total = pairTotals.get(pairKey) || 1;
        return {
          rel,
          geom: computeEdgeGeometry(rel, srcBox, tgtBox, idx, total),
        };
      })
      .filter(Boolean) as Array<{ rel: PgERRelation; geom: ReturnType<typeof computeEdgeGeometry> }>;
  }, [visibleRelations, positions]);

  const bounds = useMemo(() => getGraphBounds(positions), [positions]);

  const selectedTable = useMemo(
    () => visibleTables.find((t) => t.id === selectedTableId) || graph?.tables.find((t) => t.id === selectedTableId) || null,
    [visibleTables, graph?.tables, selectedTableId],
  );
  const selectedEdge = useMemo(
    () => visibleRelations.find((r) => r.id === selectedEdgeId) || null,
    [visibleRelations, selectedEdgeId],
  );

  // Stage DDL helpers
  const stageGrantOnTable = (tableId: string, privileges: string[]) => {
    for (const priv of privileges) {
      onAddOp({
        type: 'GRANT',
        privilege: priv,
        objectType: 'TABLE',
        objectName: tableId,
        grantee: role.name,
      });
    }
    showToast(`Staged GRANT ${privileges.join(', ')} ON ${tableId} → ${role.name}`);
  };

  const stageGrantSelectWithParents = (tableId: string) => {
    if (!graph) return;
    const chain = collectParentChainIds(tableId, graph.relations);
    const tblById = new Map(graph.tables.map((t) => [t.id, t]));
    const schemas = new Set<string>();
    let count = 0;

    for (const tid of chain) {
      const t = tblById.get(tid);
      if (t) schemas.add(t.schema);
      onAddOp({
        type: 'GRANT',
        privilege: 'SELECT',
        objectType: 'TABLE',
        objectName: tid,
        grantee: role.name,
      });
      count++;
    }
    for (const sc of schemas) {
      onAddOp({
        type: 'GRANT',
        privilege: 'USAGE',
        objectType: 'SCHEMA',
        objectName: sc,
        grantee: role.name,
      });
    }
    showToast(`Staged GRANT SELECT (+ schema USAGE) for ${count} table(s) including FK parents`);
  };

  const stageRevokeAllOnTable = (tableId: string) => {
    onAddOp({
      type: 'REVOKE',
      privilege: 'ALL',
      objectType: 'TABLE',
      objectName: tableId,
      grantee: role.name,
    });
    showToast(`Staged REVOKE ALL ON ${tableId} FROM ${role.name}`);
  };

  // Exports
  const triggerDownload = (dataUrl: string, filename: string) => {
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const handleExportImage = async (fmt: 'png' | 'svg') => {
    setExportOpen(false);
    const el = worldRef.current;
    if (!el) return;
    const bgColor = document.documentElement.classList.contains('light-theme') || document.body.classList.contains('light-theme')
      ? '#f1f5f9'
      : '#090d16';
    const w = Math.max(800, bounds.maxX + 60);
    const h = Math.max(600, bounds.maxY + 60);
    try {
      const opts = {
        backgroundColor: bgColor,
        width: w,
        height: h,
        style: {
          transform: 'none',
          width: `${w}px`,
          height: `${h}px`,
        },
      };
      const url = fmt === 'png' ? await toPng(el, opts) : await toSvg(el, opts);
      triggerDownload(url, `planiq_erd_${graph?.database || 'db'}.${fmt}`);
      showToast(`Exported ${fmt.toUpperCase()} ER Diagram`);
    } catch (e: any) {
      showToast(`Export failed: ${e?.message || e}`);
    }
  };

  const handleCopyTextExport = (kind: 'mermaid' | 'dbml') => {
    setExportOpen(false);
    const txt =
      kind === 'mermaid'
        ? generateMermaidERD(visibleTables, visibleRelations)
        : generateDBML(visibleTables, visibleRelations);
    navigator?.clipboard?.writeText?.(txt);
    showToast(
      kind === 'mermaid'
        ? `Copied Mermaid erDiagram (${visibleTables.length} tables)`
        : `Copied DBML (${visibleTables.length} tables)`,
    );
  };

  const schemaCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const t of graph?.tables ?? []) {
      counts[t.schema] = (counts[t.schema] || 0) + 1;
    }
    return counts;
  }, [graph?.tables]);

  if (loading && !graph) {
    return (
      <div className="erd-empty">
        <RefreshCw size={22} className="pgb-spin" style={{ color: 'var(--accent-cyan)' }} />
        <span>Introspecting PostgreSQL schema relationships &amp; {role.name} permissions…</span>
      </div>
    );
  }

  if (error && !graph) {
    return (
      <div className="erd-empty">
        <AlertTriangle size={24} style={{ color: 'var(--accent-red)' }} />
        <div style={{ fontWeight: 700 }}>Failed to load ER / Schema Map</div>
        <div className="rbac-mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
          {error}
        </div>
        <button type="button" className="rbac-btn rbac-btn-primary" onClick={fetchGraph}>
          <RefreshCw size={13} /> Retry
        </button>
      </div>
    );
  }

  return (
    <div className="erd-root">
      {toastMsg && (
        <div className="pgc-toast">
          <CheckCircle2 size={14} />
          <span>{toastMsg}</span>
        </div>
      )}

      {/* Top Controls Bar */}
      <div className="erd-toolbar">
        <div className="erd-toolbar-row">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span className="erd-stat-chip">
              <Database size={11} />
              <strong className="rbac-mono">{graph?.database || activeDatabase || 'postgres'}</strong>
            </span>
            <span className="erd-stat-chip">
              <Table2 size={11} />
              <strong>{visibleTables.length}</strong> / {graph?.tables.length ?? 0} Tables
            </span>
            <span className="erd-stat-chip">
              <Link2 size={11} />
              <strong>{visibleRelations.length}</strong> FKs
            </span>
            {(graph?.unindexedFkCount ?? 0) > 0 && (
              <button
                type="button"
                className={`erd-warn-chip ${onlyUnindexedFk ? 'active' : ''}`}
                onClick={() => setOnlyUnindexedFk((v) => !v)}
                title="Click to filter tables with unindexed Foreign Keys"
              >
                <AlertTriangle size={11} />
                <span>{graph?.unindexedFkCount} Unindexed FK</span>
              </button>
            )}
            {(graph?.dependencyGapCount ?? 0) > 0 && (
              <span
                className="erd-danger-chip"
                title={`Tables where ${role.name} has access, but lacks SELECT on a referenced FK parent table`}
              >
                <ShieldAlert size={11} />
                <span>{graph?.dependencyGapCount} Join Gap(s)</span>
              </span>
            )}
          </div>

          <div className="erd-search-box">
            <Search size={12} />
            <input
              type="text"
              value={localSearch}
              onChange={(e) => setLocalSearch(e.target.value)}
              placeholder="Search table, column, dtype…"
            />
            {localSearch && (
              <button type="button" className="pgc-icon-btn" onClick={() => setLocalSearch('')}>
                <X size={11} />
              </button>
            )}
          </div>

          {/* Detail Density */}
          <div className="pgc-seg-group" title="Column detail density">
            {(['keys', 'standard', 'full'] as ERDensity[]).map((d) => (
              <button
                key={d}
                type="button"
                className={`pgc-seg-btn ${density === d ? 'active' : ''}`}
                style={{ fontSize: 11, padding: '3px 8px' }}
                onClick={() => setDensity(d)}
              >
                {d === 'keys' ? 'Keys' : d === 'standard' ? 'Standard' : 'Full'}
              </button>
            ))}
          </div>

          {/* Layout Mode */}
          <div className="pgc-seg-group" title="Auto-layout strategy">
            <button
              type="button"
              className={`pgc-seg-btn ${layoutMode === 'hierarchical' ? 'active' : ''}`}
              style={{ fontSize: 11, padding: '3px 8px' }}
              onClick={() => setLayoutMode('hierarchical')}
            >
              FK Flow
            </button>
            <button
              type="button"
              className={`pgc-seg-btn ${layoutMode === 'schema' ? 'active' : ''}`}
              style={{ fontSize: 11, padding: '3px 8px' }}
              onClick={() => setLayoutMode('schema')}
            >
              By Schema
            </button>
          </div>

          {/* Zoom & Actions */}
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <button
              type="button"
              className="rbac-btn"
              style={{ padding: '4px 7px' }}
              onClick={() => setZoom((z) => Number(Math.max(0.25, z - 0.12).toFixed(2)))}
              title="Zoom Out"
            >
              <ZoomOut size={12} />
            </button>
            <span className="rbac-mono" style={{ fontSize: 11, minWidth: 38, textAlign: 'center' }}>
              {Math.round(zoom * 100)}%
            </span>
            <button
              type="button"
              className="rbac-btn"
              style={{ padding: '4px 7px' }}
              onClick={() => setZoom((z) => Number(Math.min(2.0, z + 0.12).toFixed(2)))}
              title="Zoom In"
            >
              <ZoomIn size={12} />
            </button>
            <button
              type="button"
              className="rbac-btn"
              style={{ padding: '4px 8px', fontSize: 11 }}
              onClick={() => handleFitView()}
              title="Fit diagram to viewport"
            >
              <Maximize2 size={12} /> Fit
            </button>
            <button
              type="button"
              className="rbac-btn"
              style={{ padding: '4px 8px', fontSize: 11 }}
              onClick={() => recomputeLayout(true)}
              title="Snap all dragged cards back into clean auto-layout"
            >
              <Sparkles size={12} /> Auto-Layout
            </button>
            <button
              type="button"
              className="rbac-btn"
              style={{ padding: '4px 8px', fontSize: 11 }}
              onClick={fetchGraph}
              title="Refresh ER Graph from PostgreSQL"
            >
              <RefreshCw size={12} className={loading ? 'pgb-spin' : ''} />
            </button>

            <div style={{ position: 'relative' }}>
              <button
                type="button"
                className="rbac-btn rbac-btn-primary"
                style={{ padding: '4px 9px', fontSize: 11 }}
                onClick={() => setExportOpen((v) => !v)}
              >
                <Download size={12} />
                <span>Export</span>
                <ChevronDown size={11} />
              </button>
              {exportOpen && (
                <div className="pgc-export-menu" onMouseLeave={() => setExportOpen(false)}>
                  <button type="button" onClick={() => handleExportImage('png')}>
                    <Download size={12} /> Export PNG Image
                  </button>
                  <button type="button" onClick={() => handleExportImage('svg')}>
                    <Download size={12} /> Export Vector SVG
                  </button>
                  <button type="button" onClick={() => handleCopyTextExport('mermaid')}>
                    <Copy size={12} /> Copy Mermaid erDiagram
                  </button>
                  <button type="button" onClick={() => handleCopyTextExport('dbml')}>
                    <Copy size={12} /> Copy DBML
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Second Row: Schema Pills + RBAC Overlay Toggles */}
        <div className="erd-toolbar-row">
          <div className="erd-schema-pills">
            <button
              type="button"
              className={`erd-schema-pill ${selectedSchema === 'all' ? 'active' : ''}`}
              onClick={() => setSelectedSchema('all')}
            >
              All Schemas ({graph?.tables.length ?? 0})
            </button>
            {(graph?.schemas ?? []).map((sc) => (
              <button
                key={sc}
                type="button"
                className={`erd-schema-pill rbac-mono ${selectedSchema === sc ? 'active' : ''}`}
                onClick={() => setSelectedSchema(sc)}
              >
                {sc} ({schemaCounts[sc] || 0})
              </button>
            ))}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginLeft: 'auto' }}>
            <label className="pgc-inline-check" style={{ fontSize: 11 }}>
              <input
                type="checkbox"
                checked={showRbacOverlay}
                onChange={(e) => setShowRbacOverlay(e.target.checked)}
              />
              <Shield size={11} style={{ color: 'var(--accent-cyan)' }} />
              <span>RBAC Overlay ({role.name})</span>
            </label>
            <label className="pgc-inline-check" style={{ fontSize: 11 }}>
              <input
                type="checkbox"
                checked={onlyConnected}
                onChange={(e) => setOnlyConnected(e.target.checked)}
              />
              <span>Connected Only</span>
            </label>
            <label className="pgc-inline-check" style={{ fontSize: 11 }}>
              <input
                type="checkbox"
                checked={onlyAccessible}
                onChange={(e) => setOnlyAccessible(e.target.checked)}
              />
              <span>Role Accessible</span>
            </label>

            {showRbacOverlay && (
              <div className="erd-rbac-legend">
                <span className="erd-leg-dot rw">R/W</span>
                <span className="erd-leg-dot ro">Read</span>
                <span className="erd-leg-dot partial">RLS/Col</span>
                <span className="erd-leg-dot none">Locked</span>
              </div>
            )}
          </div>
        </div>

        {focusState && (
          <div className="erd-focus-banner">
            <Focus size={13} />
            <span>
              Neighborhood Focus ({focusState.hops}-hop) around{' '}
              <strong className="rbac-mono">{focusState.tableId}</strong> — showing{' '}
              {visibleTables.length} related table(s)
            </span>
            <button
              type="button"
              className="rbac-btn"
              style={{ marginLeft: 'auto', padding: '2px 8px', fontSize: 11 }}
              onClick={() => setFocusState(null)}
            >
              Show All Tables
            </button>
          </div>
        )}
      </div>

      {/* Main Split: Interactive Canvas + Optional Right Inspector */}
      <div className="erd-body">
        <div
          ref={viewportRef}
          className="erd-canvas-viewport"
          onMouseDown={(e) => {
            if ((e.target as HTMLElement).closest('.erd-table-card, .erd-edge-hit, .erd-minimap')) return;
            dragRef.current = {
              kind: 'pan',
              startX: e.clientX,
              startY: e.clientY,
              origPanX: pan.x,
              origPanY: pan.y,
            };
          }}
        >
          <div
            ref={worldRef}
            className="erd-canvas-world"
            style={{
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              transformOrigin: '0 0',
              width: Math.max(1200, bounds.maxX + 120),
              height: Math.max(900, bounds.maxY + 120),
            }}
          >
            {/* SVG Relationship Edges + Crow's Foot Markers */}
            <svg
              className="erd-svg-layer"
              width={Math.max(1200, bounds.maxX + 120)}
              height={Math.max(900, bounds.maxY + 120)}
            >
              {edgeGeometries.map(({ rel, geom }) => {
                const isSelected = selectedEdgeId === rel.id;
                const isHovered = hoveredEdgeId === rel.id;
                const relatedToSelectedTable =
                  selectedTableId &&
                  (rel.sourceTable === selectedTableId || rel.targetTable === selectedTableId);

                let stroke = 'var(--border-medium)';
                if (!rel.isIndexedFk) stroke = '#f59e0b';
                if (relatedToSelectedTable) stroke = '#38bdf8';
                if (isSelected || isHovered) stroke = '#2563eb';

                const strokeWidth = isSelected || isHovered || relatedToSelectedTable ? 2.4 : 1.5;

                return (
                  <g
                    key={rel.id}
                    className="erd-edge-hit"
                    style={{ cursor: 'pointer' }}
                    onMouseEnter={() => setHoveredEdgeId(rel.id)}
                    onMouseLeave={() => setHoveredEdgeId(null)}
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelectedEdgeId(rel.id);
                      setSelectedTableId(null);
                    }}
                  >
                    {/* Wide invisible hit target */}
                    <path d={geom.path} stroke="transparent" strokeWidth={12} fill="none" />
                    <path
                      d={geom.path}
                      stroke={stroke}
                      strokeWidth={strokeWidth}
                      strokeDasharray={!rel.isIndexedFk ? '5 4' : undefined}
                      fill="none"
                    />
                    {renderCrowFootMarkers(rel, geom.srcEnd, geom.tgtEnd, stroke)}

                    {(isSelected || isHovered || relatedToSelectedTable || !rel.isIndexedFk) && (
                      <g transform={`translate(${geom.labelX}, ${geom.labelY})`}>
                        <rect
                          x={-28}
                          y={-10}
                          width={56}
                          height={20}
                          rx={5}
                          className={`erd-edge-label-bg ${!rel.isIndexedFk ? 'unindexed' : ''}`}
                        />
                        <text
                          textAnchor="middle"
                          dominantBaseline="central"
                          className="erd-edge-label-txt"
                        >
                          {rel.cardinality}
                          {!rel.isIndexedFk ? ' !' : ''}
                        </text>
                      </g>
                    )}
                  </g>
                );
              })}
            </svg>

            {/* Table Nodes */}
            {visibleTables.map((tbl) => {
              const box = positions[tbl.id];
              if (!box) return null;
              const visCols = getVisibleColumns(tbl, density);
              const isSelected = selectedTableId === tbl.id;
              const acc = accessLevelMeta(tbl.roleAccessLevel);
              const hasGap = (tbl.dependencyGaps?.length ?? 0) > 0;

              return (
                <div
                  key={tbl.id}
                  className={`erd-table-card ${showRbacOverlay ? acc.cls : ''} ${isSelected ? 'selected' : ''}`}
                  style={{
                    left: box.x,
                    top: box.y,
                    width: CARD_WIDTH,
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                    setSelectedTableId(tbl.id);
                    setSelectedEdgeId(null);
                  }}
                >
                  {/* Draggable Header */}
                  <div
                    className="erd-card-header"
                    onMouseDown={(e) => {
                      e.stopPropagation();
                      dragRef.current = {
                        kind: 'node',
                        tableId: tbl.id,
                        startX: e.clientX,
                        startY: e.clientY,
                        origX: box.x,
                        origY: box.y,
                      };
                    }}
                  >
                    <div className="erd-card-title-row">
                      <span className="erd-card-title rbac-mono" title={`${tbl.schema}.${tbl.name}`}>
                        <span className="erd-card-schema">{tbl.schema}.</span>
                        {tbl.name}
                      </span>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 3, flexShrink: 0 }}>
                        {hasGap && showRbacOverlay && (
                          <span className="erd-mini-badge gap" title={tbl.dependencyGaps!.join('\n')}>
                            <AlertTriangle size={10} /> GAP
                          </span>
                        )}
                        {tbl.isJunctionTable && (
                          <span className="erd-mini-badge m2n" title="Detected M:N Junction / Bridge Table">
                            M:N
                          </span>
                        )}
                        {tbl.rlsEnabled && (
                          <span className="erd-mini-badge rls" title={`Row-Level Security Enabled (${tbl.rlsPolicyCount} policies)`}>
                            RLS
                          </span>
                        )}
                        {!tbl.hasPk && (
                          <span className="erd-mini-badge nopk" title="Table has no Primary Key">
                            NO PK
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="erd-card-sub">
                      <span>~{formatERRowCount(tbl.rowEstimate)} rows</span>
                      <span>· {formatERBytes(tbl.sizeBytes)}</span>
                      {tbl.partitionCount > 0 && <span>· {tbl.partitionCount} parts</span>}
                      {showRbacOverlay && (
                        <span className="erd-card-acc-lbl">{acc.label}</span>
                      )}
                    </div>
                  </div>

                  {/* Columns */}
                  <div className="erd-card-cols">
                    {visCols.map((col) => (
                      <div
                        key={col.name}
                        className={`erd-col-row ${
                          showRbacOverlay && !col.roleCanSelect && tbl.roleAccessLevel === 'partial'
                            ? 'dimmed'
                            : ''
                        }`}
                        title={col.comment ? `${col.name}: ${col.comment}` : undefined}
                      >
                        <span className="erd-col-badges">
                          {col.isPk && <span className="erd-k pk">PK</span>}
                          {col.isFk && <span className="erd-k fk">FK</span>}
                          {!col.isPk && col.isUnique && <span className="erd-k uq">UQ</span>}
                          {!col.isPk && !col.isFk && !col.isUnique && col.isIndexed && (
                            <span className="erd-k idx">IX</span>
                          )}
                        </span>
                        <span className="erd-col-name rbac-mono">{col.name}</span>
                        <span className="erd-col-type rbac-mono">
                          {col.dataType}
                          {!col.isNullable && <span className="erd-nn"> NN</span>}
                        </span>
                        {showRbacOverlay && (
                          <span
                            className={`erd-priv-dot ${
                              col.roleCanUpdate || col.roleCanInsert
                                ? 'rw'
                                : col.roleCanSelect
                                  ? 'ro'
                                  : 'none'
                            }`}
                            title={
                              col.roleCanUpdate || col.roleCanInsert
                                ? `${role.name}: Read + Write`
                                : col.roleCanSelect
                                  ? `${role.name}: SELECT`
                                  : `${role.name}: No column access`
                            }
                          />
                        )}
                      </div>
                    ))}
                    {density === 'keys' && tbl.columns.length > visCols.length && (
                      <div className="erd-col-more">
                        +{tbl.columns.length - visCols.length} more column(s)
                      </div>
                    )}
                  </div>

                  {density === 'full' && (tbl.indexes.length > 0 || tbl.checkConstraints.length > 0) && (
                    <div className="erd-card-footer">
                      <span>{tbl.indexes.length} index(es)</span>
                      {tbl.checkConstraints.length > 0 && (
                        <span>· {tbl.checkConstraints.length} check(s)</span>
                      )}
                      <span>· owner: {tbl.owner}</span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Minimap */}
          {visibleTables.length > 0 && (
            <div className="erd-minimap" title="ER Diagram Overview Minimap">
              <svg width="160" height="108" viewBox={`${bounds.minX - 20} ${bounds.minY - 20} ${bounds.width + 40} ${bounds.height + 40}`}>
                {edgeGeometries.map(({ rel, geom }) => (
                  <path
                    key={`mm-${rel.id}`}
                    d={geom.path}
                    stroke={!rel.isIndexedFk ? '#f59e0b' : 'var(--border-medium)'}
                    strokeWidth={8}
                    fill="none"
                  />
                ))}
                {visibleTables.map((t) => {
                  const b = positions[t.id];
                  if (!b) return null;
                  return (
                    <rect
                      key={`mm-n-${t.id}`}
                      x={b.x}
                      y={b.y}
                      width={b.width}
                      height={b.height}
                      rx={14}
                      fill={selectedTableId === t.id ? '#38bdf8' : 'var(--accent-blue)'}
                      opacity={0.75}
                    />
                  );
                })}
              </svg>
            </div>
          )}
        </div>

        {/* Right-Hand Inspector Drawer (Table or Edge) */}
        {(selectedTable || selectedEdge) && (
          <aside className="erd-inspector">
            {selectedTable && (
              <>
                <div className="erd-insp-head">
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontSize: 10.5, fontWeight: 700, color: 'var(--text-muted)' }}>
                      {selectedTable.kind} · Owner: {selectedTable.owner}
                    </div>
                    <div className="erd-insp-title rbac-mono">
                      {selectedTable.schema}.{selectedTable.name}
                    </div>
                    {selectedTable.comment && (
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 3 }}>
                        {selectedTable.comment}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    className="pgc-icon-btn"
                    onClick={() => setSelectedTableId(null)}
                  >
                    <X size={15} />
                  </button>
                </div>

                <div className="erd-insp-body">
                  {/* Neighborhood Focus Controls */}
                  <div className="erd-insp-section">
                    <div className="erd-insp-label">
                      <Focus size={12} /> Neighborhood Focus
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className={`rbac-btn ${focusState?.tableId === selectedTable.id && focusState.hops === 1 ? 'rbac-btn-primary' : ''}`}
                        style={{ fontSize: 11, padding: '4px 9px' }}
                        onClick={() => setFocusState({ tableId: selectedTable.id, hops: 1 })}
                      >
                        Focus 1-Hop
                      </button>
                      <button
                        type="button"
                        className={`rbac-btn ${focusState?.tableId === selectedTable.id && focusState.hops === 2 ? 'rbac-btn-primary' : ''}`}
                        style={{ fontSize: 11, padding: '4px 9px' }}
                        onClick={() => setFocusState({ tableId: selectedTable.id, hops: 2 })}
                      >
                        Focus 2-Hop
                      </button>
                      {focusState && (
                        <button
                          type="button"
                          className="rbac-btn"
                          style={{ fontSize: 11, padding: '4px 9px' }}
                          onClick={() => setFocusState(null)}
                        >
                          Reset
                        </button>
                      )}
                    </div>
                  </div>

                  {/* RBAC Posture & Dependency Gaps */}
                  <div className="erd-insp-section">
                    <div className="erd-insp-label">
                      <Shield size={12} /> RBAC Access ({role.name})
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                      <span className={`erd-mini-badge ${accessLevelMeta(selectedTable.roleAccessLevel).cls}`}>
                        {accessLevelMeta(selectedTable.roleAccessLevel).label}
                      </span>
                      {selectedTable.rolePrivileges.length > 0 ? (
                        selectedTable.rolePrivileges.map((p) => (
                          <span key={p} className="pgc-cat-pill">
                            {p}
                          </span>
                        ))
                      ) : (
                        <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                          <Lock size={11} style={{ verticalAlign: '-1px', marginRight: 4 }} />
                          No direct or inherited table grants
                        </span>
                      )}
                    </div>

                    {(selectedTable.dependencyGaps?.length ?? 0) > 0 && (
                      <div className="pgc-warn-banner" style={{ marginTop: 8, flexDirection: 'column', alignItems: 'flex-start' }}>
                        <div style={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 5 }}>
                          <AlertTriangle size={13} /> FK Join Dependency Gap Detected
                        </div>
                        {selectedTable.dependencyGaps!.map((g, i) => (
                          <div key={i} style={{ fontSize: 11 }}>
                            • {g}
                          </div>
                        ))}
                      </div>
                    )}

                    {/* 1-Click Grant Staging */}
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 10 }}>
                      <button
                        type="button"
                        className="rbac-btn"
                        style={{ justifyContent: 'flex-start', fontSize: 11.5 }}
                        onClick={() => stageGrantOnTable(selectedTable.id, ['SELECT'])}
                      >
                        <Eye size={12} /> + Stage GRANT SELECT to {role.name}
                      </button>
                      <button
                        type="button"
                        className="rbac-btn rbac-btn-primary"
                        style={{ justifyContent: 'flex-start', fontSize: 11.5 }}
                        onClick={() => stageGrantSelectWithParents(selectedTable.id)}
                      >
                        <Network size={12} /> + Stage GRANT SELECT (+ FK Parent Tables)
                      </button>
                      <button
                        type="button"
                        className="rbac-btn"
                        style={{ justifyContent: 'flex-start', fontSize: 11.5 }}
                        onClick={() =>
                          stageGrantOnTable(selectedTable.id, ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
                        }
                      >
                        <Key size={12} /> + Stage Read/Write (SELECT, INS, UPD, DEL)
                      </button>
                      <button
                        type="button"
                        className="rbac-btn rbac-btn-danger"
                        style={{ justifyContent: 'flex-start', fontSize: 11.5 }}
                        onClick={() => stageRevokeAllOnTable(selectedTable.id)}
                      >
                        <Lock size={12} /> + Stage REVOKE ALL ON TABLE
                      </button>
                    </div>
                  </div>

                  {/* Indexes */}
                  <div className="erd-insp-section">
                    <div className="erd-insp-label">
                      <Layers size={12} /> Indexes ({selectedTable.indexes.length})
                    </div>
                    {selectedTable.indexes.length === 0 ? (
                      <div style={{ fontSize: 11.5, color: 'var(--text-dim)' }}>No indexes defined.</div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        {selectedTable.indexes.map((ix) => (
                          <div key={ix.name} className="erd-insp-item">
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                              <strong className="rbac-mono" style={{ fontSize: 11.5 }}>
                                {ix.name}
                              </strong>
                              <span className="pgc-cat-pill">{ix.method}</span>
                              {ix.isPrimary && <span className="erd-k pk">PK</span>}
                              {ix.isUnique && !ix.isPrimary && <span className="erd-k uq">UQ</span>}
                            </div>
                            <div className="rbac-mono" style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 2 }}>
                              ({ix.columns.join(', ')})
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Check Constraints */}
                  {selectedTable.checkConstraints.length > 0 && (
                    <div className="erd-insp-section">
                      <div className="erd-insp-label">
                        Check Constraints ({selectedTable.checkConstraints.length})
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        {selectedTable.checkConstraints.map((chk, i) => (
                          <div key={i} className="erd-insp-item rbac-mono" style={{ fontSize: 10.5 }}>
                            {chk}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </>
            )}

            {selectedEdge && !selectedTable && (
              <>
                <div className="erd-insp-head">
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontSize: 10.5, fontWeight: 700, color: 'var(--text-muted)' }}>
                      FOREIGN KEY RELATIONSHIP ({selectedEdge.cardinality})
                    </div>
                    <div className="erd-insp-title rbac-mono">
                      {selectedEdge.constraintName}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="pgc-icon-btn"
                    onClick={() => setSelectedEdgeId(null)}
                  >
                    <X size={15} />
                  </button>
                </div>

                <div className="erd-insp-body">
                  <div className="erd-insp-section">
                    <div className="erd-insp-label">Column Mapping &amp; Referential Actions</div>
                    <div className="erd-insp-item rbac-mono" style={{ fontSize: 11.5 }}>
                      <div>
                        <strong>Child (FK):</strong> {selectedEdge.sourceTable} ({selectedEdge.sourceColumns.join(', ')})
                      </div>
                      <div style={{ marginTop: 4 }}>
                        <strong>Parent (PK/UQ):</strong> {selectedEdge.targetTable} ({selectedEdge.targetColumns.join(', ')})
                      </div>
                      <div style={{ marginTop: 6, color: 'var(--text-muted)' }}>
                        Cardinality: <strong>{selectedEdge.cardinality}</strong> ·{' '}
                        {selectedEdge.isNullableFk ? 'Nullable FK' : 'NOT NULL FK'} ·{' '}
                        {selectedEdge.isUniqueFk ? 'Unique FK' : 'Non-Unique FK'}
                      </div>
                      <div style={{ marginTop: 4, color: 'var(--text-muted)' }}>
                        ON DELETE <strong>{selectedEdge.onDelete}</strong> · ON UPDATE{' '}
                        <strong>{selectedEdge.onUpdate}</strong>
                      </div>
                    </div>
                  </div>

                  {!selectedEdge.isIndexedFk && (
                    <div className="erd-insp-section">
                      <div className="pgc-warn-banner" style={{ flexDirection: 'column', alignItems: 'flex-start' }}>
                        <div style={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 5 }}>
                          <AlertTriangle size={13} /> Unindexed Foreign Key Warning
                        </div>
                        <div style={{ fontSize: 11.5 }}>
                          No leading index covers{' '}
                          <code className="rbac-mono">({selectedEdge.sourceColumns.join(', ')})</code> on{' '}
                          <code className="rbac-mono">{selectedEdge.sourceTable}</code>. Deletes/updates on{' '}
                          <code className="rbac-mono">{selectedEdge.targetTable}</code> can trigger sequential table
                          scans and lock contention.
                        </div>
                      </div>
                      <pre className="pgb-cli-preview" style={{ marginTop: 8 }}>
                        {buildCreateIndexForFK(selectedEdge)}
                      </pre>
                      <button
                        type="button"
                        className="rbac-btn rbac-btn-primary"
                        style={{ marginTop: 8, fontSize: 11.5 }}
                        onClick={() => {
                          navigator?.clipboard?.writeText?.(buildCreateIndexForFK(selectedEdge));
                          showToast('Copied CREATE INDEX CONCURRENTLY SQL');
                        }}
                      >
                        <Copy size={12} /> Copy Index Fix SQL
                      </button>
                    </div>
                  )}
                </div>
              </>
            )}
          </aside>
        )}
      </div>
    </div>
  );
};

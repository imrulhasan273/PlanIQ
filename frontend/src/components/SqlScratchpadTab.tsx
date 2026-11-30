import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Editor from '@monaco-editor/react';
import {
  Play,
  GitFork,
  Trash2,
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Database,
  Clock,
  Sparkles,
  Bookmark,
  History,
  Download,
  Pin,
  Search,
  X,
} from 'lucide-react';
import { ConnectionStatus } from '../types/livedb';
import {
  GetLiveQueryPlan,
  RunReadOnlySQL,
  GetSqlScratchpadItems,
  SaveSqlScratchpadItem,
  DeleteSqlScratchpadItem,
  SaveTextExportDialog,
} from '../../wailsjs/go/main/App';
import { configdb, livedb } from '../../wailsjs/go/models';
import { formatLocalDateTime } from '../utils/dateTime';

interface SqlScratchpadTabProps {
  liveStatus: ConnectionStatus | null;
  engine: 'sqlserver' | 'postgresql';
  isDark: boolean;
  onVisualizePlan: (content: string, planName: string) => Promise<void>;
  onOpenConnections: () => void;
}

const DEFAULT_PG_SQL = `-- Strictly Read-Only SQL Scratchpad (SELECT / WITH / SHOW / EXPLAIN)
SELECT
  datname,
  numbackends AS active_connections,
  pg_size_pretty(pg_database_size(datname)) AS size
FROM pg_stat_database
WHERE datname NOT LIKE 'template%'
ORDER BY pg_database_size(datname) DESC;`;

const DEFAULT_MSSQL_SQL = `-- Strictly Read-Only SQL Scratchpad (READ UNCOMMITTED)
SELECT TOP 20
  DB_NAME(database_id) AS database_name,
  COUNT(*) AS active_sessions
FROM sys.dm_exec_sessions
WHERE is_user_process = 1
GROUP BY database_id
ORDER BY active_sessions DESC;`;

export const SqlScratchpadTab: React.FC<SqlScratchpadTabProps> = ({
  liveStatus,
  engine,
  isDark,
  onVisualizePlan,
  onOpenConnections,
}) => {
  const isPg = engine === 'postgresql';
  const [sql, setSql] = useState<string>(() => (isPg ? DEFAULT_PG_SQL : DEFAULT_MSSQL_SQL));
  const [hasSelection, setHasSelection] = useState(false);
  const [running, setRunning] = useState(false);
  const [explaining, setExplaining] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<livedb.ReadOnlyQueryResult | null>(null);
  const [exportToast, setExportToast] = useState('');

  // Snippets & History drawer state (SQLite)
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [libraryTab, setLibraryTab] = useState<'snippet' | 'history'>('snippet');
  const [librarySearch, setLibrarySearch] = useState('');
  const [items, setItems] = useState<configdb.SqlScratchpadItem[]>([]);
  const [saveModalOpen, setSaveModalOpen] = useState(false);
  const [snippetTitle, setSnippetTitle] = useState('');

  const editorRef = useRef<any>(null);
  const handleRunRef = useRef<() => void>(() => {});
  const isConnected = Boolean(liveStatus?.connected);

  const loadLibrary = useCallback(async () => {
    try {
      const list = await GetSqlScratchpadItems('', 100);
      setItems(Array.isArray(list) ? list : []);
    } catch {
      // ignore if outside Wails
    }
  }, []);

  useEffect(() => {
    loadLibrary();
  }, [loadLibrary]);

  const getTargetSql = useCallback((): string => {
    const ed = editorRef.current;
    if (ed) {
      const sel = ed.getSelection();
      if (sel && !sel.isEmpty()) {
        const selectedText = ed.getModel()?.getValueInRange(sel) || '';
        if (selectedText.trim()) return selectedText;
      }
    }
    return sql;
  }, [sql]);

  const handleRun = useCallback(async () => {
    if (!isConnected) {
      setError('Not connected to a database. Connect first in Connections.');
      return;
    }
    const queryToRun = getTargetSql();
    if (!queryToRun.trim()) return;
    setRunning(true);
    setError(null);
    try {
      const res = await RunReadOnlySQL(queryToRun);
      setResult(res);

      // Auto-log to SQLite query history
      try {
        const firstLine =
          queryToRun
            .split('\n')
            .map((l) => l.trim())
            .find((l) => l && !l.startsWith('--')) || queryToRun.trim();
        await SaveSqlScratchpadItem(
          new configdb.SqlScratchpadItem({
            id: '',
            kind: 'history',
            title: firstLine.slice(0, 80),
            engine,
            sqlText: queryToRun,
            databaseName: liveStatus?.databaseName || '',
            durationMs: res.durationMs || 0,
            rowCount: res.rowCount || 0,
            pinned: false,
          }),
        );
        loadLibrary();
      } catch {
        // non-fatal history save error
      }
    } catch (err: any) {
      setError(err?.message || String(err));
      setResult(null);
    } finally {
      setRunning(false);
    }
  }, [isConnected, getTargetSql, engine, liveStatus?.databaseName, loadLibrary]);

  handleRunRef.current = handleRun;

  const handleExplain = async () => {
    if (!isConnected) {
      setError('Not connected to a database. Connect first in Connections.');
      return;
    }
    const queryToExplain = getTargetSql();
    setExplaining(true);
    setError(null);
    try {
      const planContent = await GetLiveQueryPlan(queryToExplain);
      if (!planContent) {
        throw new Error('No execution plan returned by server.');
      }
      await onVisualizePlan(
        planContent,
        `Scratchpad Plan (${liveStatus?.databaseName || engine})`,
      );
    } catch (err: any) {
      setError(err?.message || String(err));
    } finally {
      setExplaining(false);
    }
  };

  const handleSaveSnippet = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!snippetTitle.trim() || !sql.trim()) return;
    try {
      await SaveSqlScratchpadItem(
        new configdb.SqlScratchpadItem({
          id: '',
          kind: 'snippet',
          title: snippetTitle.trim(),
          engine,
          sqlText: getTargetSql(),
          databaseName: liveStatus?.databaseName || '',
          pinned: true,
        }),
      );
      setSnippetTitle('');
      setSaveModalOpen(false);
      setLibraryTab('snippet');
      setLibraryOpen(true);
      loadLibrary();
    } catch (err: any) {
      setError(err?.message || 'Failed to save snippet');
    }
  };

  const handleTogglePin = async (item: configdb.SqlScratchpadItem) => {
    try {
      await SaveSqlScratchpadItem(
        new configdb.SqlScratchpadItem({
          ...item,
          pinned: !item.pinned,
        }),
      );
      loadLibrary();
    } catch {
      // ignore
    }
  };

  const handleDeleteItem = async (id: string) => {
    try {
      await DeleteSqlScratchpadItem(id);
      setItems((prev) => prev.filter((it) => it.id !== id));
    } catch {
      // ignore
    }
  };

  const handleExportResults = async (fmt: 'csv' | 'json') => {
    if (!result) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    let content = '';
    if (fmt === 'json') {
      const objRows = result.rows.map((r) => {
        const obj: Record<string, string> = {};
        result.columns.forEach((col, i) => {
          obj[col] = r[i];
        });
        return obj;
      });
      content = JSON.stringify(objRows, null, 2);
    } else {
      const esc = (v: string) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const lines = [
        result.columns.map(esc).join(','),
        ...result.rows.map((r) => r.map(esc).join(',')),
      ];
      content = lines.join('\n');
    }
    try {
      const saved = await SaveTextExportDialog(
        `Export Query Results (${fmt.toUpperCase()})`,
        `planiq-query-${stamp}.${fmt}`,
        `*.${fmt}`,
        content,
      );
      if (saved) {
        setExportToast(`Saved -> ${saved}`);
        setTimeout(() => setExportToast(''), 3000);
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to export results');
    }
  };

  const filteredItems = useMemo(() => {
    const q = librarySearch.trim().toLowerCase();
    return items.filter((it) => {
      if (it.kind !== libraryTab) return false;
      if (!q) return true;
      return it.title.toLowerCase().includes(q) || it.sqlText.toLowerCase().includes(q);
    });
  }, [items, libraryTab, librarySearch]);

  const snippetCount = items.filter((i) => i.kind === 'snippet').length;
  const historyCount = items.filter((i) => i.kind === 'history').length;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', padding: '10px 16px', gap: '10px', overflow: 'hidden' }}>
      {/* Top Toolbar */}
      <div
        className="conn-section-card"
        style={{
          padding: '7px 12px',
          display: 'flex',
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '10px',
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, overflow: 'hidden' }}>
          <Sparkles size={15} color="#38bdf8" style={{ flexShrink: 0 }} />
          <span style={{ fontSize: '13px', fontWeight: 700, color: 'var(--text-main)', whiteSpace: 'nowrap' }}>
            SQL Scratchpad
          </span>
          <span className="rbac-stat-pill" style={{ color: '#10b981', borderColor: 'rgba(16, 185, 129, 0.4)', whiteSpace: 'nowrap' }}>
            Read-Only · 200 cap
          </span>
          {isConnected ? (
            <span
              className="rbac-stat-pill"
              style={{
                color: 'var(--accent-cyan)',
                borderColor: 'rgba(56, 189, 248, 0.4)',
                maxWidth: '210px',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
              title={`${liveStatus?.serverName} / ${liveStatus?.databaseName}`}
            >
              {liveStatus?.serverName} / {liveStatus?.databaseName}
            </span>
          ) : (
            <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenConnections}>
              <Database size={12} />
              <span>Connect Database</span>
            </button>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
          <button
            type="button"
            className={`btn btn-sm ${libraryOpen ? 'btn-primary' : 'btn-secondary'}`}
            style={{ padding: '4px 9px', fontSize: '11.5px' }}
            onClick={() => setLibraryOpen((v) => !v)}
            title="Toggle Saved Snippets & Query History (SQLite)"
          >
            <History size={12} />
            <span>Library ({snippetCount}/{historyCount})</span>
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            style={{ padding: '4px 9px', fontSize: '11.5px' }}
            disabled={!sql.trim()}
            onClick={() => {
              setSnippetTitle('');
              setSaveModalOpen(true);
            }}
            title="Save current SQL (or selection) as a named snippet in SQLite"
          >
            <Bookmark size={12} />
            <span>Save</span>
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            style={{ padding: '4px 9px', fontSize: '11.5px' }}
            onClick={() => setSql(isPg ? DEFAULT_PG_SQL : DEFAULT_MSSQL_SQL)}
          >
            Sample
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            style={{ padding: '4px 9px', fontSize: '11.5px' }}
            onClick={() => {
              setSql('');
              setResult(null);
              setError(null);
            }}
          >
            <Trash2 size={12} />
            <span>Clear</span>
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            style={{ padding: '4px 10px', fontSize: '11.5px' }}
            disabled={!isConnected || explaining || !sql.trim()}
            onClick={handleExplain}
            title="Capture live execution plan and open in Plan Tree Visualizer"
          >
            {explaining ? <Loader2 size={12} className="spin" /> : <GitFork size={12} color="#818cf8" />}
            <span>{explaining ? 'Explaining...' : 'Explain Plan'}</span>
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            style={{ padding: '4px 11px', fontSize: '11.5px' }}
            disabled={!isConnected || running || !sql.trim()}
            onClick={handleRun}
            title="Run highlighted selection or full editor (Cmd+Enter)"
          >
            {running ? <Loader2 size={12} className="spin" /> : <Play size={12} />}
            <span>{running ? 'Running...' : hasSelection ? 'Run Selection (⌘↵)' : 'Run Read-Only (⌘↵)'}</span>
          </button>
        </div>
      </div>

      {/* Main Split: Editor/Results + Optional Snippets/History Drawer */}
      <div style={{ display: 'flex', flex: 1, minHeight: 0, gap: '10px', overflow: 'hidden' }}>
        <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, minHeight: 0, gap: '10px', overflow: 'hidden' }}>
          {/* Monaco SQL Editor */}
          <div
            style={{
              height: '220px',
              minHeight: '150px',
              borderRadius: '9px',
              overflow: 'hidden',
              border: '1px solid var(--border-subtle)',
              flexShrink: 0,
            }}
          >
            <Editor
              height="100%"
              language={isPg ? 'pgsql' : 'sql'}
              theme={isDark ? 'vs-dark' : 'vs'}
              value={sql}
              onChange={(val) => setSql(val ?? '')}
              onMount={(editor, monaco) => {
                editorRef.current = editor;
                editor.onDidChangeCursorSelection(() => {
                  const sel = editor.getSelection();
                  setHasSelection(Boolean(sel && !sel.isEmpty()));
                });
                editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => {
                  handleRunRef.current();
                });
              }}
              options={{
                minimap: { enabled: false },
                fontSize: 13,
                lineNumbers: 'on',
                scrollBeyondLastLine: false,
                wordWrap: 'on',
                automaticLayout: true,
                padding: { top: 10, bottom: 10 },
              }}
            />
          </div>

          {/* Error */}
          {error && (
            <div className="ssh-test-feedback err" style={{ flexShrink: 0 }}>
              <AlertTriangle size={14} style={{ flexShrink: 0 }} />
              <span>{error}</span>
            </div>
          )}

          {/* Results Area */}
          <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: '8px', overflow: 'hidden' }}>
            {result && (
              <>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', fontSize: '11.5px', color: 'var(--text-muted)', flexShrink: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', color: '#10b981', fontWeight: 700 }}>
                      <CheckCircle2 size={13} />
                      {result.rowCount} row{result.rowCount !== 1 ? 's' : ''} returned
                      {result.truncated ? ' (capped at 200)' : ''}
                    </span>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                      <Clock size={12} />
                      {result.durationMs} ms
                    </span>
                    {exportToast && (
                      <span style={{ color: '#38bdf8', fontSize: '11px' }}>{exportToast}</span>
                    )}
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      style={{ padding: '2px 8px', fontSize: '11px' }}
                      onClick={() => handleExportResults('csv')}
                      title="Export result rows as CSV"
                    >
                      <Download size={11} />
                      <span>CSV</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      style={{ padding: '2px 8px', fontSize: '11px' }}
                      onClick={() => handleExportResults('json')}
                      title="Export result rows as JSON"
                    >
                      <Download size={11} />
                      <span>JSON</span>
                    </button>
                  </div>
                </div>

                <div className="rbac-table-wrap" style={{ flex: 1, overflow: 'auto' }}>
                  <table className="rbac-table">
                    <thead>
                      <tr>
                        <th style={{ width: 42, color: 'var(--text-dim)' }}>#</th>
                        {result.columns.map((c, idx) => (
                          <th key={`${c}_${idx}`}>{c}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {result.rows.length === 0 ? (
                        <tr>
                          <td colSpan={result.columns.length + 1} style={{ textAlign: 'center', color: 'var(--text-muted)', padding: '20px' }}>
                            Query succeeded with 0 rows.
                          </td>
                        </tr>
                      ) : (
                        result.rows.map((r, rIdx) => (
                          <tr key={rIdx}>
                            <td style={{ color: 'var(--text-dim)', fontSize: '11px' }}>{rIdx + 1}</td>
                            {r.map((cell, cIdx) => (
                              <td
                                key={cIdx}
                                className="rbac-mono"
                                style={{
                                  fontSize: '11.5px',
                                  color: cell === 'NULL' ? 'var(--text-dim)' : 'var(--text-main)',
                                  fontStyle: cell === 'NULL' ? 'italic' : undefined,
                                  maxWidth: '340px',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                }}
                                title={cell}
                              >
                                {cell}
                              </td>
                            ))}
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </>
            )}

            {!result && !error && (
              <div className="conn-section-card" style={{ flex: 1, alignItems: 'center', justifyContent: 'center', color: 'var(--text-muted)', fontSize: '12.5px' }}>
                Write a read-only query above and press <strong>⌘+Enter</strong> (or click <strong>Run Read-Only</strong>) for results, or <strong>Explain Plan</strong> to visualize its execution tree.
              </div>
            )}
          </div>
        </div>

        {/* Snippets & Query History Sidebar */}
        {libraryOpen && (
          <div
            className="conn-section-card"
            style={{
              width: '300px',
              flexShrink: 0,
              padding: '10px',
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
              overflow: 'hidden',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
              <div style={{ display: 'flex', gap: '4px' }}>
                <button
                  type="button"
                  className={`btn btn-sm ${libraryTab === 'snippet' ? 'btn-primary' : 'btn-secondary'}`}
                  style={{ padding: '3px 8px', fontSize: '11px' }}
                  onClick={() => setLibraryTab('snippet')}
                >
                  <Bookmark size={11} />
                  <span>Snippets ({snippetCount})</span>
                </button>
                <button
                  type="button"
                  className={`btn btn-sm ${libraryTab === 'history' ? 'btn-primary' : 'btn-secondary'}`}
                  style={{ padding: '3px 8px', fontSize: '11px' }}
                  onClick={() => setLibraryTab('history')}
                >
                  <History size={11} />
                  <span>History ({historyCount})</span>
                </button>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm btn-icon"
                onClick={() => setLibraryOpen(false)}
                title="Close library"
              >
                <X size={12} />
              </button>
            </div>

            <div className="conn-search-box" style={{ width: '100%' }}>
              <Search size={12} className="conn-search-icon" />
              <input
                type="text"
                className="conn-search-input"
                placeholder={`Filter ${libraryTab === 'snippet' ? 'snippets' : 'history'}...`}
                value={librarySearch}
                onChange={(e) => setLibrarySearch(e.target.value)}
              />
            </div>

            <div style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '6px' }}>
              {filteredItems.length === 0 ? (
                <div style={{ textAlign: 'center', color: 'var(--text-muted)', fontSize: '11.5px', padding: '20px 8px' }}>
                  {libraryTab === 'snippet' ? 'No saved snippets yet. Click Save to pin a query.' : 'Run a query to record history.'}
                </div>
              ) : (
                filteredItems.map((it) => (
                  <div
                    key={it.id}
                    className="conn-card"
                    style={{ padding: '8px', cursor: 'pointer', gap: '4px' }}
                    onClick={() => setSql(it.sqlText)}
                    title={it.sqlText}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
                      <span
                        style={{
                          fontSize: '11.5px',
                          fontWeight: 600,
                          color: 'var(--text-main)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {it.title}
                      </span>
                      <div style={{ display: 'flex', gap: '4px', flexShrink: 0 }} onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          className="conn-card-action-btn"
                          onClick={() => handleTogglePin(it)}
                          title={it.pinned ? 'Unpin' : 'Pin'}
                        >
                          <Pin size={11} color={it.pinned ? '#38bdf8' : undefined} />
                        </button>
                        <button
                          type="button"
                          className="conn-card-action-btn delete-btn"
                          onClick={() => handleDeleteItem(it.id)}
                          title="Delete"
                        >
                          <Trash2 size={11} />
                        </button>
                      </div>
                    </div>
                    <div className="rbac-mono" style={{ fontSize: '10.5px', color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {it.sqlText.replace(/\s+/g, ' ').trim()}
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '10px', color: 'var(--text-dim)' }}>
                      <span>{it.databaseName || it.engine}</span>
                      <span>
                        {it.kind === 'history' ? `${it.rowCount} rows · ${it.durationMs}ms · ` : ''}
                        {formatLocalDateTime(it.updatedAt, false)}
                      </span>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </div>

      {/* Save Snippet Modal */}
      {saveModalOpen && (
        <div className="ssh-cmd-modal-backdrop" onClick={() => setSaveModalOpen(false)}>
          <form className="ssh-cmd-modal" onClick={(e) => e.stopPropagation()} onSubmit={handleSaveSnippet}>
            <div className="ssh-cmd-modal-head">
              <span>Save SQL Snippet</span>
              <button type="button" className="ssh-console-icon-btn" onClick={() => setSaveModalOpen(false)}>
                <X size={14} />
              </button>
            </div>
            <div className="ssh-cmd-modal-body">
              <div className="ssh-cmd-field">
                <label>Snippet Name</label>
                <input
                  type="text"
                  placeholder="e.g. Top Largest Databases"
                  value={snippetTitle}
                  onChange={(e) => setSnippetTitle(e.target.value)}
                  autoFocus
                />
              </div>
            </div>
            <div className="ssh-cmd-modal-foot">
              <button type="button" className="ssh-cmd-btn-cancel" onClick={() => setSaveModalOpen(false)}>
                Cancel
              </button>
              <button type="submit" className="ssh-cmd-btn-save" disabled={!snippetTitle.trim()}>
                <Bookmark size={13} />
                <span>Save Snippet</span>
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};

import React, { useCallback, useEffect, useState } from 'react';
import {
  Folder,
  File as FileIcon,
  ArrowUp,
  FolderPlus,
  RefreshCw,
  X,
  Server,
  Check,
  AlertTriangle,
} from 'lucide-react';
import { CreateRemoteSSHDir, ListRemoteSSHDir } from '../../../../../wailsjs/go/main/App';
import { livedb } from '../../../../../wailsjs/go/models';

export type RemoteBrowserMode = 'save_file' | 'save_dir' | 'open_file' | 'open_dir';

interface PathLocationToggleProps {
  sshTunneled?: boolean;
  value?: 'local' | 'remote_vps';
  onChange: (next: 'local' | 'remote_vps') => void;
}

export const PathLocationToggle: React.FC<PathLocationToggleProps> = ({
  sshTunneled = false,
  value = 'local',
  onChange,
}) => {
  if (!sshTunneled) return null;
  return (
    <div
      style={{
        display: 'inline-flex',
        borderRadius: 6,
        border: '1px solid var(--border-subtle)',
        background: 'rgba(15, 23, 42, 0.55)',
        padding: 2,
        gap: 2,
      }}
      title="Choose whether the path is on your local Mac or directly on the remote VPS via SSH"
    >
      <button
        type="button"
        onClick={() => onChange('local')}
        style={{
          border: 'none',
          borderRadius: 4,
          padding: '2px 8px',
          fontSize: 10.5,
          fontWeight: 600,
          cursor: 'pointer',
          background: value !== 'remote_vps' ? 'rgba(56, 189, 248, 0.2)' : 'transparent',
          color: value !== 'remote_vps' ? '#7dd3fc' : 'var(--text-muted)',
        }}
      >
        Local Mac
      </button>
      <button
        type="button"
        onClick={() => onChange('remote_vps')}
        style={{
          border: 'none',
          borderRadius: 4,
          padding: '2px 8px',
          fontSize: 10.5,
          fontWeight: 600,
          cursor: 'pointer',
          background: value === 'remote_vps' ? 'rgba(16, 185, 129, 0.22)' : 'transparent',
          color: value === 'remote_vps' ? '#34d399' : 'var(--text-muted)',
        }}
      >
        Remote VPS (SSH)
      </button>
    </div>
  );
};

interface RemotePathBrowserModalProps {
  isOpen: boolean;
  mode: RemoteBrowserMode;
  initialPath?: string;
  defaultFilename?: string;
  title?: string;
  onSelect: (remotePath: string) => void;
  onClose: () => void;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

function parentPosix(p: string): string {
  const clean = (p || '').trim();
  if (!clean || clean === '/' || clean === '~') return clean || '/tmp';
  const idx = clean.lastIndexOf('/');
  if (idx <= 0) return '/';
  return clean.slice(0, idx);
}

export const RemotePathBrowserModal: React.FC<RemotePathBrowserModalProps> = ({
  isOpen,
  mode,
  initialPath,
  defaultFilename = '',
  title,
  onSelect,
  onClose,
}) => {
  const [listing, setListing] = useState<livedb.RemoteDirListing | null>(null);
  const [pathInput, setPathInput] = useState('/tmp');
  const [filename, setFilename] = useState(defaultFilename);
  const [selectedEntry, setSelectedEntry] = useState<livedb.RemoteFileEntry | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [newDirOpen, setNewDirOpen] = useState(false);
  const [newDirName, setNewDirName] = useState('');

  const loadDir = useCallback(async (dir: string) => {
    setLoading(true);
    setError('');
    setSelectedEntry(null);
    try {
      const res = await ListRemoteSSHDir(dir || '~');
      setListing(res);
      setPathInput(res.currentDir);
    } catch (err: any) {
      setError(typeof err === 'string' ? err : err?.message || 'Failed to list remote VPS directory');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    setFilename(defaultFilename);
    setNewDirOpen(false);
    setNewDirName('');
    const init = (initialPath || '').trim();
    const startDir = init
      ? init.endsWith('/') || mode === 'open_dir' || mode === 'save_dir'
        ? init
        : parentPosix(init)
      : '/tmp';
    loadDir(startDir);
  }, [isOpen, initialPath, defaultFilename, mode, loadDir]);

  if (!isOpen) return null;

  const isSaveFile = mode === 'save_file';
  const isDirMode = mode === 'save_dir' || mode === 'open_dir';

  const handleCreateDir = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newDirName.trim() || !listing?.currentDir) return;
    const target = `${listing.currentDir.replace(/\/+$/, '')}/${newDirName.trim()}`;
    try {
      await CreateRemoteSSHDir(target);
      setNewDirOpen(false);
      setNewDirName('');
      await loadDir(target);
    } catch (err: any) {
      setError(typeof err === 'string' ? err : err?.message || 'Failed to create folder');
    }
  };

  const handleConfirm = () => {
    const cur = (listing?.currentDir || pathInput || '/tmp').replace(/\/+$/, '') || '/';
    if (isSaveFile) {
      const fn = filename.trim();
      if (!fn) return;
      onSelect(cur === '/' ? `/${fn}` : `${cur}/${fn}`);
      onClose();
      return;
    }
    if (isDirMode) {
      if (selectedEntry?.isDir) {
        onSelect(selectedEntry.path);
      } else {
        onSelect(cur);
      }
      onClose();
      return;
    }
    if (selectedEntry && !selectedEntry.isDir) {
      onSelect(selectedEntry.path);
      onClose();
    }
  };

  return (
    <div className="ssh-cmd-modal-backdrop" onClick={onClose}>
      <div
        className="ssh-cmd-modal"
        style={{ width: 'min(640px, 94vw)', maxHeight: '82vh', display: 'flex', flexDirection: 'column' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="ssh-cmd-modal-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Server size={14} color="#38bdf8" />
            <span>{title || 'Remote VPS File Browser (via SSH)'}</span>
          </div>
          <button type="button" className="ssh-console-icon-btn" onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        <div className="ssh-cmd-modal-body" style={{ flex: 1, minHeight: 0, overflow: 'hidden' }}>
          {/* Quick Shortcuts + Path Bar */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {[
              { label: '~ Home', dir: '~' },
              { label: '/tmp', dir: '/tmp' },
              { label: '/var/backups', dir: '/var/backups' },
            ].map((sc) => (
              <button
                key={sc.dir}
                type="button"
                className="rbac-btn"
                style={{ padding: '3px 8px', fontSize: 11 }}
                onClick={() => loadDir(sc.dir)}
              >
                {sc.label}
              </button>
            ))}

            <form
              style={{ flex: 1, display: 'flex', gap: 4, minWidth: 200 }}
              onSubmit={(e) => {
                e.preventDefault();
                loadDir(pathInput);
              }}
            >
              <input
                className="rbac-input rbac-mono"
                style={{ flex: 1, padding: '4px 8px', fontSize: 11.5 }}
                value={pathInput}
                onChange={(e) => setPathInput(e.target.value)}
              />
              <button type="submit" className="rbac-btn" style={{ padding: '4px 9px', fontSize: 11 }}>
                Go
              </button>
            </form>

            <button
              type="button"
              className="rbac-btn"
              style={{ padding: '4px 7px' }}
              disabled={!listing?.parentDir || loading}
              onClick={() => listing?.parentDir && loadDir(listing.parentDir)}
              title="Parent directory"
            >
              <ArrowUp size={12} />
            </button>
            <button
              type="button"
              className="rbac-btn"
              style={{ padding: '4px 7px' }}
              onClick={() => setNewDirOpen((v) => !v)}
              title="Create new folder on VPS"
            >
              <FolderPlus size={12} />
            </button>
            <button
              type="button"
              className={`rbac-btn ${loading ? 'rbac-btn-reloading' : ''}`}
              style={{ padding: '4px 7px' }}
              onClick={() => loadDir(listing?.currentDir || pathInput)}
              title="Refresh directory"
            >
              <RefreshCw size={12} className={loading ? 'rbac-spin' : ''} />
            </button>
          </div>

          {newDirOpen && (
            <form onSubmit={handleCreateDir} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <input
                className="rbac-input rbac-mono"
                style={{ flex: 1, padding: '4px 8px', fontSize: 11.5 }}
                placeholder="New folder name..."
                value={newDirName}
                onChange={(e) => setNewDirName(e.target.value)}
                autoFocus
              />
              <button type="submit" className="rbac-btn rbac-btn-primary" style={{ padding: '4px 10px', fontSize: 11 }}>
                Create
              </button>
            </form>
          )}

          {error && (
            <div className="ssh-cmd-editor-err" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <AlertTriangle size={12} />
              <span>{error}</span>
            </div>
          )}

          {/* Directory Entries */}
          <div
            style={{
              flex: 1,
              minHeight: 220,
              maxHeight: 320,
              overflowY: 'auto',
              border: '1px solid var(--border-subtle)',
              borderRadius: 7,
              background: '#020617',
            }}
          >
            {(listing?.entries ?? []).length === 0 ? (
              <div style={{ padding: 20, textAlign: 'center', fontSize: 12, color: '#94a3b8' }}>
                {loading ? 'Loading remote VPS directory...' : 'Empty directory'}
              </div>
            ) : (
              (listing?.entries ?? []).map((entry) => {
                const isSelected = selectedEntry?.path === entry.path;
                return (
                  <div
                    key={entry.path}
                    onClick={() => {
                      setSelectedEntry(entry);
                      if (!entry.isDir && isSaveFile) {
                        setFilename(entry.name);
                      }
                    }}
                    onDoubleClick={() => {
                      if (entry.isDir) {
                        loadDir(entry.path);
                      } else if (mode === 'open_file') {
                        onSelect(entry.path);
                        onClose();
                      }
                    }}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '6px 10px',
                      cursor: 'pointer',
                      fontSize: 12,
                      background: isSelected ? 'rgba(56, 189, 248, 0.16)' : 'transparent',
                      borderBottom: '1px solid rgba(148, 163, 184, 0.08)',
                      color: entry.isDir ? '#7dd3fc' : '#e2e8f0',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                      {entry.isDir ? <Folder size={13} color="#38bdf8" /> : <FileIcon size={13} color="#94a3b8" />}
                      <span className="rbac-mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {entry.name}
                      </span>
                    </div>
                    <span className="rbac-mono" style={{ fontSize: 11, color: '#94a3b8', flexShrink: 0 }}>
                      {entry.isDir ? 'DIR' : formatBytes(entry.sizeBytes)}
                    </span>
                  </div>
                );
              })
            )}
          </div>

          {isSaveFile && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 11.5, color: '#94a3b8', whiteSpace: 'nowrap' }}>File Name:</span>
              <input
                className="rbac-input rbac-mono"
                style={{ flex: 1, padding: '5px 8px', fontSize: 12 }}
                value={filename}
                onChange={(e) => setFilename(e.target.value)}
                placeholder="backup.dump"
              />
            </div>
          )}
        </div>

        <div className="ssh-cmd-modal-foot">
          <button type="button" className="ssh-cmd-btn-cancel" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="ssh-cmd-btn-save"
            disabled={
              isSaveFile
                ? !filename.trim()
                : mode === 'open_file'
                  ? !selectedEntry || selectedEntry.isDir
                  : false
            }
            onClick={handleConfirm}
          >
            <Check size={13} />
            <span>
              {isSaveFile
                ? 'Save Here'
                : isDirMode
                  ? selectedEntry?.isDir
                    ? `Use "${selectedEntry.name}"`
                    : 'Use Current Folder'
                  : 'Select File'}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
};

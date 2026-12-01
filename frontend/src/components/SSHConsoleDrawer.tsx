import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import '@xterm/xterm/css/xterm.css';
import {
  Terminal as TerminalIcon,
  X,
  Maximize2,
  Minimize2,
  RotateCw,
  Trash2,
  AlertTriangle,
  Plus,
  Pencil,
  List,
  Play,
  Check,
  Search,
  Copy,
  ChevronUp,
  ChevronDown,
  Upload,
  Download,
  FileDown,
  Users,
  Database,
  Columns2,
  Radio,
} from 'lucide-react';
import { LinuxUsersTreePanel } from './LinuxUsersTreePanel';
import {
  StartSSHConsoleTab,
  WriteSSHConsoleTab,
  ResizeSSHConsoleTab,
  CloseSSHConsoleTab,
  UploadSSHBytes,
  PickAndUploadFileToSSH,
  DownloadFileFromSSH,
  SaveTerminalLogDialog,
  GetSSHCustomCommands,
  SaveSSHCustomCommand,
  DeleteSSHCustomCommand,
} from '../../wailsjs/go/main/App';
import { configdb } from '../../wailsjs/go/models';
import { EventsOn, EventsOff, BrowserOpenURL } from '../../wailsjs/runtime/runtime';

interface SSHConsoleDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  sshTarget?: string;
  height?: number;
  onHeightChange?: (h: number) => void;
}

export type CustomSSHCommand = configdb.SSHCustomCommand;

interface SSHTab {
  id: string;
  title: string;
  connected: boolean;
}

interface TabRuntime {
  term: Terminal;
  fit: FitAddon;
  search: SearchAddon;
  ro: ResizeObserver;
  dispose: () => void;
}

const LEGACY_STORAGE_KEY = 'planiq_ssh_custom_commands_v1';
const FONT_SIZE_KEY = 'planiq_ssh_font_size';

function loadFontSize(): number {
  try {
    const raw = Number(localStorage.getItem(FONT_SIZE_KEY));
    if (raw >= 10 && raw <= 20) return raw;
  } catch {
    // ignore
  }
  return 12.5;
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export const SSHConsoleDrawer: React.FC<SSHConsoleDrawerProps> = ({
  isOpen,
  onClose,
  sshTarget,
  height = 300,
  onHeightChange,
}) => {
  const [tabs, setTabs] = useState<SSHTab[]>([{ id: 'tab-1', title: 'Shell 1', connected: false }]);
  const [activeTabId, setActiveTabId] = useState<string>('tab-1');
  const nextTabNumRef = useRef<number>(2);
  const [renamingTabId, setRenamingTabId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState<string>('');
  const [tabContextMenu, setTabContextMenu] = useState<{ tabId: string; x: number; y: number } | null>(null);

  const tabContainersRef = useRef<Record<string, HTMLDivElement | null>>({});
  const tabRuntimesRef = useRef<Record<string, TabRuntime>>({});
  const activeTabIdRef = useRef<string>(activeTabId);
  activeTabIdRef.current = activeTabId;
  const tabsRef = useRef<SSHTab[]>(tabs);
  tabsRef.current = tabs;

  const [broadcastMode, setBroadcastMode] = useState(false);
  const broadcastRef = useRef<boolean>(false);
  broadcastRef.current = broadcastMode;
  const [splitPanes, setSplitPanes] = useState<string[]>([]);
  const [paneWidths, setPaneWidths] = useState<number[]>([]);
  const splitWrapperRef = useRef<HTMLDivElement | null>(null);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [statusToast, setStatusToast] = useState('');

  // Font size ergonomics
  const [fontSize, setFontSize] = useState<number>(loadFontSize);
  const fontSizeRef = useRef<number>(fontSize);
  fontSizeRef.current = fontSize;

  // Search bar state
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [copiedToast, setCopiedToast] = useState(false);

  // Drag-and-drop & Quick Download state
  const [isDragOver, setIsDragOver] = useState(false);
  const [transferring, setTransferring] = useState(false);
  const [downloadOpen, setDownloadOpen] = useState(false);
  const [remoteDownloadPath, setRemoteDownloadPath] = useState('/tmp/');

  // Custom commands state (persisted in SQLite)
  const [commands, setCommands] = useState<CustomSSHCommand[]>([]);
  const [isCmdMenuOpen, setIsCmdMenuOpen] = useState(false);
  const [isEditorOpen, setIsEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [cmdName, setCmdName] = useState('');
  const [cmdBody, setCmdBody] = useState('');
  const [editorErr, setEditorErr] = useState('');
  const [showUsersTree, setShowUsersTree] = useState(false);

  const showToast = (msg: string) => {
    setStatusToast(msg);
    setTimeout(() => setStatusToast((prev) => (prev === msg ? '' : prev)), 3200);
  };

  useEffect(() => {
    if (!tabContextMenu) return;
    const closeMenu = () => setTabContextMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setTabContextMenu(null);
    };
    window.addEventListener('click', closeMenu);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', closeMenu);
      window.removeEventListener('keydown', onKey);
    };
  }, [tabContextMenu]);

  const startRenameTab = (tab: SSHTab) => {
    setTabContextMenu(null);
    setRenamingTabId(tab.id);
    setRenameValue(tab.title);
  };

  const commitRenameTab = () => {
    if (!renamingTabId) return;
    const trimmed = renameValue.trim();
    if (trimmed) {
      setTabs((prev) => prev.map((t) => (t.id === renamingTabId ? { ...t, title: trimmed } : t)));
    }
    setRenamingTabId(null);
  };

  // Load saved commands from SQLite (+ one-time migration from legacy localStorage)
  useEffect(() => {
    let cancelled = false;
    const initCommands = async () => {
      try {
        let list = await GetSSHCustomCommands();
        if (!Array.isArray(list)) list = [];
        try {
          const legacyRaw = localStorage.getItem(LEGACY_STORAGE_KEY);
          if (legacyRaw) {
            const legacyParsed = JSON.parse(legacyRaw);
            if (Array.isArray(legacyParsed) && legacyParsed.length > 0) {
              const existingNames = new Set(list.map((c) => c.name));
              for (const item of legacyParsed) {
                if (item?.name && item?.command && !existingNames.has(item.name)) {
                  await SaveSSHCustomCommand(
                    new configdb.SSHCustomCommand({
                      id: item.id || '',
                      name: item.name,
                      command: item.command,
                    }),
                  );
                }
              }
              list = await GetSSHCustomCommands();
            }
            localStorage.removeItem(LEGACY_STORAGE_KEY);
          }
        } catch {
          // ignore migration parse errors
        }
        if (!cancelled) setCommands(list || []);
      } catch {
        // ignore if not in Wails runtime
      }
    };
    initCommands();
    return () => {
      cancelled = true;
    };
  }, []);

  const launchTabShell = useCallback(async (tabId: string) => {
    const rt = tabRuntimesRef.current[tabId];
    if (!rt) return;
    setErrorMsg('');
    rt.fit.fit();
    try {
      await StartSSHConsoleTab(tabId, rt.term.cols || 100, rt.term.rows || 24);
      setTabs((prev) => prev.map((t) => (t.id === tabId ? { ...t, connected: true } : t)));
      rt.term.focus();
    } catch (err: any) {
      const msg = typeof err === 'string' ? err : err?.message || 'Unable to start SSH console';
      setErrorMsg(msg);
      setTabs((prev) => prev.map((t) => (t.id === tabId ? { ...t, connected: false } : t)));
      rt.term.writeln(`\r\n\x1b[31m[SSH Console Error] ${msg}\x1b[0m`);
    }
  }, []);

  // Mount xterm instances for any newly added tabs while drawer is open
  useEffect(() => {
    if (!isOpen) return;

    tabs.forEach((tab) => {
      const container = tabContainersRef.current[tab.id];
      if (!container || tabRuntimesRef.current[tab.id]) return;

      const term = new Terminal({
        cursorBlink: true,
        fontSize: fontSizeRef.current,
        lineHeight: 1.35,
        fontFamily: "'JetBrains Mono', 'SF Mono', Menlo, Monaco, Consolas, monospace",
        theme: {
          background: '#0b1120',
          foreground: '#e2e8f0',
          cursor: '#38bdf8',
          selectionBackground: 'rgba(56, 189, 248, 0.28)',
        },
      });
      const fit = new FitAddon();
      const search = new SearchAddon();
      term.loadAddon(fit);
      term.loadAddon(search);
      term.open(container);
      fit.fit();

      // Clickable URL link provider (no extra addon needed)
      const linkDisp = term.registerLinkProvider({
        provideLinks(bufferLineNumber, callback) {
          const line = term.buffer.active.getLine(bufferLineNumber - 1);
          if (!line) return callback(undefined);
          const text = line.translateToString(false);
          const regex = /https?:\/\/[^\s"'<>()]+/g;
          const links: any[] = [];
          let m: RegExpExecArray | null;
          while ((m = regex.exec(text)) !== null) {
            const url = m[0].replace(/[.,;:!?]+$/, '');
            const startX = m.index + 1;
            const endX = m.index + url.length;
            links.push({
              range: { start: { x: startX, y: bufferLineNumber }, end: { x: endX, y: bufferLineNumber } },
              text: url,
              activate: () => {
                try {
                  BrowserOpenURL(url);
                } catch {
                  window.open(url, '_blank', 'noopener,noreferrer');
                }
              },
            });
          }
          callback(links.length > 0 ? links : undefined);
        },
      });

      term.attachCustomKeyEventHandler((ev) => {
        if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'f' && ev.type === 'keydown') {
          ev.preventDefault();
          setSearchOpen(true);
          setTimeout(() => searchInputRef.current?.focus(), 30);
          return false;
        }
        if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'c' && ev.type === 'keydown' && term.hasSelection()) {
          navigator.clipboard.writeText(term.getSelection()).catch(() => { });
          return false;
        }
        return true;
      });

      const dataDisp = term.onData((data) => {
        if (broadcastRef.current) {
          tabsRef.current.forEach((t) => {
            if (t.connected) {
              WriteSSHConsoleTab(t.id, data).catch(() => { });
            }
          });
        } else {
          WriteSSHConsoleTab(tab.id, data).catch(() => { });
        }
      });

      const outEvent = `ssh:console:output:${tab.id}`;
      const closeEvent = `ssh:console:closed:${tab.id}`;
      EventsOn(outEvent, (chunk: string) => {
        term.write(chunk);
      });
      EventsOn(closeEvent, () => {
        setTabs((prev) => prev.map((t) => (t.id === tab.id ? { ...t, connected: false } : t)));
        term.writeln('\r\n\x1b[33m[SSH shell session closed]\x1b[0m');
      });

      const ro = new ResizeObserver(() => {
        if (activeTabIdRef.current !== tab.id) return;
        fit.fit();
        ResizeSSHConsoleTab(tab.id, term.cols, term.rows).catch(() => { });
      });
      ro.observe(container);

      const dispose = () => {
        ro.disconnect();
        dataDisp.dispose();
        linkDisp.dispose();
        EventsOff(outEvent);
        EventsOff(closeEvent);
        CloseSSHConsoleTab(tab.id).catch(() => { });
        term.dispose();
      };

      tabRuntimesRef.current[tab.id] = { term, fit, search, ro, dispose };
      launchTabShell(tab.id);
    });
  }, [isOpen, tabs.length, launchTabShell]);

  // Cleanup all tab runtimes when drawer closes
  useEffect(() => {
    if (isOpen) return;
    Object.values(tabRuntimesRef.current).forEach((rt) => rt.dispose());
    tabRuntimesRef.current = {};
    setTabs([{ id: 'tab-1', title: 'Shell 1', connected: false }]);
    setActiveTabId('tab-1');
    nextTabNumRef.current = 2;
  }, [isOpen]);

  // Refit active tab on expand/collapse or tab switch
  useEffect(() => {
    if (!isOpen) return;
    const rt = tabRuntimesRef.current[activeTabId];
    if (!rt) return;
    const t = setTimeout(() => {
      rt.fit.fit();
      ResizeSSHConsoleTab(activeTabId, rt.term.cols, rt.term.rows).catch(() => { });
      rt.term.focus();
    }, 100);
    return () => clearTimeout(t);
  }, [expanded, isOpen, activeTabId]);

  // Update font size across all open terminals
  useEffect(() => {
    try {
      localStorage.setItem(FONT_SIZE_KEY, String(fontSize));
    } catch {
      // ignore
    }
    Object.entries(tabRuntimesRef.current).forEach(([id, rt]) => {
      rt.term.options.fontSize = fontSize;
      if (id === activeTabIdRef.current) {
        rt.fit.fit();
        ResizeSSHConsoleTab(id, rt.term.cols, rt.term.rows).catch(() => { });
      }
    });
  }, [fontSize]);

  if (!isOpen) return null;

  const activeTab = tabs.find((t) => t.id === activeTabId) || tabs[0];
  const activeRuntime = tabRuntimesRef.current[activeTabId];

  const handleAddTab = () => {
    const num = nextTabNumRef.current++;
    const newId = `tab-${num}`;
    setTabs((prev) => [...prev, { id: newId, title: `Shell ${num}`, connected: false }]);
    setActiveTabId(newId);
  };

  const handleCloseTab = (tabId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (tabs.length <= 1) return;
    const rt = tabRuntimesRef.current[tabId];
    if (rt) {
      rt.dispose();
      delete tabRuntimesRef.current[tabId];
    }
    setTabs((prev) => {
      const next = prev.filter((t) => t.id !== tabId);
      if (activeTabId === tabId && next.length > 0) {
        setActiveTabId(next[next.length - 1].id);
      }
      return next;
    });
    setSplitPanes((prev) => {
      const next = prev.filter((id) => id !== tabId);
      if (next.length <= 1) {
        setPaneWidths([]);
        return [];
      }
      setPaneWidths(next.map(() => 100 / next.length));
      return next;
    });
  };

  const handleAddSplitPane = () => {
    const base = splitPanes.length > 1 ? splitPanes : [activeTabId];
    const unshown = tabs.find((t) => !base.includes(t.id));
    let nextId: string;
    if (unshown) {
      nextId = unshown.id;
    } else {
      const num = nextTabNumRef.current++;
      nextId = `tab-${num}`;
      setTabs((prev) => [...prev, { id: nextId, title: `Shell ${num}`, connected: false }]);
    }
    const nextPanes = [...base, nextId];
    setSplitPanes(nextPanes);
    setPaneWidths(nextPanes.map(() => 100 / nextPanes.length));
  };

  const handleRemoveSplitPane = (tabId: string) => {
    setSplitPanes((prev) => {
      const next = prev.filter((id) => id !== tabId);
      if (next.length <= 1) {
        setPaneWidths([]);
        return [];
      }
      setPaneWidths(next.map(() => 100 / next.length));
      return next;
    });
  };

  const handleUnsplit = () => {
    setSplitPanes([]);
    setPaneWidths([]);
  };

  const startSplitDrag = (dividerIdx: number, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const container = splitWrapperRef.current;
    if (!container) return;
    const totalW = container.getBoundingClientRect().width;
    if (totalW <= 0) return;

    const startX = e.clientX;
    const initial =
      paneWidths.length === splitPanes.length
        ? [...paneWidths]
        : splitPanes.map(() => 100 / splitPanes.length);

    const onMove = (mv: MouseEvent) => {
      const deltaPct = ((mv.clientX - startX) / totalW) * 100;
      const combined = initial[dividerIdx] + initial[dividerIdx + 1];
      const minPct = 12;
      let left = initial[dividerIdx] + deltaPct;
      if (left < minPct) left = minPct;
      if (left > combined - minPct) left = combined - minPct;
      const right = combined - left;
      const updated = [...initial];
      updated[dividerIdx] = left;
      updated[dividerIdx + 1] = right;
      setPaneWidths(updated);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const handleQuickPsql = () => {
    const cmd = 'sudo -u postgres psql\r';
    if (broadcastMode) {
      tabs.forEach((t) => {
        if (t.connected) WriteSSHConsoleTab(t.id, cmd).catch(() => { });
      });
    } else {
      WriteSSHConsoleTab(activeTabId, cmd).catch(() => { });
    }
    activeRuntime?.term.focus();
  };

  const startResizeDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    setDragging(true);
    setExpanded(false);
    const onMove = (mv: MouseEvent) => {
      const next = Math.max(180, Math.min(window.innerHeight - 140, window.innerHeight - mv.clientY));
      onHeightChange?.(next);
    };
    const onUp = () => {
      setDragging(false);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      const rt = tabRuntimesRef.current[activeTabIdRef.current];
      if (rt) {
        rt.fit.fit();
        ResizeSSHConsoleTab(activeTabIdRef.current, rt.term.cols, rt.term.rows).catch(() => { });
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const handleCopySelection = async () => {
    const rt = tabRuntimesRef.current[activeTabId];
    if (!rt) return;
    const text = rt.term.hasSelection() ? rt.term.getSelection() : '';
    if (!text) {
      showToast('Select text in terminal first');
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      setCopiedToast(true);
      setTimeout(() => setCopiedToast(false), 1600);
    } catch {
      // ignore
    }
  };

  const handleExportLog = async () => {
    const rt = tabRuntimesRef.current[activeTabId];
    if (!rt) return;
    const buf = rt.term.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < buf.length; i++) {
      const line = buf.getLine(i);
      if (line) lines.push(line.translateToString(true));
    }
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
      lines.pop();
    }
    const content = lines.join('\n') + '\n';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const tabSlug = (activeTab?.title || 'shell').toLowerCase().replace(/\s+/g, '-');
    try {
      const saved = await SaveTerminalLogDialog(`planiq-${tabSlug}-${stamp}.log`, content);
      if (saved) showToast(`Saved log -> ${saved}`);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to export terminal log');
    }
  };

  const handleDropUpload = async (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length === 0) return;

    setTransferring(true);
    setErrorMsg('');
    try {
      for (const file of files) {
        if (file.size > 50 * 1024 * 1024) {
          throw new Error(`${file.name} exceeds 50 MB drag-drop limit; use the Upload button for larger files.`);
        }
        const buf = await file.arrayBuffer();
        const b64 = arrayBufferToBase64(buf);
        const remotePath = `/tmp/${file.name}`;
        const written = await UploadSSHBytes(remotePath, b64);
        const kb = (written / 1024).toFixed(1);
        activeRuntime?.term.writeln(`\r\n\x1b[32m[SFTP/SSH Upload] ${file.name} -> ${remotePath} (${kb} KB)\x1b[0m`);
        showToast(`Uploaded -> ${remotePath}`);
      }
    } catch (err: any) {
      const msg = typeof err === 'string' ? err : err?.message || 'Upload failed';
      setErrorMsg(msg);
      activeRuntime?.term.writeln(`\r\n\x1b[31m[Upload Failed] ${msg}\x1b[0m`);
    } finally {
      setTransferring(false);
    }
  };

  const handlePickUpload = async () => {
    setTransferring(true);
    setErrorMsg('');
    try {
      const remotePath = await PickAndUploadFileToSSH('/tmp');
      if (remotePath) {
        activeRuntime?.term.writeln(`\r\n\x1b[32m[SSH Upload] Uploaded -> ${remotePath}\x1b[0m`);
        showToast(`Uploaded -> ${remotePath}`);
      }
    } catch (err: any) {
      const msg = typeof err === 'string' ? err : err?.message || 'Upload failed';
      setErrorMsg(msg);
    } finally {
      setTransferring(false);
    }
  };

  const handleDownloadRemote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!remoteDownloadPath.trim()) return;
    setTransferring(true);
    setErrorMsg('');
    try {
      const localPath = await DownloadFileFromSSH(remoteDownloadPath.trim());
      if (localPath) {
        setDownloadOpen(false);
        activeRuntime?.term.writeln(`\r\n\x1b[32m[SSH Download] ${remoteDownloadPath.trim()} -> ${localPath}\x1b[0m`);
        showToast(`Downloaded -> ${localPath}`);
      }
    } catch (err: any) {
      const msg = typeof err === 'string' ? err : err?.message || 'Download failed';
      setErrorMsg(msg);
    } finally {
      setTransferring(false);
    }
  };

  const runCustomCommand = (cmd: CustomSSHCommand) => {
    if (!activeTab?.connected) {
      setErrorMsg('SSH console is not connected. Click Reconnect first.');
      return;
    }
    const payload = cmd.command.endsWith('\n') ? cmd.command : `${cmd.command}\n`;
    if (broadcastMode) {
      tabs.forEach((t) => {
        if (t.connected) WriteSSHConsoleTab(t.id, payload).catch(() => { });
      });
    } else {
      WriteSSHConsoleTab(activeTabId, payload).catch(() => { });
    }
    activeRuntime?.term.focus();
    setIsCmdMenuOpen(false);
  };

  const openNewCommandEditor = () => {
    setEditingId(null);
    setCmdName('');
    setCmdBody('');
    setEditorErr('');
    setIsCmdMenuOpen(false);
    setIsEditorOpen(true);
  };

  const openEditCommandEditor = (cmd: CustomSSHCommand) => {
    setEditingId(cmd.id);
    setCmdName(cmd.name);
    setCmdBody(cmd.command);
    setEditorErr('');
    setIsCmdMenuOpen(false);
    setIsEditorOpen(true);
  };

  const handleSaveCommand = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cmdName.trim()) {
      setEditorErr('Command name is required.');
      return;
    }
    if (!cmdBody.trim()) {
      setEditorErr('Command script cannot be empty.');
      return;
    }
    try {
      await SaveSSHCustomCommand(
        new configdb.SSHCustomCommand({
          id: editingId || '',
          name: cmdName.trim(),
          command: cmdBody.trimEnd(),
        }),
      );
      const refreshed = await GetSSHCustomCommands();
      setCommands(refreshed || []);
      setIsEditorOpen(false);
    } catch (err: any) {
      setEditorErr(err?.message || 'Failed to save command to SQLite');
    }
  };

  const handleDeleteCommand = async (id: string) => {
    try {
      await DeleteSSHCustomCommand(id);
      setCommands((prev) => prev.filter((c) => c.id !== id));
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to delete command');
    }
  };

  const drawerHeight = expanded ? '62vh' : `${height}px`;

  return (
    <div
      className={`ssh-console-drawer ${dragging ? 'dragging' : ''}`}
      style={{ height: drawerHeight, transition: dragging ? 'none' : 'height 0.16s ease' }}
    >
      {/* Top Drag Handle */}
      <div
        className="ssh-console-resizer"
        onMouseDown={startResizeDrag}
        title="Drag to resize SSH Console height"
      />

      {/* Header + Custom Commands Toolbar */}
      <div className="ssh-console-header">
        <div className="ssh-console-header-main">
          <div className="ssh-console-title-group">
          <TerminalIcon size={14} color="#38bdf8" />
          <span className="ssh-console-title">DBA SSH Console</span>
          {sshTarget && <span className="ssh-console-target">{sshTarget}</span>}
          <span className={`ssh-console-state ${activeTab?.connected ? 'live' : 'off'}`}>
            <span className="ssh-console-dot" />
            {activeTab?.connected ? 'PTY Connected' : 'Disconnected'}
          </span>
          {statusToast && (
            <span className="ssh-console-target" style={{ color: '#34d399', borderColor: 'rgba(52, 211, 153, 0.35)' }}>
              {statusToast}
            </span>
          )}
        </div>

        <div className="ssh-console-actions">
          {/* Scrollable Quick Command Chips */}
          <div className="ssh-console-snippets">
            {commands.slice(0, 4).map((cmd) => (
              <button
                key={cmd.id}
                type="button"
                className="ssh-console-chip"
                onClick={() => runCustomCommand(cmd)}
                title={cmd.command}
              >
                <Play size={10} />
                <span>{cmd.name}</span>
              </button>
            ))}
          </div>

          {/* Manage All Saved Commands Dropdown */}
          <div style={{ position: 'relative' }}>
            <button
              type="button"
              className="ssh-console-manage-btn"
              onClick={() => setIsCmdMenuOpen((v) => !v)}
              title="Saved Commands (SQLite)"
            >
              <List size={12} />
              <span>Commands ({commands.length})</span>
            </button>

            {isCmdMenuOpen && (
              <div className="ssh-cmd-popover" onClick={(e) => e.stopPropagation()}>
                <div className="ssh-cmd-popover-head">
                  <span>Saved Commands ({commands.length})</span>
                  <button
                    type="button"
                    className="ssh-cmd-add-inline"
                    onClick={openNewCommandEditor}
                  >
                    <Plus size={11} /> New
                  </button>
                </div>
                <div className="ssh-cmd-list">
                  {commands.length === 0 ? (
                    <div className="ssh-cmd-empty">No saved commands yet.</div>
                  ) : (
                    commands.map((c) => (
                      <div key={c.id} className="ssh-cmd-row">
                        <button
                          type="button"
                          className="ssh-cmd-row-run"
                          onClick={() => runCustomCommand(c)}
                          title={c.command}
                        >
                          <Play size={11} color="#38bdf8" />
                          <span className="ssh-cmd-row-name">{c.name}</span>
                        </button>
                        <button
                          type="button"
                          className="ssh-console-icon-btn"
                          onClick={() => openEditCommandEditor(c)}
                          title="Edit command"
                        >
                          <Pencil size={11} />
                        </button>
                        <button
                          type="button"
                          className="ssh-console-icon-btn close"
                          onClick={() => handleDeleteCommand(c.id)}
                          title="Delete command"
                        >
                          <Trash2 size={11} />
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>

          <button
            type="button"
            className="ssh-console-add-btn"
            onClick={openNewCommandEditor}
            title="Create a new custom command or multi-line script"
          >
            <Plus size={12} />
            <span>Add</span>
          </button>

          <div className="ssh-console-divider" />

          {/* Upload / Download / Export Log */}
          <button
            type="button"
            className="ssh-console-icon-btn"
            onClick={handlePickUpload}
            disabled={transferring}
            title="Upload local file to /tmp/ via SSH (or drag & drop onto terminal)"
          >
            <Upload size={13} />
          </button>
          <button
            type="button"
            className={`ssh-console-icon-btn ${downloadOpen ? 'active' : ''}`}
            onClick={() => setDownloadOpen((v) => !v)}
            disabled={transferring}
            title="Download file from VPS via SSH"
          >
            <Download size={13} />
          </button>
          <button
            type="button"
            className="ssh-console-icon-btn"
            onClick={handleExportLog}
            title="Export terminal output (.log / .txt)"
          >
            <FileDown size={13} />
          </button>
          <button
            type="button"
            className="ssh-console-icon-btn"
            onClick={handleQuickPsql}
            title="Launch psql as postgres in active shell (sudo -u postgres psql)"
            style={{ width: 'auto', padding: '0 7px', gap: 4, fontSize: 11, fontWeight: 600, color: '#34d399' }}
          >
            <Database size={12} />
            <span>psql</span>
          </button>
          <button
            type="button"
            className={`ssh-console-icon-btn ${showUsersTree ? 'active' : ''}`}
            onClick={() => setShowUsersTree((v) => !v)}
            title="Preview Linux users, groups, SSH keys & sudoers permissions tree (read-only)"
            style={{ width: 'auto', padding: '0 7px', gap: 4, fontSize: 11, fontWeight: 600 }}
          >
            <Users size={12} />
            <span>Users</span>
          </button>

          <div className="ssh-console-divider" />

          {/* Font Size A- / A+ */}
          <button
            type="button"
            className="ssh-console-icon-btn"
            onClick={() => setFontSize((s) => Math.max(10, Number((s - 1).toFixed(1))))}
            title={`Decrease font size (${fontSize}px)`}
            style={{ fontSize: '10.5px', fontWeight: 700 }}
          >
            A-
          </button>
          <button
            type="button"
            className="ssh-console-icon-btn"
            onClick={() => setFontSize((s) => Math.min(20, Number((s + 1).toFixed(1))))}
            title={`Increase font size (${fontSize}px)`}
            style={{ fontSize: '11.5px', fontWeight: 700 }}
          >
            A+
          </button>

          <div className="ssh-console-divider" />

          {/* Copy / Search / Reconnect / Clear / Expand / Close */}
          <button
            type="button"
            className={`ssh-console-icon-btn ${copiedToast ? 'active' : ''}`}
            onClick={handleCopySelection}
            title={copiedToast ? 'Copied!' : 'Copy selection (Cmd+C)'}
          >
            {copiedToast ? <Check size={13} color="#34d399" /> : <Copy size={13} />}
          </button>
          <button
            type="button"
            className={`ssh-console-icon-btn ${searchOpen ? 'active' : ''}`}
            onClick={() => {
              setSearchOpen((v) => !v);
              setTimeout(() => searchInputRef.current?.focus(), 30);
            }}
            title="Search terminal output (Cmd+F)"
          >
            <Search size={13} />
          </button>
          <button
            type="button"
            className="ssh-console-icon-btn"
            onClick={() => launchTabShell(activeTabId)}
            title="Reconnect active SSH tab"
          >
            <RotateCw size={13} />
          </button>
          <button
            type="button"
            className="ssh-console-icon-btn"
            onClick={() => activeRuntime?.term.clear()}
            title="Clear terminal"
          >
            <Trash2 size={13} />
          </button>
        </div>
        </div>
        <div className="ssh-console-window-controls">
          <button
            type="button"
            className="ssh-console-icon-btn"
            onClick={() => setExpanded((v) => !v)}
            title={expanded ? 'Restore height' : 'Maximize console'}
          >
            {expanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>
          <button
            type="button"
            className="ssh-console-icon-btn"
            onClick={onClose}
            title="Close SSH Console"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {/* Multi-Tab Bar */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: '4px',
          padding: '4px 10px',
          background: '#0f172a',
          borderBottom: '1px solid rgba(148, 163, 184, 0.14)',
          overflowX: 'auto',
          flexShrink: 0,
        }}
      >
        {tabs.map((tab) => {
          const isActive = tab.id === activeTabId;
          const isRenaming = renamingTabId === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTabId(tab.id)}
              onDoubleClick={() => startRenameTab(tab)}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setTabContextMenu({ tabId: tab.id, x: e.clientX, y: e.clientY });
              }}
              title="Right-click or double-click to rename"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                padding: '3px 9px',
                borderRadius: '5px',
                border: isActive ? '1px solid rgba(56, 189, 248, 0.45)' : '1px solid transparent',
                background: isActive ? 'rgba(56, 189, 248, 0.12)' : 'transparent',
                color: isActive ? '#e2e8f0' : '#94a3b8',
                fontSize: '11px',
                fontWeight: isActive ? 600 : 500,
                cursor: 'pointer',
                whiteSpace: 'nowrap',
              }}
            >
              <span
                style={{
                  width: '6px',
                  height: '6px',
                  borderRadius: '50%',
                  background: tab.connected ? '#34d399' : '#64748b',
                }}
              />
              {isRenaming ? (
                <input
                  type="text"
                  value={renameValue}
                  onChange={(e) => setRenameValue(e.target.value)}
                  onClick={(e) => e.stopPropagation()}
                  onBlur={commitRenameTab}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      commitRenameTab();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      setRenamingTabId(null);
                    }
                  }}
                  autoFocus
                  onFocus={(e) => e.currentTarget.select()}
                  style={{
                    width: '92px',
                    background: '#020617',
                    border: '1px solid #38bdf8',
                    borderRadius: '3px',
                    color: '#f8fafc',
                    fontSize: '11px',
                    padding: '0 4px',
                    outline: 'none',
                  }}
                />
              ) : (
                <span>{tab.title}</span>
              )}
              {tabs.length > 1 && !isRenaming && (
                <span
                  role="button"
                  onClick={(e) => handleCloseTab(tab.id, e)}
                  title={`Close ${tab.title}`}
                  style={{ display: 'inline-flex', opacity: 0.7 }}
                >
                  <X size={11} />
                </span>
              )}
            </button>
          );
        })}
        <button
          type="button"
          onClick={handleAddTab}
          title="Open new SSH shell tab"
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '4px',
            padding: '3px 8px',
            borderRadius: '5px',
            border: '1px dashed rgba(148, 163, 184, 0.3)',
            background: 'transparent',
            color: '#94a3b8',
            fontSize: '11px',
            cursor: 'pointer',
            whiteSpace: 'nowrap',
          }}
        >
          <Plus size={11} />
          <span>New Tab</span>
        </button>
        <div style={{ flex: 1 }} />
        <button
          type="button"
          onClick={handleAddSplitPane}
          title="Add another side-by-side split terminal pane (2, 3, 4+)"
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '4px',
            padding: '3px 8px',
            borderRadius: '5px',
            border: splitPanes.length > 1 ? '1px solid rgba(56, 189, 248, 0.5)' : '1px solid rgba(148, 163, 184, 0.25)',
            background: splitPanes.length > 1 ? 'rgba(56, 189, 248, 0.14)' : 'transparent',
            color: splitPanes.length > 1 ? '#38bdf8' : '#94a3b8',
            fontSize: '11px',
            fontWeight: 600,
            cursor: 'pointer',
            whiteSpace: 'nowrap',
          }}
        >
          <Columns2 size={11} />
          <span>{splitPanes.length > 1 ? `+ Split (${splitPanes.length})` : 'Split'}</span>
        </button>
        {splitPanes.length > 1 && (
          <button
            type="button"
            onClick={handleUnsplit}
            title="Return to single-pane terminal"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '4px',
              padding: '3px 8px',
              borderRadius: '5px',
              border: '1px solid rgba(244, 63, 94, 0.45)',
              background: 'rgba(244, 63, 94, 0.12)',
              color: '#fda4af',
              fontSize: '11px',
              fontWeight: 600,
              cursor: 'pointer',
              whiteSpace: 'nowrap',
            }}
          >
            <X size={11} />
            <span>Unsplit</span>
          </button>
        )}
        <button
          type="button"
          onClick={() => setBroadcastMode((v) => !v)}
          title="Broadcast typed input and custom commands to ALL connected SSH tabs"
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '4px',
            padding: '3px 8px',
            borderRadius: '5px',
            border: broadcastMode ? '1px solid rgba(245, 158, 11, 0.6)' : '1px solid rgba(148, 163, 184, 0.25)',
            background: broadcastMode ? 'rgba(245, 158, 11, 0.16)' : 'transparent',
            color: broadcastMode ? '#fbbf24' : '#94a3b8',
            fontSize: '11px',
            fontWeight: 600,
            cursor: 'pointer',
            whiteSpace: 'nowrap',
          }}
        >
          <Radio size={11} />
          <span>{broadcastMode ? `Broadcast (${tabs.filter((t) => t.connected).length})` : 'Broadcast'}</span>
        </button>
      </div>

      {/* Inline Quick Download Bar */}
      {downloadOpen && (
        <form
          onSubmit={handleDownloadRemote}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            padding: '6px 12px',
            background: '#0f172a',
            borderBottom: '1px solid rgba(148, 163, 184, 0.16)',
            flexShrink: 0,
          }}
        >
          <Download size={12} color="#38bdf8" />
          <span style={{ fontSize: '11px', color: '#cbd5e1', whiteSpace: 'nowrap' }}>Remote file path:</span>
          <input
            type="text"
            className="ssh-search-input"
            style={{ flex: 1, maxWidth: '420px' }}
            placeholder="/var/log/postgresql/postgresql-17-main.log or /tmp/dump.sql"
            value={remoteDownloadPath}
            onChange={(e) => setRemoteDownloadPath(e.target.value)}
            autoFocus
          />
          <button type="submit" className="ssh-cmd-btn-save" style={{ padding: '4px 10px', fontSize: '11px' }} disabled={transferring}>
            {transferring ? 'Downloading...' : 'Download'}
          </button>
          <button
            type="button"
            className="ssh-console-icon-btn"
            onClick={() => setDownloadOpen(false)}
            title="Cancel"
          >
            <X size={12} />
          </button>
        </form>
      )}

      {/* Search Bar */}
      {searchOpen && (
        <div className="ssh-console-searchbar">
          <Search size={12} color="#94a3b8" />
          <input
            ref={searchInputRef}
            type="text"
            placeholder="Find in terminal output..."
            value={searchTerm}
            onChange={(e) => {
              const q = e.target.value;
              setSearchTerm(q);
              if (q) activeRuntime?.search.findNext(q, { caseSensitive: false, incremental: true });
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && searchTerm) {
                e.shiftKey ? activeRuntime?.search.findPrevious(searchTerm) : activeRuntime?.search.findNext(searchTerm);
              } else if (e.key === 'Escape') {
                setSearchOpen(false);
                activeRuntime?.term.focus();
              }
            }}
          />
          <button
            type="button"
            className="ssh-console-icon-btn"
            onClick={() => searchTerm && activeRuntime?.search.findPrevious(searchTerm)}
            title="Previous match (Shift+Enter)"
          >
            <ChevronUp size={13} />
          </button>
          <button
            type="button"
            className="ssh-console-icon-btn"
            onClick={() => searchTerm && activeRuntime?.search.findNext(searchTerm)}
            title="Next match (Enter)"
          >
            <ChevronDown size={13} />
          </button>
          <button
            type="button"
            className="ssh-console-icon-btn"
            onClick={() => {
              setSearchOpen(false);
              activeRuntime?.term.focus();
            }}
            title="Close search (Esc)"
          >
            <X size={12} />
          </button>
        </div>
      )}

      {errorMsg && (
        <div className="ssh-console-error">
          <AlertTriangle size={13} />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Terminal Panes + Optional Linux Users Tree + Drag-and-Drop Upload Overlay */}
      <div
        style={{ position: 'relative', flex: 1, minHeight: 0, display: 'flex' }}
        onDragOver={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (!isDragOver) setIsDragOver(true);
        }}
        onDragLeave={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setIsDragOver(false);
        }}
        onDrop={handleDropUpload}
      >
        <div
          ref={splitWrapperRef}
          style={{ position: 'relative', flex: 1, minWidth: 0, height: '100%', display: 'flex' }}
        >
          {(() => {
            const validSplit = splitPanes.filter((id) => tabs.some((t) => t.id === id));
            const isSplitActive = validSplit.length > 1;
            const weights =
              paneWidths.length === validSplit.length
                ? paneWidths
                : validSplit.map(() => 100 / Math.max(1, validSplit.length));

            return (
              <>
                {tabs.map((tab) => {
                  const splitIdx = isSplitActive ? validSplit.indexOf(tab.id) : -1;
                  const isVisible = isSplitActive ? splitIdx !== -1 : tab.id === activeTabId;
                  const isFocused = tab.id === activeTabId;
                  return (
                    <div
                      key={tab.id}
                      onMouseDown={() => {
                        setActiveTabId(tab.id);
                        tabRuntimesRef.current[tab.id]?.term.focus();
                      }}
                      style={{
                        display: isVisible ? 'flex' : 'none',
                        flexDirection: 'column',
                        flex: isSplitActive && isVisible ? `${weights[splitIdx]} 1 0%` : '1 1 100%',
                        minWidth: isSplitActive ? 120 : 0,
                        height: '100%',
                        order: isSplitActive && splitIdx !== -1 ? splitIdx * 2 : 99,
                      }}
                    >
                      {isSplitActive && (
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            padding: '2px 8px',
                            background: isFocused ? 'rgba(56, 189, 248, 0.14)' : 'rgba(15, 23, 42, 0.9)',
                            borderBottom: `1px solid ${isFocused ? 'rgba(56, 189, 248, 0.45)' : 'rgba(148, 163, 184, 0.16)'}`,
                            fontSize: 10.5,
                            color: isFocused ? '#38bdf8' : '#94a3b8',
                            fontWeight: 600,
                            flexShrink: 0,
                          }}
                        >
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                            <span
                              style={{
                                width: 6,
                                height: 6,
                                borderRadius: '50%',
                                background: tab.connected ? '#34d399' : '#64748b',
                              }}
                            />
                            {tab.title}
                            {isFocused && <span style={{ fontSize: 9.5, opacity: 0.85 }}>(Active)</span>}
                          </span>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleRemoveSplitPane(tab.id);
                            }}
                            title={`Remove ${tab.title} from split`}
                            style={{
                              background: 'transparent',
                              border: 'none',
                              color: '#94a3b8',
                              cursor: 'pointer',
                              padding: 0,
                              display: 'inline-flex',
                            }}
                          >
                            <X size={11} />
                          </button>
                        </div>
                      )}
                      <div
                        ref={(el) => {
                          tabContainersRef.current[tab.id] = el;
                        }}
                        className="ssh-console-viewport"
                        style={{ flex: 1, minHeight: 0, width: '100%' }}
                      />
                    </div>
                  );
                })}
                {isSplitActive &&
                  validSplit.slice(0, -1).map((id, idx) => (
                    <div
                      key={`split-divider-${id}`}
                      onMouseDown={(e) => startSplitDrag(idx, e)}
                      title="Drag to resize split panes"
                      style={{
                        order: idx * 2 + 1,
                        width: 5,
                        cursor: 'col-resize',
                        background: 'rgba(56, 189, 248, 0.22)',
                        borderLeft: '1px solid rgba(56, 189, 248, 0.4)',
                        borderRight: '1px solid rgba(15, 23, 42, 0.9)',
                        flexShrink: 0,
                      }}
                    />
                  ))}
              </>
            );
          })()}
        </div>

        {showUsersTree && (
          <LinuxUsersTreePanel
            onClose={() => setShowUsersTree(false)}
            onPasteToTerminal={(cmd) => {
              if (broadcastMode) {
                tabs.forEach((t) => {
                  if (t.connected) WriteSSHConsoleTab(t.id, cmd).catch(() => { });
                });
              } else {
                WriteSSHConsoleTab(activeTabId, cmd).catch(() => { });
              }
              tabRuntimesRef.current[activeTabId]?.term.focus();
            }}
          />
        )}

        {isDragOver && (
          <div
            style={{
              position: 'absolute',
              inset: 8,
              borderRadius: '8px',
              border: '2px dashed #38bdf8',
              background: 'rgba(11, 17, 32, 0.88)',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '6px',
              color: '#e2e8f0',
              pointerEvents: 'none',
              zIndex: 10,
            }}
          >
            <Upload size={22} color="#38bdf8" />
            <div style={{ fontSize: '13px', fontWeight: 600 }}>Drop file to upload to /tmp/ via SSH</div>
            <div style={{ fontSize: '11px', color: '#94a3b8' }}>Supports .sql, .dump, scripts, and configs (up to 50 MB)</div>
          </div>
        )}
      </div>

      {/* Right-Click Tab Context Menu */}
      {tabContextMenu && (() => {
        const targetTab = tabs.find((t) => t.id === tabContextMenu.tabId);
        if (!targetTab) return null;
        return (
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              position: 'fixed',
              left: Math.min(tabContextMenu.x, window.innerWidth - 150),
              top: Math.min(tabContextMenu.y, window.innerHeight - 90),
              zIndex: 1400,
              minWidth: '136px',
              background: '#0f172a',
              border: '1px solid rgba(56, 189, 248, 0.35)',
              borderRadius: '6px',
              boxShadow: '0 10px 25px rgba(2, 6, 23, 0.75)',
              padding: '4px',
              display: 'flex',
              flexDirection: 'column',
              gap: '2px',
            }}
          >
            <button
              type="button"
              className="ssh-cmd-row-run"
              style={{ padding: '5px 8px', borderRadius: '4px', fontSize: '11.5px' }}
              onClick={() => startRenameTab(targetTab)}
            >
              <Pencil size={11} color="#38bdf8" />
              <span>Rename Tab</span>
            </button>
            {tabs.length > 1 && (
              <button
                type="button"
                className="ssh-cmd-row-run"
                style={{ padding: '5px 8px', borderRadius: '4px', fontSize: '11.5px', color: '#fda4af' }}
                onClick={(e) => {
                  setTabContextMenu(null);
                  handleCloseTab(targetTab.id, e);
                }}
              >
                <X size={11} color="#fda4af" />
                <span>Close Tab</span>
              </button>
            )}
          </div>
        );
      })()}

      {/* Add / Edit Multi-line Command Modal */}
      {isEditorOpen && (
        <div className="ssh-cmd-modal-backdrop" onClick={() => setIsEditorOpen(false)}>
          <form
            className="ssh-cmd-modal"
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleSaveCommand}
          >
            <div className="ssh-cmd-modal-head">
              <span>{editingId ? 'Edit SSH Command' : 'Create Custom SSH Command'}</span>
              <button
                type="button"
                className="ssh-console-icon-btn"
                onClick={() => setIsEditorOpen(false)}
              >
                <X size={14} />
              </button>
            </div>

            <div className="ssh-cmd-modal-body">
              <div className="ssh-cmd-field">
                <label>Command Name</label>
                <input
                  type="text"
                  placeholder="e.g. Check PG Connections & Locks"
                  value={cmdName}
                  onChange={(e) => setCmdName(e.target.value)}
                  autoFocus
                />
              </div>

              <div className="ssh-cmd-field">
                <label>Shell Command / Multi-line Script</label>
                <textarea
                  rows={6}
                  placeholder={`psql -U postgres -c "SELECT count(*) FROM pg_stat_activity;"\ndf -h /var/lib/postgresql`}
                  value={cmdBody}
                  onChange={(e) => setCmdBody(e.target.value)}
                  spellCheck={false}
                />
              </div>

              {editorErr && (
                <div className="ssh-cmd-editor-err">
                  <AlertTriangle size={12} />
                  <span>{editorErr}</span>
                </div>
              )}
            </div>

            <div className="ssh-cmd-modal-foot">
              <button
                type="button"
                className="ssh-cmd-btn-cancel"
                onClick={() => setIsEditorOpen(false)}
              >
                Cancel
              </button>
              <button type="submit" className="ssh-cmd-btn-save">
                <Check size={13} />
                <span>{editingId ? 'Update Command' : 'Save Command'}</span>
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};

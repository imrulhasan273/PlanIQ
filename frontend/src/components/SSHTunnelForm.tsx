import React, { useEffect, useState } from 'react';
import {
  Shield,
  KeyRound,
  Lock,
  Terminal,
  FolderOpen,
  Eye,
  EyeOff,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  PlugZap,
  Info,
} from 'lucide-react';
import { SSHTunnelConfig } from '../types/livedb';
import {
  GetSSHConfigAliases,
  PickSSHPrivateKeyFile,
  TestSSHTunnel,
} from '../../wailsjs/go/main/App';

export const DEFAULT_SSH_TUNNEL: SSHTunnelConfig = {
  enabled: false,
  host: '',
  port: 22,
  username: 'root',
  authType: 'key',
  privateKeyPath: '',
  passphrase: '',
  password: '',
  strictHostKey: false,
  allowConsole: false,
};

interface SSHTunnelFormProps {
  value?: SSHTunnelConfig;
  onChange: (next: SSHTunnelConfig) => void;
  dbHost: string;
  dbPort: number;
  dbEngine?: 'sqlserver' | 'postgresql';
  compact?: boolean;
}

export const SSHTunnelForm: React.FC<SSHTunnelFormProps> = ({
  value,
  onChange,
  dbHost,
  dbPort,
  dbEngine = 'postgresql',
  compact = false,
}) => {
  const cfg: SSHTunnelConfig = {
    ...DEFAULT_SSH_TUNNEL,
    ...value,
    port: value?.port || 22,
    authType: value?.authType || 'key',
  };

  const [showSecret, setShowSecret] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; msg: string } | null>(null);
  const [sshAliases, setSshAliases] = useState<
    Array<{ alias: string; hostName: string; port: number; user: string; identityFile?: string }>
  >([]);

  useEffect(() => {
    if (!cfg.enabled) return;
    if (typeof window !== 'undefined' && (window as any).go?.main?.App?.GetSSHConfigAliases) {
      GetSSHConfigAliases()
        .then((list) => {
          if (Array.isArray(list)) setSshAliases(list);
        })
        .catch(() => {});
    }
  }, [cfg.enabled]);

  const patch = (partial: Partial<SSHTunnelConfig>) => {
    setTestResult(null);
    onChange({ ...cfg, ...partial });
  };

  const handleBrowseKey = async () => {
    try {
      const picked = await PickSSHPrivateKeyFile();
      if (picked) {
        patch({ privateKeyPath: picked });
      }
    } catch {
      // ignore picker cancel
    }
  };

  const handleTestSSH = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const msg = await TestSSHTunnel({
        engine: dbEngine,
        server: dbHost || '127.0.0.1',
        port: dbPort || (dbEngine === 'postgresql' ? 5432 : 1433),
        database: 'postgres',
        authType: 'sql',
        timeoutSeconds: 8,
        sshTunnel: { ...cfg, enabled: true },
      } as any);
      setTestResult({ ok: true, msg: msg || 'SSH tunnel verified!' });
    } catch (err: any) {
      setTestResult({ ok: false, msg: err?.message || String(err) });
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className={`ssh-tunnel-card ${cfg.enabled ? 'enabled' : ''} ${compact ? 'compact' : ''}`}>
      {/* Header + Switch */}
      <div className="ssh-tunnel-header">
        <div className="ssh-tunnel-title-wrap">
          <div className="ssh-tunnel-icon">
            <Shield size={15} />
          </div>
          <div>
            <div className="ssh-tunnel-title-row">
              <span className="ssh-tunnel-title">4. SSH Tunnel (Bastion)</span>
              {cfg.enabled && <span className="ssh-tunnel-badge">Encrypted</span>}
            </div>
            <div className="ssh-tunnel-subtitle">
              Forward database traffic securely over an SSH jump host or cloud VPS
            </div>
          </div>
        </div>

        <button
          type="button"
          role="switch"
          aria-checked={cfg.enabled}
          aria-label="Enable SSH Tunnel"
          className={`ssh-switch ${cfg.enabled ? 'on' : ''}`}
          onClick={() => patch({ enabled: !cfg.enabled })}
        >
          <span className="ssh-switch-knob" />
        </button>
      </div>

      {cfg.enabled && (
        <div className="ssh-tunnel-body">
          {/* Optional 1-click ~/.ssh/config import */}
          {sshAliases.length > 0 && (
            <div className="conn-input-group">
              <label>Import from ~/.ssh/config</label>
              <select
                className="conn-select"
                defaultValue=""
                onChange={(e) => {
                  const found = sshAliases.find((a) => a.alias === e.target.value);
                  if (!found) return;
                  patch({
                    host: found.hostName,
                    port: found.port || 22,
                    username: found.user || cfg.username || 'root',
                    authType: found.identityFile ? 'key' : cfg.authType,
                    privateKeyPath: found.identityFile || cfg.privateKeyPath,
                  });
                }}
              >
                <option value="">— Select an SSH host alias to auto-fill —</option>
                {sshAliases.map((a) => (
                  <option key={a.alias} value={a.alias}>
                    {a.alias} ({a.user ? `${a.user}@` : ''}
                    {a.hostName}:{a.port || 22})
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Hint when DB host is localhost */}
          {(dbHost === 'localhost' || dbHost === '127.0.0.1' || !dbHost) && (
            <div className="ssh-hint-box">
              <Info size={14} color="#0284c7" style={{ flexShrink: 0, marginTop: '1px' }} />
              <span>
                Database host <code>{dbHost || '127.0.0.1'}</code> resolves from the remote SSH
                server (ideal when PostgreSQL only listens on localhost on your VPS).
              </span>
            </div>
          )}

          {/* SSH Host / Port / Username */}
          <div className="conn-form-row">
            <div className="conn-input-group flex-2">
              <label>SSH Host / IP</label>
              <input
                type="text"
                value={cfg.host}
                onChange={(e) => patch({ host: e.target.value })}
                placeholder="e.g. 203.0.113.10 or vps.example.com"
                className="conn-input"
              />
            </div>

            <div className="conn-input-group conn-port-group">
              <label>SSH Port</label>
              <input
                type="number"
                min={1}
                max={65535}
                value={cfg.port}
                onChange={(e) => patch({ port: parseInt(e.target.value, 10) || 22 })}
                className="conn-input"
              />
            </div>

            <div className="conn-input-group flex-1">
              <label>SSH Username</label>
              <input
                type="text"
                value={cfg.username}
                onChange={(e) => patch({ username: e.target.value })}
                placeholder="root or ubuntu"
                className="conn-input"
              />
            </div>
          </div>

          {/* Auth Method Tabs */}
          <div className="conn-input-group">
            <label>SSH Authentication</label>
            <div className="conn-auth-segmented ssh-auth-segmented">
              {(
                [
                  { id: 'key', label: 'Private Key', icon: KeyRound },
                  { id: 'password', label: 'Password', icon: Lock },
                  { id: 'agent', label: 'SSH Agent', icon: Terminal },
                ] as const
              ).map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => patch({ authType: id })}
                  className={`conn-auth-pill ${cfg.authType === id ? 'active' : ''}`}
                >
                  <Icon size={13} />
                  <span>{label}</span>
                </button>
              ))}
            </div>
          </div>

          {/* Auth Specific Fields */}
          {cfg.authType === 'key' && (
            <div className="conn-form-row">
              <div className="conn-input-group flex-2">
                <label>Private Key Path</label>
                <div className="ssh-key-picker-row">
                  <input
                    type="text"
                    value={cfg.privateKeyPath || ''}
                    onChange={(e) => patch({ privateKeyPath: e.target.value })}
                    placeholder="~/.ssh/id_ed25519"
                    className="conn-input"
                  />
                  <button
                    type="button"
                    onClick={handleBrowseKey}
                    className="btn btn-secondary btn-sm"
                    title="Browse private key file"
                    style={{ flexShrink: 0 }}
                  >
                    <FolderOpen size={13} />
                    <span>Browse</span>
                  </button>
                </div>
              </div>

              <div className="conn-input-group flex-1">
                <label>Key Passphrase (optional)</label>
                <div className="conn-password-wrap">
                  <input
                    type={showSecret ? 'text' : 'password'}
                    value={cfg.passphrase || ''}
                    onChange={(e) => patch({ passphrase: e.target.value })}
                    placeholder="Leave blank if none"
                    className="conn-input"
                  />
                  <button
                    type="button"
                    onClick={() => setShowSecret((s) => !s)}
                    className="conn-toggle-eye"
                    tabIndex={-1}
                    title={showSecret ? 'Hide passphrase' : 'Show passphrase'}
                  >
                    {showSecret ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                </div>
              </div>
            </div>
          )}

          {cfg.authType === 'password' && (
            <div className="conn-input-group">
              <label>SSH Password</label>
              <div className="conn-password-wrap">
                <input
                  type={showSecret ? 'text' : 'password'}
                  value={cfg.password || ''}
                  onChange={(e) => patch({ password: e.target.value })}
                  placeholder="Enter SSH user password"
                  className="conn-input"
                />
                <button
                  type="button"
                  onClick={() => setShowSecret((s) => !s)}
                  className="conn-toggle-eye"
                  tabIndex={-1}
                  title={showSecret ? 'Hide password' : 'Show password'}
                >
                  {showSecret ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>
            </div>
          )}

          {cfg.authType === 'agent' && (
            <div className="ssh-hint-box">
              <Terminal size={14} color="#0284c7" style={{ flexShrink: 0, marginTop: '1px' }} />
              <span>
                Authenticates using keys loaded in your local SSH agent (<code>SSH_AUTH_SOCK</code>).
              </span>
            </div>
          )}

          {/* Footer: Strict Host Key + Opt-in Console + Test SSH */}
          <div className="ssh-tunnel-footer">
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px', alignItems: 'center' }}>
              <label className="ssh-hostkey-check">
                <input
                  type="checkbox"
                  checked={!!cfg.strictHostKey}
                  onChange={(e) => patch({ strictHostKey: e.target.checked })}
                />
                <span>
                  Verify host key (<code>~/.ssh/known_hosts</code>)
                </span>
              </label>

              <label
                className="ssh-hostkey-check"
                title="Show an opt-in DBA SSH Console drawer button in the Navbar when connected over this tunnel"
              >
                <input
                  type="checkbox"
                  checked={!!cfg.allowConsole}
                  onChange={(e) => patch({ allowConsole: e.target.checked })}
                />
                <span>Enable DBA SSH Console drawer</span>
              </label>
            </div>

            <button
              type="button"
              onClick={handleTestSSH}
              disabled={testing || !cfg.host.trim() || !cfg.username.trim()}
              className="btn btn-secondary btn-sm"
            >
              {testing ? <Loader2 size={13} className="spin" /> : <PlugZap size={13} />}
              <span>{testing ? 'Testing SSH...' : 'Test SSH Tunnel'}</span>
            </button>
          </div>

          {/* Inline Test Feedback */}
          {testResult && (
            <div className={`ssh-test-feedback ${testResult.ok ? 'ok' : 'err'}`}>
              {testResult.ok ? (
                <CheckCircle2 size={14} style={{ flexShrink: 0, marginTop: '1px' }} />
              ) : (
                <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: '1px' }} />
              )}
              <span>{testResult.msg}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

import React, { useEffect, useMemo, useState } from 'react';
import {
  Users,
  Shield,
  KeyRound,
  ChevronRight,
  ChevronDown,
  RotateCw,
  X,
  Lock,
  Unlock,
  AlertTriangle,
  Search,
  FileText,
  Terminal,
  Copy,
  Check,
  Wand2,
} from 'lucide-react';

export interface LinuxUserInfo {
  username: string;
  uid: number;
  gid: number;
  fullName: string;
  homeDir: string;
  shell: string;
  groups: string[];
  hasSudo: boolean;
  isRoot: boolean;
  lockStatus: string;
  sshKeyCount: number;
  sshKeyPreviews: string[];
  allowedInSsh: string;
}

export interface LinuxGroupInfo {
  name: string;
  gid: number;
  members: string[];
}

export interface LinuxSudoRule {
  file: string;
  content: string;
}

export interface LinuxUsersOverview {
  hostname: string;
  currentUser: string;
  permitRootLogin: string;
  passwordAuth: string;
  allowUsers: string[];
  users: LinuxUserInfo[];
  groups: LinuxGroupInfo[];
  sudoRules: LinuxSudoRule[];
  ufwStatus: string;
  pgHbaPath: string;
  pgHbaRules: string[];
  activeSessions: string;
  recentLogins: string;
  authLogEvents: string;
  listeningPorts: string;
  pgServiceStatus: string;
  fail2banStatus: string;
  diskUsage: string;
  inodeUsage: string;
  pgConfSummary: string;
  notes: string[];
}

interface LinuxUsersTreePanelProps {
  onClose: () => void;
  onPasteToTerminal?: (cmd: string) => void;
}

type PanelTab = 'users' | 'matrix' | 'groups' | 'builder' | 'security' | 'audit' | 'health';

const sq = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;

export const LinuxUsersTreePanel: React.FC<LinuxUsersTreePanelProps> = ({
  onClose,
  onPasteToTerminal,
}) => {
  const [data, setData] = useState<LinuxUsersOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<PanelTab>('users');
  const [search, setSearch] = useState('');
  const [expandedUsers, setExpandedUsers] = useState<Record<string, boolean>>({});
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Script Builder state (manual-run only)
  const [bMode, setBMode] = useState<'create' | 'grant_host'>('grant_host');
  const [bUsername, setBUsername] = useState('');
  const [bGroups, setBGroups] = useState('');
  const [bSshKey, setBSshKey] = useState('');
  const [bAddToAllowUsers, setBAddToAllowUsers] = useState(true);
  const [bForcePwChange, setBForcePwChange] = useState(false);
  const [bPgRole, setBPgRole] = useState('');
  const [bPgDbs, setBPgDbs] = useState('uddeshyo_dev');

  const load = async () => {
    const fn = (window as any)?.go?.main?.App?.InspectRemoteLinuxUsers;
    if (!fn) {
      setError('InspectRemoteLinuxUsers backend bridge is unavailable.');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res: LinuxUsersOverview = await fn();
      setData(res);
    } catch (e: any) {
      setError(e?.message ?? String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const copyText = (text: string, id: string) => {
    if (navigator?.clipboard?.writeText) {
      navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1500);
    }
  };

  const pasteCmd = (cmd: string) => {
    if (onPasteToTerminal) {
      onPasteToTerminal(cmd);
    } else {
      copyText(cmd, 'fallback');
    }
  };

  const term = search.trim().toLowerCase();

  const filteredUsers = useMemo(() => {
    if (!data?.users) return [];
    if (!term) return data.users;
    return data.users.filter(
      (u) =>
        u.username.toLowerCase().includes(term) ||
        u.fullName.toLowerCase().includes(term) ||
        u.groups.some((g) => g.toLowerCase().includes(term)),
    );
  }, [data, term]);

  const filteredGroups = useMemo(() => {
    if (!data?.groups) return [];
    if (!term) return data.groups;
    return data.groups.filter(
      (g) => g.name.toLowerCase().includes(term) || g.members.some((m) => m.toLowerCase().includes(term)),
    );
  }, [data, term]);

  const generatedScript = useMemo(() => {
    const uname = bUsername.trim() || '<username>';
    const lines: string[] = [];
    if (bMode === 'create') {
      lines.push(`# 1. Create Linux user`);
      lines.push(`sudo adduser ${uname}`);
    }
    const groups = bGroups
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (groups.length > 0) {
      lines.push(`# Add to groups`);
      groups.forEach((g) => {
        lines.push(`sudo groupadd -f ${g} && sudo usermod -aG ${g} ${uname}`);
      });
    }
    if (bSshKey.trim()) {
      lines.push(`# Install SSH public key for host login`);
      lines.push(`sudo mkdir -p /home/${uname}/.ssh && sudo chmod 700 /home/${uname}/.ssh`);
      lines.push(`echo ${sq(bSshKey.trim())} | sudo tee -a /home/${uname}/.ssh/authorized_keys > /dev/null`);
      lines.push(`sudo chmod 600 /home/${uname}/.ssh/authorized_keys && sudo chown -R ${uname}:${uname} /home/${uname}/.ssh`);
    }
    if (bAddToAllowUsers) {
      lines.push(`# Ensure ${uname} is allowed in sshd_config (if AllowUsers is active)`);
      lines.push(
        `if grep -qE '^AllowUsers\\b' /etc/ssh/sshd_config && ! grep -qE "^AllowUsers\\b.*\\b${uname}\\b" /etc/ssh/sshd_config; then sudo sed -i "/^AllowUsers\\b/s/\$/ ${uname}/" /etc/ssh/sshd_config && sudo sshd -t && sudo systemctl reload ssh; fi`,
      );
    }
    if (bForcePwChange) {
      lines.push(`# Force password change on next login`);
      lines.push(`sudo chage -d 0 ${uname}`);
    }
    if (bPgRole.trim() && bPgDbs.trim()) {
      const hba = data?.pgHbaPath || '/etc/postgresql/17/main/pg_hba.conf';
      lines.push(`# Append pg_hba.conf entries and reload PostgreSQL`);
      bPgDbs
        .split(',')
        .map((d) => d.trim())
        .filter(Boolean)
        .forEach((db) => {
          lines.push(
            `echo "host    ${db}    ${bPgRole.trim()}    0.0.0.0/0    scram-sha-256" | sudo tee -a ${hba} > /dev/null`,
          );
        });
      lines.push(`sudo systemctl reload postgresql`);
    }
    return lines.join('\n');
  }, [bMode, bUsername, bGroups, bSshKey, bAddToAllowUsers, bForcePwChange, bPgRole, bPgDbs, data?.pgHbaPath]);

  const toggleUser = (uname: string) =>
    setExpandedUsers((prev) => ({ ...prev, [uname]: !prev[uname] }));
  const toggleGroup = (gname: string) =>
    setExpandedGroups((prev) => ({ ...prev, [gname]: !prev[gname] }));

  return (
    <div
      style={{
        width: '48%',
        minWidth: 370,
        maxWidth: 680,
        borderLeft: '1px solid rgba(148, 163, 184, 0.2)',
        background: '#0b1220',
        display: 'flex',
        flexDirection: 'column',
        minHeight: 0,
        color: '#e2e8f0',
      }}
    >
      {/* Header */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '7px 10px',
          borderBottom: '1px solid rgba(148, 163, 184, 0.16)',
          background: 'rgba(15, 23, 42, 0.85)',
        }}
      >
        <Users size={14} color="#38bdf8" />
        <span style={{ fontSize: 12, fontWeight: 700 }}>Linux Users &amp; Host Access</span>
        {data?.hostname && (
          <span
            style={{
              fontSize: 10.5,
              padding: '1px 6px',
              borderRadius: 4,
              background: 'rgba(56, 189, 248, 0.12)',
              color: '#38bdf8',
              fontFamily: 'monospace',
            }}
          >
            {data.currentUser}@{data.hostname}
          </span>
        )}
        <div style={{ flex: 1 }} />
        <button
          type="button"
          className="ssh-console-icon-btn"
          onClick={load}
          disabled={loading}
          title="Refresh Linux users & permissions"
        >
          <RotateCw size={12} className={loading ? 'animate-spin' : ''} />
        </button>
        <button type="button" className="ssh-console-icon-btn" onClick={onClose} title="Close Users & Perms preview">
          <X size={13} />
        </button>
      </div>

      {/* SSHD Security Policy Bar */}
      {data && (
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 6,
            padding: '5px 10px',
            borderBottom: '1px solid rgba(148, 163, 184, 0.12)',
            fontSize: 10.5,
            background: 'rgba(15, 23, 42, 0.45)',
          }}
        >
          <span
            style={{
              padding: '1px 6px',
              borderRadius: 4,
              border: '1px solid rgba(148, 163, 184, 0.25)',
              color: data.permitRootLogin?.toLowerCase() === 'no' ? '#34d399' : '#fbbf24',
            }}
          >
            PermitRootLogin: {data.permitRootLogin || 'default'}
          </span>
          <span
            style={{
              padding: '1px 6px',
              borderRadius: 4,
              border: '1px solid rgba(148, 163, 184, 0.25)',
              color: data.passwordAuth?.toLowerCase() === 'no' ? '#34d399' : '#fbbf24',
            }}
          >
            PasswordAuth: {data.passwordAuth || 'default'}
          </span>
          <span
            style={{
              padding: '1px 6px',
              borderRadius: 4,
              border: '1px solid rgba(148, 163, 184, 0.25)',
              color: data.allowUsers.length > 0 ? '#38bdf8' : '#94a3b8',
            }}
            title={data.allowUsers.length > 0 ? data.allowUsers.join(', ') : 'No AllowUsers restriction in sshd_config'}
          >
            AllowUsers: {data.allowUsers.length > 0 ? `${data.allowUsers.length} listed` : 'all'}
          </span>
        </div>
      )}

      {/* Search + Mode Tabs */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          padding: '6px 10px',
          borderBottom: '1px solid rgba(148, 163, 184, 0.14)',
          flexWrap: 'wrap',
        }}
      >
        <div
          style={{
            flex: 1,
            minWidth: 120,
            display: 'flex',
            alignItems: 'center',
            gap: 5,
            background: 'rgba(15, 23, 42, 0.8)',
            border: '1px solid rgba(148, 163, 184, 0.22)',
            borderRadius: 5,
            padding: '3px 7px',
          }}
        >
          <Search size={11} color="#94a3b8" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter user or group..."
            style={{
              flex: 1,
              background: 'transparent',
              border: 'none',
              outline: 'none',
              color: '#e2e8f0',
              fontSize: 11.5,
            }}
          />
        </div>
        <div style={{ display: 'inline-flex', borderRadius: 5, overflow: 'hidden', border: '1px solid rgba(148, 163, 184, 0.25)' }}>
          {(
            [
              { id: 'users', label: `Users (${filteredUsers.length})` },
              { id: 'matrix', label: 'Matrix' },
              { id: 'groups', label: `Groups (${filteredGroups.length})` },
              { id: 'builder', label: 'Builder' },
              { id: 'security', label: 'Security' },
              { id: 'audit', label: 'Audit' },
              { id: 'health', label: 'Health' },
            ] as const
          ).map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => setViewMode(m.id)}
              style={{
                padding: '3px 7px',
                fontSize: 10.5,
                fontWeight: 600,
                border: 'none',
                cursor: 'pointer',
                background: viewMode === m.id ? '#2563eb' : 'transparent',
                color: viewMode === m.id ? '#fff' : '#94a3b8',
              }}
            >
              {m.label}
            </button>
          ))}
        </div>
      </div>

      {/* Body */}
      <div style={{ flex: 1, overflowY: 'auto', padding: '8px 10px', fontSize: 11.5 }}>
        {loading && !data && <div style={{ color: '#94a3b8', padding: 12 }}>Inspecting VPS users &amp; permissions...</div>}
        {error && (
          <div style={{ color: '#fda4af', display: 'flex', alignItems: 'center', gap: 6, padding: 8 }}>
            <AlertTriangle size={13} />
            <span>{error}</span>
          </div>
        )}
        {data?.notes?.map((n, i) => (
          <div
            key={i}
            style={{
              marginBottom: 8,
              padding: '5px 8px',
              borderRadius: 5,
              background: 'rgba(245, 158, 11, 0.1)',
              border: '1px solid rgba(245, 158, 11, 0.35)',
              color: '#fcd34d',
              fontSize: 10.5,
            }}
          >
            {n}
          </div>
        ))}

        {/* 1. USERS TREE */}
        {data && viewMode === 'users' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {filteredUsers.map((u) => {
              const isExp = Boolean(expandedUsers[u.username]);
              const isLocked = u.lockStatus === 'L' || u.lockStatus === 'LK';
              const matchingSudo = (data.sudoRules || []).filter(
                (r) => r.content.includes(u.username) || u.groups.some((g) => r.content.includes(`%${g}`)),
              );
              return (
                <div
                  key={u.username}
                  style={{
                    border: '1px solid rgba(148, 163, 184, 0.16)',
                    borderRadius: 6,
                    background: 'rgba(15, 23, 42, 0.6)',
                  }}
                >
                  <button
                    type="button"
                    onClick={() => toggleUser(u.username)}
                    style={{
                      width: '100%',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      padding: '6px 8px',
                      background: 'transparent',
                      border: 'none',
                      color: '#e2e8f0',
                      cursor: 'pointer',
                      textAlign: 'left',
                    }}
                  >
                    {isExp ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                    <span style={{ fontFamily: 'monospace', fontWeight: 700, color: u.isRoot ? '#fb7185' : '#38bdf8' }}>
                      {u.username}
                    </span>
                    <span style={{ fontSize: 10, color: '#64748b' }}>uid:{u.uid}</span>
                    {u.hasSudo && (
                      <span
                        style={{
                          fontSize: 9.5,
                          padding: '0px 5px',
                          borderRadius: 4,
                          background: 'rgba(245, 158, 11, 0.16)',
                          color: '#fbbf24',
                          border: '1px solid rgba(245, 158, 11, 0.35)',
                        }}
                      >
                        {u.isRoot ? 'ROOT' : 'SUDO'}
                      </span>
                    )}
                    {isLocked ? (
                      <span
                        style={{
                          fontSize: 9.5,
                          padding: '0px 5px',
                          borderRadius: 4,
                          background: 'rgba(244, 63, 94, 0.16)',
                          color: '#fda4af',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 3,
                        }}
                      >
                        <Lock size={9} /> LOCKED
                      </span>
                    ) : (
                      <span
                        style={{
                          fontSize: 9.5,
                          padding: '0px 5px',
                          borderRadius: 4,
                          background: 'rgba(16, 185, 129, 0.14)',
                          color: '#34d399',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 3,
                        }}
                      >
                        <Unlock size={9} /> ACTIVE
                      </span>
                    )}
                    <div style={{ flex: 1 }} />
                    <span style={{ fontSize: 10, color: '#94a3b8', display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                      <KeyRound size={10} /> {u.sshKeyCount}
                    </span>
                  </button>

                  {isExp && (
                    <div
                      style={{
                        borderTop: '1px solid rgba(148, 163, 184, 0.12)',
                        padding: '7px 10px 8px 24px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                        fontSize: 11,
                        color: '#cbd5e1',
                      }}
                    >
                      <div style={{ color: '#94a3b8' }}>
                        Home: <code style={{ color: '#e2e8f0' }}>{u.homeDir}</code> · Shell:{' '}
                        <code style={{ color: '#e2e8f0' }}>{u.shell}</code> · SSH Policy:{' '}
                        <strong style={{ color: u.allowedInSsh === 'denied' ? '#fb7185' : '#34d399' }}>
                          {u.allowedInSsh}
                        </strong>
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }}>
                        <span style={{ color: '#94a3b8', marginRight: 2 }}>Groups:</span>
                        {u.groups.map((g) => (
                          <span
                            key={g}
                            style={{
                              fontSize: 10,
                              padding: '1px 6px',
                              borderRadius: 4,
                              background: g === 'sudo' ? 'rgba(245, 158, 11, 0.16)' : 'rgba(148, 163, 184, 0.14)',
                              color: g === 'sudo' ? '#fbbf24' : '#e2e8f0',
                              fontFamily: 'monospace',
                            }}
                          >
                            {g}
                          </span>
                        ))}
                      </div>
                      {u.sshKeyPreviews.length > 0 && (
                        <div>
                          <div style={{ color: '#94a3b8', marginBottom: 2 }}>SSH Public Keys:</div>
                          {u.sshKeyPreviews.map((kp, idx) => (
                            <div
                              key={idx}
                              style={{
                                fontFamily: 'monospace',
                                fontSize: 10,
                                color: '#34d399',
                                wordBreak: 'break-all',
                              }}
                            >
                              {kp}
                            </div>
                          ))}
                        </div>
                      )}
                      {matchingSudo.length > 0 && (
                        <div>
                          <div style={{ color: '#fbbf24', marginBottom: 2 }}>Sudoers Rules:</div>
                          {matchingSudo.map((sr) => (
                            <pre
                              key={sr.file}
                              style={{
                                margin: '2px 0',
                                padding: 6,
                                borderRadius: 4,
                                background: '#020617',
                                fontSize: 10,
                                whiteSpace: 'pre-wrap',
                                color: '#cbd5e1',
                              }}
                            >
                              {`# /etc/sudoers.d/${sr.file}\n${sr.content}`}
                            </pre>
                          ))}
                        </div>
                      )}
                      {!u.isRoot && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginTop: 2 }}>
                          <button
                            type="button"
                            className="rbac-btn"
                            style={{ fontSize: 10, padding: '2px 7px' }}
                            onClick={() => {
                              setBMode('grant_host');
                              setBUsername(u.username);
                              setViewMode('builder');
                            }}
                            title="Open Script Builder prefilled for this user (grant host SSH / groups / key)"
                          >
                            <Wand2 size={10} /> Host Access Builder
                          </button>
                          <button
                            type="button"
                            className="rbac-btn"
                            style={{ fontSize: 10, padding: '2px 7px' }}
                            onClick={() =>
                              pasteCmd(
                                isLocked
                                  ? `sudo passwd -u ${u.username} && sudo usermod --expiredate "" ${u.username}`
                                  : `sudo passwd -l ${u.username} && sudo usermod --expiredate 1 ${u.username}`,
                              )
                            }
                            title="Paste lock/unlock command into terminal (does not auto-run)"
                          >
                            <Terminal size={10} /> {isLocked ? 'Paste Unlock' : 'Paste Lock'}
                          </button>
                          <button
                            type="button"
                            className="rbac-btn"
                            style={{ fontSize: 10, padding: '2px 7px' }}
                            onClick={() => pasteCmd(`sudo passwd ${u.username}`)}
                            title="Paste password reset command into terminal"
                          >
                            <Terminal size={10} /> Paste Reset PW
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* 2. ACCESS MATRIX */}
        {data && viewMode === 'matrix' && (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11 }}>
              <thead>
                <tr style={{ borderBottom: '1px solid rgba(148, 163, 184, 0.25)', color: '#94a3b8', textAlign: 'left' }}>
                  <th style={{ padding: '5px 6px' }}>User</th>
                  <th style={{ padding: '5px 6px' }}>SSH</th>
                  <th style={{ padding: '5px 6px' }}>Sudo</th>
                  <th style={{ padding: '5px 6px' }}>Status</th>
                  <th style={{ padding: '5px 6px' }}>Keys</th>
                  <th style={{ padding: '5px 6px' }}>Groups</th>
                </tr>
              </thead>
              <tbody>
                {filteredUsers.map((u) => {
                  const isLocked = u.lockStatus === 'L' || u.lockStatus === 'LK';
                  return (
                    <tr key={u.username} style={{ borderBottom: '1px solid rgba(148, 163, 184, 0.1)' }}>
                      <td style={{ padding: '5px 6px', fontFamily: 'monospace', fontWeight: 700, color: u.isRoot ? '#fb7185' : '#38bdf8' }}>
                        {u.username}
                      </td>
                      <td style={{ padding: '5px 6px', color: u.allowedInSsh === 'denied' ? '#fb7185' : '#34d399' }}>
                        {u.allowedInSsh === 'denied' ? 'Denied' : u.allowedInSsh === 'allowed' ? 'Allowed' : 'All'}
                      </td>
                      <td style={{ padding: '5px 6px', color: u.hasSudo ? '#fbbf24' : '#64748b' }}>
                        {u.isRoot ? 'ROOT' : u.hasSudo ? 'Yes' : 'No'}
                      </td>
                      <td style={{ padding: '5px 6px', color: isLocked ? '#fda4af' : '#34d399' }}>
                        {isLocked ? 'Locked' : 'Active'}
                      </td>
                      <td style={{ padding: '5px 6px', color: u.sshKeyCount > 0 ? '#34d399' : '#fbbf24' }}>
                        {u.sshKeyCount}
                      </td>
                      <td style={{ padding: '5px 6px', fontFamily: 'monospace', fontSize: 10, color: '#cbd5e1' }}>
                        {u.groups.join(', ')}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* 3. GROUPS TREE */}
        {data && viewMode === 'groups' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {filteredGroups.map((g) => {
              const isExp = Boolean(expandedGroups[g.name]);
              return (
                <div
                  key={g.name}
                  style={{
                    border: '1px solid rgba(148, 163, 184, 0.16)',
                    borderRadius: 6,
                    background: 'rgba(15, 23, 42, 0.6)',
                  }}
                >
                  <button
                    type="button"
                    onClick={() => toggleGroup(g.name)}
                    style={{
                      width: '100%',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      padding: '6px 8px',
                      background: 'transparent',
                      border: 'none',
                      color: '#e2e8f0',
                      cursor: 'pointer',
                      textAlign: 'left',
                    }}
                  >
                    {isExp ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                    <Shield size={11} color={g.name === 'sudo' ? '#fbbf24' : '#38bdf8'} />
                    <span style={{ fontFamily: 'monospace', fontWeight: 700 }}>{g.name}</span>
                    <span style={{ fontSize: 10, color: '#64748b' }}>gid:{g.gid}</span>
                    <div style={{ flex: 1 }} />
                    <span style={{ fontSize: 10, color: '#94a3b8' }}>{g.members.length} members</span>
                  </button>
                  {isExp && (
                    <div
                      style={{
                        borderTop: '1px solid rgba(148, 163, 184, 0.12)',
                        padding: '6px 10px 8px 26px',
                        display: 'flex',
                        flexWrap: 'wrap',
                        gap: 5,
                      }}
                    >
                      {g.members.length === 0 ? (
                        <span style={{ color: '#64748b', fontSize: 10.5 }}>No secondary members</span>
                      ) : (
                        g.members.map((m) => (
                          <span
                            key={m}
                            style={{
                              fontFamily: 'monospace',
                              fontSize: 10.5,
                              padding: '1px 6px',
                              borderRadius: 4,
                              background: 'rgba(56, 189, 248, 0.12)',
                              color: '#38bdf8',
                            }}
                          >
                            {m}
                          </span>
                        ))
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* 4. HOST ACCESS & USER SCRIPT BUILDER (MANUAL RUN) */}
        {viewMode === 'builder' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ fontSize: 11, color: '#94a3b8' }}>
              Generates exact commands to create a user or grant host SSH access. Nothing runs automatically — copy or paste into the terminal to run manually.
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className="rbac-btn"
                style={{
                  flex: 1,
                  background: bMode === 'grant_host' ? 'rgba(37, 99, 235, 0.25)' : undefined,
                  borderColor: bMode === 'grant_host' ? '#3b82f6' : undefined,
                }}
                onClick={() => setBMode('grant_host')}
              >
                Existing User → Grant Host Access
              </button>
              <button
                type="button"
                className="rbac-btn"
                style={{
                  flex: 1,
                  background: bMode === 'create' ? 'rgba(37, 99, 235, 0.25)' : undefined,
                  borderColor: bMode === 'create' ? '#3b82f6' : undefined,
                }}
                onClick={() => setBMode('create')}
              >
                Create New User + Access
              </button>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
              <div>
                <div style={{ fontSize: 10.5, color: '#94a3b8', marginBottom: 2 }}>Linux Username</div>
                <input
                  type="text"
                  list="linux-existing-users"
                  value={bUsername}
                  onChange={(e) => setBUsername(e.target.value)}
                  placeholder="e.g. drubo"
                  className="rbac-input"
                  style={{ width: '100%', fontSize: 11.5 }}
                />
                <datalist id="linux-existing-users">
                  {(data?.users || []).filter((u) => !u.isRoot).map((u) => (
                    <option key={u.username} value={u.username} />
                  ))}
                </datalist>
              </div>
              <div>
                <div style={{ fontSize: 10.5, color: '#94a3b8', marginBottom: 2 }}>Groups (comma-separated)</div>
                <input
                  type="text"
                  value={bGroups}
                  onChange={(e) => setBGroups(e.target.value)}
                  placeholder="e.g. dev_team, pg_log_viewers"
                  className="rbac-input"
                  style={{ width: '100%', fontSize: 11.5 }}
                />
              </div>
            </div>
            <div>
              <div style={{ fontSize: 10.5, color: '#94a3b8', marginBottom: 2 }}>SSH Public Key (.pub) — optional</div>
              <input
                type="text"
                value={bSshKey}
                onChange={(e) => setBSshKey(e.target.value)}
                placeholder="ssh-ed25519 AAAA... user@host"
                className="rbac-input"
                style={{ width: '100%', fontSize: 11 }}
              />
            </div>
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 11, color: '#cbd5e1' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                <input type="checkbox" checked={bAddToAllowUsers} onChange={(e) => setBAddToAllowUsers(e.target.checked)} />
                <span>Add to sshd AllowUsers + reload ssh</span>
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                <input type="checkbox" checked={bForcePwChange} onChange={(e) => setBForcePwChange(e.target.checked)} />
                <span>Force PW reset (chage -d 0)</span>
              </label>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
              <div>
                <div style={{ fontSize: 10.5, color: '#94a3b8', marginBottom: 2 }}>pg_hba.conf PG Role (optional)</div>
                <input
                  type="text"
                  value={bPgRole}
                  onChange={(e) => setBPgRole(e.target.value)}
                  placeholder="e.g. pg_drubo"
                  className="rbac-input"
                  style={{ width: '100%', fontSize: 11.5 }}
                />
              </div>
              <div>
                <div style={{ fontSize: 10.5, color: '#94a3b8', marginBottom: 2 }}>pg_hba.conf DBs</div>
                <input
                  type="text"
                  value={bPgDbs}
                  onChange={(e) => setBPgDbs(e.target.value)}
                  placeholder="uddeshyo_dev, uddeshyo_qa"
                  className="rbac-input"
                  style={{ width: '100%', fontSize: 11.5 }}
                />
              </div>
            </div>
            <pre
              style={{
                margin: 0,
                padding: 8,
                borderRadius: 6,
                background: '#020617',
                border: '1px solid rgba(148, 163, 184, 0.2)',
                fontSize: 10.5,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-all',
                color: '#34d399',
              }}
            >
              {generatedScript || '# Fill fields above to generate bash commands'}
            </pre>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
              <button
                type="button"
                className="rbac-btn"
                disabled={!generatedScript}
                onClick={() => copyText(generatedScript, 'builder')}
              >
                {copiedId === 'builder' ? <Check size={11} /> : <Copy size={11} />} Copy Script
              </button>
              <button
                type="button"
                className="rbac-btn rbac-btn-primary"
                disabled={!generatedScript}
                onClick={() => pasteCmd(generatedScript)}
                title="Pastes script into the active SSH terminal without pressing Enter"
              >
                <Terminal size={11} /> Paste to Terminal
              </button>
            </div>
          </div>
        )}

        {/* 5. SECURITY (SUDOERS + UFW + PG_HBA) */}
        {data && viewMode === 'security' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div>
              <div style={{ fontSize: 11, fontWeight: 700, color: '#38bdf8', marginBottom: 4 }}>
                UFW Firewall (`ufw status verbose`)
              </div>
              <pre
                style={{
                  margin: 0,
                  padding: 8,
                  borderRadius: 6,
                  background: '#020617',
                  border: '1px solid rgba(148, 163, 184, 0.18)',
                  fontSize: 10.5,
                  whiteSpace: 'pre-wrap',
                  color: '#cbd5e1',
                }}
              >
                {data.ufwStatus || 'UFW status unavailable (requires root or passwordless sudo ufw).'}
              </pre>
            </div>

            <div>
              <div style={{ fontSize: 11, fontWeight: 700, color: '#34d399', marginBottom: 4 }}>
                PostgreSQL `pg_hba.conf` {data.pgHbaPath ? `(${data.pgHbaPath})` : ''}
              </div>
              <pre
                style={{
                  margin: 0,
                  padding: 8,
                  borderRadius: 6,
                  background: '#020617',
                  border: '1px solid rgba(148, 163, 184, 0.18)',
                  fontSize: 10.5,
                  whiteSpace: 'pre-wrap',
                  color: '#cbd5e1',
                  maxHeight: 160,
                  overflowY: 'auto',
                }}
              >
                {data.pgHbaRules.length > 0
                  ? data.pgHbaRules.join('\n')
                  : 'No readable pg_hba.conf rules (requires root or passwordless sudo).'}
              </pre>
            </div>

            <div>
              <div style={{ fontSize: 11, fontWeight: 700, color: '#fbbf24', marginBottom: 4 }}>
                `/etc/sudoers.d/*` Rules ({data.sudoRules.length})
              </div>
              {data.sudoRules.length === 0 ? (
                <div style={{ color: '#94a3b8' }}>No readable /etc/sudoers.d rules found.</div>
              ) : (
                data.sudoRules.map((sr) => (
                  <div
                    key={sr.file}
                    style={{
                      border: '1px solid rgba(148, 163, 184, 0.18)',
                      borderRadius: 6,
                      overflow: 'hidden',
                      marginBottom: 6,
                    }}
                  >
                    <div
                      style={{
                        padding: '4px 8px',
                        background: 'rgba(15, 23, 42, 0.85)',
                        fontFamily: 'monospace',
                        fontSize: 10.5,
                        fontWeight: 700,
                        color: '#fbbf24',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 5,
                      }}
                    >
                      <FileText size={11} /> /etc/sudoers.d/{sr.file}
                    </div>
                    <pre
                      style={{
                        margin: 0,
                        padding: 8,
                        background: '#020617',
                        fontSize: 10.5,
                        whiteSpace: 'pre-wrap',
                        color: '#cbd5e1',
                      }}
                    >
                      {sr.content}
                    </pre>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {/* 6. LIVE SSH SESSIONS & LOGIN AUDIT */}
        {data && viewMode === 'audit' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div>
              <div style={{ fontSize: 11, fontWeight: 700, color: '#34d399', marginBottom: 4 }}>
                Active SSH Sessions (`who -u`)
              </div>
              <pre
                style={{
                  margin: 0,
                  padding: 8,
                  borderRadius: 6,
                  background: '#020617',
                  border: '1px solid rgba(148, 163, 184, 0.18)',
                  fontSize: 10.5,
                  whiteSpace: 'pre-wrap',
                  color: '#cbd5e1',
                }}
              >
                {data.activeSessions || 'No active interactive sessions reported.'}
              </pre>
            </div>

            <div>
              <div style={{ fontSize: 11, fontWeight: 700, color: '#38bdf8', marginBottom: 4 }}>
                Recent Logins (`last -n 20`)
              </div>
              <pre
                style={{
                  margin: 0,
                  padding: 8,
                  borderRadius: 6,
                  background: '#020617',
                  border: '1px solid rgba(148, 163, 184, 0.18)',
                  fontSize: 10.5,
                  whiteSpace: 'pre-wrap',
                  color: '#cbd5e1',
                  maxHeight: 190,
                  overflowY: 'auto',
                }}
              >
                {data.recentLogins || 'No wtmp login records available.'}
              </pre>
            </div>

            <div>
              <div style={{ fontSize: 11, fontWeight: 700, color: '#fbbf24', marginBottom: 4 }}>
                Auth Log Events (`/var/log/auth.log` — Accepted / Failed / Invalid User)
              </div>
              <pre
                style={{
                  margin: 0,
                  padding: 8,
                  borderRadius: 6,
                  background: '#020617',
                  border: '1px solid rgba(148, 163, 184, 0.18)',
                  fontSize: 10,
                  whiteSpace: 'pre-wrap',
                  color: '#cbd5e1',
                  maxHeight: 220,
                  overflowY: 'auto',
                }}
              >
                {data.authLogEvents || 'No readable /var/log/auth.log events (may require root or passwordless sudo).'}
              </pre>
            </div>
          </div>
        )}

        {/* 7. PORTS & SERVICES HEALTH */}
        {data && viewMode === 'health' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div>
              <div style={{ fontSize: 11, fontWeight: 700, color: '#38bdf8', marginBottom: 4 }}>
                Listening Ports (`ss -tulpn`)
              </div>
              <pre
                style={{
                  margin: 0,
                  padding: 8,
                  borderRadius: 6,
                  background: '#020617',
                  border: '1px solid rgba(148, 163, 184, 0.18)',
                  fontSize: 10,
                  whiteSpace: 'pre-wrap',
                  color: '#cbd5e1',
                  maxHeight: 180,
                  overflowY: 'auto',
                }}
              >
                {data.listeningPorts || 'Listening ports unavailable.'}
              </pre>
            </div>

            <div>
              <div style={{ fontSize: 11, fontWeight: 700, color: '#34d399', marginBottom: 4 }}>
                PostgreSQL Service (`systemctl status postgresql`)
              </div>
              <pre
                style={{
                  margin: 0,
                  padding: 8,
                  borderRadius: 6,
                  background: '#020617',
                  border: '1px solid rgba(148, 163, 184, 0.18)',
                  fontSize: 10,
                  whiteSpace: 'pre-wrap',
                  color: '#cbd5e1',
                  maxHeight: 170,
                  overflowY: 'auto',
                }}
              >
                {data.pgServiceStatus || 'systemctl status postgresql unavailable.'}
              </pre>
            </div>

            <div>
              <div style={{ fontSize: 11, fontWeight: 700, color: '#fbbf24', marginBottom: 4 }}>
                Fail2Ban (`fail2ban-client status`)
              </div>
              <pre
                style={{
                  margin: 0,
                  padding: 8,
                  borderRadius: 6,
                  background: '#020617',
                  border: '1px solid rgba(148, 163, 184, 0.18)',
                  fontSize: 10.5,
                  whiteSpace: 'pre-wrap',
                  color: '#cbd5e1',
                }}
              >
                {data.fail2banStatus || 'fail2ban-client not installed or requires root/sudo.'}
              </pre>
            </div>

            <div>
              <div style={{ fontSize: 11, fontWeight: 700, color: '#cbd5e1', marginBottom: 4 }}>
                Disk Usage (`df -h`)
              </div>
              <pre
                style={{
                  margin: 0,
                  padding: 8,
                  borderRadius: 6,
                  background: '#020617',
                  border: '1px solid rgba(148, 163, 184, 0.18)',
                  fontSize: 10,
                  whiteSpace: 'pre-wrap',
                  color: '#cbd5e1',
                }}
              >
                {data.diskUsage || 'Disk usage unavailable.'}
              </pre>
            </div>

            <div>
              <div style={{ fontSize: 11, fontWeight: 700, color: '#94a3b8', marginBottom: 4 }}>
                Inode Usage (`df -ih`)
              </div>
              <pre
                style={{
                  margin: 0,
                  padding: 8,
                  borderRadius: 6,
                  background: '#020617',
                  border: '1px solid rgba(148, 163, 184, 0.18)',
                  fontSize: 10,
                  whiteSpace: 'pre-wrap',
                  color: '#cbd5e1',
                }}
              >
                {data.inodeUsage || 'Inode usage unavailable.'}
              </pre>
            </div>

            <div>
              <div style={{ fontSize: 11, fontWeight: 700, color: '#38bdf8', marginBottom: 4 }}>
                PostgreSQL Config (`postgresql.conf` Key Settings)
              </div>
              <pre
                style={{
                  margin: 0,
                  padding: 8,
                  borderRadius: 6,
                  background: '#020617',
                  border: '1px solid rgba(148, 163, 184, 0.18)',
                  fontSize: 10,
                  whiteSpace: 'pre-wrap',
                  color: '#cbd5e1',
                }}
              >
                {data.pgConfSummary || 'postgresql.conf key settings unavailable.'}
              </pre>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

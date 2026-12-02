import React, { useState, useMemo } from 'react';
import {
  Grid3X3,
  Network,
  Star,
  Shield,
  Link2,
  SlidersHorizontal,
  AlertTriangle,
  Terminal,
  Users,
  GitCompare,
  KeyRound,
  Trash2,
  Eye,
  EyeOff,
  Wand2,
  X,
} from 'lucide-react';
import { PgRbacOverview, PgRole, SecurityAuditFinding, DDLOperation } from '../../../types/rbac';
import { PrivilegeMatrix } from './subtabs/PrivilegeMatrix';
import { DefaultPrivileges } from './subtabs/DefaultPrivileges';
import { RlsPolicies } from './subtabs/RlsPolicies';
import { FdwMappings } from './subtabs/FdwMappings';
import { RoleSettings } from './subtabs/RoleSettings';
import { SecurityAuditor } from './subtabs/SecurityAuditor';
import { RoleMemberships } from './subtabs/RoleMemberships';
import { RoleCompare } from './subtabs/RoleCompare';
import { SchemaErDiagram } from './subtabs/SchemaErDiagram';
import { ImpersonationDrawer } from './modals/ImpersonationDrawer';

// ─── Types ────────────────────────────────────────────────────────────────────

type WorkspaceSubTab =
  | 'matrix'
  | 'er-map'
  | 'memberships'
  | 'compare'
  | 'default-privs'
  | 'rls'
  | 'fdw'
  | 'settings'
  | 'auditor';

interface RbacWorkspaceProps {
  role: PgRole;
  overview: PgRbacOverview;
  auditFindings: SecurityAuditFinding[];
  activeDatabase?: string;
  onAddOp: (op: DDLOperation) => void;
  pendingOps?: DDLOperation[];
  globalSearch: string;
  refreshKey?: number;
}

// ─── Component ────────────────────────────────────────────────────────────────

export const RbacWorkspace: React.FC<RbacWorkspaceProps> = ({
  role,
  overview,
  auditFindings,
  activeDatabase,
  onAddOp,
  pendingOps = [],
  globalSearch,
  refreshKey = 0,
}) => {
  const [subTab, setSubTab] = useState<WorkspaceSubTab>('matrix');
  const [showImpersonate, setShowImpersonate] = useState(false);

  // Quick Reset Password modal state
  const [showResetPw, setShowResetPw] = useState(false);
  const [newPw, setNewPw] = useState('');
  const [confirmPw, setConfirmPw] = useState('');
  const [showPwText, setShowPwText] = useState(false);
  const [pwError, setPwError] = useState('');

  // Quick Drop User / Group Role modal state
  const [showDropRole, setShowDropRole] = useState(false);
  const [dropReassignTo, setDropReassignTo] = useState('');
  const [dropIncludeDropOwned, setDropIncludeDropOwned] = useState(false);

  const isProtectedRole = role.isPredefined || role.name === 'postgres';
  const dropRoleLabel = role.canLogin ? 'Drop User' : 'Drop Group Role';

  const reassignCandidates = useMemo(() => {
    const list = (overview.roles ?? []).filter((r) => r.name !== role.name && !r.isPredefined);
    return list.sort((a, b) => (a.name === 'postgres' ? -1 : b.name === 'postgres' ? 1 : a.name.localeCompare(b.name)));
  }, [overview.roles, role.name]);

  const qIdent = (v: string) => `"${v.replace(/"/g, '""')}"`;
  const qLit = (v: string) => `'${v.replace(/'/g, "''")}'`;

  const generateStrongPw = () => {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*_-';
    let out = '';
    const arr = new Uint32Array(20);
    window.crypto.getRandomValues(arr);
    for (let i = 0; i < 20; i++) out += chars[arr[i] % chars.length];
    setNewPw(out);
    setConfirmPw(out);
    setShowPwText(true);
    setPwError('');
  };

  const handleStageResetPassword = () => {
    if (!newPw) {
      setPwError('Enter a new password.');
      return;
    }
    if (newPw !== confirmPw) {
      setPwError('Passwords do not match.');
      return;
    }
    onAddOp({
      type: 'RAW_SQL',
      label: `Reset password for ${role.name}`,
      sql: `ALTER ROLE ${qIdent(role.name)} WITH PASSWORD ${qLit(newPw)};`,
    });
    setNewPw('');
    setConfirmPw('');
    setPwError('');
    setShowResetPw(false);
  };

  const handleStageDropRole = () => {
    if (isProtectedRole) return;
    if (dropReassignTo) {
      onAddOp({
        type: 'RAW_SQL',
        label: `Reassign owned objects from ${role.name} to ${dropReassignTo}`,
        sql: `REASSIGN OWNED BY ${qIdent(role.name)} TO ${qIdent(dropReassignTo)};`,
      });
    }
    if (dropIncludeDropOwned) {
      onAddOp({
        type: 'RAW_SQL',
        label: `Drop owned objects/grants for ${role.name}`,
        sql: `DROP OWNED BY ${qIdent(role.name)};`,
      });
    }
    onAddOp({
      type: 'DROP_ROLE',
      roleName: role.name,
    });
    setShowDropRole(false);
  };

  const criticalCount = auditFindings.filter((f) => f.severity === 'CRITICAL').length;
  const highCount = auditFindings.filter((f) => f.severity === 'HIGH').length;
  const auditBadgeCount = criticalCount + highCount;

  const tabs: Array<{
    key: WorkspaceSubTab;
    label: string;
    icon: React.ReactNode;
    badge?: number;
    badgeColor?: string;
  }> = [
      { key: 'matrix', label: 'Privilege Matrix', icon: <Grid3X3 size={13} /> },
      { key: 'er-map', label: 'ER / Schema Map', icon: <Network size={13} /> },
      { key: 'memberships', label: 'Memberships', icon: <Users size={13} /> },
      { key: 'compare', label: 'Compare Roles', icon: <GitCompare size={13} /> },
      { key: 'default-privs', label: 'Default Privs', icon: <Star size={13} /> },
      { key: 'rls', label: 'RLS Policies', icon: <Shield size={13} /> },
      { key: 'fdw', label: 'FDW & Mappings', icon: <Link2 size={13} /> },
      { key: 'settings', label: 'Role Settings', icon: <SlidersHorizontal size={13} /> },
      {
        key: 'auditor',
        label: 'Security Audit',
        icon: <AlertTriangle size={13} />,
        badge: auditBadgeCount || undefined,
        badgeColor: criticalCount > 0 ? 'var(--accent-red)' : 'var(--accent-amber)',
      },
    ];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      {/* Breadcrumb + Test as Role */}
      <div className="rbac-breadcrumb">
        <span>Roles</span>
        <span>/</span>
        <span className="rbac-mono" style={{ fontWeight: 700, color: 'var(--accent-cyan)' }}>
          {role.name}
        </span>
        <span>/</span>
        <span>{tabs.find((t) => t.key === subTab)?.label}</span>
        {activeDatabase && (
          <span
            className="rbac-stat-pill rbac-mono"
            style={{
              marginLeft: 8,
              color: '#34d399',
              borderColor: 'rgba(16, 185, 129, 0.4)',
              background: 'rgba(16, 185, 129, 0.1)',
              fontSize: 10.5,
            }}
            title={`Schemas, tables, sequences, functions, and DDL execute on database "${activeDatabase}"`}
          >
            DB: {activeDatabase}
          </span>
        )}
        <div className="rbac-spacer" />
        <button
          type="button"
          className="rbac-btn"
          disabled={role.isPredefined}
          style={{ padding: '3px 10px', fontSize: 11.5 }}
          onClick={() => {
            setNewPw('');
            setConfirmPw('');
            setPwError('');
            setShowPwText(false);
            setShowResetPw(true);
          }}
          title={
            role.isPredefined
              ? 'Built-in pg_* predefined roles cannot have a password set'
              : `Reset password for ${role.name}`
          }
        >
          <KeyRound size={12} /> Reset Password
        </button>
        <button
          type="button"
          className="rbac-btn rbac-btn-danger"
          disabled={isProtectedRole}
          style={{ padding: '3px 10px', fontSize: 11.5 }}
          onClick={() => {
            setDropReassignTo('');
            setDropIncludeDropOwned(false);
            setShowDropRole(true);
          }}
          title={
            isProtectedRole
              ? 'System and built-in roles cannot be dropped'
              : `${dropRoleLabel} (${role.name})`
          }
        >
          <Trash2 size={12} /> {dropRoleLabel}
        </button>
        <button
          type="button"
          className="rbac-btn"
          style={{ padding: '3px 10px', fontSize: 11.5 }}
          onClick={() => setShowImpersonate(true)}
          title={`Run a read-only test query impersonating ${role.name}`}
        >
          <Terminal size={12} /> Test as Role
        </button>
      </div>

      {/* Role Posture Summary Strip */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '6px',
          padding: '6px 14px',
          borderBottom: '1px solid var(--border-subtle)',
          background: 'var(--bg-canvas)',
          fontSize: '10.5px',
        }}
      >
        <span
          className="rbac-stat-pill"
          style={{
            color: role.canLogin ? 'var(--accent-cyan)' : 'var(--text-muted)',
            borderColor: role.canLogin ? 'rgba(56, 189, 248, 0.4)' : undefined,
          }}
        >
          {role.canLogin ? 'LOGIN' : 'NOLOGIN (Group)'}
        </span>
        {role.isSuperuser && (
          <span
            className="rbac-stat-pill"
            style={{ color: 'var(--accent-amber)', borderColor: 'rgba(245, 158, 11, 0.45)', fontWeight: 700 }}
          >
            SUPERUSER
          </span>
        )}
        {role.canCreateRole && <span className="rbac-stat-pill">CREATEROLE</span>}
        {role.canCreateDB && <span className="rbac-stat-pill">CREATEDB</span>}
        {role.isReplication && <span className="rbac-stat-pill">REPLICATION</span>}
        {role.bypassRLS && (
          <span className="rbac-stat-pill" style={{ color: 'var(--accent-red)', borderColor: 'rgba(244, 63, 94, 0.4)' }}>
            BYPASSRLS
          </span>
        )}
        {role.connLimit >= 0 && <span className="rbac-stat-pill">Conn Limit: {role.connLimit}</span>}
        {role.memberOf && role.memberOf.length > 0 && (
          <span className="rbac-stat-pill" title={role.memberOf.join(', ')}>
            Member of: {role.memberOf.slice(0, 3).join(', ')}
            {role.memberOf.length > 3 ? ` +${role.memberOf.length - 3}` : ''}
          </span>
        )}
      </div>

      {/* Subtab bar */}
      <div className="rbac-subtab-bar">
        {tabs.map((tab) => (
          <button
            key={tab.key}
            type="button"
            onClick={() => setSubTab(tab.key)}
            className={`rbac-subtab-btn ${subTab === tab.key ? 'active' : ''}`}
          >
            {tab.icon}
            <span>{tab.label}</span>
            {tab.badge !== undefined && (
              <span
                className="rbac-subtab-badge"
                style={{ background: tab.badgeColor ?? 'var(--accent-blue)' }}
              >
                {tab.badge}
              </span>
            )}
          </button>
        ))}
      </div>

      {/* Subtab content */}
      <div
        className={`rbac-subtab-content ${
          subTab === 'matrix' ||
          subTab === 'er-map' ||
          subTab === 'compare' ||
          subTab === 'default-privs' ||
          subTab === 'rls' ||
          subTab === 'auditor'
            ? 'rbac-subtab-flex'
            : ''
        }`}
      >
        {subTab === 'matrix' && (
          <PrivilegeMatrix
            role={role}
            allRoles={overview.roles ?? []}
            catalog={overview.catalog}
            onAddOp={onAddOp}
            pendingOps={pendingOps}
            globalSearch={globalSearch}
            refreshKey={refreshKey}
          />
        )}
        {subTab === 'er-map' && (
          <SchemaErDiagram
            role={role}
            activeDatabase={activeDatabase}
            onAddOp={onAddOp}
            globalSearch={globalSearch}
            refreshKey={refreshKey}
          />
        )}
        {subTab === 'memberships' && (
          <RoleMemberships role={role} allRoles={overview.roles ?? []} onAddOp={onAddOp} />
        )}
        {subTab === 'compare' && (
          <RoleCompare role={role} allRoles={overview.roles ?? []} onAddOp={onAddOp} />
        )}
        {subTab === 'default-privs' && (
          <DefaultPrivileges role={role} onAddOp={onAddOp} refreshKey={refreshKey} />
        )}
        {subTab === 'rls' && (
          <RlsPolicies role={role} onAddOp={onAddOp} globalSearch={globalSearch} refreshKey={refreshKey} />
        )}
        {subTab === 'fdw' && (
          <FdwMappings servers={overview.servers ?? []} fdws={overview.fdws ?? []} role={role} onAddOp={onAddOp} />
        )}
        {subTab === 'settings' && (
          <RoleSettings
            role={role}
            allRoles={overview.roles ?? []}
            onAddOp={onAddOp}
            pendingOps={pendingOps}
            refreshKey={refreshKey}
          />
        )}
        {subTab === 'auditor' && (
          <SecurityAuditor findings={auditFindings} onAddOp={onAddOp} />
        )}
      </div>

      {showImpersonate && (
        <ImpersonationDrawer
          roleName={role.name}
          catalog={overview.catalog}
          activeDatabase={activeDatabase}
          onClose={() => setShowImpersonate(false)}
        />
      )}

      {showResetPw && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(2, 6, 23, 0.72)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 120,
            padding: 16,
          }}
          onClick={() => setShowResetPw(false)}
        >
          <div
            style={{
              width: '100%',
              maxWidth: 420,
              background: 'var(--bg-surface, #0f172a)',
              border: '1px solid var(--border-subtle, #334155)',
              borderRadius: 10,
              padding: 18,
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
              boxShadow: '0 20px 50px rgba(0,0,0,0.6)',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700, fontSize: 13.5 }}>
                <KeyRound size={15} style={{ color: 'var(--accent-cyan)' }} />
                <span>Reset Password:</span>
                <span className="rbac-mono" style={{ color: 'var(--accent-cyan)' }}>{role.name}</span>
              </div>
              <button type="button" className="rbac-btn" style={{ padding: '2px 6px' }} onClick={() => setShowResetPw(false)}>
                <X size={13} />
              </button>
            </div>
            {!role.canLogin && (
              <div style={{ fontSize: 11.5, color: 'var(--accent-amber, #f59e0b)' }}>
                Note: This is a NOLOGIN group role. Setting a password still succeeds in PostgreSQL, though login remains disabled unless LOGIN is enabled.
              </div>
            )}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <label style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>New Password</label>
              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  type={showPwText ? 'text' : 'password'}
                  value={newPw}
                  onChange={(e) => {
                    setNewPw(e.target.value);
                    setPwError('');
                  }}
                  placeholder="Enter new password..."
                  className="rbac-input"
                  style={{ flex: 1 }}
                  autoFocus
                />
                <button
                  type="button"
                  className="rbac-btn"
                  onClick={() => setShowPwText((v) => !v)}
                  title={showPwText ? 'Hide password' : 'Show password'}
                >
                  {showPwText ? <EyeOff size={13} /> : <Eye size={13} />}
                </button>
                <button type="button" className="rbac-btn" onClick={generateStrongPw} title="Generate strong 20-char password">
                  <Wand2 size={13} /> Generate
                </button>
              </div>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <label style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>Confirm Password</label>
              <input
                type={showPwText ? 'text' : 'password'}
                value={confirmPw}
                onChange={(e) => {
                  setConfirmPw(e.target.value);
                  setPwError('');
                }}
                placeholder="Confirm new password..."
                className="rbac-input"
              />
            </div>
            {pwError && (
              <div style={{ fontSize: 11.5, color: 'var(--accent-red, #f43f5e)' }}>{pwError}</div>
            )}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
              <button type="button" className="rbac-btn" onClick={() => setShowResetPw(false)}>
                Cancel
              </button>
              <button type="button" className="rbac-btn rbac-btn-primary" onClick={handleStageResetPassword}>
                <KeyRound size={12} /> Stage Password Reset
              </button>
            </div>
          </div>
        </div>
      )}

      {showDropRole && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(2, 6, 23, 0.72)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 120,
            padding: 16,
          }}
          onClick={() => setShowDropRole(false)}
        >
          <div
            style={{
              width: '100%',
              maxWidth: 460,
              background: 'var(--bg-surface, #0f172a)',
              border: '1px solid rgba(244, 63, 94, 0.45)',
              borderRadius: 10,
              padding: 18,
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
              boxShadow: '0 20px 50px rgba(0,0,0,0.6)',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700, fontSize: 13.5, color: '#fb7185' }}>
                <Trash2 size={15} />
                <span>{dropRoleLabel}:</span>
                <span className="rbac-mono">{role.name}</span>
              </div>
              <button type="button" className="rbac-btn" style={{ padding: '2px 6px' }} onClick={() => setShowDropRole(false)}>
                <X size={13} />
              </button>
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.5 }}>
              Stages <code className="rbac-mono">DROP ROLE {qIdent(role.name)};</code> in the Live DDL queue. If this role owns objects or holds grants in{' '}
              <strong style={{ color: 'var(--text-primary)' }}>{activeDatabase || 'the current database'}</strong>, PostgreSQL requires reassigning or dropping owned objects first.
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <label style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                Optional: Reassign owned objects before dropping
              </label>
              <select
                value={dropReassignTo}
                onChange={(e) => setDropReassignTo(e.target.value)}
                className="rbac-select"
              >
                <option value="">-- Direct DROP ROLE (no REASSIGN OWNED) --</option>
                {reassignCandidates.map((r) => (
                  <option key={r.oid} value={r.name}>
                    REASSIGN OWNED BY {role.name} TO {r.name}
                  </option>
                ))}
              </select>
            </div>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-muted)', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={dropIncludeDropOwned}
                onChange={(e) => setDropIncludeDropOwned(e.target.checked)}
              />
              <span>Also stage <code className="rbac-mono">DROP OWNED BY {qIdent(role.name)};</code> (revokes remaining DB privileges)</span>
            </label>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
              <button type="button" className="rbac-btn" onClick={() => setShowDropRole(false)}>
                Cancel
              </button>
              <button type="button" className="rbac-btn rbac-btn-danger" onClick={handleStageDropRole}>
                <Trash2 size={12} /> Stage {dropRoleLabel}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

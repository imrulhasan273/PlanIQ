import React, { useState } from 'react';
import { Users, ArrowRight, Plus, Trash2, Shield } from 'lucide-react';
import { PgRole, DDLOperation } from '../../../../types/rbac';

interface RoleMembershipsProps {
  role: PgRole;
  allRoles: PgRole[];
  onAddOp: (op: DDLOperation) => void;
}

export const RoleMemberships: React.FC<RoleMembershipsProps> = ({
  role,
  allRoles,
  onAddOp,
}) => {
  const [parentToAdd, setParentToAdd] = useState('');
  const [memberToAdd, setMemberToAdd] = useState('');

  const parentSet = new Set(role.memberOf ?? []);
  const childSet = new Set(role.members ?? []);

  const availableParents = allRoles.filter(
    (r) => r.name !== role.name && !parentSet.has(r.name),
  );
  const availableMembers = allRoles.filter(
    (r) => r.name !== role.name && !childSet.has(r.name),
  );

  return (
    <div className="rbac-scroll-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* Visual Inheritance Flow */}
      <div className="rbac-card" style={{ padding: '12px 14px' }}>
        <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-main)', marginBottom: 8 }}>
          Role Inheritance Hierarchy
        </div>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 10,
            fontSize: 12,
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, alignItems: 'center' }}>
            <span style={{ color: 'var(--text-muted)', fontSize: 11, fontWeight: 600 }}>Parents:</span>
            {(role.memberOf ?? []).length === 0 ? (
              <span className="rbac-stat-pill">None</span>
            ) : (
              (role.memberOf ?? []).map((p) => (
                <span key={p} className="rbac-stat-pill" style={{ color: 'var(--accent-cyan)', borderColor: 'rgba(56,189,248,0.4)' }}>
                  {p}
                </span>
              ))
            )}
          </div>

          <ArrowRight size={14} color="var(--text-dim)" />

          <span
            className="rbac-stat-pill"
            style={{
              background: 'rgba(59, 130, 246, 0.14)',
              borderColor: 'var(--accent-blue)',
              color: 'var(--accent-cyan)',
              fontWeight: 700,
              padding: '3px 10px',
            }}
          >
            {role.name}
          </span>

          <ArrowRight size={14} color="var(--text-dim)" />

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, alignItems: 'center' }}>
            <span style={{ color: 'var(--text-muted)', fontSize: 11, fontWeight: 600 }}>Members:</span>
            {(role.members ?? []).length === 0 ? (
              <span className="rbac-stat-pill">None</span>
            ) : (
              (role.members ?? []).map((m) => (
                <span key={m} className="rbac-stat-pill" style={{ color: 'var(--accent-emerald)', borderColor: 'rgba(16,185,129,0.4)' }}>
                  {m}
                </span>
              ))
            )}
          </div>
        </div>
      </div>

      {/* 2-Column Management */}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
        {/* Left: Member Of (Parents) */}
        <div className="rbac-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            <Shield size={14} color="var(--accent-cyan)" />
            <span className="rbac-section-title">
              Member Of ({(role.memberOf ?? []).length})
            </span>
          </div>
          <p style={{ margin: 0, fontSize: 11.5, color: 'var(--text-muted)' }}>
            <code className="rbac-mono">{role.name}</code> inherits privileges from these parent roles/groups.
          </p>

          <div style={{ display: 'flex', gap: 6 }}>
            <select
              className="rbac-select"
              style={{ flex: 1 }}
              value={parentToAdd}
              onChange={(e) => setParentToAdd(e.target.value)}
            >
              <option value="">Select parent role to grant...</option>
              {availableParents.map((r) => (
                <option key={r.oid} value={r.name}>
                  {r.name} {r.canLogin ? '(LOGIN)' : '(GROUP)'}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="rbac-btn rbac-btn-primary"
              disabled={!parentToAdd}
              onClick={() => {
                if (!parentToAdd) return;
                onAddOp({ type: 'GRANT_ROLE', parentRole: parentToAdd, memberRole: role.name });
                setParentToAdd('');
              }}
            >
              <Plus size={12} /> Grant
            </button>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {(role.memberOf ?? []).length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--text-dim)', padding: '12px 0' }}>
                Not a member of any parent role.
              </div>
            ) : (
              (role.memberOf ?? []).map((parentName) => (
                <div
                  key={parentName}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '6px 10px',
                    borderRadius: 7,
                    background: 'var(--bg-card)',
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  <span className="rbac-mono" style={{ fontSize: 12, fontWeight: 600 }}>
                    {parentName}
                  </span>
                  <button
                    type="button"
                    className="rbac-btn rbac-btn-danger"
                    style={{ padding: '2px 8px', fontSize: 11 }}
                    onClick={() =>
                      onAddOp({ type: 'REVOKE_ROLE', parentRole: parentName, memberRole: role.name })
                    }
                    title={`Revoke ${parentName} from ${role.name}`}
                  >
                    <Trash2 size={11} /> Revoke
                  </button>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Right: Members (Children) */}
        <div className="rbac-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            <Users size={14} color="var(--accent-emerald)" />
            <span className="rbac-section-title">
              Child Members ({(role.members ?? []).length})
            </span>
          </div>
          <p style={{ margin: 0, fontSize: 11.5, color: 'var(--text-muted)' }}>
            Roles and users that inherit privileges from <code className="rbac-mono">{role.name}</code>.
          </p>

          <div style={{ display: 'flex', gap: 6 }}>
            <select
              className="rbac-select"
              style={{ flex: 1 }}
              value={memberToAdd}
              onChange={(e) => setMemberToAdd(e.target.value)}
            >
              <option value="">Select role/user to add...</option>
              {availableMembers.map((r) => (
                <option key={r.oid} value={r.name}>
                  {r.name} {r.canLogin ? '(LOGIN)' : '(GROUP)'}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="rbac-btn rbac-btn-primary"
              disabled={!memberToAdd}
              onClick={() => {
                if (!memberToAdd) return;
                onAddOp({ type: 'GRANT_ROLE', parentRole: role.name, memberRole: memberToAdd });
                setMemberToAdd('');
              }}
            >
              <Plus size={12} /> Add
            </button>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {(role.members ?? []).length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--text-dim)', padding: '12px 0' }}>
                No child roles inherit from {role.name}.
              </div>
            ) : (
              (role.members ?? []).map((childName) => (
                <div
                  key={childName}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '6px 10px',
                    borderRadius: 7,
                    background: 'var(--bg-card)',
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  <span className="rbac-mono" style={{ fontSize: 12, fontWeight: 600 }}>
                    {childName}
                  </span>
                  <button
                    type="button"
                    className="rbac-btn rbac-btn-danger"
                    style={{ padding: '2px 8px', fontSize: 11 }}
                    onClick={() =>
                      onAddOp({ type: 'REVOKE_ROLE', parentRole: role.name, memberRole: childName })
                    }
                    title={`Revoke ${role.name} from ${childName}`}
                  >
                    <Trash2 size={11} /> Revoke
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

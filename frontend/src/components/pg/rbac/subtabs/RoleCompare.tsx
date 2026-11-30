import React, { useEffect, useMemo, useState } from 'react';
import { GitCompare, RefreshCw, Plus, CheckCircle2 } from 'lucide-react';
import { PgRole, DDLOperation } from '../../../../types/rbac';
import {
  GetPgTablePrivilegesForRole,
  GetPgSchemaPrivilegesForRole,
} from '../../../../../wailsjs/go/main/App';

interface RoleCompareProps {
  role: PgRole;
  allRoles: PgRole[];
  onAddOp: (op: DDLOperation) => void;
}

interface DiffRow {
  key: string;
  objectType: 'SCHEMA' | 'TABLE';
  objectName: string;
  privsA: string[];
  privsB: string[];
  missingInA: string[];
  missingInB: string[];
}

export const RoleCompare: React.FC<RoleCompareProps> = ({
  role,
  allRoles,
  onAddOp,
}) => {
  const otherRoles = useMemo(
    () => allRoles.filter((r) => r.name !== role.name),
    [allRoles, role.name],
  );
  const [targetRoleName, setTargetRoleName] = useState<string>(() => otherRoles[0]?.name ?? '');
  const [loading, setLoading] = useState(false);
  const [rows, setRows] = useState<DiffRow[]>([]);
  const [showOnlyDiffs, setShowOnlyDiffs] = useState(true);

  useEffect(() => {
    if (!targetRoleName && otherRoles.length > 0) {
      setTargetRoleName(otherRoles[0].name);
    }
  }, [otherRoles, targetRoleName]);

  const targetRole = useMemo(
    () => allRoles.find((r) => r.name === targetRoleName) ?? null,
    [allRoles, targetRoleName],
  );

  const loadComparison = async () => {
    if (!targetRoleName) return;
    setLoading(true);
    try {
      const [tblA, schA, tblB, schB] = await Promise.all([
        GetPgTablePrivilegesForRole(role.name).catch(() => []),
        GetPgSchemaPrivilegesForRole(role.name).catch(() => []),
        GetPgTablePrivilegesForRole(targetRoleName).catch(() => []),
        GetPgSchemaPrivilegesForRole(targetRoleName).catch(() => []),
      ]);

      const mapA = new Map<string, { objectType: 'SCHEMA' | 'TABLE'; objectName: string; privs: Set<string> }>();
      const mapB = new Map<string, { objectType: 'SCHEMA' | 'TABLE'; objectName: string; privs: Set<string> }>();

      const addEntries = (
        targetMap: typeof mapA,
        list: any[],
        kind: 'SCHEMA' | 'TABLE',
      ) => {
        for (const item of list || []) {
          const objName =
            kind === 'SCHEMA'
              ? item.schemaName
              : `${item.objectSchema || 'public'}.${item.objectName}`;
          const key = `${kind}:${objName}`;
          if (!targetMap.has(key)) {
            targetMap.set(key, { objectType: kind, objectName: objName, privs: new Set() });
          }
          if (item.privilegeType) {
            targetMap.get(key)!.privs.add(String(item.privilegeType).toUpperCase());
          }
        }
      };

      addEntries(mapA, schA as any[], 'SCHEMA');
      addEntries(mapA, tblA as any[], 'TABLE');
      addEntries(mapB, schB as any[], 'SCHEMA');
      addEntries(mapB, tblB as any[], 'TABLE');

      const allKeys = Array.from(new Set([...mapA.keys(), ...mapB.keys()])).sort();
      const computed: DiffRow[] = allKeys.map((key) => {
        const a = mapA.get(key);
        const b = mapB.get(key);
        const privsA = Array.from(a?.privs ?? []).sort();
        const privsB = Array.from(b?.privs ?? []).sort();
        const setA = new Set(privsA);
        const setB = new Set(privsB);
        return {
          key,
          objectType: a?.objectType ?? b?.objectType ?? 'TABLE',
          objectName: a?.objectName ?? b?.objectName ?? key,
          privsA,
          privsB,
          missingInA: privsB.filter((p) => !setA.has(p)),
          missingInB: privsA.filter((p) => !setB.has(p)),
        };
      });

      setRows(computed);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadComparison();
  }, [role.name, targetRoleName]);

  const visibleRows = useMemo(() => {
    if (!showOnlyDiffs) return rows;
    return rows.filter((r) => r.missingInA.length > 0 || r.missingInB.length > 0);
  }, [rows, showOnlyDiffs]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <div className="rbac-sticky-controls">
        <div className="rbac-toolbar">
          <GitCompare size={14} color="var(--accent-cyan)" />
          <span style={{ fontSize: 12, fontWeight: 700 }}>{role.name}</span>
          <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>vs</span>
          <select
            className="rbac-select"
            value={targetRoleName}
            onChange={(e) => setTargetRoleName(e.target.value)}
            style={{ minWidth: 180 }}
          >
            {otherRoles.map((r) => (
              <option key={r.oid} value={r.name}>
                {r.name} {r.canLogin ? '(LOGIN)' : '(GROUP)'}
              </option>
            ))}
          </select>

          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11.5, color: 'var(--text-muted)', cursor: 'pointer', marginLeft: 8 }}>
            <input
              type="checkbox"
              checked={showOnlyDiffs}
              onChange={(e) => setShowOnlyDiffs(e.target.checked)}
            />
            <span>Differences only</span>
          </label>

          <div className="rbac-spacer" />
          <button type="button" className="rbac-btn" onClick={loadComparison} disabled={loading}>
            <RefreshCw size={12} className={loading ? 'rbac-spin' : ''} /> Refresh
          </button>
        </div>
      </div>

      <div className="rbac-scroll-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {/* Attribute Summary Comparison */}
        {targetRole && (
          <div className="rbac-card" style={{ padding: '10px 14px', display: 'flex', flexWrap: 'wrap', gap: 12, fontSize: 11.5 }}>
            <div>
              <strong>{role.name}:</strong>{' '}
              <span style={{ color: 'var(--text-muted)' }}>
                {role.canLogin ? 'LOGIN' : 'NOLOGIN'} · {role.isSuperuser ? 'SUPERUSER' : 'Standard'} · Member of [{(role.memberOf ?? []).join(', ') || 'none'}]
              </span>
            </div>
            <div>
              <strong>{targetRole.name}:</strong>{' '}
              <span style={{ color: 'var(--text-muted)' }}>
                {targetRole.canLogin ? 'LOGIN' : 'NOLOGIN'} · {targetRole.isSuperuser ? 'SUPERUSER' : 'Standard'} · Member of [{(targetRole.memberOf ?? []).join(', ') || 'none'}]
              </span>
            </div>
          </div>
        )}

        {/* Privilege Diff Table */}
        {visibleRows.length === 0 ? (
          <div className="rbac-card" style={{ textAlign: 'center', padding: 28, color: 'var(--text-muted)', fontSize: 12.5 }}>
            <CheckCircle2 size={22} color="var(--accent-emerald)" style={{ marginBottom: 6 }} />
            <div>
              {loading
                ? 'Comparing object privileges...'
                : `No schema/table privilege differences between ${role.name} and ${targetRoleName}.`}
            </div>
          </div>
        ) : (
          <div className="rbac-table-wrap">
            <table className="rbac-table">
              <thead>
                <tr>
                  <th>Object</th>
                  <th>{role.name}</th>
                  <th>{targetRoleName}</th>
                  <th style={{ textAlign: 'right' }}>Quick Sync</th>
                </tr>
              </thead>
              <tbody>
                {visibleRows.map((row) => (
                  <tr key={row.key}>
                    <td>
                      <span className="rbac-stat-pill" style={{ marginRight: 6, fontSize: 9.5 }}>
                        {row.objectType}
                      </span>
                      <span className="rbac-mono" style={{ fontWeight: 600 }}>
                        {row.objectName}
                      </span>
                    </td>
                    <td className="rbac-mono" style={{ fontSize: 11 }}>
                      {row.privsA.length > 0 ? row.privsA.join(', ') : <span style={{ color: 'var(--text-dim)' }}>—</span>}
                    </td>
                    <td className="rbac-mono" style={{ fontSize: 11 }}>
                      {row.privsB.length > 0 ? row.privsB.join(', ') : <span style={{ color: 'var(--text-dim)' }}>—</span>}
                    </td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      {row.missingInA.length > 0 && (
                        <button
                          type="button"
                          className="rbac-btn"
                          style={{ padding: '2px 7px', fontSize: 10.5, marginRight: 4 }}
                          onClick={() => {
                            row.missingInA.forEach((priv) =>
                              onAddOp({
                                type: 'GRANT',
                                privilege: priv,
                                objectType: row.objectType,
                                objectName: row.objectName,
                                grantee: role.name,
                              }),
                            );
                          }}
                        >
                          <Plus size={10} /> Grant to {role.name}
                        </button>
                      )}
                      {row.missingInB.length > 0 && (
                        <button
                          type="button"
                          className="rbac-btn"
                          style={{ padding: '2px 7px', fontSize: 10.5 }}
                          onClick={() => {
                            row.missingInB.forEach((priv) =>
                              onAddOp({
                                type: 'GRANT',
                                privilege: priv,
                                objectType: row.objectType,
                                objectName: row.objectName,
                                grantee: targetRoleName,
                              }),
                            );
                          }}
                        >
                          <Plus size={10} /> Grant to {targetRoleName}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};

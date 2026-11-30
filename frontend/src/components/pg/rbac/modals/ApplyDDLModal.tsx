import React, { useEffect, useState } from 'react';
import { AlertTriangle, Shield, Check, ShieldAlert } from 'lucide-react';
import { GetLiveDBStatus } from '../../../../../wailsjs/go/main/App';

// ─── Props ────────────────────────────────────────────────────────────────────

interface ApplyDDLModalProps {
  ddl: string;
  opCount: number;
  targetDatabase?: string;
  execMode?: 'local' | 'remote_ssh';
  sshTunneled?: boolean;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
}

// ─── Component ────────────────────────────────────────────────────────────────

export const ApplyDDLModal: React.FC<ApplyDDLModalProps> = ({
  ddl,
  opCount,
  targetDatabase,
  execMode = 'local',
  sshTunneled = false,
  onCancel,
  onConfirm,
}) => {
  const [checks, setChecks] = useState({
    reviewed: false,
    testedDev: false,
    understood: false,
  });
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isProd, setIsProd] = useState(false);
  const [prodTyped, setProdTyped] = useState('');

  useEffect(() => {
    GetLiveDBStatus()
      .then((st) => {
        if (st?.environment?.toLowerCase() === 'prod') {
          setIsProd(true);
        }
      })
      .catch(() => {});
  }, []);

  const allChecked =
    checks.reviewed &&
    checks.testedDev &&
    checks.understood &&
    (!isProd || prodTyped.trim().toUpperCase() === 'PROD');

  const toggleCheck = (key: keyof typeof checks) =>
    setChecks((prev) => ({ ...prev, [key]: !prev[key] }));

  const handleConfirm = async () => {
    if (!allChecked) return;
    setApplying(true);
    setError(null);
    try {
      await onConfirm();
    } catch (e: any) {
      setError(e?.message ?? String(e));
      setApplying(false);
    }
  };

  return (
    <div className="rbac-modal-backdrop" onClick={onCancel}>
      <div className="rbac-modal" onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div className="rbac-modal-header">
          <AlertTriangle size={16} style={{ color: 'var(--accent-amber)' }} />
          <span>Apply DDL to Server</span>
        </div>

        {/* Body */}
        <div className="rbac-modal-body">
          <p style={{ fontSize: 13, color: 'var(--text-muted)', margin: 0 }}>
            This will execute{' '}
            <strong style={{ color: 'var(--text-main)' }}>
              {opCount} statement{opCount !== 1 ? 's' : ''}
            </strong>{' '}
            inside a single transaction on database{' '}
            <strong className="rbac-mono" style={{ color: '#34d399' }}>
              {targetDatabase || 'current session DB'}
            </strong>
            {sshTunneled && (
              <>
                {' '}via{' '}
                <strong style={{ color: execMode === 'remote_ssh' ? '#34d399' : 'var(--accent-cyan)' }}>
                  {execMode === 'remote_ssh' ? 'Direct VPS (SSH psql)' : 'Local (via SSH Tunnel)'}
                </strong>
              </>
            )}
            .
          </p>

          <div className="rbac-card" style={{ maxHeight: 120, overflowY: 'auto', padding: 10 }}>
            <pre className="rbac-code-pre" style={{ color: 'var(--text-muted)' }}>
              {ddl.split('\n').slice(0, 8).join('\n')}
              {ddl.split('\n').length > 8 && '\n…'}
            </pre>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {[
              { key: 'reviewed' as const, label: 'I have reviewed the generated DDL above' },
              { key: 'testedDev' as const, label: 'I have tested this change in a dev environment' },
              { key: 'understood' as const, label: 'I understand GRANT/REVOKE changes are immediate' },
            ].map(({ key, label }) => (
              <label
                key={key}
                style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', userSelect: 'none' }}
                onClick={() => toggleCheck(key)}
              >
                <span
                  style={{
                    width: 16,
                    height: 16,
                    borderRadius: 4,
                    border: `1px solid ${checks[key] ? 'var(--accent-blue)' : 'var(--border-medium)'}`,
                    background: checks[key] ? 'var(--accent-blue)' : 'transparent',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flexShrink: 0,
                  }}
                >
                  {checks[key] && <Check size={10} color="#fff" />}
                </span>
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{label}</span>
              </label>
            ))}
          </div>

          {isProd && (
            <div
              style={{
                padding: '9px 11px',
                borderRadius: '7px',
                background: 'rgba(244, 63, 94, 0.12)',
                border: '1px solid rgba(244, 63, 94, 0.4)',
                display: 'flex',
                flexDirection: 'column',
                gap: '6px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', color: '#f43f5e', fontSize: '11.5px', fontWeight: 700 }}>
                <ShieldAlert size={14} />
                <span>PROD Safety Guardrail Active</span>
              </div>
              <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                You are connected to a <strong>PROD</strong> profile. Type <code style={{ color: '#f43f5e', fontWeight: 700 }}>PROD</code> to unlock DDL execution:
              </span>
              <input
                type="text"
                value={prodTyped}
                onChange={(e) => setProdTyped(e.target.value)}
                placeholder="Type PROD"
                className="conn-input"
              />
            </div>
          )}

          {error && <div className="rbac-empty-error-box">{error}</div>}
        </div>

        {/* Footer */}
        <div className="rbac-modal-footer">
          <button type="button" onClick={onCancel} className="rbac-btn" style={{ flex: 1 }}>
            Cancel
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            disabled={!allChecked || applying}
            className="rbac-btn rbac-btn-primary"
            style={{ flex: 1 }}
          >
            <Shield size={13} />
            {applying ? 'Applying…' : 'Confirm & Apply'}
          </button>
        </div>
      </div>
    </div>
  );
};

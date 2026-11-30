import React from 'react';
import { HelpCircle, ShieldCheck } from 'lucide-react';

interface VerifyGuideModalProps {
  open: boolean;
  onClose: () => void;
}

export const VerifyHelpButton: React.FC<{ onClick: () => void }> = ({ onClick }) => (
  <button
    type="button"
    onClick={onClick}
    title="How to verify each backup format (File vs Folder)"
    aria-label="Backup verification guide"
    style={{
      width: 20,
      height: 20,
      borderRadius: '50%',
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      border: '1px solid var(--border-subtle)',
      background: 'var(--bg-card)',
      color: 'var(--accent-cyan)',
      cursor: 'pointer',
      padding: 0,
      flexShrink: 0,
    }}
  >
    <HelpCircle size={12} />
  </button>
);

export const VerifyGuideModal: React.FC<VerifyGuideModalProps> = ({ open, onClose }) => {
  if (!open) return null;

  const rows = [
    {
      format: 'Custom Archive (-Fc / .dump)',
      pick: 'File… (.dump)',
      method: 'pg_restore --list + full stream decode + .sha256',
    },
    {
      format: 'Tar Archive (-Ft / .tar)',
      pick: 'File… (.tar)',
      method: 'pg_restore --list + full stream decode + .sha256',
    },
    {
      format: 'Plain SQL (-Fp / .sql, .sql.gz, .sql.zst)',
      pick: 'File… (.sql*)',
      method: 'Readability + gzip / zstd -t stream check + .sha256',
    },
    {
      format: 'Encrypted Vault (.enc)',
      pick: 'File… (.enc)',
      method: 'AES-256-GCM header, salt & nonce check + .sha256',
    },
    {
      format: 'Directory (-Fd / Parallel)',
      pick: 'Folder… (contains toc.dat)',
      method: 'pg_restore --list + full stream decode + .sha256',
    },
    {
      format: 'Physical Basebackup',
      pick: 'Folder… (contains backup_manifest)',
      method: 'pg_verifybackup manifest & file checksums',
    },
    {
      format: 'Multi-DB Batch Backup',
      pick: 'Folder… (contains planiq-backup-manifest.json)',
      method: 'Parses manifest + verifies every DB entry',
    },
  ];

  return (
    <div className="rbac-modal-backdrop" onClick={onClose}>
      <div
        className="rbac-modal"
        style={{ maxWidth: 720, maxHeight: '85vh', overflowY: 'auto', padding: 20, gap: 12 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <ShieldCheck size={16} style={{ color: 'var(--accent-cyan)' }} />
            <h3 style={{ margin: 0, fontSize: 15, fontWeight: 700 }}>
              Backup Verification Guide (RESTORE VERIFYONLY)
            </h3>
          </div>
          <button type="button" className="rbac-btn" onClick={onClose}>
            Close
          </button>
        </div>

        <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.5 }}>
          Select <strong>File…</strong> or <strong>Folder…</strong> depending on how the backup was created. Verification checks header, compressed stream integrity, and <code className="rbac-mono">.sha256</code> sidecars without modifying any database.
        </div>

        <div className="rbac-table-wrap">
          <table className="rbac-table">
            <thead>
              <tr>
                <th>Backup Format</th>
                <th>What to Select</th>
                <th>How It Verifies</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.format}>
                  <td><strong>{r.format}</strong></td>
                  <td className="rbac-mono" style={{ fontSize: 11.5, color: 'var(--accent-cyan)' }}>{r.pick}</td>
                  <td style={{ fontSize: 11.5 }}>{r.method}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div style={{ fontSize: 11.5, color: 'var(--text-muted)', lineHeight: 1.55 }}>
          <strong>Single Backup:</strong> In <em>Restore &amp; TOC Inspector</em>, click <strong>File…</strong> or <strong>Folder…</strong>, then click <strong>Verify Backup</strong>.<br />
          <strong>Multiple Backups at Once:</strong> In <em>Schedules &amp; Vault → Backup Storage Browser</em>, browse the parent folder, check any mix of files/folders, and click <strong>Verify Selected</strong> or <strong>Verify All Listed</strong>.
        </div>
      </div>
    </div>
  );
};

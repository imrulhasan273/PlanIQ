import React, { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { ShieldAlert, X, AlertTriangle } from 'lucide-react';

interface ProdConfirmModalProps {
  isOpen: boolean;
  actionTitle: string;
  targetLabel?: string;
  description: string;
  confirmLabel?: string;
  requireTypedProd?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export const ProdConfirmModal: React.FC<ProdConfirmModalProps> = ({
  isOpen,
  actionTitle,
  targetLabel,
  description,
  confirmLabel = 'Confirm & Proceed',
  requireTypedProd = true,
  onCancel,
  onConfirm,
}) => {
  const [typed, setTyped] = useState('');

  useEffect(() => {
    if (isOpen) {
      setTyped('');
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const canProceed = !requireTypedProd || typed.trim().toUpperCase() === 'PROD';

  const modalContent = (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1400,
        background: 'rgba(2, 6, 23, 0.72)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '16px',
      }}
      onClick={onCancel}
    >
      <div
        style={{
          width: 'min(460px, 94vw)',
          background: 'var(--bg-card, #0f172a)',
          border: '1px solid rgba(244, 63, 94, 0.55)',
          borderRadius: '12px',
          boxShadow: '0 22px 55px rgba(0, 0, 0, 0.55)',
          overflow: 'hidden',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '12px 16px',
            background: 'rgba(244, 63, 94, 0.12)',
            borderBottom: '1px solid rgba(244, 63, 94, 0.25)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <ShieldAlert size={17} color="#f43f5e" />
            <span style={{ fontSize: '13px', fontWeight: 700, color: '#f43f5e' }}>
              PROD Safety Guardrail — {actionTitle}
            </span>
          </div>
          <button
            type="button"
            onClick={onCancel}
            style={{
              background: 'transparent',
              border: 'none',
              color: 'var(--text-muted)',
              cursor: 'pointer',
              display: 'flex',
            }}
          >
            <X size={15} />
          </button>
        </div>

        <div style={{ padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: '11px' }}>
          {targetLabel && (
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                fontSize: '11.5px',
                fontWeight: 700,
                padding: '5px 9px',
                borderRadius: '6px',
                background: 'rgba(244, 63, 94, 0.1)',
                border: '1px solid rgba(244, 63, 94, 0.3)',
                color: 'var(--text-main)',
              }}
            >
              <AlertTriangle size={13} color="#f43f5e" />
              <span>Target: {targetLabel}</span>
            </div>
          )}

          <p style={{ margin: 0, fontSize: '12.5px', lineHeight: 1.5, color: 'var(--text-muted)' }}>
            {description}
          </p>

          {requireTypedProd && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
              <label style={{ fontSize: '11px', fontWeight: 600, color: 'var(--text-muted)' }}>
                Type <code style={{ color: '#f43f5e', fontWeight: 700 }}>PROD</code> to confirm
              </label>
              <input
                type="text"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                placeholder="PROD"
                autoFocus
                className="conn-input"
              />
            </div>
          )}
        </div>

        <div
          style={{
            display: 'flex',
            justifyContent: 'flex-end',
            gap: '8px',
            padding: '10px 16px',
            borderTop: '1px solid var(--border-subtle)',
          }}
        >
          <button type="button" className="btn btn-secondary btn-sm" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            disabled={!canProceed}
            onClick={onConfirm}
            style={{
              padding: '6px 14px',
              borderRadius: '6px',
              border: '1px solid #e11d48',
              background: canProceed ? '#e11d48' : 'rgba(225, 29, 72, 0.3)',
              color: '#ffffff',
              fontSize: '12px',
              fontWeight: 700,
              cursor: canProceed ? 'pointer' : 'not-allowed',
            }}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalContent, document.body) : modalContent;
};

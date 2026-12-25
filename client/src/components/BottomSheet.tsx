import React, { useEffect } from 'react';

export const BottomSheet: React.FC<{
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  children: React.ReactNode;
}> = ({ open, onClose, title, subtitle, children }) => {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-[#0F172A]/45 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={onClose}
    >
      <div
        className="pp-sheet-enter w-full max-w-[430px] max-h-[90vh] overflow-y-auto rounded-t-[20px] bg-white border-t border-[var(--pp-border-hairline)] shadow-2xl safe-bottom"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Grabber */}
        <div className="pt-2.5 pb-1 flex justify-center">
          <div className="w-10 h-1 rounded-full bg-[#CBD5E1]" aria-hidden="true" />
        </div>

        {/* Sheet Header */}
        <div className="px-4 pb-3 border-b border-[var(--pp-border-inset)] flex items-center justify-between gap-2 min-h-[52px]">
          <div className="min-w-0">
            <h2 className="text-[18px] font-semibold text-[var(--pp-ink-primary)] truncate">{title}</h2>
            {subtitle && (
              <p className="text-[13px] text-[var(--pp-ink-muted)] truncate mt-0.5">{subtitle}</p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="min-h-[44px] min-w-[44px] px-3 inline-flex items-center justify-center rounded-xl text-[14px] font-medium text-[var(--pp-ink-secondary)] hover:text-[var(--pp-ink-primary)] shrink-0"
          >
            Cancel
          </button>
        </div>

        <div className="px-4 pt-4 pb-4">{children}</div>
      </div>
    </div>
  );
};

export const ConfirmSheet: React.FC<{
  open: boolean;
  onClose: () => void;
  title: string;
  description: string;
  confirmLabel: string;
  destructive?: boolean;
  busy?: boolean;
  onConfirm: () => void;
}> = ({ open, onClose, title, description, confirmLabel, destructive = false, busy = false, onConfirm }) => (
  <BottomSheet open={open} onClose={onClose} title={title}>
    <div className="space-y-4">
      <p className="text-[15px] text-[var(--pp-ink-secondary)] leading-relaxed">{description}</p>
      <div className="space-y-2 pt-1">
        <button
          type="button"
          disabled={busy}
          onClick={onConfirm}
          className={`w-full min-h-[52px] px-4 rounded-2xl text-[15px] font-semibold transition disabled:opacity-60 ${
            destructive
              ? 'bg-[var(--pp-status-failed)] hover:bg-[#B91C1C] text-white'
              : 'bg-[var(--pp-accent-teal)] hover:bg-[var(--pp-accent-teal-hover)] text-white'
          }`}
        >
          {busy ? 'Working...' : confirmLabel}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onClose}
          className="w-full min-h-[44px] px-4 rounded-xl text-[14px] font-medium text-[var(--pp-ink-secondary)] hover:text-[var(--pp-ink-primary)]"
        >
          Keep it
        </button>
      </div>
    </div>
  </BottomSheet>
);

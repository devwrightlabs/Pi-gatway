import React from 'react';
import { AlertIcon, CheckIcon } from './Icons';

export const FieldError: React.FC<{ message?: string | null }> = ({ message }) =>
  message ? (
    <p role="alert" className="mt-1.5 text-[12px] font-medium text-[#DC2626]">
      {message}
    </p>
  ) : null;

export const LoadingSkeleton: React.FC<{ variant?: 'home' | 'cards' | 'list' | 'checkout' }> = ({ variant = 'cards' }) => {
  if (variant === 'home') {
    return (
      <div className="space-y-4" aria-busy="true" aria-label="Loading Home">
        <div className="rounded-2xl bg-[var(--pp-bg-warm)] border border-[var(--pp-bg-warm-border)] p-4 space-y-3">
          <div className="h-3.5 w-16 rounded skeleton-block" />
          <div className="h-8 w-44 rounded-lg skeleton-block" />
          <div className="h-4 w-24 rounded skeleton-block" />
          <div className="grid grid-cols-3 gap-2 pt-2">
            <div className="h-14 rounded-xl skeleton-block" />
            <div className="h-14 rounded-xl skeleton-block" />
            <div className="h-14 rounded-xl skeleton-block" />
          </div>
        </div>
        <div className="h-12 rounded-2xl bg-white border border-[var(--pp-border-hairline)] p-3 flex items-center justify-between">
          <div className="h-3.5 w-52 rounded skeleton-block" />
          <div className="h-6 w-12 rounded-full skeleton-block" />
        </div>
        <div className="bg-white border border-[var(--pp-border-hairline)] rounded-2xl divide-y divide-[var(--pp-border-inset)]">
          {[0, 1, 2, 3, 4].map((i) => (
            <div key={i} className="px-4 py-3.5 flex items-center justify-between gap-3">
              <div className="space-y-2 flex-1">
                <div className="h-4 w-36 rounded skeleton-block" />
                <div className="h-3 w-24 rounded skeleton-block" />
              </div>
              <div className="space-y-2 text-right">
                <div className="h-4 w-20 rounded skeleton-block ml-auto" />
                <div className="h-3 w-14 rounded skeleton-block ml-auto" />
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (variant === 'checkout') {
    return (
      <div className="min-h-screen bg-[var(--pp-bg-canvas)] flex flex-col items-center px-4 py-6" aria-busy="true" aria-label="Loading checkout">
        <div className="w-full max-w-[430px] space-y-5">
          <div className="h-6 w-44 rounded-lg skeleton-block" />
          <div className="space-y-2">
            <div className="h-10 w-48 rounded-xl skeleton-block" />
            <div className="h-4 w-28 rounded skeleton-block" />
            <div className="h-4 w-56 rounded skeleton-block" />
          </div>
          <div className="rounded-2xl bg-white border border-[var(--pp-border-hairline)] p-4 h-20 skeleton-block" />
          <div className="rounded-2xl bg-[var(--pp-bg-warm)] border border-[var(--pp-bg-warm-border)] p-4 space-y-3">
            <div className="h-4 w-full rounded skeleton-block" />
            <div className="h-4 w-5/6 rounded skeleton-block" />
            <div className="h-4 w-3/4 rounded skeleton-block" />
            <div className="h-6 w-full rounded skeleton-block" />
          </div>
          <div className="h-13 w-full rounded-2xl skeleton-block" />
        </div>
      </div>
    );
  }

  if (variant === 'list') {
    return (
      <div className="bg-white border border-[var(--pp-border-hairline)] rounded-2xl divide-y divide-[var(--pp-border-inset)]" aria-busy="true" aria-label="Loading list">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="px-4 py-3.5 flex items-center justify-between gap-3">
            <div className="space-y-2 flex-1">
              <div className="h-4 w-36 rounded skeleton-block" />
              <div className="h-3 w-24 rounded skeleton-block" />
            </div>
            <div className="h-4 w-16 rounded skeleton-block" />
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="space-y-4" aria-busy="true" aria-label="Loading">
      <div className="grid grid-cols-2 gap-3">
        {[0, 1].map((i) => (
          <div key={i} className="rounded-2xl bg-white border border-[var(--pp-border-hairline)] p-4 space-y-2.5">
            <div className="h-3 w-20 rounded skeleton-block" />
            <div className="h-7 w-28 rounded skeleton-block" />
            <div className="h-3 w-24 rounded skeleton-block" />
          </div>
        ))}
      </div>
      <div className="rounded-2xl bg-white border border-[var(--pp-border-hairline)] p-4 space-y-3">
        <div className="h-4 w-40 rounded skeleton-block" />
        <div className="h-11 w-full rounded-xl skeleton-block" />
        <div className="h-11 w-full rounded-xl skeleton-block" />
      </div>
    </div>
  );
};

export const EmptyState: React.FC<{
  icon: React.ReactNode;
  title: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
}> = ({ icon, title, description, actionLabel, onAction }) => (
  <div className="rounded-2xl bg-white border border-[var(--pp-border-hairline)] px-5 py-8 text-center flex flex-col items-center">
    <div className="w-12 h-12 rounded-2xl bg-[var(--pp-bg-warm)] text-[var(--pp-accent-teal)] flex items-center justify-center mb-3">
      {icon}
    </div>
    <h3 className="text-[16px] font-semibold text-[var(--pp-ink-primary)]">{title}</h3>
    <p className="text-[14px] text-[var(--pp-ink-secondary)] mt-1 max-w-[300px] leading-relaxed">{description}</p>
    {actionLabel && onAction && (
      <button
        type="button"
        onClick={onAction}
        className="mt-4 min-h-[48px] px-5 py-2.5 rounded-xl bg-[var(--pp-accent-teal)] hover:bg-[var(--pp-accent-teal-hover)] text-white text-[15px] font-semibold transition"
      >
        {actionLabel}
      </button>
    )}
  </div>
);

export const ErrorState: React.FC<{
  title?: string;
  message: string;
  reassurance?: string;
  actionLabel?: string;
  onRetry?: () => void;
  /** Use 1 when this error is the whole page, so the page keeps a top-level heading. */
  headingLevel?: 1 | 3;
  /** Extra navigation shown under the retry button (e.g. a way back home). */
  actions?: React.ReactNode;
}> = ({
  title = 'Something went wrong',
  message,
  reassurance = 'Your data is safe.',
  actionLabel = 'Try again',
  onRetry,
  headingLevel = 3,
  actions,
}) => {
  const Heading = headingLevel === 1 ? 'h1' : 'h3';
  return (
  <div className="rounded-2xl bg-[var(--pp-status-failed-bg)] border border-[#FECACA] p-4 flex items-start gap-3" role="alert">
    <div className="text-[var(--pp-status-failed-ink)] mt-0.5 shrink-0">
      <AlertIcon className="w-5 h-5" />
    </div>
    <div className="flex-1 min-w-0">
      <Heading className="text-[15px] font-semibold text-[#7F1D1D]">{title}</Heading>
      <p className="text-[13px] text-[#991B1B] mt-0.5 leading-relaxed">{message}</p>
      <p className="text-[12px] text-[#B91C1C] mt-1">{reassurance}</p>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="mt-3 min-h-[44px] px-4 py-2 rounded-xl bg-white border border-[#FCA5A5] text-[#991B1B] text-[14px] font-semibold hover:bg-[#FEF2F2] transition"
        >
          {actionLabel}
        </button>
      )}
      {actions}
    </div>
  </div>
  );
};

export const SuccessToast: React.FC<{ message: string | null }> = ({ message }) => {
  if (!message) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-24 left-1/2 -translate-x-1/2 z-50 w-[calc(100%-32px)] max-w-[398px] pointer-events-none"
    >
      <div className="rounded-2xl bg-[var(--pp-ink-primary)] text-white px-4 py-3 shadow-lg flex items-center gap-2.5 text-[14px] font-medium">
        <span className="w-6 h-6 rounded-full bg-[var(--pp-status-paid)] flex items-center justify-center shrink-0">
          <CheckIcon className="w-3.5 h-3.5 text-white" />
        </span>
        <span className="truncate">{message}</span>
      </div>
    </div>
  );
};

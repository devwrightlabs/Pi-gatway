import React from 'react';
import { AlertIcon, CheckIcon } from './Icons';

export const EmptyState: React.FC<{
  icon: React.ReactNode;
  title: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
}> = ({ icon, title, description, actionLabel, onAction }) => (
  <div className="bg-white border border-[#E2E8F0] rounded-2xl p-6 text-center flex flex-col items-center">
    <div className="w-12 h-12 rounded-2xl bg-[#F5EFE6] border border-[#E6DAC8] text-[#0F6B70] flex items-center justify-center mb-4">
      {icon}
    </div>
    <h3 className="text-[16px] font-semibold text-[#0F172A] mb-2">{title}</h3>
    <p className="text-[14px] text-[#475569] leading-relaxed max-w-[280px] mb-5">{description}</p>
    {actionLabel && onAction && (
      <button
        type="button"
        onClick={onAction}
        className="w-full min-h-[44px] px-4 py-3 rounded-xl bg-[#0F6B70] hover:bg-[#0D5C63] active:scale-[0.99] text-white text-[15px] font-semibold transition"
      >
        {actionLabel}
      </button>
    )}
  </div>
);

export const LoadingSkeleton: React.FC<{ variant?: 'cards' | 'list' | 'checkout' }> = ({ variant = 'list' }) => {
  if (variant === 'checkout') {
    return (
      <div className="space-y-4">
        <div className="rounded-2xl bg-[#F5EFE6] border border-[#E6DAC8] p-5 space-y-4">
          <div className="flex items-center gap-3">
            <div className="w-12 h-12 rounded-xl skeleton-block shrink-0" />
            <div className="flex-1 space-y-2">
              <div className="h-4 w-3/4 rounded skeleton-block" />
              <div className="h-3 w-1/2 rounded skeleton-block" />
            </div>
          </div>
          <div className="h-px bg-[#E6DAC8]" />
          <div className="space-y-2">
            <div className="h-3.5 w-full rounded skeleton-block" />
            <div className="h-3.5 w-5/6 rounded skeleton-block" />
          </div>
          <div className="h-6 w-2/3 rounded skeleton-block" />
        </div>
        <div className="h-12 w-full rounded-xl skeleton-block" />
      </div>
    );
  }

  if (variant === 'cards') {
    return (
      <div className="space-y-4">
        <div className="grid grid-cols-2 gap-3">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="bg-white border border-[#E2E8F0] rounded-2xl p-4 space-y-2">
              <div className="h-3 w-1/2 rounded skeleton-block" />
              <div className="h-6 w-3/4 rounded skeleton-block" />
              <div className="h-3 w-2/3 rounded skeleton-block" />
            </div>
          ))}
        </div>
        <div className="bg-white border border-[#E2E8F0] rounded-2xl p-4 space-y-3">
          <div className="h-4 w-1/3 rounded skeleton-block" />
          <div className="h-10 w-full rounded-xl skeleton-block" />
          <div className="h-10 w-full rounded-xl skeleton-block" />
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {[0, 1, 2].map((i) => (
        <div key={i} className="bg-white border border-[#E2E8F0] rounded-2xl p-4 space-y-2.5">
          <div className="flex justify-between items-center gap-3">
            <div className="h-4 w-1/2 rounded skeleton-block" />
            <div className="h-5 w-16 rounded-full skeleton-block" />
          </div>
          <div className="h-3.5 w-3/4 rounded skeleton-block" />
          <div className="h-3 w-1/3 rounded skeleton-block" />
        </div>
      ))}
    </div>
  );
};

export const ErrorState: React.FC<{
  title?: string;
  message: string;
  onRetry?: () => void;
}> = ({ title = 'Could not load this screen', message, onRetry }) => (
  <div className="bg-white border border-[#FECACA] rounded-2xl p-6 text-center flex flex-col items-center">
    <div className="w-12 h-12 rounded-full bg-[#FEF2F2] text-[#B91C1C] flex items-center justify-center mb-4">
      <AlertIcon className="w-6 h-6" />
    </div>
    <h3 className="text-[16px] font-semibold text-[#0F172A] mb-1.5">{title}</h3>
    <p className="text-[14px] text-[#475569] leading-relaxed mb-1">{message}</p>
    <p className="text-[13px] font-medium text-[#0F6B70] mb-5">Your data is safe.</p>
    {onRetry && (
      <button
        type="button"
        onClick={onRetry}
        className="w-full min-h-[44px] px-4 py-3 rounded-xl bg-[#0F6B70] hover:bg-[#0D5C63] text-white text-[15px] font-semibold transition"
      >
        Try again
      </button>
    )}
  </div>
);

export const SuccessToast: React.FC<{ message: string | null }> = ({ message }) => {
  if (!message) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed left-1/2 -translate-x-1/2 bottom-24 z-50 w-[calc(100%-32px)] max-w-[398px] flex justify-center pointer-events-none"
    >
      <div className="inline-flex items-center gap-2 bg-[#0F172A] text-white text-[14px] font-medium px-4 py-2.5 rounded-full shadow-lg">
        <span className="w-5 h-5 rounded-full bg-[#0F6B70] flex items-center justify-center shrink-0">
          <CheckIcon className="w-3.5 h-3.5 text-white" />
        </span>
        <span className="truncate">{message}</span>
      </div>
    </div>
  );
};

/** Inline field/form validation error — red #DC2626 text placed right next to the form. */
export const FieldError: React.FC<{ id?: string; message: string | null | undefined }> = ({ id, message }) => {
  if (!message) return null;
  return (
    <p id={id} role="alert" className="text-[13px] font-medium text-[#DC2626] leading-snug">
      {message}
    </p>
  );
};

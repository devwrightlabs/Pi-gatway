import React from 'react';
import { CheckIcon } from './Icons';
import {
  buildPaymentTimelineSteps,
  TIMELINE_NON_CUSTODIAL_NOTE,
} from '../utils/stroops';

export interface PaymentTimelineProps {
  state: 'populated' | 'loading' | 'empty' | 'error';
  status?: string | null;
  createdAt?: number | null;
  approvedAt?: number | null;
  completedAt?: number | null;
  onRetry?: () => void;
  onShareLink?: () => void;
}

function fmtStepTime(ts?: number | null): string | null {
  if (!ts || !Number.isFinite(ts)) return null;
  try {
    return new Date(ts).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return null;
  }
}

/**
 * PG-3: Shared 3-Step Payment Timeline ("Where is my payment?") rendered on both
 * /receipt/:id and merchant payment detail. Conveys status via icon + text + aria-current="step".
 */
export const PaymentTimeline: React.FC<PaymentTimelineProps> = ({
  state,
  status,
  createdAt,
  approvedAt,
  completedAt,
  onRetry,
  onShareLink,
}) => {
  if (state === 'loading') {
    return (
      <section
        data-payment-timeline
        data-timeline-state="loading"
        aria-busy="true"
        aria-label="Loading payment timeline"
        className="rounded-2xl bg-[#FFFFFF] border border-[#D6CFC4] p-4 space-y-3"
      >
        <div className="h-4 w-36 rounded skeleton-block" />
        {[0, 1, 2].map((i) => (
          <div key={i} className="flex items-center gap-3">
            <div className="w-6 h-6 rounded-full skeleton-block shrink-0" />
            <div className="w-40 h-4 rounded skeleton-block" />
          </div>
        ))}
      </section>
    );
  }

  if (state === 'empty') {
    return (
      <section
        data-payment-timeline
        data-timeline-state="empty"
        aria-label="Payment timeline"
        className="rounded-2xl bg-[#FFFFFF] border border-[#D6CFC4] p-4 text-center space-y-3"
      >
        <p className="text-[14px] font-semibold text-[#14181F]">No activity for this link yet</p>
        {onShareLink && (
          <button
            type="button"
            onClick={onShareLink}
            className="inline-flex items-center justify-center min-h-[44px] px-4 rounded-xl bg-[#0D6E6E] text-white text-[14px] font-semibold"
          >
            Share link
          </button>
        )}
        <p className="text-[12px] text-[#475569]">{TIMELINE_NON_CUSTODIAL_NOTE}</p>
      </section>
    );
  }

  if (state === 'error') {
    return (
      <section
        data-payment-timeline
        data-timeline-state="error"
        role="alert"
        aria-label="Payment timeline error"
        className="rounded-2xl bg-[#FEF2F2] border border-[#FCA5A5] p-4 space-y-3"
      >
        <p className="text-[14px] font-semibold text-[#DC2626]">
          Status is taking longer than usual to load. Nothing is lost.
        </p>
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex items-center justify-center min-h-[44px] px-4 rounded-xl bg-white border border-[#FCA5A5] text-[#DC2626] text-[14px] font-semibold"
          >
            Retry
          </button>
        )}
      </section>
    );
  }

  const steps = buildPaymentTimelineSteps({ status, createdAt, approvedAt, completedAt });

  return (
    <section
      data-payment-timeline
      data-timeline-state="populated"
      aria-label="Payment timeline"
      className="rounded-2xl bg-[#FFFFFF] border border-[#D6CFC4] p-4 space-y-3"
    >
      <h2 className="text-[15px] font-semibold text-[#14181F]">Payment status</h2>
      <ol className="space-y-3 list-none p-0 m-0">
        {steps.map((step, idx) => {
          const isCompleted = step.state === 'completed';
          const isCurrent = step.state === 'current';
          const timeText = fmtStepTime(step.timestamp);
          const statusLabel = isCompleted ? 'Done' : isCurrent ? 'In progress' : 'Waiting';

          return (
            <li
              key={step.key}
              aria-current={isCurrent ? 'step' : undefined}
              data-timeline-step={step.key}
              data-step-state={step.state}
              className="relative flex items-start gap-3"
            >
              {idx < steps.length - 1 && (
                <span
                  aria-hidden="true"
                  className={
                    'absolute left-[11px] top-6 w-0.5 h-6 ' +
                    (isCompleted ? 'bg-[#0D6E6E]' : 'bg-[#D6CFC4]')
                  }
                />
              )}
              <span
                aria-hidden="true"
                className={
                  'relative z-10 w-6 h-6 rounded-full flex items-center justify-center shrink-0 mt-0.5 ' +
                  (isCompleted
                    ? 'bg-[#0D6E6E] text-white'
                    : isCurrent
                      ? 'bg-[#ECFDF5] border-2 border-[#0D6E6E]'
                      : 'bg-[#FFFFFF] border-2 border-[#D6CFC4]')
                }
              >
                {isCompleted ? (
                  <CheckIcon className="w-3.5 h-3.5" />
                ) : isCurrent ? (
                  <span className="w-2.5 h-2.5 rounded-full bg-[#0D6E6E]" />
                ) : (
                  <span className="w-2 h-2 rounded-full bg-[#D6CFC4]" />
                )}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <span
                    className={
                      'text-[14px] font-semibold ' +
                      (isCompleted || isCurrent ? 'text-[#14181F]' : 'text-[#475569]')
                    }
                  >
                    {step.label}
                  </span>
                  <span
                    className={
                      'text-[12px] font-medium shrink-0 ' +
                      (isCompleted
                        ? 'text-[#0D6E6E]'
                        : isCurrent
                          ? 'text-[#92400E]'
                          : 'text-[#475569]')
                    }
                  >
                    {statusLabel}
                  </span>
                </div>
                {timeText && (
                  <p className="text-[12px] text-[#475569] tabular-nums mt-0.5">{timeText}</p>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      <p
        data-timeline-noncustodial
        className="pt-2 border-t border-[#D6CFC4]/60 text-[12px] leading-snug text-[#475569]"
      >
        {TIMELINE_NON_CUSTODIAL_NOTE}
      </p>
    </section>
  );
};

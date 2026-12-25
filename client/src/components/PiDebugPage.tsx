import React, { useEffect, useState } from 'react';
import {
  getPiDebugState,
  initPiSdk,
  isPiSandbox,
  isPiSdkLoaded,
  type PiDebugState,
} from '../utils/piPayments';

// /pi-debug — read-only Pi SDK diagnostic screen (Claude spec Stage 8).
// Shows live SDK / init / authenticate / server-exchange / health status so issues can be
// inspected on a phone inside Pi Browser or the Pi App Studio preview. Never shows tokens.

type HealthState = { status: 'checking' | 'ok' | 'failed'; detail: string };

const Row: React.FC<{ label: string; value: React.ReactNode; tone?: 'ok' | 'bad' | 'neutral' }> = ({ label, value, tone = 'neutral' }) => (
  <div className="flex items-start justify-between gap-4 py-3 border-b border-[#E2E8F0] last:border-b-0">
    <dt className="text-[14px] text-[#475569] shrink-0">{label}</dt>
    <dd
      className={`text-[14px] font-semibold text-right break-all ${
        tone === 'ok' ? 'text-[#047857]' : tone === 'bad' ? 'text-[#B91C1C]' : 'text-[#0F172A]'
      }`}
    >
      {value}
    </dd>
  </div>
);

export const PiDebugPage: React.FC = () => {
  const [state, setState] = useState<PiDebugState>(getPiDebugState());
  const [health, setHealth] = useState<HealthState>({ status: 'checking', detail: 'Checking…' });
  const [sdkLoaded, setSdkLoaded] = useState<boolean>(isPiSdkLoaded());

  useEffect(() => {
    // The Pi SDK script loads from <head>; re-check briefly in case it is still loading.
    const poll = window.setInterval(() => {
      setSdkLoaded(isPiSdkLoaded());
      setState(getPiDebugState());
    }, 1000);
    // Initialise the SDK once (sandbox-aware Pi.init) so the init status and options are real.
    if (isPiSdkLoaded()) {
      initPiSdk().catch(() => undefined).finally(() => setState(getPiDebugState()));
    }
    return () => window.clearInterval(poll);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const started = Date.now();
    fetch('/health', { headers: { Accept: 'application/json' }, cache: 'no-store' })
      .then(async (res) => {
        const body = await res.text();
        if (cancelled) return;
        setHealth({
          status: res.ok ? 'ok' : 'failed',
          detail: `HTTP ${res.status} · ${Date.now() - started} ms · ${body.slice(0, 120)}`,
        });
      })
      .catch((e: unknown) => {
        if (!cancelled) setHealth({ status: 'failed', detail: e instanceof Error ? e.message : String(e) });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  let ancestors = '(unavailable)';
  try {
    const list = Array.from((window.location as unknown as { ancestorOrigins?: ArrayLike<string> }).ancestorOrigins ?? []);
    ancestors = list.length ? list.join(', ') : '(none / not supported)';
  } catch {
    ancestors = '(blocked)';
  }
  const sandbox = isPiSandbox();
  const framed = (() => {
    try {
      return window.self !== window.top;
    } catch {
      return true;
    }
  })();

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-[#0F172A]">
      <main id="main" tabIndex={-1} className="focus:outline-none mx-auto w-full max-w-[430px] px-4 pt-[max(16px,env(safe-area-inset-top))] pb-[max(24px,env(safe-area-inset-bottom))]">
        <header className="flex items-center justify-between min-h-[48px] mb-4">
          <a href="/" className="inline-flex items-center min-h-[44px] text-[14px] font-semibold text-[#0F6B70]">
            ‹ PegPay
          </a>
          <span className="px-2.5 py-1 rounded-full bg-[#E0F2F1] text-[#0F6B70] text-[12px] font-bold">Pi SDK diagnostics</span>
        </header>

        <h1 className="text-[26px] leading-tight font-bold mb-2">Pi debug</h1>
        <p className="text-[14px] text-[#475569] mb-6">
          Read-only status of the official Pi SDK on this page. No tokens or keys are shown.
        </p>

        <section className="bg-white rounded-2xl border border-[#E2E8F0] px-4 mb-4 shadow-sm">
          <h2 className="text-[16px] font-semibold pt-4">Environment</h2>
          <dl>
            <Row label="window.Pi loaded" value={sdkLoaded ? 'Yes' : 'No'} tone={sdkLoaded ? 'ok' : 'bad'} />
            <Row label="Host" value={window.location.host} />
            <Row label="Inside a frame" value={framed ? 'Yes' : 'No'} />
            <Row label="sandbox.minepi.com detected" value={sandbox ? 'Yes' : 'No'} />
            <Row label="document.referrer" value={document.referrer || '(empty)'} />
            <Row label="Ancestor origins" value={ancestors} />
          </dl>
        </section>

        <section className="bg-white rounded-2xl border border-[#E2E8F0] px-4 mb-4 shadow-sm">
          <h2 className="text-[16px] font-semibold pt-4">Pi.init</h2>
          <dl>
            <Row
              label="Status"
              value={state.initStatus}
              tone={state.initStatus === 'ok' ? 'ok' : state.initStatus === 'failed' ? 'bad' : 'neutral'}
            />
            <Row label="Options" value={state.initOptions ?? '—'} />
            <Row label="Error" value={state.initError ?? '—'} tone={state.initError ? 'bad' : 'neutral'} />
          </dl>
        </section>

        <section className="bg-white rounded-2xl border border-[#E2E8F0] px-4 mb-4 shadow-sm">
          <h2 className="text-[16px] font-semibold pt-4">Pi.authenticate</h2>
          <dl>
            <Row
              label="Status"
              value={state.authStatus}
              tone={state.authStatus === 'ok' ? 'ok' : state.authStatus === 'cancelled/failed' ? 'bad' : 'neutral'}
            />
            <Row label="Scopes" value={state.authScopes ? JSON.stringify(state.authScopes) : '—'} />
            <Row label="Access token received" value={state.authHasToken === null ? '—' : state.authHasToken ? 'Yes' : 'No'} />
            <Row label="Last auth error" value={state.authError ?? '—'} tone={state.authError ? 'bad' : 'neutral'} />
            <Row label="Incomplete payments seen" value={state.incompletePaymentsSeen} />
            <Row
              label="Server sign-in exchange"
              value={state.lastSignInExchange ?? '—'}
              tone={state.lastSignInExchange?.startsWith('ok') ? 'ok' : state.lastSignInExchange ? 'bad' : 'neutral'}
            />
          </dl>
        </section>

        <section className="bg-white rounded-2xl border border-[#E2E8F0] px-4 mb-6 shadow-sm">
          <h2 className="text-[16px] font-semibold pt-4">PegPay server</h2>
          <dl>
            <Row
              label="Worker /health"
              value={health.status === 'checking' ? 'Checking…' : health.status === 'ok' ? 'OK' : 'Failed'}
              tone={health.status === 'ok' ? 'ok' : health.status === 'failed' ? 'bad' : 'neutral'}
            />
            <Row label="Detail" value={health.detail} />
          </dl>
        </section>

        <p className="text-[12px] text-[#475569] text-center">
          Tip: open <a href="/" className="font-semibold text-[#0F6B70]">the sign-in screen</a>, complete Pi sign-in, then come back here to see the authenticate result.
        </p>
      </main>
    </div>
  );
};

/**
 * Owner Feature Flags panel — /admin/features (FEATURE_FLAGS_SPEC.md §5).
 * Phone-native (390×844 / 375×812). Admin token lives in React state + sessionStorage only.
 * Four states: token prompt / loading, error (with retry), empty, loaded (interactive toggles).
 */
import React, { useCallback, useEffect, useState } from 'react';

interface AdminFlag {
  key: string;
  enabled: boolean;
  stage: string;
  compliance_tier: number;
  requires_legal_signoff: boolean;
  legal_signoff_ref: string | null;
  description: string;
  updated_by: string;
  updated_at: string;
}

interface AuditEntry {
  id: number;
  flag_key: string;
  previous_enabled: boolean;
  new_enabled: boolean;
  actor: string;
  reason: string;
  created_at: string;
}

type ViewState = 'locked' | 'loading' | 'error' | 'empty' | 'loaded';

const TOKEN_KEY = 'pegpay_feature_admin_token';

const LABELS: Record<string, string> = {
  dropin_saved_presets: 'Saved drop-in presets',
  webhook_replay_inspector: 'Webhook replay inspector',
  pro_billing: 'Pro billing',
};

function readStoredToken(): string {
  try {
    return window.sessionStorage.getItem(TOKEN_KEY) ?? '';
  } catch {
    return '';
  }
}

function storeToken(token: string): void {
  try {
    if (token) window.sessionStorage.setItem(TOKEN_KEY, token);
    else window.sessionStorage.removeItem(TOKEN_KEY);
  } catch { /* sessionStorage unavailable: keep token in memory only */ }
}

const LockIcon: React.FC = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="4" y="11" width="16" height="10" rx="2" />
    <path d="M8 11V7a4 4 0 0 1 8 0v4" />
  </svg>
);

const FlagIcon: React.FC = () => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4 22V4" />
    <path d="M4 4h12l-2 4 2 4H4" />
  </svg>
);

const AlertIcon: React.FC = () => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="9" />
    <path d="M12 8v5" />
    <path d="M12 16.5v.01" />
  </svg>
);

const page: React.CSSProperties = {
  minHeight: '100vh',
  background: 'var(--pp-bg-canvas, #F8FAFC)',
  color: 'var(--pp-ink-primary, #0F172A)',
  fontFamily: 'var(--pp-font-sans, system-ui, sans-serif)',
  fontSize: 15,
  lineHeight: 1.45,
  padding: '16px 16px calc(32px + env(safe-area-inset-bottom))',
  boxSizing: 'border-box',
  overflowX: 'hidden',
};

const card: React.CSSProperties = {
  background: '#FFFFFF',
  border: '1px solid #E2E8F0',
  borderRadius: 16,
  padding: 16,
  marginBottom: 12,
};

const buttonBase: React.CSSProperties = {
  minHeight: 44,
  minWidth: 44,
  borderRadius: 12,
  fontSize: 15,
  fontWeight: 600,
  padding: '0 16px',
  cursor: 'pointer',
  touchAction: 'manipulation',
};

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

const Toggle: React.FC<{
  flag: AdminFlag;
  disabled: boolean;
  busy: boolean;
  onToggle: (next: boolean) => void;
}> = ({ flag, disabled, busy, onToggle }) => {
  const label = LABELS[flag.key] ?? flag.key;
  return (
    <button
      type="button"
      role="switch"
      aria-checked={flag.enabled}
      aria-label={`${label}: ${flag.enabled ? 'on' : 'off'}`}
      aria-disabled={disabled || busy}
      disabled={disabled || busy}
      data-testid={`flag-toggle-${flag.key}`}
      onClick={() => onToggle(!flag.enabled)}
      style={{
        width: 60,
        height: 44,
        minWidth: 44,
        minHeight: 44,
        borderRadius: 22,
        border: '1px solid ' + (flag.enabled ? '#0F6B70' : '#CBD5E1'),
        background: flag.enabled ? '#0F6B70' : '#E2E8F0',
        position: 'relative',
        padding: 0,
        flex: '0 0 auto',
        cursor: disabled || busy ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.55 : 1,
        touchAction: 'manipulation',
        transition: 'background 160ms ease',
      }}
    >
      <span
        aria-hidden="true"
        style={{
          position: 'absolute',
          top: 6,
          left: flag.enabled ? 26 : 6,
          width: 30,
          height: 30,
          borderRadius: 15,
          background: '#FFFFFF',
          boxShadow: '0 1px 2px rgba(15,23,42,0.25)',
          transition: 'left 160ms ease',
        }}
      />
    </button>
  );
};

export const AdminFeaturesPage: React.FC = () => {
  const [token, setToken] = useState<string>(() => readStoredToken());
  const [draft, setDraft] = useState('');
  const [authed, setAuthed] = useState<boolean>(() => Boolean(readStoredToken()));
  const [state, setState] = useState<ViewState>(() => (readStoredToken() ? 'loading' : 'locked'));
  const [flags, setFlags] = useState<AdminFlag[]>([]);
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  // Server-driven monetization pause; defaults to paused when the field is omitted.
  const [tier1Paused, setTier1Paused] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async (tok: string) => {
    setState('loading');
    setErrorMsg('');
    try {
      const res = await fetch('/api/admin/features', {
        cache: 'no-store',
        headers: { 'X-Admin-Token': tok, Accept: 'application/json' },
      });
      if (res.status === 401 || res.status === 403) {
        storeToken('');
        setAuthed(false);
        setToken('');
        setState('locked');
        setErrorMsg('That admin token was not accepted. Check it and try again.');
        return;
      }
      if (res.status === 503) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setState('error');
        setErrorMsg(
          body.error === 'ADMIN_UNAVAILABLE'
            ? 'Admin access is not configured on this server, so feature flags stay locked off.'
            : 'Feature flags could not be loaded right now. All flags stay off.',
        );
        return;
      }
      if (!res.ok) throw new Error('status ' + res.status);
      const data = (await res.json()) as { flags?: AdminFlag[]; audit?: AuditEntry[]; tier1_paused?: unknown };
      setTier1Paused(data.tier1_paused === undefined || data.tier1_paused === null ? true : data.tier1_paused !== false);
      const list = Array.isArray(data.flags) ? data.flags : [];
      setFlags(list);
      setAudit(Array.isArray(data.audit) ? data.audit : []);
      setState(list.length === 0 ? 'empty' : 'loaded');
    } catch {
      setState('error');
      setErrorMsg('Could not reach the server. All flags stay off until they load.');
    }
  }, []);

  useEffect(() => {
    document.title = 'Feature flags · PegPay';
    if (authed && token) void load(token);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const submitToken = (e: React.FormEvent) => {
    e.preventDefault();
    const tok = draft.trim();
    if (!tok) {
      setErrorMsg('Enter the admin token to continue.');
      return;
    }
    storeToken(tok);
    setToken(tok);
    setDraft('');
    setAuthed(true);
    void load(tok);
  };

  const signOutAdmin = () => {
    storeToken('');
    setToken('');
    setAuthed(false);
    setFlags([]);
    setAudit([]);
    setNotice(null);
    setErrorMsg('');
    setState('locked');
  };

  const toggle = async (flag: AdminFlag, next: boolean) => {
    setBusyKey(flag.key);
    setNotice(null);
    const before = flag.enabled;
    setFlags((cur) => cur.map((f) => (f.key === flag.key ? { ...f, enabled: next } : f)));
    try {
      const res = await fetch('/api/admin/features/' + encodeURIComponent(flag.key), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Token': token },
        body: JSON.stringify({ enabled: next, reason: 'Owner toggle from /admin/features' }),
      });
      const body = (await res.json().catch(() => ({}))) as { flag?: AdminFlag; audit?: AuditEntry; error?: string };
      if (!res.ok || !body.flag) {
        setFlags((cur) => cur.map((f) => (f.key === flag.key ? { ...f, enabled: before } : f)));
        setNotice(
          body.error === 'MONETIZATION_PAUSED'
            ? 'Monetization is paused, so this flag stays off.'
            : body.error === 'COMPLIANCE_LOCKED'
              ? 'This flag is locked and stays off.'
              : 'The change did not save. The flag was left as it was.',
        );
        return;
      }
      const saved = body.flag;
      setFlags((cur) => cur.map((f) => (f.key === saved.key ? saved : f)));
      if (body.audit) setAudit((cur) => [body.audit as AuditEntry, ...cur].slice(0, 25));
      setNotice(`${LABELS[saved.key] ?? saved.key} turned ${saved.enabled ? 'on' : 'off'}.`);
    } catch {
      setFlags((cur) => cur.map((f) => (f.key === flag.key ? { ...f, enabled: before } : f)));
      setNotice('Could not reach the server. The flag was left as it was.');
    } finally {
      setBusyKey(null);
    }
  };

  const tier0 = flags.filter((f) => f.compliance_tier === 0);
  const tier1 = flags.filter((f) => f.compliance_tier === 1);
  const tier2 = flags.filter((f) => f.compliance_tier >= 2 || f.requires_legal_signoff);

  const renderRow = (flag: AdminFlag) => {
    const paused = flag.compliance_tier === 1 && tier1Paused;
    const locked = flag.compliance_tier >= 2 || (flag.requires_legal_signoff && !flag.legal_signoff_ref);
    const disabled = paused || locked;
    return (
      <li
        key={flag.key}
        data-testid={`flag-row-${flag.key}`}
        style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 0', borderTop: '1px solid #F1F5F9' }}
      >
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 600, fontSize: 15, overflowWrap: 'anywhere' }}>{LABELS[flag.key] ?? flag.key}</div>
          <div style={{ fontSize: 13, color: '#475569', fontFamily: 'var(--pp-font-mono, monospace)', overflowWrap: 'anywhere' }}>{flag.key}</div>
          <div style={{ fontSize: 13, color: '#475569', marginTop: 2 }}>{flag.description}</div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 }}>
            <span
              data-testid={`flag-state-${flag.key}`}
              style={{
                fontSize: 12,
                fontWeight: 700,
                padding: '2px 8px',
                borderRadius: 999,
                background: flag.enabled ? '#ECFDF5' : '#F1F5F9',
                color: flag.enabled ? '#047857' : '#475569',
              }}
            >
              {flag.enabled ? 'On' : 'Off'}
            </span>
            {paused && (
              <span
                data-testid={`flag-paused-${flag.key}`}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, fontWeight: 700, padding: '2px 8px', borderRadius: 999, background: '#FEF3C7', color: '#92400E' }}
              >
                <LockIcon /> Paused
              </span>
            )}
            {locked && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, fontWeight: 700, padding: '2px 8px', borderRadius: 999, background: '#FEF2F2', color: '#B91C1C' }}>
                <LockIcon /> Locked
              </span>
            )}
          </div>
        </div>
        <Toggle flag={flag} disabled={disabled} busy={busyKey === flag.key} onToggle={(next) => void toggle(flag, next)} />
      </li>
    );
  };

  const section = (title: string, subtitle: string, list: AdminFlag[], id: string) =>
    list.length === 0 ? null : (
      <section style={card} aria-labelledby={id} data-testid={id}>
        <h2 id={id} style={{ fontSize: 17, margin: 0, fontWeight: 700 }}>{title}</h2>
        <p style={{ fontSize: 13, color: '#475569', margin: '4px 0 4px' }}>{subtitle}</p>
        <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>{list.map(renderRow)}</ul>
      </section>
    );

  return (
    <main id="main" tabIndex={-1} style={page} data-testid="admin-features-page" data-state={state}>
      <div style={{ maxWidth: 560, margin: '0 auto' }}>
        <header style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}>
          <a href="/" aria-label="Back to PegPay home" style={{ ...buttonBase, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', color: '#0F172A', textDecoration: 'none', border: '1px solid #E2E8F0', background: '#fff', padding: 0 }}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6" /></svg>
          </a>
          <div style={{ color: '#0F6B70', display: 'flex' }}><FlagIcon /></div>
          <h1 style={{ fontSize: 22, margin: 0, fontWeight: 700 }}>Feature flags</h1>
        </header>

        {state === 'locked' && (
          <form style={card} onSubmit={submitToken} data-testid="admin-token-form">
            <h2 style={{ fontSize: 17, margin: '0 0 4px' }}>Owner access</h2>
            <p style={{ fontSize: 14, color: '#475569', margin: '0 0 12px' }}>
              Enter the admin token to view and switch feature flags. Every flag stays off until it is switched on here.
            </p>
            <label htmlFor="feature-admin-token" style={{ display: 'block', fontSize: 14, fontWeight: 600, marginBottom: 6 }}>Admin token</label>
            <input
              id="feature-admin-token"
              type="password"
              autoComplete="off"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              style={{ width: '100%', boxSizing: 'border-box', minHeight: 48, fontSize: 16, padding: '0 12px', borderRadius: 12, border: '1px solid #CBD5E1', marginBottom: 12 }}
            />
            {errorMsg && (
              <p role="alert" style={{ fontSize: 14, color: '#B91C1C', margin: '0 0 12px' }}>{errorMsg}</p>
            )}
            <button type="submit" style={{ ...buttonBase, width: '100%', background: '#0F6B70', color: '#fff', border: 'none' }}>
              Unlock flags
            </button>
          </form>
        )}

        {state === 'loading' && (
          <div style={card} role="status" aria-live="polite" data-testid="flags-loading">
            <p style={{ margin: 0, fontWeight: 600 }}>Loading feature flags…</p>
            <div aria-hidden="true" style={{ marginTop: 12, display: 'grid', gap: 10 }}>
              {[0, 1, 2].map((i) => (
                <div key={i} style={{ height: 56, borderRadius: 12, background: '#F1F5F9' }} />
              ))}
            </div>
          </div>
        )}

        {state === 'error' && (
          <div style={card} role="alert" data-testid="flags-error">
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', color: '#B91C1C' }}>
              <AlertIcon />
              <strong style={{ fontSize: 16 }}>Flags unavailable</strong>
            </div>
            <p style={{ fontSize: 14, color: '#475569', margin: '8px 0 12px' }}>{errorMsg}</p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" onClick={() => void load(token)} style={{ ...buttonBase, background: '#0F6B70', color: '#fff', border: 'none' }}>
                Try again
              </button>
              <button type="button" onClick={signOutAdmin} style={{ ...buttonBase, background: '#fff', color: '#0F172A', border: '1px solid #CBD5E1' }}>
                Use a different token
              </button>
            </div>
          </div>
        )}

        {state === 'empty' && (
          <div style={card} data-testid="flags-empty">
            <strong style={{ fontSize: 16 }}>No feature flags yet</strong>
            <p style={{ fontSize: 14, color: '#475569', margin: '8px 0 12px' }}>
              There are no flags to manage. Every optional feature stays off.
            </p>
            <button type="button" onClick={() => void load(token)} style={{ ...buttonBase, background: '#fff', color: '#0F172A', border: '1px solid #CBD5E1' }}>
              Refresh
            </button>
          </div>
        )}

        {state === 'loaded' && (
          <div data-testid="flags-loaded">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 12 }}>
              <p style={{ margin: 0, fontSize: 14, color: '#475569' }}>Changes apply right away. New flags start off.</p>
              <button type="button" onClick={signOutAdmin} style={{ ...buttonBase, background: '#fff', color: '#0F172A', border: '1px solid #CBD5E1', fontSize: 14 }}>
                Lock
              </button>
            </div>
            {notice && (
              <p role="status" aria-live="polite" data-testid="flags-notice" style={{ ...card, padding: '10px 14px', fontSize: 14, marginBottom: 12 }}>{notice}</p>
            )}
            {section('Utility & craft', 'Tier 0. Safe to switch on or off.', tier0, 'tier0-section')}
            {section(tier1Paused ? 'Monetization (paused)' : 'Monetization', tier1Paused ? 'Tier 1. Kept off while monetization is paused.' : 'Tier 1. Monetization is unpaused.', tier1, 'tier1-section')}
            {section('Regulated (locked)', 'Requires legal sign-off before it can be switched on.', tier2, 'tier2-section')}
            <section style={card} aria-labelledby="audit-heading" data-testid="flags-audit">
              <h2 id="audit-heading" style={{ fontSize: 17, margin: '0 0 8px', fontWeight: 700 }}>Recent changes</h2>
              {audit.length === 0 ? (
                <p style={{ margin: 0, fontSize: 14, color: '#475569' }}>No changes yet.</p>
              ) : (
                <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
                  {audit.slice(0, 10).map((a) => (
                    <li key={a.id} style={{ fontSize: 13, padding: '8px 0', borderTop: '1px solid #F1F5F9', overflowWrap: 'anywhere' }}>
                      <strong>{a.flag_key}</strong> {a.previous_enabled ? 'On' : 'Off'} → {a.new_enabled ? 'On' : 'Off'} · {a.actor} · {formatTime(a.created_at)}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        )}
      </div>
    </main>
  );
};

export default AdminFeaturesPage;

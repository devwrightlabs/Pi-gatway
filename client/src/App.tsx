import { useState, useEffect, useCallback } from 'react';
import {
  signIn, signOut, isLoggedIn, getMe, getPrice, listKeys, rotateKeys, revokeKey,
  getUsage, initiateUpgrade, seedDemo,
} from './api';
import type { MeResult, PriceResult, ApiKey, UsageResult, RotateKeysResult } from './api';

// ── Helpers ───────────────────────────────────────────────────────────────────

function fmtDate(ms: number) {
  return new Date(ms).toLocaleString();
}

function Tag({ children, color }: { children: React.ReactNode; color: string }) {
  const palettes: Record<string, string> = {
    green: 'bg-emerald-100 text-emerald-800 border-emerald-200',
    gold: 'bg-yellow-100 text-yellow-800 border-yellow-200',
    red: 'bg-red-100 text-red-800 border-red-200',
    blue: 'bg-blue-100 text-blue-800 border-blue-200',
    gray: 'bg-gray-100 text-gray-600 border-gray-200',
  };
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-semibold border ${palettes[color] ?? palettes['gray']}`}>
      {children}
    </span>
  );
}

function Spinner() {
  return <span className="inline-block w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin" />;
}

function Card({ children, className = '' }: { children: React.ReactNode; className?: string }) {
  return (
    <div className={`bg-white rounded-2xl shadow-sm border border-gray-100 p-5 ${className}`}>
      {children}
    </div>
  );
}

// ── Sign In Screen ────────────────────────────────────────────────────────────

function SignInScreen({ onSignedIn }: { onSignedIn: () => void }) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [username, setUsername] = useState('');

  const handleMockSignIn = async () => {
    const u = username.trim() || 'devwright';
    setLoading(true);
    setError(null);
    try {
      await signIn(`mock_${u}`);
      onSignedIn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const handleDemoSeed = async () => {
    setLoading(true);
    setError(null);
    try {
      await seedDemo();
      onSignedIn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-violet-950 via-purple-900 to-indigo-900 p-4">
      <div className="w-full max-w-sm">
        {/* Logo */}
        <div className="text-center mb-8">
          <div className="inline-flex items-center justify-center w-16 h-16 rounded-2xl bg-gradient-to-br from-violet-400 to-purple-600 shadow-lg shadow-purple-900/40 mb-4">
            <span className="text-3xl">π</span>
          </div>
          <h1 className="text-3xl font-bold text-white tracking-tight">PiPeg</h1>
          <p className="text-purple-300 mt-1 text-sm">USD-pegged Pi payment rails</p>
        </div>

        <Card className="!bg-white/10 !border-white/20 backdrop-blur-sm">
          <h2 className="text-white font-semibold text-lg mb-4">Developer Portal</h2>

          <div className="space-y-3">
            {/* Mock sign in */}
            <div>
              <label className="text-purple-200 text-xs font-medium block mb-1">Pi Username (dev mode)</label>
              <input
                type="text"
                value={username}
                onChange={e => setUsername(e.target.value)}
                placeholder="devwright"
                className="w-full rounded-xl bg-white/10 border border-white/20 text-white placeholder-purple-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-purple-400"
                onKeyDown={e => e.key === 'Enter' && handleMockSignIn()}
              />
            </div>

            <button
              onClick={handleMockSignIn}
              disabled={loading}
              className="w-full bg-gradient-to-r from-violet-500 to-purple-600 hover:from-violet-400 hover:to-purple-500 disabled:opacity-50 text-white font-semibold py-2.5 px-4 rounded-xl transition-all flex items-center justify-center gap-2"
            >
              {loading ? <Spinner /> : <span>π</span>}
              Sign in with Pi (dev)
            </button>

            <div className="relative flex items-center gap-2">
              <div className="flex-1 h-px bg-white/20" />
              <span className="text-purple-300 text-xs">or</span>
              <div className="flex-1 h-px bg-white/20" />
            </div>

            <button
              onClick={handleDemoSeed}
              disabled={loading}
              className="w-full bg-white/10 hover:bg-white/20 disabled:opacity-50 text-white font-semibold py-2.5 px-4 rounded-xl border border-white/20 transition-all flex items-center justify-center gap-2"
            >
              🎭 Load Demo Data
            </button>
          </div>

          {error && (
            <div className="mt-4 p-3 rounded-xl bg-red-500/20 border border-red-400/30 text-red-200 text-sm">
              {error}
            </div>
          )}

          <p className="text-purple-300/60 text-xs text-center mt-4">
            In production, Pi Browser handles authentication
          </p>
        </Card>
      </div>
    </div>
  );
}

// ── Price Widget ──────────────────────────────────────────────────────────────

function PriceWidget() {
  const [price, setPrice] = useState<PriceResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [quoteUsd, setQuoteUsd] = useState('10');
  const [quotePi, setQuotePi] = useState<string | null>(null);

  useEffect(() => {
    getPrice().then(setPrice).finally(() => setLoading(false));
    const iv = setInterval(() => getPrice().then(setPrice), 30_000);
    return () => clearInterval(iv);
  }, []);

  const calcQuote = () => {
    if (!price) return;
    const usd = parseFloat(quoteUsd);
    if (isNaN(usd) || usd <= 0) return;
    const pi = (usd / price.piUsdRate).toFixed(6);
    setQuotePi(pi);
  };

  if (loading) return (
    <Card className="flex items-center gap-2 text-gray-400">
      <Spinner /> Loading price…
    </Card>
  );

  return (
    <Card>
      <div className="flex items-start justify-between mb-4">
        <div>
          <h3 className="font-semibold text-gray-900">Live Pi/USD Price</h3>
          <p className="text-xs text-gray-400">Source: {price?.source} · Updated {price ? fmtDate(price.fetchedAt) : '-'}</p>
        </div>
        <Tag color="green">Live</Tag>
      </div>

      {price && (
        <div className="grid grid-cols-2 gap-4 mb-5">
          <div className="bg-violet-50 rounded-xl p-3 text-center">
            <div className="text-2xl font-bold text-violet-700">${price.piUsdRate.toFixed(4)}</div>
            <div className="text-xs text-violet-500 mt-0.5">per 1 π Pi</div>
          </div>
          <div className="bg-violet-50 rounded-xl p-3 text-center">
            <div className="text-2xl font-bold text-violet-700">{price.examples['10 USD in Pi'].toFixed(4)} π</div>
            <div className="text-xs text-violet-500 mt-0.5">per $10 USD</div>
          </div>
        </div>
      )}

      {/* Quote calculator */}
      <div className="border-t pt-4">
        <p className="text-xs font-medium text-gray-600 mb-2">Price Quote Calculator</p>
        <div className="flex gap-2">
          <div className="relative flex-1">
            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm">$</span>
            <input
              type="number"
              min="0.01"
              step="0.01"
              value={quoteUsd}
              onChange={e => setQuoteUsd(e.target.value)}
              className="w-full pl-7 pr-3 py-2 rounded-xl border border-gray-200 text-sm focus:outline-none focus:ring-2 focus:ring-violet-300"
              placeholder="10.00"
            />
          </div>
          <button
            onClick={calcQuote}
            className="bg-violet-600 hover:bg-violet-700 text-white font-semibold px-4 py-2 rounded-xl text-sm transition-colors"
          >
            Quote
          </button>
        </div>
        {quotePi && (
          <div className="mt-2 p-3 bg-emerald-50 border border-emerald-200 rounded-xl text-center">
            <span className="text-emerald-700 font-bold">{quotePi} π Pi</span>
            <span className="text-emerald-500 text-xs ml-2">(+4% buffer applied)</span>
          </div>
        )}
      </div>
    </Card>
  );
}

// ── API Keys Panel ────────────────────────────────────────────────────────────

function KeysPanel() {
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [newKeys, setNewKeys] = useState<RotateKeysResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [rotating, setRotating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await listKeys();
      setKeys(res.keys);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const handleRotate = async () => {
    if (!confirm('Rotate keys? All existing active keys will be revoked.')) return;
    setRotating(true);
    setError(null);
    try {
      const res = await rotateKeys();
      setNewKeys(res);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRotating(false);
    }
  };

  const handleRevoke = async (keyId: string, prefix: string) => {
    if (!confirm(`Revoke key ${prefix}...?`)) return;
    try {
      await revokeKey(keyId);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const activeKeys = keys.filter(k => k.status === 'active');
  const revokedKeys = keys.filter(k => k.status === 'revoked');

  return (
    <Card>
      <div className="flex items-center justify-between mb-4">
        <div>
          <h3 className="font-semibold text-gray-900">API Keys</h3>
          <p className="text-xs text-gray-400">{activeKeys.length} active · {revokedKeys.length} revoked</p>
        </div>
        <button
          onClick={handleRotate}
          disabled={rotating}
          className="bg-violet-600 hover:bg-violet-700 disabled:opacity-50 text-white text-sm font-semibold px-3 py-1.5 rounded-lg transition-colors flex items-center gap-1"
        >
          {rotating ? <Spinner /> : '↻'} Rotate Keys
        </button>
      </div>

      {error && <div className="mb-3 p-2 bg-red-50 border border-red-200 rounded-lg text-red-600 text-xs">{error}</div>}

      {/* Newly issued keys (shown once) */}
      {newKeys && (
        <div className="mb-4 p-3 bg-amber-50 border border-amber-200 rounded-xl">
          <p className="text-amber-800 font-semibold text-sm mb-2">⚠️ {newKeys.warning}</p>
          <div className="space-y-1.5">
            <div>
              <span className="text-xs text-amber-600 font-medium">Public Key</span>
              <pre className="text-xs bg-white border border-amber-100 rounded px-2 py-1 mt-0.5 overflow-x-auto">{newKeys.keys.publicKey}</pre>
            </div>
            <div>
              <span className="text-xs text-amber-600 font-medium">Secret Key</span>
              <pre className="text-xs bg-white border border-amber-100 rounded px-2 py-1 mt-0.5 overflow-x-auto">{newKeys.keys.secretKey}</pre>
            </div>
          </div>
          <button onClick={() => setNewKeys(null)} className="mt-2 text-xs text-amber-600 underline">Dismiss</button>
        </div>
      )}

      {loading ? (
        <div className="flex items-center gap-2 text-gray-400 text-sm"><Spinner /> Loading keys…</div>
      ) : keys.length === 0 ? (
        <div className="text-center py-6 text-gray-400">
          <div className="text-3xl mb-2">🔑</div>
          <p className="text-sm">No keys yet. Click "Rotate Keys" to generate your first pair.</p>
        </div>
      ) : (
        <div className="space-y-2">
          {keys.map(k => (
            <div key={k.id} className={`flex items-center justify-between p-3 rounded-xl border ${k.status === 'revoked' ? 'bg-gray-50 border-gray-100 opacity-60' : 'bg-violet-50 border-violet-100'}`}>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <code className="text-sm font-mono font-semibold text-gray-800">{k.key_prefix}…</code>
                  <Tag color={k.key_type === 'secret' ? 'gold' : 'blue'}>{k.key_type}</Tag>
                  {k.status === 'revoked' && <Tag color="red">revoked</Tag>}
                </div>
                <div className="text-xs text-gray-400 mt-0.5">Created {fmtDate(k.created_at)}</div>
              </div>
              {k.status === 'active' && (
                <button
                  onClick={() => handleRevoke(k.id, k.key_prefix)}
                  className="ml-2 text-xs text-red-500 hover:text-red-700 font-medium shrink-0"
                >
                  Revoke
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

// ── Usage Panel ───────────────────────────────────────────────────────────────

function UsagePanel() {
  const [data, setData] = useState<UsageResult | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    getUsage().then(setData).finally(() => setLoading(false));
  }, []);

  if (loading) return (
    <Card className="flex items-center gap-2 text-gray-400"><Spinner /> Loading usage…</Card>
  );

  const { usage, sessionTier, tierLimits } = data ?? {};

  return (
    <Card>
      <div className="flex items-center justify-between mb-4">
        <h3 className="font-semibold text-gray-900">Usage & Metrics</h3>
        <Tag color={sessionTier === 'pro' ? 'gold' : 'gray'}>{sessionTier === 'pro' ? '⭐ Pro' : 'Free'}</Tag>
      </div>

      {/* Tier limits */}
      <div className="grid grid-cols-3 gap-2 mb-4">
        <div className="bg-gray-50 rounded-xl p-3 text-center">
          <div className="text-lg font-bold text-gray-800">{tierLimits?.rpm ?? '-'}</div>
          <div className="text-xs text-gray-400">req/min</div>
        </div>
        <div className={`rounded-xl p-3 text-center ${tierLimits?.webhooks ? 'bg-emerald-50' : 'bg-gray-50'}`}>
          <div className="text-lg font-bold text-gray-800">{tierLimits?.webhooks ? '✓' : '✗'}</div>
          <div className="text-xs text-gray-400">Webhooks</div>
        </div>
        <div className={`rounded-xl p-3 text-center ${tierLimits?.priceLockTtl ? 'bg-emerald-50' : 'bg-gray-50'}`}>
          <div className="text-lg font-bold text-gray-800">{tierLimits?.priceLockTtl ? '✓' : '✗'}</div>
          <div className="text-xs text-gray-400">Price Lock</div>
        </div>
      </div>

      {/* This cycle usage */}
      {usage ? (
        <div className="space-y-2">
          <p className="text-xs font-medium text-gray-500">This billing cycle</p>
          <div className="grid grid-cols-2 gap-2">
            <div className="bg-violet-50 rounded-xl p-3">
              <div className="text-xl font-bold text-violet-700">{usage.chargeCount}</div>
              <div className="text-xs text-violet-500">Charges</div>
            </div>
            <div className="bg-violet-50 rounded-xl p-3">
              <div className="text-xl font-bold text-violet-700">${usage.volumeUsd.toFixed(2)}</div>
              <div className="text-xs text-violet-500">Volume (USD)</div>
            </div>
            <div className="bg-violet-50 rounded-xl p-3">
              <div className="text-xl font-bold text-violet-700">{usage.volumePi.toFixed(2)} π</div>
              <div className="text-xs text-violet-500">Volume (Pi)</div>
            </div>
            <div className="bg-violet-50 rounded-xl p-3">
              <div className="text-xl font-bold text-violet-700">${usage.feeUsd.toFixed(2)}</div>
              <div className="text-xs text-violet-500">Fees</div>
            </div>
          </div>
          <p className="text-xs text-gray-400">
            Cycle: {fmtDate(usage.cycleStart)} – {fmtDate(usage.cycleEnd)}
          </p>
        </div>
      ) : (
        <div className="text-center py-4 text-gray-400 text-sm">No charges this cycle yet.</div>
      )}
    </Card>
  );
}

// ── Upgrade Panel ─────────────────────────────────────────────────────────────

function UpgradePanel({ tier, onUpgraded }: { tier: 'free' | 'pro'; onUpgraded: () => void }) {
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleUpgrade = async () => {
    setLoading(true);
    setError(null);
    setResult(null);
    try {
      const res = await initiateUpgrade();
      if (res.success) {
        setResult(`✅ ${res.message} — Paid ${res.piAmount?.toFixed(4)} π Pi for $${res.usdAmount} USD/mo`);
        onUpgraded();
      } else {
        setResult(res.message);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  if (tier === 'pro') {
    return (
      <Card className="border-yellow-200 bg-gradient-to-br from-yellow-50 to-amber-50">
        <div className="flex items-center gap-3">
          <span className="text-3xl">⭐</span>
          <div>
            <h3 className="font-semibold text-amber-900">You're on Pro!</h3>
            <p className="text-amber-700 text-sm">300 req/min · Webhooks · Price Lock TTL</p>
          </div>
        </div>
      </Card>
    );
  }

  return (
    <Card className="border-violet-200">
      <div className="flex items-start gap-3 mb-4">
        <span className="text-3xl">🚀</span>
        <div>
          <h3 className="font-semibold text-gray-900">Upgrade to Pro</h3>
          <p className="text-gray-500 text-sm">$9.99/month · paid in Pi</p>
        </div>
      </div>

      <ul className="space-y-1.5 mb-5">
        {[
          ['300 req/min', 'vs 60 on Free'],
          ['Webhooks', 'charge.completed events'],
          ['Price Lock TTL', 'TWAP rate locking'],
          ['Priority support', 'Direct Pi Network integration'],
        ].map(([feat, desc]) => (
          <li key={feat} className="flex items-center gap-2 text-sm">
            <span className="text-emerald-500">✓</span>
            <span className="font-medium text-gray-800">{feat}</span>
            <span className="text-gray-400 text-xs">— {desc}</span>
          </li>
        ))}
      </ul>

      <button
        onClick={handleUpgrade}
        disabled={loading}
        className="w-full bg-gradient-to-r from-violet-500 to-purple-600 hover:from-violet-400 hover:to-purple-500 disabled:opacity-50 text-white font-bold py-3 px-4 rounded-xl transition-all flex items-center justify-center gap-2 text-sm"
      >
        {loading ? <Spinner /> : 'π'}
        {loading ? 'Processing…' : 'Pay with Pi → Upgrade to Pro'}
      </button>

      {result && <div className="mt-3 p-3 bg-emerald-50 border border-emerald-200 rounded-xl text-emerald-700 text-sm">{result}</div>}
      {error && <div className="mt-3 p-3 bg-red-50 border border-red-200 rounded-xl text-red-600 text-sm">{error}</div>}
    </Card>
  );
}

// ── Main Dashboard ────────────────────────────────────────────────────────────

function Dashboard() {
  const [me, setMe] = useState<MeResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<'home' | 'keys' | 'usage' | 'upgrade'>('home');

  const loadMe = useCallback(async () => {
    try {
      const res = await getMe();
      setMe(res);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { loadMe(); }, [loadMe]);

  const handleSignOut = async () => {
    await signOut();
    window.location.reload();
  };

  const handleUpgraded = () => {
    // Reload me to get updated tier
    setTimeout(() => loadMe(), 500);
  };

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50">
        <div className="flex items-center gap-2 text-gray-400"><Spinner /> Loading…</div>
      </div>
    );
  }

  const tabs = [
    { id: 'home', label: '🏠 Home' },
    { id: 'keys', label: '🔑 API Keys' },
    { id: 'usage', label: '📊 Usage' },
    { id: 'upgrade', label: me?.tier === 'pro' ? '⭐ Pro' : '🚀 Upgrade' },
  ] as const;

  return (
    <div className="min-h-screen bg-gray-50">
      {/* Header */}
      <header className="bg-gradient-to-r from-violet-950 to-purple-900 text-white px-4 py-3 sticky top-0 z-10 shadow-lg shadow-purple-900/30">
        <div className="max-w-2xl mx-auto flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="text-xl font-bold">π PiPeg</span>
            {me?.tier === 'pro' && <Tag color="gold">Pro</Tag>}
          </div>
          <div className="flex items-center gap-3">
            <span className="text-purple-200 text-sm">@{me?.piUsername}</span>
            <button onClick={handleSignOut} className="text-purple-300 hover:text-white text-xs transition-colors">
              Sign out
            </button>
          </div>
        </div>
      </header>

      {/* Tab bar */}
      <nav className="bg-white border-b border-gray-100 sticky top-14 z-10">
        <div className="max-w-2xl mx-auto flex overflow-x-auto">
          {tabs.map(t => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className={`flex-1 py-3 px-3 text-xs font-semibold whitespace-nowrap transition-colors border-b-2 ${
                tab === t.id
                  ? 'border-violet-600 text-violet-700'
                  : 'border-transparent text-gray-400 hover:text-gray-600'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </nav>

      {/* Content */}
      <main className="max-w-2xl mx-auto p-4 space-y-4">
        {tab === 'home' && (
          <>
            {/* Merchant info */}
            {me?.merchant && (
              <Card>
                <h3 className="font-semibold text-gray-900 mb-3">Account</h3>
                <div className="space-y-1.5 text-sm">
                  <div className="flex justify-between">
                    <span className="text-gray-500">Name</span>
                    <span className="font-medium text-gray-800">{me.merchant.name}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-gray-500">Pi Username</span>
                    <span className="font-medium text-gray-800">@{me.merchant.piPayeeUsername}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-gray-500">Rate Limit</span>
                    <Tag color={me.merchant.rateLimitTier === 'premium' ? 'gold' : 'gray'}>
                      {me.merchant.rateLimitTier}
                    </Tag>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-gray-500">Status</span>
                    <Tag color="green">{me.merchant.status}</Tag>
                  </div>
                </div>
              </Card>
            )}
            <PriceWidget />
          </>
        )}
        {tab === 'keys' && <KeysPanel />}
        {tab === 'usage' && <UsagePanel />}
        {tab === 'upgrade' && <UpgradePanel tier={me?.tier ?? 'free'} onUpgraded={handleUpgraded} />}
      </main>
    </div>
  );
}

// ── Root ──────────────────────────────────────────────────────────────────────

export default function App() {
  const [loggedIn, setLoggedIn] = useState(isLoggedIn());

  return loggedIn
    ? <Dashboard />
    : <SignInScreen onSignedIn={() => setLoggedIn(true)} />;
}

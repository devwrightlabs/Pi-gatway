/**
 * Wave 1A fail-closed feature-flag client.
 * All flags default to false until GET /api/features succeeds, and stay false on any error,
 * degraded response, or non-boolean value. No URL, cookie, or storage overrides are honored.
 */
import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';

export type FlagMap = Record<string, boolean>;

interface FeaturesState {
  flags: FlagMap;
  loading: boolean;
  degraded: boolean;
  refresh: () => Promise<void>;
}

const FeaturesContext = createContext<FeaturesState>({
  flags: {},
  loading: true,
  degraded: false,
  refresh: async () => {},
});

export function sanitizeFlags(input: unknown): FlagMap {
  const out: FlagMap = {};
  if (!input || typeof input !== 'object') return out;
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    out[k] = v === true;
  }
  return out;
}

export const FeaturesProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [flags, setFlags] = useState<FlagMap>({});
  const [loading, setLoading] = useState(true);
  const [degraded, setDegraded] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch('/api/features', { cache: 'no-store', credentials: 'same-origin' });
      if (!res.ok) throw new Error('features unavailable');
      const data = (await res.json()) as { flags?: unknown; degraded?: unknown };
      if (data.degraded === true) {
        setFlags({});
        setDegraded(true);
      } else {
        setFlags(sanitizeFlags(data.flags));
        setDegraded(false);
      }
    } catch {
      setFlags({});
      setDegraded(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const onFocus = () => { void refresh(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refresh]);

  const value = useMemo(() => ({ flags, loading, degraded, refresh }), [flags, loading, degraded, refresh]);
  return <FeaturesContext.Provider value={value}>{children}</FeaturesContext.Provider>;
};

export function useFeatures(): FeaturesState & { isEnabled: (key: string) => boolean } {
  const ctx = useContext(FeaturesContext);
  const isEnabled = useCallback((key: string) => !ctx.loading && ctx.flags[key] === true, [ctx.flags, ctx.loading]);
  return { ...ctx, isEnabled };
}

export const FeatureGate: React.FC<{ flag: string; fallback?: React.ReactNode; children: React.ReactNode }> = ({
  flag,
  fallback = null,
  children,
}) => {
  const { isEnabled } = useFeatures();
  return <>{isEnabled(flag) ? children : fallback}</>;
};

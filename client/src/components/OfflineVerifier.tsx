import { formatExactPi } from '../utils/piFormat';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  getCachedKeys,
  getCachedMerchant,
  readVerificationLog,
  reconcileVerificationLog,
  refreshGatewayKeys,
  refreshMerchantIdentity,
  verifyReceiptOffline,
  type CachedKeys,
  type VerificationLogEntry,
  type VerifyResult, isOfflineStorageFailing, onOfflineStorageStatus, getClockOffsetMs, CLOCK_SKEW_WARN_MS } from '../utils/offlineReceipt';

type BarcodeDetectorLike = { detect: (src: CanvasImageSource) => Promise<Array<{ rawValue: string }>> };

function getBarcodeDetector(): BarcodeDetectorLike | null {
  const Ctor = (globalThis as unknown as { BarcodeDetector?: new (o: { formats: string[] }) => BarcodeDetectorLike }).BarcodeDetector;
  if (!Ctor) return null;
  try {
    return new Ctor({ formats: ['qr_code'] });
  } catch {
    return null;
  }
}

export const OfflineVerifier: React.FC<{ onToast: (msg: string) => void }> = ({ onToast }) => {
  const [keys, setKeys] = useState<CachedKeys | null>(() => getCachedKeys());
  const [merchant, setMerchant] = useState(() => getCachedMerchant());
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine));
  const [refreshing, setRefreshing] = useState(false);
  const [expected, setExpected] = useState('');
  const [code, setCode] = useState('');
  const [result, setResult] = useState<VerifyResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [log, setLog] = useState<VerificationLogEntry[]>(() => readVerificationLog());
  const [syncing, setSyncing] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [storageWarning, setStorageWarning] = useState<boolean>(() => isOfflineStorageFailing());
  const [clockSkewMs, setClockSkewMs] = useState<number>(() => getClockOffsetMs());
  const [scanNote, setScanNote] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanTimer = useRef<number | null>(null);
  const cameraSupported = typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia && !!getBarcodeDetector();

  const refreshLog = () => setLog(readVerificationLog());

  const syncNow = useCallback(async (silent = false) => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      if (!silent) onToast('Offline — verifications will sync when you reconnect');
      return;
    }
    setSyncing(true);
    try {
      const out = await reconcileVerificationLog();
      refreshLog();
      if (!silent && out.synced > 0) onToast(`Synced ${out.synced} offline verification${out.synced === 1 ? '' : 's'}`);
      if (!silent && out.synced === 0) onToast('Nothing to sync');
    } catch {
      if (!silent) onToast('Sync failed — your offline log is safe and will retry');
    } finally {
      setSyncing(false);
    }
  }, [onToast]);

  const refreshKeys = useCallback(async () => {
    setRefreshing(true);
    try {
      setKeys(await refreshGatewayKeys());
      const m = await refreshMerchantIdentity().catch(() => null);
      if (m) setMerchant(m);
      onToast('Offline keys refreshed');
    } catch {
      setKeys(getCachedKeys());
      onToast(getCachedKeys() ? 'Could not refresh — using cached keys' : 'Could not download keys');
    } finally {
      setRefreshing(false);
    }
  }, [onToast]);

  useEffect(() => {
    if (navigator.onLine) {
      refreshGatewayKeys().then(setKeys).catch(() => setKeys(getCachedKeys()));
      refreshMerchantIdentity().then((m) => m && setMerchant(m)).catch(() => undefined);
      syncNow(true);
    }
    const goOnline = () => {
      setOnline(true);
      refreshGatewayKeys().then(setKeys).catch(() => undefined);
      syncNow(true);
    };
    const goOffline = () => setOnline(false);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    const iv = window.setInterval(() => {
      if (navigator.onLine && readVerificationLog().some((e) => e.sync_status === 'pending_sync')) syncNow(true);
    }, 30000);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
      window.clearInterval(iv);
    };
  }, [syncNow]);

  const stopScan = useCallback(() => {
    if (scanTimer.current) window.clearTimeout(scanTimer.current);
    scanTimer.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setScanning(false);
  }, []);

  useEffect(() => stopScan, [stopScan]);

  const verify = async (text: string) => {
    if (!text.trim()) {
      setScanNote('Paste or type the receipt code first.');
      return;
    }
    setChecking(true);
    setScanNote(null);
    try {
      const res = await verifyReceiptOffline(text, { expectedAmountPi: expected });
      setResult(res);
      refreshLog();
      if (res.ok) {
        onToast('Verified paid receipt');
        setCode('');
      }
    } finally {
      setChecking(false);
    }
  };

  const startScan = async () => {
    const detector = getBarcodeDetector();
    if (!detector) {
      setScanNote('Camera scanning is not available here. Paste or type the code below.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      streamRef.current = stream;
      setScanning(true);
      setScanNote(null);
      window.setTimeout(async () => {
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        await video.play().catch(() => undefined);
        const tick = async () => {
          if (!streamRef.current || !videoRef.current) return;
          try {
            const found = await detector.detect(videoRef.current);
            const hit = found.find((f) => f.rawValue);
            if (hit) {
              stopScan();
              setCode(hit.rawValue);
              await verify(hit.rawValue);
              return;
            }
          } catch {
            // keep scanning
          }
          scanTimer.current = window.setTimeout(tick, 250);
        };
        tick();
      }, 50);
    } catch {
      setScanNote('Camera access was blocked. Paste or type the receipt code below.');
      stopScan();
    }
  };

  const ready = !!keys && keys.keys.length > 0 && !!merchant;
  const pending = log.filter((e) => e.sync_status === 'pending_sync').length;
  const synced = log.length - pending;

  useEffect(() => {
    const off = onOfflineStorageStatus(setStorageWarning);
    const id = setInterval(() => setClockSkewMs(getClockOffsetMs()), 15_000);
    return () => { off(); clearInterval(id); };
  }, []);
  useEffect(() => { setClockSkewMs(getClockOffsetMs()); }, [keys]);

  return (
    <section className="rounded-2xl bg-white border border-[#E2E8F0] p-4 space-y-4" aria-labelledby="offline-verify-title">
      {storageWarning && (
        <div role="alert" className="rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-3 py-2.5 text-[12px] font-medium text-[#991B1B]">
          This device can't save offline data (storage is full or blocked). Offline receipt checks may not catch reuse. Free up space or allow site storage, then tap Refresh Keys.
        </div>
      )}
      {Math.abs(clockSkewMs) > CLOCK_SKEW_WARN_MS && (
        <div role="alert" className="rounded-xl border border-[#FED7AA] bg-[#FFF7ED] px-3 py-2.5 text-[12px] font-medium text-[#9A3412]">
          This device's clock is off by about {Math.round(Math.abs(clockSkewMs) / 1000)} seconds{clockSkewMs > 0 ? ' (behind)' : ' (ahead)'}. Turn on automatic date and time so receipt validity checks stay accurate.
        </div>
      )}
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 id="offline-verify-title" className="text-[15px] font-semibold text-[#0F172A]">Offline receipt check</h3>
          <p className="text-[12px] text-[#475569]">Verify a customer's signed paid-receipt QR with no signal.</p>
        </div>
        <span className={`shrink-0 px-2 py-1 rounded-full text-[12px] font-semibold ${online ? 'bg-[#F1F5F9] text-[#475569]' : 'bg-[#FEF3C7] text-[#92400E]'}`}>
          {online ? 'Online' : 'Offline'}
        </span>
      </div>

      <div className={`rounded-xl px-3 py-2.5 flex items-center justify-between gap-2 border ${ready ? 'bg-[#ECFDF5] border-[#A7F3D0]' : 'bg-[#FFF7ED] border-[#FED7AA]'}`}>
        <div className="flex items-center gap-2 min-w-0">
          <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${ready ? 'bg-[#047857]' : 'bg-[#C2410C]'}`} />
          <span className={`text-[12px] font-semibold truncate ${ready ? 'text-[#047857]' : 'text-[#9A3412]'}`}>
            {ready
              ? `Offline Ready · Key ${keys!.active_kid} cached`
              : !keys
                ? 'Not ready · keys not cached'
                : 'Not ready · sign in once online'}
          </span>
        </div>
        <button
          type="button"
          onClick={refreshKeys}
          disabled={refreshing}
          className="shrink-0 min-h-[44px] px-3 rounded-lg bg-white border border-[#E2E8F0] text-[12px] font-semibold text-[#0F6B70] disabled:opacity-60"
        >
          {refreshing ? 'Refreshing…' : 'Refresh Keys'}
        </button>
      </div>

      <label className="block space-y-1">
        <span className="text-[12px] font-medium text-[#475569]">Expected amount (Pi)</span>
        <input
          inputMode="decimal"
          value={expected}
          onChange={(e) => setExpected(e.target.value)}
          placeholder="e.g. 40.5 — leave blank to accept any amount"
          className="w-full min-h-[44px] px-3.5 rounded-xl border border-[#E2E8F0] bg-[#F8FAFC] text-[14px] text-[#0F172A]"
        />
      </label>

      {scanning && (
        <div className="space-y-2">
          <video ref={videoRef} muted playsInline className="w-full rounded-xl bg-black aspect-square object-cover" />
          <button type="button" onClick={stopScan} className="w-full min-h-[44px] text-[13px] font-medium text-[#475569]">Stop scanning</button>
        </div>
      )}

      {cameraSupported && !scanning && (
        <button
          type="button"
          onClick={startScan}
          className="w-full min-h-[48px] rounded-xl bg-[#0F6B70] hover:bg-[#0D5C63] text-white text-[14px] font-semibold"
        >
          Scan receipt QR
        </button>
      )}

      <div className="space-y-2">
        <label className="block space-y-1">
          <span className="text-[12px] font-medium text-[#475569]">Paste or type the receipt code</span>
          <textarea
            value={code}
            onChange={(e) => setCode(e.target.value)}
            rows={3}
            spellCheck={false}
            autoCapitalize="characters"
            placeholder="PPR1:… or the dashed typed code"
            className="w-full px-3.5 py-2.5 rounded-xl border border-[#E2E8F0] bg-[#F8FAFC] text-[13px] font-mono text-[#0F172A] break-all"
          />
        </label>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={async () => {
              try {
                const t = await navigator.clipboard.readText();
                if (t) setCode(t);
              } catch {
                setScanNote('Clipboard access blocked — paste into the box manually.');
              }
            }}
            className="min-h-[48px] px-4 rounded-xl bg-white border border-[#E2E8F0] text-[13px] font-semibold text-[#0F172A]"
          >
            Paste
          </button>
          <button
            type="button"
            disabled={checking}
            onClick={() => verify(code)}
            className={`flex-1 min-h-[48px] rounded-xl text-[14px] font-semibold disabled:opacity-60 ${
              cameraSupported ? 'bg-white border border-[#0F6B70] text-[#0F6B70]' : 'bg-[#0F6B70] text-white'
            }`}
          >
            {checking ? 'Checking…' : 'Verify receipt'}
          </button>
        </div>
        {scanNote && <p className="text-[12px] text-[#9A3412]">{scanNote}</p>}
      </div>

      {result && (
        <div
          role="status"
          className={`rounded-xl p-4 border space-y-1 ${result.ok ? 'bg-[#ECFDF5] border-[#A7F3D0]' : 'bg-[#FEF2F2] border-[#FECACA]'}`}
        >
          <p className={`text-[16px] font-bold ${result.ok ? 'text-[#047857]' : 'text-[#B91C1C]'}`}>
            {result.ok ? 'Paid ✓ Receipt verified' : 'Not accepted'}
          </p>
          {result.receipt && (
            <p className="text-[22px] font-bold text-[#0F172A] tabular-nums">{formatExactPi(result.receipt.amount_pi)} Pi</p>
          )}
          <p className={`text-[13px] ${result.ok ? 'text-[#065F46]' : 'text-[#991B1B]'}`}>{result.message}</p>
          {result.ok && result.shortCode && (
            <p className="text-[13px] text-[#0F172A]">
              Check code <span className="font-mono font-bold tracking-wider">{result.shortCode}</span> matches the customer's screen.
            </p>
          )}
        </div>
      )}

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-[13px] font-semibold text-[#0F172A]">Offline verification log</h4>
          <div className="flex items-center gap-2">
            <span className={`px-2 py-0.5 rounded-full text-[12px] font-semibold ${pending ? 'bg-[#FEF3C7] text-[#92400E]' : 'bg-[#ECFDF5] text-[#047857]'}`}>
              {pending ? `${pending} pending` : `${synced} synced`}
            </span>
            <button
              type="button"
              onClick={() => syncNow(false)}
              disabled={syncing}
              className="min-h-[44px] px-3 rounded-lg bg-white border border-[#E2E8F0] text-[12px] font-semibold text-[#0F6B70] disabled:opacity-60"
            >
              {syncing ? 'Syncing…' : 'Sync now'}
            </button>
          </div>
        </div>
        {log.length === 0 ? (
          <p className="text-[12px] text-[#475569] rounded-xl bg-[#F8FAFC] border border-dashed border-[#E2E8F0] px-3 py-3">
            No receipts verified yet. Verified receipts are saved here and sync automatically when you're back online.
          </p>
        ) : (
          <ul className="space-y-2">
            {log.slice().reverse().slice(0, 8).map((e) => (
              <li key={e.payment_id} className="rounded-xl bg-[#F8FAFC] border border-[#E2E8F0] px-3 py-2 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-[13px] font-semibold text-[#0F172A]">{formatExactPi(e.amount_pi)} Pi · <span className="font-mono">{e.short_code}</span></p>
                  <p className="text-[12px] text-[#475569]">{new Date(e.verified_at * 1000).toLocaleTimeString()}</p>
                </div>
                <span className={`px-2 py-0.5 rounded-full text-[12px] font-semibold ${e.sync_status === 'synced' ? 'bg-[#ECFDF5] text-[#047857]' : 'bg-[#FEF3C7] text-[#92400E]'}`}>
                  {e.sync_status === 'synced' ? (e.reconcile_status === 'rejected' ? 'Flagged' : 'Synced') : 'Pending sync'}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
};

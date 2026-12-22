import React, { useCallback, useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { supabase } from '../services/supabase';
import { QrTokenResult } from '../types';

interface Props {
  name: string;
  vaultKey: string | null;
  qrIdentifier: string;
  refreshSignal?: number;
}

const TTL_SECONDS = 60;

function formatPairingCode(raw: string): string {
  const clean = raw.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (clean.length === 12) {
    return `${clean.slice(0, 4)}-${clean.slice(4, 8)}-${clean.slice(8, 12)}`;
  }
  return clean;
}

const QRIdentity: React.FC<Props> = ({ name, vaultKey, qrIdentifier, refreshSignal = 0 }) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const issuingRef = useRef(false);
  const [tokenData, setTokenData] = useState<QrTokenResult | null>(null);
  const [secondsLeft, setSecondsLeft] = useState<number>(TTL_SECONDS);
  const [issuing, setIssuing] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [includeKey, setIncludeKey] = useState(true);

  const issueToken = useCallback(async () => {
    if (issuingRef.current) return;
    issuingRef.current = true;
    setIssuing(true);
    setError('');
    try {
      const { data, error: rpcError } = await supabase.rpc('issue_qr_token', {
        p_ttl_seconds: TTL_SECONDS,
      });
      if (rpcError) throw rpcError;
      if (!data?.token || !data?.expires_at) {
        throw new Error('Could not generate a one-time pairing token.');
      }
      setTokenData(data as QrTokenResult);
      const remaining = Math.max(
        1,
        Math.ceil((new Date(data.expires_at).getTime() - Date.now()) / 1000)
      );
      setSecondsLeft(Math.min(TTL_SECONDS, remaining));
    } catch (err: any) {
      // Clear stale tokenData so the countdown interval never enters a 1/sec RPC retry storm on error
      setTokenData(null);
      setError(err?.message || 'Unable to refresh QR key.');
    } finally {
      issuingRef.current = false;
      setIssuing(false);
    }
  }, []);

  useEffect(() => {
    issueToken();
  }, [issueToken]);

  useEffect(() => {
    if (refreshSignal > 0) {
      issueToken();
    }
  }, [refreshSignal, issueToken]);

  useEffect(() => {
    if (!tokenData) return;
    const timer = setInterval(() => {
      const remaining = Math.ceil(
        (new Date(tokenData.expires_at).getTime() - Date.now()) / 1000
      );
      if (remaining <= 0) {
        setSecondsLeft(0);
        issueToken();
      } else {
        setSecondsLeft(remaining);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [tokenData, issueToken]);

  useEffect(() => {
    if (!canvasRef.current || !tokenData?.token) return;
    const payload: Record<string, string> = {
      t: tokenData.token,
      v: '4.0',
    };
    // The AES-256-GCM Vault Key rides strictly inside the physical QR handshake — never stored in Supabase.
    if (includeKey && vaultKey) {
      payload.k = vaultKey;
    }

    QRCode.toCanvas(canvasRef.current, JSON.stringify(payload), {
      width: 216,
      margin: 2,
      color: { dark: '#063726', light: '#ffffffff' },
      errorCorrectionLevel: 'M',
    }).catch((err) => console.error('QR render error:', err));
  }, [tokenData, vaultKey, includeKey]);

  const copyCode = async () => {
    if (!tokenData?.token) return;
    try {
      await navigator.clipboard.writeText(formatPairingCode(tokenData.token));
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setError('Clipboard unavailable — please select and copy the code manually.');
    }
  };

  const progressPct = Math.max(0, Math.min(100, (secondsLeft / TTL_SECONDS) * 100));

  return (
    <div className="glass-panel rounded-[2rem] max-w-sm mx-auto w-full">
      <div className="h-1.5 w-full bg-gradient-to-r from-emerald-500 via-green-400 to-lime-300" />
      <div className="p-6 flex flex-col items-center text-center">
        <div className="flex items-center justify-between w-full mb-5">
          <div className="flex items-center gap-2">
            <span className="relative flex h-2.5 w-2.5">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
              <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-emerald-500" />
            </span>
            <h3 className="text-emerald-900 font-bold uppercase tracking-[0.18em] text-[11px]">
              One-Time Identity Key
            </h3>
          </div>
          <button
            onClick={issueToken}
            disabled={issuing}
            title="Issue a new single-use QR key"
            className="inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider text-emerald-800 hover:text-emerald-950 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 px-2.5 py-1 rounded-full transition cursor-pointer disabled:opacity-50"
          >
            <svg className={`w-3 h-3 ${issuing ? 'animate-spin' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
            </svg>
            {issuing ? 'Rotating' : 'Refresh'}
          </button>
        </div>

        {/* Framed QR Container with Precision Corner Brackets */}
        <div className="relative p-3 bg-white rounded-3xl border border-emerald-100 shadow-inner">
          <div className="pointer-events-none absolute top-2 left-2 w-4 h-4 border-t-2 border-l-2 border-emerald-500 rounded-tl-lg" />
          <div className="pointer-events-none absolute top-2 right-2 w-4 h-4 border-t-2 border-r-2 border-emerald-500 rounded-tr-lg" />
          <div className="pointer-events-none absolute bottom-2 left-2 w-4 h-4 border-b-2 border-l-2 border-emerald-500 rounded-bl-lg" />
          <div className="pointer-events-none absolute bottom-2 right-2 w-4 h-4 border-b-2 border-r-2 border-emerald-500 rounded-br-lg" />

          {error ? (
            <div className="w-[216px] h-[216px] flex flex-col items-center justify-center p-4 text-center">
              <span className="text-rose-600 text-xs font-semibold mb-3">{error}</span>
              <button
                onClick={issueToken}
                className="px-4 py-2 rounded-xl btn-gradient text-[10px] font-bold uppercase tracking-wider cursor-pointer"
              >
                Retry
              </button>
            </div>
          ) : (
            <canvas ref={canvasRef} className={`block rounded-xl transition-opacity ${issuing ? 'opacity-35' : 'opacity-100'}`} />
          )}
        </div>

        {/* Countdown Bar */}
        <div className="w-full mt-5">
          <div className="flex justify-between items-center text-[10px] font-bold uppercase tracking-wider mb-1.5">
            <span className="text-[#3e6353]">Auto-rotates &amp; burns on scan</span>
            <span className={`font-mono ${secondsLeft <= 12 ? 'text-amber-700' : 'text-emerald-700'}`}>
              {secondsLeft}s
            </span>
          </div>
          <div className="h-1.5 w-full bg-emerald-100 rounded-full overflow-hidden">
            <div
              className={`h-full rounded-full transition-all duration-700 ${
                secondsLeft <= 12
                  ? 'bg-gradient-to-r from-amber-400 to-amber-500'
                  : 'bg-gradient-to-r from-emerald-600 via-emerald-500 to-green-400'
              }`}
              style={{ width: `${progressPct}%` }}
            />
          </div>
        </div>

        {tokenData?.token && (
          <button
            onClick={copyCode}
            className="mt-4 w-full py-2.5 px-3.5 rounded-xl bg-gradient-to-r from-emerald-50 to-green-50/90 hover:from-emerald-100 hover:to-green-100 border border-emerald-200 flex items-center justify-between transition cursor-pointer"
          >
            <span className="text-[10px] uppercase font-bold tracking-wider text-emerald-800">
              Pairing Code
            </span>
            <span className="inline-flex items-center gap-1.5 font-mono text-xs font-bold text-[#05281c] tracking-wider">
              {copied ? (
                <>
                  <svg className="w-3.5 h-3.5 text-emerald-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M5 13l4 4L19 7" />
                  </svg>
                  Copied
                </>
              ) : (
                formatPairingCode(tokenData.token)
              )}
            </span>
          </button>
        )}

        {/* E2EE Key Transfer Toggle */}
        {vaultKey && (
          <label className="mt-3 w-full flex items-center justify-between text-[11px] text-[#2e5947] bg-white/75 border border-emerald-100 rounded-xl px-3.5 py-2.5 cursor-pointer">
            <span className="inline-flex items-center gap-1.5 font-semibold">
              <svg className="w-3.5 h-3.5 text-emerald-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
              </svg>
              Transfer key in QR
            </span>
            <input
              type="checkbox"
              checked={includeKey}
              onChange={(e) => setIncludeKey(e.target.checked)}
              className="accent-emerald-600 w-4 h-4 cursor-pointer"
            />
          </label>
        )}

        <div className="mt-5 pt-4 border-t border-emerald-100 w-full">
          <h4 className="font-serif text-xl font-bold text-[#05281c] tracking-tight truncate">{name}</h4>
          <p className="text-[10px] font-mono text-[#3e6353] uppercase tracking-widest mt-1 truncate">
            {qrIdentifier}
          </p>
        </div>
      </div>
    </div>
  );
};

export default QRIdentity;

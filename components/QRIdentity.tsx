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
      width: 224,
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
    <div className="glass-panel p-7 rounded-[2rem] flex flex-col items-center text-center max-w-sm mx-auto w-full">
      <div className="flex items-center justify-between w-full mb-5">
        <div className="flex items-center gap-2">
          <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
          <h3 className="text-emerald-800 font-bold uppercase tracking-[0.18em] text-[11px]">
            One-Time Key
          </h3>
        </div>
        <button
          onClick={issueToken}
          disabled={issuing}
          title="Issue a new single-use QR key"
          className="text-[10px] font-bold uppercase tracking-wider text-emerald-700 hover:text-emerald-900 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 px-2.5 py-1 rounded-full transition cursor-pointer disabled:opacity-50"
        >
          {issuing ? 'Rotating...' : 'Refresh'}
        </button>
      </div>

      <div className="bg-white p-3.5 rounded-3xl border border-emerald-100 shadow-inner relative overflow-hidden">
        {error ? (
          <div className="w-56 h-56 flex flex-col items-center justify-center p-4 text-center">
            <span className="text-rose-600 text-xs font-semibold mb-3">{error}</span>
            <button
              onClick={issueToken}
              className="px-4 py-2 rounded-xl bg-emerald-600 text-white text-[10px] font-bold uppercase tracking-wider cursor-pointer"
            >
              Retry
            </button>
          </div>
        ) : (
          <canvas ref={canvasRef} className={`block rounded-xl transition-opacity ${issuing ? 'opacity-40' : 'opacity-100'}`} />
        )}
      </div>

      {/* Countdown Bar */}
      <div className="w-full mt-5">
        <div className="flex justify-between items-center text-[10px] font-bold uppercase tracking-wider mb-1.5">
          <span className="text-[#5d8272]">Single-use handshake</span>
          <span className={secondsLeft <= 12 ? 'text-amber-700 font-mono' : 'text-emerald-700 font-mono'}>
            {secondsLeft}s
          </span>
        </div>
        <div className="h-1.5 w-full bg-emerald-100 rounded-full overflow-hidden">
          <div
            className={`h-full rounded-full transition-all duration-700 ${
              secondsLeft <= 12
                ? 'bg-gradient-to-r from-amber-400 to-amber-500'
                : 'bg-gradient-to-r from-emerald-500 to-green-400'
            }`}
            style={{ width: `${progressPct}%` }}
          />
        </div>
      </div>

      {tokenData?.token && (
        <button
          onClick={copyCode}
          className="mt-4 w-full py-2.5 px-3 rounded-xl bg-emerald-50/90 hover:bg-emerald-100/90 border border-emerald-200 flex items-center justify-between transition cursor-pointer"
        >
          <span className="text-[10px] uppercase font-bold tracking-wider text-emerald-700">
            Pairing Code
          </span>
          <span className="font-mono text-xs font-bold text-[#062b1f] tracking-wider">
            {copied ? 'Copied!' : formatPairingCode(tokenData.token)}
          </span>
        </button>
      )}

      {/* E2EE toggle */}
      {vaultKey && (
        <label className="mt-3 w-full flex items-center justify-between text-[11px] text-[#335c4b] bg-white/60 border border-emerald-100 rounded-xl px-3 py-2 cursor-pointer">
          <span className="font-semibold">Share decryption key in QR</span>
          <input
            type="checkbox"
            checked={includeKey}
            onChange={(e) => setIncludeKey(e.target.checked)}
            className="accent-emerald-600 w-4 h-4 cursor-pointer"
          />
        </label>
      )}

      <div className="mt-5 pt-4 border-t border-emerald-100 w-full">
        <h4 className="font-serif text-xl font-bold text-[#062b1f] tracking-tight truncate">{name}</h4>
        <p className="text-[10px] font-mono text-[#5d8272] uppercase tracking-widest mt-1 truncate">
          {qrIdentifier}
        </p>
      </div>
    </div>
  );
};

export default QRIdentity;

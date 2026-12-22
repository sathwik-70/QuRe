import React, { useEffect, useState } from 'react';
import { MedicalRecord } from '../types';
import { supabase } from '../services/supabase';
import { downloadFile } from '../services/driveService';
import { decryptBlobIfNeeded } from '../services/cryptoService';

interface Props {
  record: MedicalRecord;
  vaultKey?: string | null;
  canDownload?: boolean;
  onDelete?: (record: MedicalRecord) => void;
}

const CATEGORY_STYLE: Record<string, string> = {
  'Lab Result': 'bg-emerald-50 text-emerald-800 border-emerald-200',
  Imaging: 'bg-green-50 text-green-800 border-green-200',
  Prescription: 'bg-lime-50 text-lime-800 border-lime-200',
  'Clinical Note': 'bg-teal-50 text-teal-800 border-teal-200',
  Vaccination: 'bg-emerald-100/75 text-emerald-900 border-emerald-300',
};

const CategoryIcon: React.FC<{ category: string }> = ({ category }) => {
  switch (category) {
    case 'Lab Result':
      return (
        <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M9 3v6l-4.5 7.5A3 3 0 007.07 21h9.86a3 3 0 002.57-4.5L15 9V3M8 3h8M7.5 15h9" />
        </svg>
      );
    case 'Imaging':
      return (
        <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M4 7V5a2 2 0 012-2h2M20 7V5a2 2 0 00-2-2h-2M4 17v2a2 2 0 002 2h2M20 17v2a2 2 0 01-2 2h-2M9 12h6m-3-3v6" />
        </svg>
      );
    case 'Prescription':
      return (
        <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M10.5 20.25l9.75-9.75a4.243 4.243 0 10-6-6L4.5 14.25a4.243 4.243 0 106 6zM8.25 10.5l5.25 5.25" />
        </svg>
      );
    case 'Vaccination':
      return (
        <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M18 3l3 3m-4.5-1.5L19.5 7.5M14.5 6.5l3 3m-9 9L5 22l-3-3 3.5-3.5m9-9l-9 9 3 3 9-9-3-3z" />
        </svg>
      );
    default:
      return (
        <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
        </svg>
      );
  }
};

const RecordCard: React.FC<Props> = ({ record, vaultKey, canDownload = true, onDelete }) => {
  const [busy, setBusy] = useState<'view' | 'download' | null>(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  useEffect(() => {
    if (!previewUrl) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        URL.revokeObjectURL(previewUrl);
        setPreviewUrl(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [previewUrl]);

  const fetchDecryptedBlob = async (): Promise<Blob> => {
    let rawBlob: Blob;

    if (record.storage_provider === 'SUPABASE') {
      const { data, error } = await supabase.storage
        .from('hospital_uploads')
        .download(record.drive_file_id);
      if (error || !data) {
        throw new Error(error?.message || 'Could not download clinical transit file.');
      }
      rawBlob = data;
    } else {
      const { data: { session } } = await supabase.auth.getSession();

      // Patients with a live Google OAuth token stream straight from Drive;
      // hospitals (or patients with expired OAuth token) fetch ciphertext via RLS-enforced drive-proxy.
      if (session?.provider_token && record.patient_id === session.user.id) {
        rawBlob = await downloadFile(session.provider_token, record.drive_file_id);
      } else {
        const accessToken = session?.access_token;
        if (!accessToken) throw new Error('Please sign in again to access this record.');

        const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
        const apiKey =
          import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
          import.meta.env.VITE_SUPABASE_ANON_KEY;

        const res = await fetch(`${supabaseUrl}/functions/v1/drive-proxy`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            apikey: apiKey || '',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ reportId: record.id }),
        });

        if (!res.ok) {
          const errJson = await res.json().catch(() => null);
          throw new Error(
            errJson?.error || `Could not retrieve record via secure proxy (HTTP ${res.status}).`
          );
        }
        rawBlob = await res.blob();
      }
    }

    // Enforce PDF or opaque binary MIME type to prevent HTML/SVG blob XSS on app origin
    const safeMimeType =
      record.mime_type === 'application/pdf' ? 'application/pdf' : 'application/octet-stream';
    const { blob } = await decryptBlobIfNeeded(rawBlob, vaultKey, safeMimeType);
    return blob;
  };

  const triggerBrowserDownload = (url: string) => {
    const a = document.createElement('a');
    a.href = url;
    const safeTitle = record.title.replace(/[^\w\-. ]+/g, '_').slice(0, 120) || 'record';
    const safeExt = (record.file_extension || 'pdf').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || 'pdf';
    a.download = `${safeTitle}.${safeExt}`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  const handleAction = async (mode: 'view' | 'download') => {
    if (busy) return;
    setBusy(mode);
    setErrorMsg('');
    try {
      const decrypted = await fetchDecryptedBlob();
      const canInlinePreview = decrypted.type === 'application/pdf';
      const url = URL.createObjectURL(decrypted);

      if (mode === 'view' && canInlinePreview) {
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        setPreviewUrl(url);
      } else {
        triggerBrowserDownload(url);
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (err: any) {
      console.error('Record access error:', err);
      setErrorMsg(err?.message || 'Unable to open this record.');
    } finally {
      setBusy(null);
    }
  };

  const dateStr = new Date(record.created_at).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });

  const badgeStyle = CATEGORY_STYLE[record.category] || 'bg-emerald-50 text-emerald-800 border-emerald-200';

  return (
    <>
      <div className="glass-btn p-4 rounded-2xl flex flex-col gap-2.5 group">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3.5 min-w-0">
            <div className="w-11 h-11 shrink-0 bg-gradient-to-br from-emerald-100 via-green-50 to-lime-50 rounded-xl flex items-center justify-center text-emerald-800 border border-emerald-200/80 shadow-sm group-hover:from-emerald-600 group-hover:to-emerald-500 group-hover:text-white transition-all duration-200">
              <CategoryIcon category={record.category} />
            </div>
            <div className="min-w-0">
              <h5 className="font-bold text-sm text-[#05281c] truncate leading-snug">{record.title}</h5>
              <div className="flex flex-wrap items-center gap-1.5 mt-1">
                <span className={`text-[9px] uppercase tracking-wider font-bold px-2 py-0.5 rounded-full border ${badgeStyle}`}>
                  {record.category}
                </span>
                <span className="text-[10px] text-[#3e6353] font-mono">{dateStr}</span>
                {record.is_encrypted ? (
                  <span
                    title="End-to-end encrypted with AES-256-GCM"
                    className="inline-flex items-center gap-1 text-[9px] font-bold uppercase tracking-wider text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded-full"
                  >
                    <svg className="w-2.5 h-2.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.4} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
                    </svg>
                    E2EE
                  </span>
                ) : (
                  <span
                    title="Stored unencrypted (legacy or transit demo)"
                    className="text-[9px] font-bold uppercase tracking-wider text-amber-700 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded-full"
                  >
                    Standard
                  </span>
                )}
                {record.storage_provider === 'SUPABASE' && (
                  <span className="text-[9px] font-bold uppercase tracking-wider text-lime-800 bg-lime-50 border border-lime-200 px-1.5 py-0.5 rounded-full">
                    Transit
                  </span>
                )}
              </div>
            </div>
          </div>

          {canDownload && (
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                onClick={() => handleAction('view')}
                disabled={busy !== null}
                title="Preview decrypted record"
                aria-label={`Preview ${record.title}`}
                className="w-9 h-9 rounded-xl flex items-center justify-center text-emerald-700 hover:text-white hover:bg-emerald-600 bg-emerald-50/90 border border-emerald-200 transition cursor-pointer disabled:opacity-50"
              >
                {busy === 'view' ? (
                  <div className="w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin" />
                ) : (
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.036 12.322a1.012 1.012 0 010-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178z" />
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                  </svg>
                )}
              </button>
              <button
                onClick={() => handleAction('download')}
                disabled={busy !== null}
                title="Download decrypted PDF"
                aria-label={`Download ${record.title}`}
                className="w-9 h-9 rounded-xl flex items-center justify-center text-emerald-700 hover:text-white hover:bg-emerald-600 bg-emerald-50/90 border border-emerald-200 transition cursor-pointer disabled:opacity-50"
              >
                {busy === 'download' ? (
                  <div className="w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin" />
                ) : (
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
                  </svg>
                )}
              </button>
              {onDelete && (
                <button
                  onClick={() => onDelete(record)}
                  disabled={busy !== null}
                  title="Remove record"
                  aria-label={`Delete ${record.title}`}
                  className="w-9 h-9 rounded-xl flex items-center justify-center text-rose-600 hover:text-white hover:bg-rose-600 bg-rose-50/90 border border-rose-200 transition cursor-pointer disabled:opacity-50"
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                  </svg>
                </button>
              )}
            </div>
          )}
        </div>

        {errorMsg && (
          <div className="text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2 flex items-center justify-between gap-2">
            <span>{errorMsg}</span>
            <button onClick={() => setErrorMsg('')} className="text-rose-500 hover:text-rose-800 font-bold cursor-pointer">
              ×
            </button>
          </div>
        )}
      </div>

      {/* Decrypted PDF Preview Modal */}
      {previewUrl && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Preview ${record.title}`}
          className="fixed inset-0 z-50 bg-emerald-950/38 backdrop-blur-md flex items-center justify-center p-3 sm:p-5 animate-enter"
        >
          <div className="glass-card-static w-full max-w-5xl h-[88vh] rounded-[2rem] flex flex-col overflow-hidden border-emerald-200 shadow-2xl">
            <div className="flex items-center justify-between px-5 sm:px-6 py-4 bg-white/90 border-b border-emerald-100 gap-4">
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-700 flex items-center justify-center shrink-0">
                  <CategoryIcon category={record.category} />
                </div>
                <div className="min-w-0">
                  <h4 className="font-serif font-bold text-lg text-[#05281c] truncate leading-tight">
                    {record.title}
                  </h4>
                  <p className="text-[10px] font-bold uppercase tracking-widest text-emerald-700">
                    {record.is_encrypted ? 'Decrypted in browser memory (AES-256-GCM)' : 'Standard PDF Preview'}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  onClick={() => triggerBrowserDownload(previewUrl)}
                  className="hidden sm:inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl btn-gradient text-[10px] font-bold uppercase tracking-wider cursor-pointer"
                >
                  Download
                </button>
                <a
                  href={previewUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-3.5 py-2 rounded-xl bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-emerald-800 text-[10px] font-bold uppercase tracking-wider transition"
                >
                  Open Tab
                </a>
                <button
                  onClick={() => {
                    URL.revokeObjectURL(previewUrl);
                    setPreviewUrl(null);
                  }}
                  className="w-9 h-9 rounded-xl bg-white hover:bg-rose-50 border border-emerald-200 text-[#2e5947] hover:text-rose-700 font-bold transition cursor-pointer"
                  aria-label="Close preview"
                >
                  ✕
                </button>
              </div>
            </div>
            <iframe
              src={previewUrl}
              title={record.title}
              className="w-full flex-1 bg-white"
            />
          </div>
        </div>
      )}
    </>
  );
};

export default RecordCard;

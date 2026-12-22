import React, { useState, useRef, useEffect, useMemo } from 'react';
import jsQR from 'jsqr';
import {
  UserProfile,
  PatientSummary,
  MedicalRecord,
  ResolvedSessionResult,
  RECORD_CATEGORIES,
  RecordCategory,
} from '../types';
import { supabase } from '../services/supabase';
import { convertToPdf, SUPPORTED_UPLOAD_ACCEPT } from '../services/pdfUtils';
import { encryptFileForVault, isValidVaultKey } from '../services/cryptoService';
import RecordCard from './RecordCard';

const HospitalDashboard: React.FC<{ user: UserProfile }> = ({ user }) => {
  const [scanning, setScanning] = useState(false);
  const [patient, setPatient] = useState<PatientSummary | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  // Decryption key lives strictly in React RAM — cleared immediately when the session ends.
  const [sessionVaultKey, setSessionVaultKey] = useState<string | null>(null);
  const [manualKeyInput, setManualKeyInput] = useState('');
  const [showKeyEntry, setShowKeyEntry] = useState(false);

  const [records, setRecords] = useState<MedicalRecord[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<'ALL' | RecordCategory>('ALL');

  const [manualCode, setManualCode] = useState('');
  const [loading, setLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadStatus, setUploadStatus] = useState('');
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [uploadCategory, setUploadCategory] = useState<RecordCategory>('Clinical Note');
  const [isDragging, setIsDragging] = useState(false);
  const [sessionTime, setSessionTime] = useState(0);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanActiveRef = useRef(false);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const notify = (type: 'ok' | 'err', text: string) => {
    setFeedback({ type, text });
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = setTimeout(() => setFeedback(null), 5000);
  };

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!patient) return;
    setSessionTime(0);
    const interval = setInterval(() => setSessionTime((prev) => prev + 1), 1000);
    return () => clearInterval(interval);
  }, [patient]);

  const stopCamera = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  };

  const playScanSound = () => {
    try {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(760, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(520, ctx.currentTime + 0.09);
      gain.gain.setValueAtTime(0.08, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.005, ctx.currentTime + 0.1);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.1);
      setTimeout(() => ctx.close().catch(() => {}), 150);
    } catch {
      // Ignore audio failures on restricted devices
    }
  };

  useEffect(() => {
    let animationFrame = 0;
    let cancelled = false;
    scanActiveRef.current = scanning;

    const tick = () => {
      if (cancelled || !scanActiveRef.current) return;
      const video = videoRef.current;
      const canvas = canvasRef.current;
      if (video && canvas && video.readyState === video.HAVE_ENOUGH_DATA) {
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (ctx) {
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const code = jsQR(imageData.data, imageData.width, imageData.height);
          if (code?.data) {
            try {
              const parsed = JSON.parse(code.data);
              if (typeof parsed.t === 'string' && parsed.t.length >= 10) {
                scanActiveRef.current = false;
                if (navigator.vibrate) navigator.vibrate(150);
                playScanSound();
                const keyFromQr = typeof parsed.k === 'string' && isValidVaultKey(parsed.k) ? parsed.k : null;
                resolvePatient(parsed.t, keyFromQr);
                return;
              }
            } catch {
              // Ignore non-QuRe QR frames
            }
          }
        }
      }
      animationFrame = requestAnimationFrame(tick);
    };

    if (scanning) {
      navigator.mediaDevices
        .getUserMedia({ video: { facingMode: 'environment' } })
        .then((stream) => {
          // Guard against closing scanner before getUserMedia resolves (prevents leaked camera indicator)
          if (cancelled || !scanActiveRef.current) {
            stream.getTracks().forEach((t) => t.stop());
            return;
          }
          streamRef.current = stream;
          if (videoRef.current) {
            videoRef.current.srcObject = stream;
            videoRef.current.setAttribute('playsinline', 'true');
            videoRef.current.play().catch((e) => console.error('Video play error:', e));
            animationFrame = requestAnimationFrame(tick);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setScanning(false);
            notify('err', 'Camera access denied. Use the one-time pairing code instead.');
          }
        });
    } else {
      stopCamera();
    }

    return () => {
      cancelled = true;
      scanActiveRef.current = false;
      cancelAnimationFrame(animationFrame);
      stopCamera();
    };
  }, [scanning]);

  const resolvePatient = async (rawToken: string, vaultKeyFromQr: string | null) => {
    setScanning(false);
    stopCamera();
    setLoading(true);
    setFeedback(null);

    try {
      const { data, error: rpcError } = await supabase.rpc('resolve_patient_qr', {
        p_token: rawToken,
      });

      if (rpcError || !data) {
        throw new Error(rpcError?.message || 'Pairing code invalid or expired.');
      }

      const resolved = data as ResolvedSessionResult;
      const { data: recs, error: recsError } = await supabase.rpc('fetch_hospital_view_reports', {
        p_patient_id: resolved.patient.id,
      });
      if (recsError) throw recsError;

      setPatient(resolved.patient);
      setSessionId(resolved.session_id);
      setSessionVaultKey(vaultKeyFromQr);
      setRecords((recs as MedicalRecord[]) || []);
      setManualCode('');
      notify(
        'ok',
        vaultKeyFromQr
          ? 'Encrypted session established with patient decryption key in RAM.'
          : 'Session established. Enter the patient key manually to decrypt E2EE Drive records.'
      );
    } catch (err: any) {
      console.error('Handshake error:', err);
      notify('err', err?.message || 'Handshake failed. Ask the patient to refresh their QR key.');
    } finally {
      setLoading(false);
    }
  };

  const handleEndSession = async () => {
    const activeId = sessionId;
    setPatient(null);
    setSessionId(null);
    setSessionVaultKey(null);
    setManualKeyInput('');
    setShowKeyEntry(false);
    setRecords([]);
    setPendingFile(null);
    setManualCode('');
    if (activeId) {
      await supabase.rpc('revoke_clinical_session', { p_session_id: activeId });
    }
    notify('ok', 'Session ended and decryption key cleared from memory.');
  };

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (manualCode.trim()) resolvePatient(manualCode.trim(), null);
  };

  const applyManualKey = () => {
    if (!isValidVaultKey(manualKeyInput)) {
      notify('err', 'Invalid 256-bit QuRe Vault Key.');
      return;
    }
    setSessionVaultKey(manualKeyInput.trim());
    setManualKeyInput('');
    setShowKeyEntry(false);
    notify('ok', 'Patient decryption key loaded into session memory.');
  };

  const handleUpload = async () => {
    if (!pendingFile || !patient) return;
    setUploading(true);
    try {
      setUploadStatus('Converting to standardized PDF...');
      const pdfFile = await convertToPdf(pendingFile);

      let fileToUpload: File = pdfFile;
      let isEncrypted = false;
      if (sessionVaultKey) {
        setUploadStatus('Encrypting with patient key (AES-256-GCM)...');
        fileToUpload = await encryptFileForVault(pdfFile, sessionVaultKey);
        isEncrypted = true;
      }

      const safeFileName = `${patient.id}/${Date.now()}_${fileToUpload.name.replace(/[^\w.\-]/g, '_')}`;
      setUploadStatus('Uploading to encrypted transit vault...');
      const { data, error: uploadError } = await supabase.storage
        .from('hospital_uploads')
        .upload(safeFileName, fileToUpload, {
          contentType: isEncrypted ? 'application/octet-stream' : 'application/pdf',
          upsert: false,
        });
      if (uploadError) throw uploadError;

      setUploadStatus('Registering clinical ledger entry...');
      const { data: record, error: dbError } = await supabase.rpc('create_clinical_report', {
        p_patient_id: patient.id,
        p_title: pendingFile.name.replace(/\.[^/.]+$/, '').trim().slice(0, 200) || 'Clinical Record',
        p_category: uploadCategory,
        p_drive_file_id: data.path,
        p_file_extension: 'pdf',
        p_mime_type: 'application/pdf',
        p_is_encrypted: isEncrypted,
      });
      if (dbError) throw dbError;

      setRecords((prev) => [record as MedicalRecord, ...prev]);
      setCategoryFilter('ALL');
      setSearchQuery('');
      setPendingFile(null);
      notify(
        'ok',
        isEncrypted
          ? 'Encrypted report queued for the patient vault.'
          : 'Report uploaded to patient transit queue.'
      );
    } catch (err: any) {
      console.error('Upload error:', err);
      notify('err', err?.message || 'Upload failed.');
    } finally {
      setUploading(false);
      setUploadStatus('');
    }
  };

  const filteredRecords = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return records.filter((r) => {
      if (categoryFilter !== 'ALL' && r.category !== categoryFilter) return false;
      if (q && !r.title.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [records, searchQuery, categoryFilter]);

  const formatTime = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  };

  if (!user.is_verified) {
    return (
      <div className="max-w-lg mx-auto text-center py-24 animate-enter">
        <div className="glass-panel p-10 rounded-[2rem] border-amber-200">
          <div className="w-16 h-16 bg-amber-50 border border-amber-200 rounded-2xl flex items-center justify-center mx-auto mb-5 text-3xl">
            ⏳
          </div>
          <h1 className="text-3xl font-serif font-bold text-[#062b1f]">Pending Governance Approval</h1>
          <p className="text-[#335c4b] text-sm mt-3 leading-relaxed">
            Your clinical node ({user.full_name}) is registered and awaiting verification by a QuRe administrator.
            Access to patient QR handshakes is blocked at the database level until approved.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-7xl mx-auto animate-enter px-2 sm:px-4 pb-12">
      {feedback && (
        <div
          className={`fixed bottom-6 right-6 z-50 px-5 py-3 rounded-2xl shadow-lg border text-xs font-bold backdrop-blur-md animate-enter ${
            feedback.type === 'ok'
              ? 'bg-emerald-50/95 text-emerald-900 border-emerald-200'
              : 'bg-rose-50/95 text-rose-800 border-rose-200'
          }`}
        >
          {feedback.text}
        </div>
      )}

      <div className="flex flex-col lg:flex-row justify-between items-start lg:items-end mb-8 gap-5">
        <div>
          <h1 className="text-3xl md:text-5xl font-serif font-bold text-gradient tracking-tight">
            Clinical Node
          </h1>
          <p className="text-emerald-800 font-bold uppercase tracking-widest text-xs mt-2 flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-emerald-600" />
            {user.full_name}
          </p>
        </div>

        {!patient && !scanning && (
          <form onSubmit={handleManualSubmit} className="flex gap-2 w-full lg:w-auto">
            <input
              aria-label="Enter one-time pairing code"
              placeholder="Pairing code (XXXX-XXXX-XXXX)"
              value={manualCode}
              onChange={(e) => setManualCode(e.target.value)}
              className="flex-1 lg:w-64 bg-white/90 border border-emerald-200 rounded-xl px-4 py-3 outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100 text-sm font-mono uppercase text-[#062b1f] placeholder-[#7aa08e]"
            />
            <button
              type="submit"
              disabled={!manualCode.trim()}
              className="px-5 py-3 btn-forest rounded-xl text-xs font-bold uppercase tracking-wider disabled:opacity-45 cursor-pointer"
            >
              Pair
            </button>
          </form>
        )}
      </div>

      {loading && (
        <div className="flex flex-col items-center justify-center py-28 space-y-5">
          <div className="w-16 h-16 border-4 border-emerald-200 border-t-emerald-600 rounded-full animate-spin" />
          <p className="text-emerald-800 font-bold uppercase tracking-[0.22em] text-xs">
            Verifying single-use handshake...
          </p>
        </div>
      )}

      {/* Scanner Modal */}
      {scanning && (
        <div className="fixed inset-0 z-50 bg-emerald-950/85 flex flex-col items-center justify-center backdrop-blur-md p-4">
          <div className="relative w-full max-w-4xl h-[70vh] min-h-[380px] bg-black rounded-[2rem] overflow-hidden border-2 border-emerald-300/40 shadow-2xl">
            <video ref={videoRef} className="absolute inset-0 w-full h-full object-cover" playsInline muted autoPlay />
            <canvas ref={canvasRef} className="hidden" />

            <div className="absolute inset-0 flex items-center justify-center pointer-events-none z-10">
              <div className="w-64 h-64 md:w-80 md:h-80 rounded-3xl relative overflow-hidden scanner-frame">
                <div className="scanner-line absolute top-0 w-full" />
              </div>
            </div>

            <div className="absolute bottom-6 inset-x-0 flex justify-center z-20">
              <button
                onClick={() => setScanning(false)}
                className="px-8 py-3 rounded-full bg-white/90 hover:bg-white text-emerald-950 font-bold uppercase tracking-widest text-xs shadow-lg cursor-pointer"
              >
                Close Scanner
              </button>
            </div>
          </div>
          <p className="text-emerald-100 mt-5 font-bold uppercase tracking-widest text-xs">
            Align the patient&apos;s 60-second QR key inside the frame
          </p>
        </div>
      )}

      {!scanning && !patient && !loading && (
        <div className="grid place-items-center py-10 md:py-16">
          <button
            id="btn-scan-qr"
            onClick={() => setScanning(true)}
            className="glass-panel w-72 h-72 md:w-80 md:h-80 rounded-[2.5rem] flex flex-col items-center justify-center hover:scale-[1.03] transition-all duration-300 cursor-pointer group"
          >
            <div className="w-20 h-20 rounded-3xl bg-gradient-to-br from-emerald-100 to-green-50 border border-emerald-200 flex items-center justify-center mb-5 group-hover:from-emerald-600 group-hover:to-emerald-500 group-hover:text-white text-emerald-800 transition-all shadow-sm">
              <svg className="w-10 h-10" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.6} d="M3 7V5a2 2 0 012-2h2m10 0h2a2 2 0 012 2v2m0 10v2a2 2 0 01-2 2h-2M7 21H5a2 2 0 01-2-2v-2M7 7h3v3H7V7zm7 0h3v3h-3V7zM7 14h3v3H7v-3zm7 3h3m-3-3h3" />
              </svg>
            </div>
            <span className="font-serif text-xl font-bold text-[#062b1f]">Scan Patient Key</span>
            <span className="text-[11px] font-bold uppercase tracking-widest text-emerald-700 mt-1">
              Transfers E2EE key in RAM
            </span>
          </button>
        </div>
      )}

      {patient && (
        <div className="animate-enter space-y-6">
          <div className="glass-panel p-6 rounded-[2rem] flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
            <div className="flex items-center gap-4 min-w-0">
              <div className="w-14 h-14 bg-gradient-to-br from-emerald-700 to-emerald-500 text-white rounded-2xl flex items-center justify-center text-2xl font-serif font-bold shrink-0 shadow-sm">
                {patient.full_name.charAt(0)}
              </div>
              <div className="min-w-0">
                <h2 className="text-2xl md:text-3xl font-serif font-bold text-[#062b1f] truncate">
                  {patient.full_name}
                </h2>
                <div className="flex flex-wrap items-center gap-2 mt-1">
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-[10px] font-bold uppercase tracking-wider text-emerald-800">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                    Active • {formatTime(sessionTime)}
                  </span>
                  {sessionVaultKey ? (
                    <span className="px-2.5 py-0.5 rounded-full bg-green-100 border border-green-300 text-[10px] font-bold uppercase tracking-wider text-green-900">
                      🔒 E2EE Key Loaded
                    </span>
                  ) : (
                    <button
                      onClick={() => setShowKeyEntry((v) => !v)}
                      className="px-2.5 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-[10px] font-bold uppercase tracking-wider text-amber-800 hover:bg-amber-100 cursor-pointer"
                    >
                      🔑 Add Decryption Key
                    </button>
                  )}
                </div>
              </div>
            </div>

            <button
              id="btn-end-session"
              onClick={handleEndSession}
              className="w-full md:w-auto px-5 py-2.5 rounded-xl bg-rose-50 hover:bg-rose-600 text-rose-700 hover:text-white border border-rose-200 transition text-xs font-bold uppercase tracking-wider cursor-pointer"
            >
              End &amp; Revoke Session
            </button>
          </div>

          {showKeyEntry && !sessionVaultKey && (
            <div className="glass-panel p-4 rounded-2xl flex flex-col sm:flex-row gap-3 items-center border-amber-200">
              <input
                value={manualKeyInput}
                onChange={(e) => setManualKeyInput(e.target.value)}
                placeholder="Paste patient 256-bit Vault Key (held in RAM only)..."
                className="flex-1 w-full bg-white border border-emerald-200 rounded-xl px-4 py-2.5 text-xs font-mono text-[#062b1f] outline-none focus:border-emerald-600"
              />
              <button
                onClick={applyManualKey}
                className="px-5 py-2.5 btn-forest rounded-xl text-xs font-bold uppercase tracking-wider shrink-0 cursor-pointer"
              >
                Load Key
              </button>
            </div>
          )}

          <div className="grid lg:grid-cols-3 gap-7">
            <div className="lg:col-span-2 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-1">
                <h3 className="text-[#335c4b] text-xs font-bold uppercase tracking-widest flex items-center gap-2">
                  Patient Records
                  <span className="bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded-full text-[10px]">
                    {filteredRecords.length}
                  </span>
                </h3>
                <input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Filter records..."
                  className="sm:w-52 bg-white/85 border border-emerald-200 rounded-xl px-3.5 py-1.5 text-xs text-[#062b1f] outline-none focus:border-emerald-600"
                />
              </div>

              <div className="flex flex-wrap gap-2">
                <button
                  onClick={() => setCategoryFilter('ALL')}
                  className={`px-3 py-1 rounded-full text-[10px] font-bold uppercase tracking-wider border cursor-pointer ${
                    categoryFilter === 'ALL'
                      ? 'bg-emerald-700 text-white border-emerald-700'
                      : 'bg-white/75 text-[#335c4b] border-emerald-200'
                  }`}
                >
                  All
                </button>
                {RECORD_CATEGORIES.map((c) => (
                  <button
                    key={c}
                    onClick={() => setCategoryFilter(c)}
                    className={`px-3 py-1 rounded-full text-[10px] font-bold uppercase tracking-wider border cursor-pointer ${
                      categoryFilter === c
                        ? 'bg-emerald-700 text-white border-emerald-700'
                        : 'bg-white/75 text-[#335c4b] border-emerald-200'
                    }`}
                  >
                    {c}
                  </button>
                ))}
              </div>

              <div className="grid md:grid-cols-2 gap-3.5">
                {filteredRecords.map((r) => (
                  <RecordCard key={r.id} record={r} vaultKey={sessionVaultKey} canDownload={true} />
                ))}
                {filteredRecords.length === 0 && (
                  <div className="col-span-full text-center py-20 glass-panel rounded-[2rem] text-[#5d8272] uppercase tracking-widest text-xs">
                    No records found
                  </div>
                )}
              </div>
            </div>

            <div className="lg:col-span-1">
              <div className="glass-panel p-6 rounded-[2rem] sticky top-24 space-y-5">
                <h3 className="text-emerald-800 text-xs font-bold uppercase tracking-widest">
                  Upload Clinical Record
                </h3>

                <div>
                  <label className="text-[10px] uppercase font-bold text-[#5d8272] pl-1">Category</label>
                  <select
                    aria-label="Select record category"
                    value={uploadCategory}
                    onChange={(e) => setUploadCategory(e.target.value as RecordCategory)}
                    className="w-full mt-1 bg-white border border-emerald-200 rounded-xl px-4 py-3 outline-none focus:border-emerald-600 text-sm text-[#062b1f] cursor-pointer"
                  >
                    {RECORD_CATEGORIES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>

                <label
                  onDragOver={(e) => {
                    e.preventDefault();
                    setIsDragging(true);
                  }}
                  onDragLeave={(e) => {
                    e.preventDefault();
                    setIsDragging(false);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    setIsDragging(false);
                    if (e.dataTransfer.files?.[0]) setPendingFile(e.dataTransfer.files[0]);
                  }}
                  className={`block w-full text-center py-9 px-4 rounded-2xl border-2 border-dashed transition cursor-pointer ${
                    isDragging
                      ? 'border-emerald-600 bg-emerald-100/70'
                      : 'border-emerald-300/80 bg-white/50 hover:bg-emerald-50/70'
                  }`}
                >
                  <input
                    type="file"
                    accept={SUPPORTED_UPLOAD_ACCEPT}
                    className="hidden"
                    onChange={(e) => setPendingFile(e.target.files?.[0] || null)}
                    disabled={uploading}
                  />
                  {pendingFile ? (
                    <div>
                      <p className="text-emerald-800 font-bold text-sm">Ready to Upload</p>
                      <p className="text-[11px] text-[#5d8272] truncate mt-1">{pendingFile.name}</p>
                    </div>
                  ) : (
                    <div>
                      <p className="text-2xl mb-2">📄</p>
                      <span className="text-[11px] font-bold uppercase tracking-wider text-emerald-800">
                        Drop PDF, Image, or TXT
                      </span>
                    </div>
                  )}
                </label>

                {uploadStatus && (
                  <p className="text-xs font-semibold text-emerald-800 text-center">{uploadStatus}</p>
                )}

                {pendingFile && (
                  <button
                    id="btn-add-ledger"
                    onClick={handleUpload}
                    disabled={uploading}
                    className="w-full py-3.5 btn-gradient rounded-xl font-bold uppercase tracking-widest text-xs cursor-pointer disabled:opacity-50"
                  >
                    {uploading ? 'Processing...' : sessionVaultKey ? 'Encrypt & Add to Ledger' : 'Add to Transit Ledger'}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default HospitalDashboard;

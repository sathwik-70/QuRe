import React, { useState, useRef, useEffect, useMemo } from 'react';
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
    if (!scanning) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setScanning(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [scanning]);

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
    if (videoRef.current) videoRef.current.srcObject = null;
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

    const startScanner = async () => {
      // Load jsQR only when the camera scanner is opened so Manual Pairing stays lightweight.
      const { default: jsQR } = await import('jsqr');
      if (cancelled || !scanActiveRef.current) return;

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

      try {
        const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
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
      } catch {
        if (!cancelled) {
          setScanning(false);
          notify('err', 'Camera access denied. Use the one-time pairing code instead.');
        }
      }
    };

    if (scanning) {
      startScanner().catch(() => {
        if (!cancelled) {
          setScanning(false);
          notify('err', 'Could not initialize QR scanner module. Use the pairing code instead.');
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
      if (rpcError || !data) throw new Error(rpcError?.message || 'Pairing code invalid or expired.');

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
    if (activeId) await supabase.rpc('revoke_clinical_session', { p_session_id: activeId });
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
      <div className="max-w-xl mx-auto py-16 md:py-24 animate-enter">
        <div className="glass-panel rounded-[2rem] border-amber-200 overflow-hidden">
          <div className="h-1.5 w-full bg-gradient-to-r from-amber-400 via-amber-300 to-lime-300" />
          <div className="p-8 sm:p-10 text-center">
            <div className="w-16 h-16 bg-amber-50 border border-amber-200 rounded-2xl flex items-center justify-center mx-auto mb-5 text-amber-700">
              <svg className="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
            </div>
            <h1 className="text-3xl font-serif font-bold text-[#05281c]">Pending Governance Approval</h1>
            <p className="text-[#2e5947] text-sm mt-3 leading-relaxed">
              <strong>{user.full_name}</strong> is registered and awaiting verification by a QuRe administrator.
              Patient QR handshakes stay blocked at the database level until approved.
            </p>

            <div className="grid grid-cols-3 gap-2 mt-8 text-[10px] font-bold uppercase tracking-wider">
              <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800">
                1. Registered
              </div>
              <div className="p-3 rounded-xl bg-amber-50 border border-amber-300 text-amber-900">
                2. In Review
              </div>
              <div className="p-3 rounded-xl bg-white/70 border border-emerald-100 text-[#567a69]">
                3. Activated
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-7xl mx-auto animate-enter px-1 sm:px-3 pb-12">
      {feedback && (
        <div
          role="status"
          className={`fixed bottom-5 right-5 z-50 px-4 py-3 rounded-2xl shadow-xl border text-xs font-bold backdrop-blur-lg animate-enter flex items-center gap-2 max-w-sm ${
            feedback.type === 'ok'
              ? 'bg-emerald-50/95 text-emerald-900 border-emerald-200'
              : 'bg-rose-50/95 text-rose-800 border-rose-200'
          }`}
        >
          <span className={`w-2 h-2 rounded-full shrink-0 ${feedback.type === 'ok' ? 'bg-emerald-500' : 'bg-rose-500'}`} />
          <span>{feedback.text}</span>
        </div>
      )}

      <div className="flex flex-col lg:flex-row justify-between items-start lg:items-end mb-8 gap-4">
        <div>
          <p className="text-[10px] font-bold uppercase tracking-[0.24em] text-emerald-700 mb-1">
            Verified Clinical Workstation
          </p>
          <h1 className="text-3xl md:text-4xl font-serif font-bold text-gradient tracking-tight">
            {user.full_name}
          </h1>
        </div>
        <span className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-white/80 border border-emerald-200 text-[10px] font-bold uppercase tracking-wider text-emerald-800 shadow-sm">
          <span className="w-2 h-2 rounded-full bg-emerald-500" />
          Node Authorized
        </span>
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
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Scan patient QR key"
          className="fixed inset-0 z-50 bg-emerald-950/90 flex flex-col items-center justify-center backdrop-blur-md p-4"
        >
          <div className="relative w-full max-w-4xl h-[70vh] min-h-[380px] bg-black rounded-[2rem] overflow-hidden border border-emerald-300/40 shadow-2xl">
            <video ref={videoRef} className="absolute inset-0 w-full h-full object-cover" playsInline muted autoPlay />
            <canvas ref={canvasRef} className="hidden" />

            <div className="absolute inset-0 flex items-center justify-center pointer-events-none z-10">
              <div className="w-64 h-64 md:w-72 md:h-72 rounded-3xl relative overflow-hidden scanner-frame">
                <div className="absolute top-0 left-0 w-8 h-8 border-t-4 border-l-4 border-emerald-300 rounded-tl-2xl" />
                <div className="absolute top-0 right-0 w-8 h-8 border-t-4 border-r-4 border-emerald-300 rounded-tr-2xl" />
                <div className="absolute bottom-0 left-0 w-8 h-8 border-b-4 border-l-4 border-emerald-300 rounded-bl-2xl" />
                <div className="absolute bottom-0 right-0 w-8 h-8 border-b-4 border-r-4 border-emerald-300 rounded-br-2xl" />
                <div className="scanner-line absolute top-0 w-full" />
              </div>
            </div>

            <div className="absolute bottom-6 inset-x-0 flex justify-center z-20">
              <button
                onClick={() => setScanning(false)}
                className="px-8 py-3 rounded-full bg-white/95 hover:bg-white text-emerald-950 font-bold uppercase tracking-widest text-xs shadow-lg cursor-pointer"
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

      {/* Pre-Scan Pairing Workstation */}
      {!scanning && !patient && !loading && (
        <div className="grid md:grid-cols-2 gap-6 max-w-4xl mx-auto py-4 md:py-10">
          <button
            id="btn-scan-qr"
            onClick={() => setScanning(true)}
            className="glass-panel rounded-[2rem] text-left cursor-pointer group overflow-hidden"
          >
            <div className="h-1.5 w-full bg-gradient-to-r from-emerald-500 via-green-400 to-lime-300" />
            <div className="p-8 md:p-10 flex flex-col items-center text-center">
              <div className="w-20 h-20 rounded-3xl bg-gradient-to-br from-emerald-100 to-green-50 border border-emerald-200 flex items-center justify-center mb-6 group-hover:from-emerald-600 group-hover:to-emerald-500 group-hover:text-white text-emerald-800 transition-all shadow-sm">
                <svg className="w-10 h-10" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.6} d="M3 7V5a2 2 0 012-2h2m10 0h2a2 2 0 012 2v2m0 10v2a2 2 0 01-2 2h-2M7 21H5a2 2 0 01-2-2v-2M7 7h3v3H7V7zm7 0h3v3h-3V7zM7 14h3v3H7v-3zm7 3h3m-3-3h3" />
                </svg>
              </div>
              <h2 className="font-serif text-2xl font-bold text-[#05281c]">Scan Patient QR Key</h2>
              <p className="text-xs text-[#2e5947] mt-2 max-w-xs leading-relaxed">
                Uses your device camera to verify the 60s token and load the patient&apos;s E2EE decryption key directly into RAM.
              </p>
              <span className="mt-6 px-5 py-2.5 btn-gradient rounded-xl text-[11px] font-bold uppercase tracking-widest">
                Launch Scanner
              </span>
            </div>
          </button>

          <div className="glass-panel rounded-[2rem] overflow-hidden flex flex-col justify-between">
            <div className="h-1.5 w-full bg-gradient-to-r from-emerald-900 via-emerald-700 to-emerald-500" />
            <div className="p-8 md:p-10 flex flex-col flex-1 justify-between">
              <div>
                <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-emerald-800 to-emerald-600 text-white flex items-center justify-center mb-5 shadow-md">
                  <svg className="w-7 h-7" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.7} d="M15 7a2 2 0 012 2m4 0a6 6 0 01-7.743 5.743L11 17H9v2H7v2H4a1 1 0 01-1-1v-2.586a1 1 0 01.293-.707l5.964-5.964A6 6 0 1121 9z" />
                  </svg>
                </div>
                <h2 className="font-serif text-2xl font-bold text-[#05281c]">Manual Pairing Code</h2>
                <p className="text-xs text-[#2e5947] mt-2 leading-relaxed">
                  No camera? Enter the 12-character one-time code shown beneath the patient&apos;s QR card.
                </p>
              </div>

              <form onSubmit={handleManualSubmit} className="mt-6 space-y-3">
                <input
                  id="hospital-manual-code"
                  name="manualCode"
                  aria-label="Enter one-time pairing code"
                  placeholder="XXXX-XXXX-XXXX"
                  value={manualCode}
                  onChange={(e) => setManualCode(e.target.value)}
                  className="w-full field-input rounded-xl px-4 py-3.5 text-center text-sm font-mono font-bold uppercase tracking-[0.2em]"
                />
                <button
                  type="submit"
                  disabled={!manualCode.trim()}
                  className="w-full py-3.5 btn-forest rounded-xl text-xs font-bold uppercase tracking-widest disabled:opacity-45 cursor-pointer"
                >
                  Establish Session
                </button>
              </form>
            </div>
          </div>
        </div>
      )}

      {/* Active Clinical Session */}
      {patient && (
        <div className="animate-enter space-y-6">
          <div className="glass-panel rounded-[2rem] overflow-hidden">
            <div className="h-1.5 w-full bg-gradient-to-r from-emerald-500 via-green-400 to-lime-300" />
            <div className="p-5 sm:p-6 flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
              <div className="flex items-center gap-4 min-w-0">
                <div className="w-14 h-14 bg-gradient-to-br from-emerald-700 to-emerald-500 text-white rounded-2xl flex items-center justify-center text-2xl font-serif font-bold shrink-0 shadow-md">
                  {patient.full_name.charAt(0)}
                </div>
                <div className="min-w-0">
                  <h2 className="text-2xl md:text-3xl font-serif font-bold text-[#05281c] truncate">
                    {patient.full_name}
                  </h2>
                  <div className="flex flex-wrap items-center gap-2 mt-1.5">
                    <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-[10px] font-bold uppercase tracking-wider text-emerald-800">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                      Active • {formatTime(sessionTime)}
                    </span>
                    {sessionVaultKey ? (
                      <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-green-100 border border-green-300 text-[10px] font-bold uppercase tracking-wider text-green-900">
                        <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
                        </svg>
                        E2EE Key in RAM
                      </span>
                    ) : (
                      <button
                        onClick={() => setShowKeyEntry((v) => !v)}
                        className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-[10px] font-bold uppercase tracking-wider text-amber-800 hover:bg-amber-100 cursor-pointer"
                      >
                        Add Decryption Key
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
          </div>

          {showKeyEntry && !sessionVaultKey && (
            <div className="glass-panel p-4 rounded-2xl flex flex-col sm:flex-row gap-3 items-center border-amber-200">
              <input
                id="hospital-manual-key"
                name="manualVaultKey"
                aria-label="Patient 256-bit Vault Key"
                value={manualKeyInput}
                onChange={(e) => setManualKeyInput(e.target.value)}
                placeholder="Paste patient 256-bit Vault Key (held in RAM only)..."
                className="flex-1 w-full field-input rounded-xl px-4 py-2.5 text-xs font-mono"
              />
              <button
                onClick={applyManualKey}
                className="px-5 py-2.5 btn-forest rounded-xl text-xs font-bold uppercase tracking-wider shrink-0 cursor-pointer"
              >
                Load Key
              </button>
            </div>
          )}

          <div className="grid lg:grid-cols-3 gap-6">
            <div className="lg:col-span-2 glass-panel p-5 sm:p-6 rounded-[2rem] space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <h3 className="font-serif text-xl font-bold text-[#05281c] flex items-center gap-2">
                  Patient Records
                  <span className="font-sans bg-emerald-100 text-emerald-800 px-2.5 py-0.5 rounded-full text-[10px] font-bold">
                    {filteredRecords.length}
                  </span>
                </h3>
                <input
                  id="hospital-search-records"
                  name="searchRecords"
                  aria-label="Filter patient records"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Filter records..."
                  className="sm:w-52 field-input rounded-xl px-3.5 py-1.5 text-xs"
                />
              </div>

              <div className="flex flex-wrap gap-2">
                <button
                  onClick={() => setCategoryFilter('ALL')}
                  className={`px-3 py-1 rounded-full text-[10px] font-bold uppercase tracking-wider border cursor-pointer ${
                    categoryFilter === 'ALL'
                      ? 'btn-forest border-transparent'
                      : 'bg-white/75 text-[#2e5947] border-emerald-200'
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
                        ? 'btn-forest border-transparent'
                        : 'bg-white/75 text-[#2e5947] border-emerald-200'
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
                  <div className="col-span-full text-center py-20 text-[#3e6353] uppercase tracking-widest text-xs font-bold">
                    No records found
                  </div>
                )}
              </div>
            </div>

            <div className="lg:col-span-1">
              <div className="glass-panel p-6 rounded-[2rem] sticky top-24 space-y-5">
                <div>
                  <h3 className="font-serif text-xl font-bold text-[#05281c]">Upload Record</h3>
                  <p className="text-[11px] text-[#3e6353] mt-0.5">
                    {sessionVaultKey
                      ? 'Will encrypt with patient RAM key before upload'
                      : 'Will queue for encryption on patient Drive sync'}
                  </p>
                </div>

                <div>
                  <label htmlFor="hospital-upload-category" className="text-[10px] uppercase font-bold tracking-wider text-[#3e6353] pl-1">
                    Category
                  </label>
                  <select
                    id="hospital-upload-category"
                    name="uploadCategory"
                    aria-label="Select record category"
                    value={uploadCategory}
                    onChange={(e) => setUploadCategory(e.target.value as RecordCategory)}
                    className="w-full mt-1 field-input rounded-xl px-4 py-3 text-sm cursor-pointer"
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
                      : 'border-emerald-300/80 bg-white/55 hover:bg-emerald-50/80'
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
                      <div className="w-10 h-10 rounded-xl bg-emerald-100 text-emerald-700 flex items-center justify-center mx-auto mb-2">
                        <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.4} d="M5 13l4 4L19 7" />
                        </svg>
                      </div>
                      <p className="text-emerald-900 font-bold text-sm">Ready to Upload</p>
                      <p className="text-[11px] text-[#3e6353] truncate mt-1">
                        {pendingFile.name} • {(pendingFile.size / 1024).toFixed(0)} KB
                      </p>
                    </div>
                  ) : (
                    <div>
                      <div className="w-11 h-11 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-700 flex items-center justify-center mx-auto mb-3">
                        <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" />
                        </svg>
                      </div>
                      <span className="text-[11px] font-bold uppercase tracking-wider text-emerald-800">
                        Drop PDF, Image, or TXT
                      </span>
                    </div>
                  )}
                </label>

                {uploadStatus && (
                  <p className="text-xs font-semibold text-emerald-800 text-center flex items-center justify-center gap-2">
                    <span className="w-3.5 h-3.5 border-2 border-emerald-600 border-t-transparent rounded-full animate-spin" />
                    {uploadStatus}
                  </p>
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

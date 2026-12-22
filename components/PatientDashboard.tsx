import React, { useEffect, useState, useRef, useMemo } from 'react';
import { UserProfile, MedicalRecord, AccessLog, RECORD_CATEGORIES, RecordCategory } from '../types';
import { supabase } from '../services/supabase';
import { ensureQuReFolder, uploadFile, deleteDriveFile, clearDriveCache, DriveAuthError } from '../services/driveService';
import { chatWithConcierge, ChatHistoryItem } from '../services/aiService';
import { convertToPdf, SUPPORTED_UPLOAD_ACCEPT } from '../services/pdfUtils';
import {
  getStoredVaultKey,
  getOrCreateVaultKey,
  saveVaultKey,
  encryptFileForVault,
  isWebCryptoAvailable,
} from '../services/cryptoService';
import RecordCard from './RecordCard';
import QRIdentity from './QRIdentity';

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  model?: string;
  error?: boolean;
}

const STARTER_PROMPTS = [
  'What records are currently in my vault?',
  'What questions should I ask my doctor?',
  'Explain common CBC blood panel markers',
];

const PatientDashboard: React.FC<{ user: UserProfile }> = ({ user }) => {
  const [view, setView] = useState<'VAULT' | 'ACCESS' | 'CONCIERGE'>('VAULT');
  const [records, setRecords] = useState<MedicalRecord[]>([]);
  const [accessLogs, setAccessLogs] = useState<AccessLog[]>([]);
  const [folderId, setFolderId] = useState<string | null>(user.drive_folder_id || null);

  // E2EE Vault Key state
  const [vaultKey, setVaultKey] = useState<string | null>(null);
  const [keyModalOpen, setKeyModalOpen] = useState(false);
  const [importKeyInput, setImportKeyInput] = useState('');
  const [keyNotice, setKeyNotice] = useState('');
  const [keyCopied, setKeyCopied] = useState(false);

  // Search & filter
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<'ALL' | RecordCategory>('ALL');

  // Upload state
  const [uploading, setUploading] = useState(false);
  const [processingStatus, setProcessingStatus] = useState('');
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [selectedCategory, setSelectedCategory] = useState<RecordCategory>(RECORD_CATEGORIES[0]);
  const [isDragging, setIsDragging] = useState(false);
  const [authError, setAuthError] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<MedicalRecord | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [toast, setToast] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Sync & QR rotation refs
  const [syncing, setSyncing] = useState(false);
  const [syncCount, setSyncCount] = useState(0);
  const [qrRefreshSignal, setQrRefreshSignal] = useState(0);
  const syncingIdsRef = useRef<Set<string>>(new Set());
  const folderIdRef = useRef<string | null>(user.drive_folder_id || null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // AI Concierge state
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [noteContext, setNoteContext] = useState('');
  const [showNoteContext, setShowNoteContext] = useState(false);
  const [thinking, setThinking] = useState(false);
  const chatEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    folderIdRef.current = folderId;
  }, [folderId]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!keyModalOpen && !pendingFile && !deleteTarget) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (keyModalOpen) {
        setKeyModalOpen(false);
      } else if (deleteTarget && !deleting) {
        setDeleteTarget(null);
      } else if (pendingFile && !uploading) {
        setPendingFile(null);
        setAuthError(false);
        setProcessingStatus('');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [keyModalOpen, pendingFile, uploading, deleteTarget, deleting]);

  const showToast = (type: 'ok' | 'err', text: string) => {
    setToast({ type, text });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 4500);
  };

  const initializeVaultKey = async (loadedRecords: MedicalRecord[]) => {
    if (!isWebCryptoAvailable()) return;
    const stored = getStoredVaultKey(user.id);
    if (stored) {
      setVaultKey(stored);
      return;
    }
    if (loadedRecords.some((r) => r.is_encrypted)) {
      setVaultKey(null);
      return;
    }
    const fresh = await getOrCreateVaultKey(user.id);
    setVaultKey(fresh);
  };

  const loadAccessLogs = async () => {
    const { data, error } = await supabase
      .from('access_logs')
      .select('*')
      .eq('patient_id', user.id)
      .order('accessed_at', { ascending: false })
      .limit(50);
    if (!error && data) setAccessLogs(data as AccessLog[]);
  };

  const syncClinicalUploads = async (pendingRecords: MedicalRecord[]) => {
    const toSync = pendingRecords.filter((r) => !syncingIdsRef.current.has(r.id));
    if (toSync.length === 0) return;

    const { data: { session } } = await supabase.auth.getSession();
    if (!session?.provider_token) return;

    toSync.forEach((r) => syncingIdsRef.current.add(r.id));
    setSyncing(true);
    setSyncCount(syncingIdsRef.current.size);

    try {
      let targetFolderId = folderIdRef.current;
      if (!targetFolderId) {
        targetFolderId = await ensureQuReFolder(session.provider_token);
        folderIdRef.current = targetFolderId;
        setFolderId(targetFolderId);
        const { error: profErr } = await supabase
          .from('profiles')
          .update({ drive_folder_id: targetFolderId })
          .eq('id', user.id);
        if (profErr) console.warn('Could not persist Drive folder ID:', profErr.message);
      }

      for (const record of toSync) {
        try {
          const { data: blob, error: downloadError } = await supabase.storage
            .from('hospital_uploads')
            .download(record.drive_file_id);
          if (downloadError || !blob) throw downloadError || new Error('Empty transit blob');

          const activeKey = vaultKey || getStoredVaultKey(user.id);
          const alreadyEncrypted = Boolean(record.is_encrypted);
          let fileToUpload = new File(
            [blob],
            `${record.title}.${record.file_extension || 'pdf'}${alreadyEncrypted ? '.enc' : ''}`,
            { type: alreadyEncrypted ? 'application/octet-stream' : record.mime_type || 'application/pdf' }
          );
          let finalEncrypted = alreadyEncrypted;

          if (!alreadyEncrypted && activeKey) {
            fileToUpload = await encryptFileForVault(fileToUpload, activeKey);
            finalEncrypted = true;
          }

          const { fileId: newDriveId, shareEnabled } = await uploadFile(
            session.provider_token,
            targetFolderId,
            fileToUpload,
            { allowEncryptedProxyShare: finalEncrypted }
          );
          if (finalEncrypted && !shareEnabled) {
            console.warn(`Record ${record.id} synced to Drive, but link sharing was blocked by Drive policy.`);
          }

          // Only remove Supabase transit copy AFTER DB update succeeds.
          const { error: updateError } = await supabase
            .from('reports')
            .update({
              drive_file_id: newDriveId,
              storage_provider: 'GOOGLE_DRIVE',
              is_encrypted: finalEncrypted,
            })
            .eq('id', record.id)
            .eq('patient_id', user.id);

          if (updateError) throw new Error(`DB update failed after Drive upload: ${updateError.message}`);

          const { error: removeError } = await supabase.storage
            .from('hospital_uploads')
            .remove([record.drive_file_id]);
          if (removeError) console.warn('Could not remove transit file after sync:', removeError.message);

          setRecords((prev) =>
            prev.map((r) =>
              r.id === record.id
                ? { ...r, storage_provider: 'GOOGLE_DRIVE', drive_file_id: newDriveId, is_encrypted: finalEncrypted }
                : r
            )
          );
        } catch (err) {
          console.error(`Failed to sync record ${record.id}:`, err);
        } finally {
          syncingIdsRef.current.delete(record.id);
          setSyncCount(syncingIdsRef.current.size);
        }
      }
    } catch (err) {
      console.error('Sync process error:', err);
    } finally {
      setSyncing(syncingIdsRef.current.size > 0);
    }
  };

  useEffect(() => {
    let active = true;

    const loadAll = async () => {
      const { data: dbRecs, error } = await supabase
        .from('reports')
        .select('*')
        .eq('patient_id', user.id)
        .order('created_at', { ascending: false });

      if (!active) return;
      if (error) {
        showToast('err', 'Failed to load medical ledger.');
        return;
      }

      const list = (dbRecs as MedicalRecord[]) || [];
      setRecords(list);
      await initializeVaultKey(list);
      await loadAccessLogs();

      const pendingSync = list.filter((r) => r.storage_provider === 'SUPABASE');
      if (pendingSync.length > 0) syncClinicalUploads(pendingSync);
    };

    loadAll();

    const reportChannel = supabase
      .channel(`realtime:reports:${user.id}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'reports', filter: `patient_id=eq.${user.id}` },
        (payload) => {
          if (payload.eventType === 'INSERT') {
            const newRec = payload.new as MedicalRecord;
            setRecords((prev) => (prev.some((r) => r.id === newRec.id) ? prev : [newRec, ...prev]));
            if (newRec.storage_provider === 'SUPABASE') syncClinicalUploads([newRec]);
          } else if (payload.eventType === 'UPDATE') {
            const updated = payload.new as MedicalRecord;
            setRecords((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
          } else if (payload.eventType === 'DELETE') {
            const removedId = (payload.old as { id: string }).id;
            setRecords((prev) => prev.filter((r) => r.id !== removedId));
          }
        }
      )
      .subscribe();

    const logChannel = supabase
      .channel(`realtime:access_logs:${user.id}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'access_logs', filter: `patient_id=eq.${user.id}` },
        (payload) => {
          loadAccessLogs();
          if (payload.eventType === 'INSERT') {
            const newLog = payload.new as AccessLog;
            setQrRefreshSignal((n) => n + 1);
            showToast('ok', `QR key used by ${newLog.hospital_name || 'a clinical node'} — rotated to a new key.`);
          }
        }
      )
      .subscribe();

    return () => {
      active = false;
      supabase.removeChannel(reportChannel);
      supabase.removeChannel(logChannel);
    };
  }, [user.id]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, thinking]);

  const filteredRecords = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return records.filter((r) => {
      if (categoryFilter !== 'ALL' && r.category !== categoryFilter) return false;
      if (q && !r.title.toLowerCase().includes(q) && !r.category.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [records, searchQuery, categoryFilter]);

  const encryptedCount = useMemo(() => records.filter((r) => r.is_encrypted).length, [records]);

  const activeSessionCount = useMemo(() => {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    return accessLogs.filter((l) => !l.revoked_at && new Date(l.accessed_at).getTime() > cutoff).length;
  }, [accessLogs]);

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      setPendingFile(file);
      setAuthError(false);
    }
    e.target.value = '';
  };

  const cancelUpload = () => {
    setPendingFile(null);
    setSelectedCategory(RECORD_CATEGORIES[0]);
    setProcessingStatus('');
    setAuthError(false);
  };

  const refreshSession = async () => {
    const { error } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo: window.location.origin,
        scopes: 'https://www.googleapis.com/auth/drive.file',
      },
    });
    if (error) showToast('err', error.message);
  };

  const confirmUpload = async () => {
    if (!pendingFile) return;
    setUploading(true);
    setAuthError(false);

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.provider_token) {
        setAuthError(true);
        return;
      }

      if (!vaultKey && records.some((r) => r.is_encrypted)) {
        setPendingFile(null);
        setKeyModalOpen(true);
        showToast('err', 'Restore your existing Vault Recovery Key before uploading new encrypted records.');
        return;
      }

      const activeKey = vaultKey || (await getOrCreateVaultKey(user.id));
      if (!vaultKey) setVaultKey(activeKey);

      setProcessingStatus('Converting to standardized PDF...');
      const pdfFile = await convertToPdf(pendingFile);

      setProcessingStatus('Encrypting with AES-256-GCM...');
      const encryptedFile = await encryptFileForVault(pdfFile, activeKey);

      setProcessingStatus('Uploading ciphertext to Google Drive...');
      let activeFolderId = folderIdRef.current || '';
      let uploadRes: { fileId: string; shareEnabled: boolean };
      try {
        uploadRes = await uploadFile(session.provider_token, activeFolderId, encryptedFile, {
          allowEncryptedProxyShare: true,
        });
      } catch (err) {
        if (err instanceof DriveAuthError) {
          setAuthError(true);
          return;
        }
        clearDriveCache();
        setProcessingStatus('Re-linking QuRe Drive folder...');
        activeFolderId = await ensureQuReFolder(session.provider_token);
        folderIdRef.current = activeFolderId;
        setFolderId(activeFolderId);
        await supabase.from('profiles').update({ drive_folder_id: activeFolderId }).eq('id', user.id);
        uploadRes = await uploadFile(session.provider_token, activeFolderId, encryptedFile, {
          allowEncryptedProxyShare: true,
        });
      }

      setProcessingStatus('Recording metadata entry...');
      const { data: inserted, error: insertErr } = await supabase
        .from('reports')
        .insert({
          patient_id: user.id,
          title: pendingFile.name.replace(/\.[^/.]+$/, '').trim().slice(0, 200) || 'Medical Record',
          category: selectedCategory,
          drive_file_id: uploadRes.fileId,
          file_extension: 'pdf',
          mime_type: 'application/pdf',
          storage_provider: 'GOOGLE_DRIVE',
          is_encrypted: true,
          uploaded_by: user.id,
        })
        .select('*')
        .single();

      if (insertErr) {
        await deleteDriveFile(session.provider_token, uploadRes.fileId).catch(() => {});
        throw insertErr;
      }

      if (inserted) {
        const rec = inserted as MedicalRecord;
        setRecords((prev) => (prev.some((r) => r.id === rec.id) ? prev : [rec, ...prev]));
      }
      setPendingFile(null);
      if (!uploadRes.shareEnabled) {
        showToast('err', 'Encrypted file saved in Drive, but clinic proxy sharing was blocked by Drive policy.');
      } else {
        showToast('ok', 'Record encrypted and stored in your Google Drive vault.');
      }
    } catch (err: any) {
      if (err instanceof DriveAuthError) {
        setAuthError(true);
        return;
      }
      console.error('Upload failed:', err);
      showToast('err', err?.message || 'Upload failed.');
    } finally {
      setUploading(false);
      setProcessingStatus('');
    }
  };

  const handleDeleteRecord = (record: MedicalRecord) => {
    setDeleteTarget(record);
  };

  const confirmDeleteRecord = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const { error: dbErr } = await supabase
        .from('reports')
        .delete()
        .eq('id', deleteTarget.id)
        .eq('patient_id', user.id);
      if (dbErr) throw dbErr;

      if (deleteTarget.storage_provider === 'SUPABASE') {
        await supabase.storage.from('hospital_uploads').remove([deleteTarget.drive_file_id]);
      } else {
        const { data: { session } } = await supabase.auth.getSession();
        if (session?.provider_token) {
          await deleteDriveFile(session.provider_token, deleteTarget.drive_file_id).catch(() => {});
        }
      }

      setRecords((prev) => prev.filter((r) => r.id !== deleteTarget.id));
      setDeleteTarget(null);
      showToast('ok', 'Record removed.');
    } catch (err: any) {
      showToast('err', err?.message || 'Could not remove record.');
    } finally {
      setDeleting(false);
    }
  };

  const handleRevokeSession = async (logId: string) => {
    const { error } = await supabase.rpc('revoke_clinical_session', { p_session_id: logId });
    if (error) {
      showToast('err', error.message);
      return;
    }
    setAccessLogs((prev) =>
      prev.map((l) => (l.id === logId ? { ...l, revoked_at: new Date().toISOString() } : l))
    );
    showToast('ok', 'Clinical session revoked immediately.');
  };

  const handleSaveImportedKey = () => {
    setKeyNotice('');
    try {
      saveVaultKey(user.id, importKeyInput);
      setVaultKey(importKeyInput.trim());
      setImportKeyInput('');
      setKeyNotice('Vault recovery key restored.');
    } catch (err: any) {
      setKeyNotice(err?.message || 'Invalid key.');
    }
  };

  const copyVaultKey = async () => {
    if (!vaultKey) return;
    try {
      await navigator.clipboard.writeText(vaultKey);
      setKeyCopied(true);
      setTimeout(() => setKeyCopied(false), 1800);
    } catch {
      setKeyNotice('Copy failed — select and copy the key manually.');
    }
  };

  const downloadVaultKeyFile = () => {
    if (!vaultKey) return;
    const content = `QuRe Sovereign Vault Recovery Key\nAccount: ${user.email}\n\n${vaultKey}\n\nKeep this file offline and private. Anyone with this key can decrypt your QuRe Drive records.`;
    const blob = new Blob([content], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'qure-vault-recovery-key.txt';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const submitPrompt = async (promptText: string) => {
    const msg = promptText.trim();
    if (!msg || thinking) return;
    const history: ChatHistoryItem[] = messages.map((m) => ({ role: m.role, content: m.content }));
    setInput('');
    setThinking(true);
    setMessages((prev) => [...prev, { role: 'user', content: msg }]);

    const res = await chatWithConcierge(msg, history, noteContext || undefined);
    setMessages((prev) => [
      ...prev,
      { role: 'assistant', content: res.text, model: res.model, error: res.error },
    ]);
    setThinking(false);
  };

  const sendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitPrompt(input);
  };

  const tabIndex = view === 'VAULT' ? 0 : view === 'ACCESS' ? 1 : 2;
  const hasEncryptedWithoutKey = !vaultKey && records.some((r) => r.is_encrypted);

  return (
    <div className="max-w-6xl mx-auto animate-enter px-1 sm:px-3 py-4">
      {toast && (
        <div
          role="status"
          className={`fixed bottom-5 right-5 z-50 px-4 py-3 rounded-2xl shadow-xl border text-xs font-bold backdrop-blur-lg animate-enter flex items-center gap-2 max-w-sm ${
            toast.type === 'ok'
              ? 'bg-emerald-50/95 text-emerald-900 border-emerald-200'
              : 'bg-rose-50/95 text-rose-800 border-rose-200'
          }`}
        >
          <span className={`w-2 h-2 rounded-full shrink-0 ${toast.type === 'ok' ? 'bg-emerald-500' : 'bg-rose-500'}`} />
          <span>{toast.text}</span>
        </div>
      )}

      {/* Header & Tabs */}
      <header className="mb-6 flex flex-col md:flex-row justify-between items-start md:items-end gap-5">
        <div>
          <p className="text-[10px] font-bold uppercase tracking-[0.24em] text-emerald-700 mb-1">
            Personal Sovereign Vault
          </p>
          <h1 className="text-3xl md:text-4xl font-serif font-bold text-gradient tracking-tight">
            Welcome back, {user.full_name.split(' ')[0]}
          </h1>
          <div className="flex flex-wrap items-center gap-2 mt-2.5">
            <span className="inline-flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-emerald-800 bg-white/80 border border-emerald-200 px-3 py-1 rounded-full shadow-sm">
              <svg className="w-3 h-3 text-emerald-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
              </svg>
              {vaultKey ? 'AES-256-GCM Active' : 'Key Required'}
            </span>
            <button
              onClick={() => {
                setKeyNotice('');
                setKeyModalOpen(true);
              }}
              className="text-[10px] font-bold uppercase tracking-wider text-emerald-800 hover:text-emerald-950 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 px-3 py-1 rounded-full transition cursor-pointer"
            >
              Manage Key
            </button>
          </div>
        </div>

        <div className="grid grid-cols-3 bg-white/80 p-1 rounded-2xl border border-emerald-200 backdrop-blur-md shadow-sm relative w-full md:w-[390px]">
          <div
            className="absolute top-1 bottom-1 w-[calc((100%-8px)/3)] btn-gradient rounded-xl transition-transform duration-300 ease-out"
            style={{ transform: `translateX(${tabIndex * 100}%)`, left: '4px' }}
          />
          <button
            id="tab-vault"
            onClick={() => setView('VAULT')}
            className={`relative z-10 py-2.5 rounded-xl text-[11px] font-bold uppercase tracking-wider transition cursor-pointer ${
              view === 'VAULT' ? 'text-white' : 'text-[#2e5947] hover:text-[#05281c]'
            }`}
          >
            Vault
          </button>
          <button
            id="tab-access"
            onClick={() => setView('ACCESS')}
            className={`relative z-10 py-2.5 rounded-xl text-[11px] font-bold uppercase tracking-wider transition cursor-pointer flex items-center justify-center gap-1.5 ${
              view === 'ACCESS' ? 'text-white' : 'text-[#2e5947] hover:text-[#05281c]'
            }`}
          >
            Access
            {activeSessionCount > 0 && (
              <span
                className={`text-[9px] px-1.5 py-0.5 rounded-full font-mono ${
                  view === 'ACCESS' ? 'bg-white/25 text-white' : 'bg-emerald-100 text-emerald-800'
                }`}
              >
                {activeSessionCount}
              </span>
            )}
          </button>
          <button
            id="tab-concierge"
            onClick={() => setView('CONCIERGE')}
            className={`relative z-10 py-2.5 rounded-xl text-[11px] font-bold uppercase tracking-wider transition cursor-pointer ${
              view === 'CONCIERGE' ? 'text-white' : 'text-[#2e5947] hover:text-[#05281c]'
            }`}
          >
            Concierge
          </button>
        </div>
      </header>

      {/* Summary KPI Strip */}
      <div className="grid grid-cols-3 gap-3 sm:gap-4 mb-6">
        <div className="glass-panel p-4 sm:p-5 rounded-2xl flex items-center gap-3.5">
          <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-emerald-100 to-green-50 border border-emerald-200 text-emerald-800 hidden sm:flex items-center justify-center shrink-0">
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
            </svg>
          </div>
          <div>
            <p className="text-2xl font-serif font-bold text-[#05281c] leading-none">{records.length}</p>
            <p className="text-[10px] font-bold uppercase tracking-wider text-[#3e6353] mt-1">Records</p>
          </div>
        </div>
        <div className="glass-panel p-4 sm:p-5 rounded-2xl flex items-center gap-3.5">
          <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-green-100 to-lime-50 border border-emerald-200 text-emerald-800 hidden sm:flex items-center justify-center shrink-0">
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
            </svg>
          </div>
          <div>
            <p className="text-2xl font-serif font-bold text-[#05281c] leading-none">{encryptedCount}</p>
            <p className="text-[10px] font-bold uppercase tracking-wider text-[#3e6353] mt-1">E2EE Locked</p>
          </div>
        </div>
        <button
          onClick={() => setView('ACCESS')}
          className="glass-panel p-4 sm:p-5 rounded-2xl flex items-center gap-3.5 text-left cursor-pointer"
        >
          <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-lime-100 to-emerald-50 border border-emerald-200 text-emerald-800 hidden sm:flex items-center justify-center shrink-0">
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z" />
            </svg>
          </div>
          <div>
            <p className="text-2xl font-serif font-bold text-[#05281c] leading-none">{activeSessionCount}</p>
            <p className="text-[10px] font-bold uppercase tracking-wider text-[#3e6353] mt-1">Active Clinics</p>
          </div>
        </button>
      </div>

      {hasEncryptedWithoutKey && (
        <div className="mb-6 p-4 rounded-2xl bg-amber-50/90 border border-amber-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <p className="text-sm font-bold text-amber-900">Vault recovery key not found on this device</p>
            <p className="text-xs text-amber-800/80 mt-0.5">
              Restore your backup key to decrypt existing records or encrypt new uploads with the same key.
            </p>
          </div>
          <button
            onClick={() => setKeyModalOpen(true)}
            className="px-4 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold uppercase tracking-wider shrink-0 cursor-pointer"
          >
            Restore Key
          </button>
        </div>
      )}

      {syncing && (
        <div className="mb-6 p-4 glass-card-static rounded-2xl flex items-center justify-between border-emerald-200">
          <div className="flex items-center gap-3">
            <div className="w-5 h-5 border-2 border-emerald-600 border-t-transparent rounded-full animate-spin" />
            <span className="text-emerald-900 text-xs font-bold uppercase tracking-wide">
              Syncing clinical records to your Google Drive...
            </span>
          </div>
          <span className="text-emerald-800 font-mono text-xs px-3 py-1 bg-emerald-100 rounded-lg border border-emerald-200">
            {syncCount}
          </span>
        </div>
      )}

      {/* VAULT VIEW */}
      {view === 'VAULT' && (
        <div className="grid lg:grid-cols-12 gap-6">
          <div className="lg:col-span-4 space-y-5">
            <QRIdentity
              name={user.full_name}
              vaultKey={vaultKey}
              qrIdentifier={user.qr_identifier}
              refreshSignal={qrRefreshSignal}
            />

            <div className="glass-panel p-5 rounded-[2rem]">
              <h3 className="text-[#3e6353] text-[10px] uppercase font-bold tracking-[0.2em] mb-3 pl-1">
                Encrypt &amp; Upload
              </h3>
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
                  const file = e.dataTransfer.files?.[0];
                  if (file) {
                    setPendingFile(file);
                    setAuthError(false);
                  }
                }}
                className={`block w-full text-center py-7 px-4 rounded-2xl border-2 border-dashed transition cursor-pointer ${
                  isDragging
                    ? 'border-emerald-600 bg-emerald-100/70'
                    : 'border-emerald-300/80 bg-white/55 hover:bg-emerald-50/80 hover:border-emerald-500'
                } ${uploading ? 'opacity-50 pointer-events-none' : ''}`}
              >
                <input
                  id="file-upload"
                  type="file"
                  accept={SUPPORTED_UPLOAD_ACCEPT}
                  className="hidden"
                  onChange={handleFileSelect}
                  disabled={uploading}
                />
                <div className="flex flex-col items-center">
                  <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-emerald-100 to-green-50 border border-emerald-200 flex items-center justify-center mb-3 shadow-sm">
                    <svg className="w-6 h-6 text-emerald-700" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" />
                    </svg>
                  </div>
                  <span className="text-xs font-bold text-emerald-900 uppercase tracking-wider">
                    {uploading ? processingStatus || 'Processing...' : 'Drop or Select Record'}
                  </span>
                  <div className="flex flex-wrap justify-center gap-1.5 mt-2.5">
                    {['PDF', 'PNG/JPG', 'WebP', 'TXT'].map((ext) => (
                      <span
                        key={ext}
                        className="text-[9px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200/70"
                      >
                        {ext}
                      </span>
                    ))}
                  </div>
                </div>
              </label>
            </div>
          </div>

          <div className="lg:col-span-8">
            <div className="glass-panel p-5 sm:p-7 rounded-[2rem] min-h-[540px]">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-5">
                <div>
                  <h3 className="font-serif text-2xl font-bold text-[#05281c]">Medical Ledger</h3>
                  <p className="text-xs text-[#3e6353] mt-0.5">
                    Showing {filteredRecords.length} of {records.length} record{records.length === 1 ? '' : 's'}
                  </p>
                </div>
                <div className="relative sm:w-60">
                  <svg className="w-4 h-4 text-[#3e6353] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-4.35-4.35m0 0A7.5 7.5 0 105.5 5.5a7.5 7.5 0 0011.15 11.15z" />
                  </svg>
                  <input
                    id="patient-search-records"
                    name="searchRecords"
                    aria-label="Search medical records"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search records..."
                    className="w-full field-input rounded-xl pl-10 pr-8 py-2 text-sm"
                  />
                  {searchQuery && (
                    <button
                      onClick={() => setSearchQuery('')}
                      aria-label="Clear search"
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#3e6353] hover:text-[#05281c] cursor-pointer"
                    >
                      ×
                    </button>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap gap-2 mb-5">
                <button
                  onClick={() => setCategoryFilter('ALL')}
                  className={`px-3 py-1.5 rounded-full text-[10px] font-bold uppercase tracking-wider border transition cursor-pointer ${
                    categoryFilter === 'ALL'
                      ? 'btn-forest border-transparent'
                      : 'bg-white/75 text-[#2e5947] border-emerald-200 hover:bg-emerald-50'
                  }`}
                >
                  All
                </button>
                {RECORD_CATEGORIES.map((cat) => (
                  <button
                    key={cat}
                    onClick={() => setCategoryFilter(cat)}
                    className={`px-3 py-1.5 rounded-full text-[10px] font-bold uppercase tracking-wider border transition cursor-pointer ${
                      categoryFilter === cat
                        ? 'btn-forest border-transparent'
                        : 'bg-white/75 text-[#2e5947] border-emerald-200 hover:bg-emerald-50'
                    }`}
                  >
                    {cat}
                  </button>
                ))}
              </div>

              <div className="space-y-3">
                {filteredRecords.length === 0 ? (
                  <div className="text-center py-24 flex flex-col items-center">
                    <div className="w-16 h-16 bg-emerald-50 border border-emerald-100 rounded-2xl flex items-center justify-center mb-4 text-emerald-600">
                      <svg className="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.6} d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z" />
                      </svg>
                    </div>
                    <p className="text-xs uppercase font-bold tracking-widest text-[#3e6353]">
                      {records.length === 0 ? 'Your vault is empty' : 'No matching records'}
                    </p>
                    {(searchQuery || categoryFilter !== 'ALL') && (
                      <button
                        onClick={() => {
                          setSearchQuery('');
                          setCategoryFilter('ALL');
                        }}
                        className="mt-3 px-4 py-1.5 rounded-full bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-[10px] font-bold uppercase tracking-wider text-emerald-800 cursor-pointer"
                      >
                        Reset Filters
                      </button>
                    )}
                  </div>
                ) : (
                  filteredRecords.map((r) => (
                    <RecordCard key={r.id} record={r} vaultKey={vaultKey} onDelete={handleDeleteRecord} />
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ACCESS & AUDIT VIEW */}
      {view === 'ACCESS' && (
        <div className="glass-panel p-5 sm:p-7 rounded-[2rem] animate-enter">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
            <div>
              <h3 className="font-serif text-2xl font-bold text-[#05281c]">Access &amp; Consent Log</h3>
              <p className="text-xs text-[#3e6353] mt-1">
                Every clinical QR handshake is recorded server-side. Revoke any active 24-hour session instantly.
              </p>
            </div>
            <button
              onClick={loadAccessLogs}
              className="px-4 py-2 rounded-xl bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-emerald-800 text-[10px] font-bold uppercase tracking-wider cursor-pointer"
            >
              Refresh Log
            </button>
          </div>

          <div className="space-y-3">
            {accessLogs.length === 0 ? (
              <div className="text-center py-20 flex flex-col items-center">
                <div className="w-14 h-14 bg-emerald-50 border border-emerald-100 rounded-2xl flex items-center justify-center mb-3 text-emerald-600">
                  <svg className="w-7 h-7" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.6} d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z" />
                  </svg>
                </div>
                <p className="text-sm font-semibold text-[#2e5947]">No clinical nodes have accessed your vault yet</p>
                <p className="text-xs text-[#3e6353] mt-1">Only hospitals scanning your 60s QR key can create a session.</p>
              </div>
            ) : (
              accessLogs.map((log) => {
                const isActive =
                  !log.revoked_at && Date.now() - new Date(log.accessed_at).getTime() < 24 * 60 * 60 * 1000;
                return (
                  <div
                    key={log.id}
                    className={`glass-btn p-4 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-l-4 ${
                      isActive ? 'border-l-emerald-500' : log.revoked_at ? 'border-l-rose-300' : 'border-l-slate-300'
                    }`}
                  >
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className={`w-2 h-2 rounded-full ${isActive ? 'bg-emerald-500 animate-pulse' : 'bg-slate-300'}`} />
                        <p className="font-bold text-sm text-[#05281c]">{log.hospital_name}</p>
                        <span
                          className={`text-[9px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full border ${
                            isActive
                              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                              : log.revoked_at
                                ? 'bg-rose-50 text-rose-700 border-rose-200'
                                : 'bg-slate-100 text-slate-600 border-slate-200'
                          }`}
                        >
                          {isActive ? 'Active Session' : log.revoked_at ? 'Revoked' : 'Expired'}
                        </span>
                      </div>
                      <p className="text-[11px] font-mono text-[#3e6353] mt-1">
                        {new Date(log.accessed_at).toLocaleString()}
                        {log.revoked_at ? ` • Revoked ${new Date(log.revoked_at).toLocaleTimeString()}` : ''}
                      </p>
                    </div>
                    {isActive && (
                      <button
                        onClick={() => handleRevokeSession(log.id)}
                        className="px-4 py-2 rounded-xl bg-rose-50 hover:bg-rose-600 text-rose-700 hover:text-white border border-rose-200 text-[10px] font-bold uppercase tracking-wider transition cursor-pointer shrink-0"
                      >
                        Revoke Access
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* AI CONCIERGE VIEW */}
      {view === 'CONCIERGE' && (
        <div className="glass-panel rounded-[2rem] overflow-hidden flex flex-col h-[70vh] max-w-4xl mx-auto">
          <div className="bg-gradient-to-r from-emerald-100/85 via-green-50/75 to-lime-50/75 px-5 sm:px-6 py-4 border-b border-emerald-200/80 flex justify-between items-center gap-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl btn-gradient flex items-center justify-center shadow-sm">
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9.663 17h4.673M12 3v1m6.364 1.636l-.707.707M21 12h-1M4 12H3m3.343-5.657l-.707-.707m2.828 9.9a5 5 0 117.072 0l-.548.547A3.374 3.374 0 0014 18.469V19a2 2 0 11-4 0v-.531c0-.895-.356-1.754-.988-2.386l-.548-.547z" />
                </svg>
              </div>
              <div>
                <h3 className="font-serif text-xl font-bold text-[#05281c] leading-tight">Health Concierge</h3>
                <p className="text-[10px] text-emerald-800 uppercase font-bold tracking-widest">
                  Server-proxied Gemini 3.5 Flash-Lite
                </p>
              </div>
            </div>
            <button
              onClick={() => setShowNoteContext((v) => !v)}
              className="px-3.5 py-1.5 rounded-full bg-white/85 hover:bg-white border border-emerald-200 text-emerald-800 text-[10px] font-bold uppercase tracking-wider cursor-pointer shrink-0"
            >
              {showNoteContext ? 'Hide Excerpt' : '+ Paste Excerpt'}
            </button>
          </div>

          {showNoteContext && (
            <div className="px-5 sm:px-6 py-3 bg-emerald-50/75 border-b border-emerald-200/70">
              <div className="flex justify-between items-center mb-1.5">
                <p className="text-[11px] text-[#2e5947]">
                  Files stay E2EE — paste an excerpt below if you want the AI to explain specific text:
                </p>
                <span className="text-[10px] font-mono text-[#3e6353]">{noteContext.length}/3000</span>
              </div>
              <textarea
                id="patient-concierge-excerpt"
                name="noteContext"
                aria-label="Optional record excerpt for AI explanation"
                value={noteContext}
                onChange={(e) => setNoteContext(e.target.value)}
                rows={3}
                maxLength={3000}
                placeholder="Optional: paste text from a lab report or prescription..."
                className="w-full field-input rounded-xl px-3.5 py-2 text-xs"
              />
            </div>
          )}

          <div className="flex-1 overflow-y-auto p-5 md:p-7 space-y-4 custom-scrollbar">
            {messages.length === 0 && (
              <div className="h-full flex flex-col items-center justify-center text-center py-8">
                <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-emerald-100 to-lime-100 border border-emerald-200 flex items-center justify-center text-emerald-700 mb-4 shadow-sm">
                  <svg className="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.6} d="M8 10h.01M12 10h.01M16 10h.01M9 16H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-5l-5 5v-5z" />
                  </svg>
                </div>
                <p className="font-serif text-xl font-bold text-[#05281c]">Ask about your health records</p>
                <p className="text-xs text-[#3e6353] max-w-sm mt-1">
                  Zero API keys touch your browser. Try a quick prompt below:
                </p>
                <div className="flex flex-wrap justify-center gap-2 mt-5 max-w-lg">
                  {STARTER_PROMPTS.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => submitPrompt(prompt)}
                      className="px-3.5 py-2 rounded-full bg-white/85 hover:bg-emerald-50 border border-emerald-200 text-xs font-semibold text-emerald-900 transition cursor-pointer shadow-sm"
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {messages.map((m, i) => (
              <div key={i} className={`flex items-end gap-2.5 ${m.role === 'user' ? 'justify-end' : 'justify-start'} animate-enter`}>
                {m.role === 'assistant' && (
                  <div className="w-7 h-7 rounded-lg bg-emerald-100 border border-emerald-200 text-emerald-700 flex items-center justify-center shrink-0">
                    <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.2} d="M5 13l4 4L19 7" />
                    </svg>
                  </div>
                )}
                <div
                  className={`max-w-[82%] px-4 py-3 rounded-2xl text-sm leading-relaxed whitespace-pre-wrap shadow-sm ${
                    m.role === 'user'
                      ? 'btn-gradient text-white rounded-br-sm'
                      : m.error
                        ? 'bg-rose-50 text-rose-800 border border-rose-200 rounded-bl-sm'
                        : 'bg-white/95 text-[#05281c] border border-emerald-100 rounded-bl-sm'
                  }`}
                >
                  {m.content}
                  {m.model && !m.error && (
                    <p className="text-[9px] font-mono text-[#3e6353] mt-2 pt-2 border-t border-emerald-100">
                      {m.model}
                    </p>
                  )}
                </div>
              </div>
            ))}

            {thinking && (
              <div className="flex justify-start animate-enter pl-9">
                <div className="bg-white/95 border border-emerald-100 px-5 py-3.5 rounded-2xl rounded-bl-sm flex gap-1.5 items-center shadow-sm">
                  <div className="w-2 h-2 bg-emerald-500 rounded-full animate-bounce" />
                  <div className="w-2 h-2 bg-emerald-500 rounded-full animate-bounce" style={{ animationDelay: '0.12s' }} />
                  <div className="w-2 h-2 bg-emerald-500 rounded-full animate-bounce" style={{ animationDelay: '0.24s' }} />
                </div>
              </div>
            )}
            <div ref={chatEndRef} />
          </div>

          <form onSubmit={sendMessage} className="p-4 bg-white/80 border-t border-emerald-100">
            <div className="relative">
              <input
                id="patient-concierge-input"
                name="conciergeMessage"
                aria-label="Ask a question about your records"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder="Ask a question about your records..."
                className="w-full field-input rounded-full pl-5 pr-14 py-3.5 text-sm"
              />
              <button
                id="btn-send-message"
                type="submit"
                disabled={!input.trim() || thinking}
                aria-label="Send message"
                className="absolute right-2 top-2 bottom-2 w-10 btn-gradient rounded-full flex items-center justify-center disabled:opacity-45 cursor-pointer"
              >
                <svg className="w-4 h-4 transform rotate-90" fill="currentColor" viewBox="0 0 24 24">
                  <path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z" />
                </svg>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Upload Classification Modal */}
      {pendingFile && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Classify record upload"
          className="fixed inset-0 z-50 flex items-center justify-center bg-emerald-950/32 backdrop-blur-md p-4 animate-enter"
        >
          <div className="glass-card-static p-7 rounded-[2rem] max-w-sm w-full">
            <h3 className="font-serif text-2xl font-bold text-[#05281c] mb-1">Classify Record</h3>
            <p className="text-[#3e6353] text-xs mb-5 truncate">
              {pendingFile.name} • {(pendingFile.size / 1024).toFixed(0)} KB
            </p>

            {authError ? (
              <div className="space-y-4">
                <div className="bg-amber-50 p-4 rounded-xl border border-amber-200">
                  <h4 className="font-bold text-amber-900 text-sm">Google Drive Session Expired</h4>
                  <p className="text-xs text-amber-800/80 mt-1 leading-relaxed">
                    Reconnect your Google account to encrypt and upload directly into your Drive vault.
                  </p>
                </div>
                <div className="flex gap-3">
                  <button
                    onClick={cancelUpload}
                    className="flex-1 py-3 rounded-xl bg-white border border-emerald-200 text-[#2e5947] text-xs font-bold uppercase tracking-wider cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={refreshSession}
                    className="flex-[2] py-3 rounded-xl btn-gradient text-xs font-bold uppercase tracking-wider cursor-pointer"
                  >
                    Reconnect Google
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="grid grid-cols-1 gap-2">
                  {RECORD_CATEGORIES.map((cat) => (
                    <button
                      key={cat}
                      onClick={() => setSelectedCategory(cat)}
                      className={`flex items-center justify-between px-4 py-2.5 rounded-xl text-sm font-semibold transition border cursor-pointer ${
                        selectedCategory === cat
                          ? 'bg-emerald-100 border-emerald-500 text-[#05281c]'
                          : 'bg-white/80 border-emerald-100 text-[#2e5947] hover:bg-emerald-50'
                      }`}
                    >
                      <span>{cat}</span>
                      {selectedCategory === cat && (
                        <svg className="w-4 h-4 text-emerald-700" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M5 13l4 4L19 7" />
                        </svg>
                      )}
                    </button>
                  ))}
                </div>
                {processingStatus && (
                  <p className="text-xs font-semibold text-emerald-800 text-center flex items-center justify-center gap-2">
                    <span className="w-3.5 h-3.5 border-2 border-emerald-600 border-t-transparent rounded-full animate-spin" />
                    {processingStatus}
                  </p>
                )}
                <div className="pt-2 flex gap-3">
                  <button
                    onClick={cancelUpload}
                    disabled={uploading}
                    className="flex-1 py-3 rounded-xl bg-white border border-emerald-200 text-[#2e5947] text-xs font-bold uppercase tracking-wider cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={confirmUpload}
                    disabled={uploading}
                    className="flex-1 py-3 rounded-xl btn-gradient text-xs font-bold uppercase tracking-wider flex items-center justify-center gap-2 cursor-pointer"
                  >
                    {uploading ? (
                      <div className="w-4 h-4 border-2 border-white/40 border-t-white rounded-full animate-spin" />
                    ) : (
                      'Encrypt & Save'
                    )}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Vault Recovery Key Modal */}
      {keyModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Vault encryption key"
          className="fixed inset-0 z-50 flex items-center justify-center bg-emerald-950/32 backdrop-blur-md p-4 animate-enter"
        >
          <div className="glass-card-static p-7 rounded-[2rem] max-w-md w-full space-y-5">
            <div className="flex justify-between items-start gap-3">
              <div>
                <h3 className="font-serif text-2xl font-bold text-[#05281c]">Vault Encryption Key</h3>
                <p className="text-xs text-[#3e6353] mt-1">
                  256-bit AES-GCM key kept strictly in this browser and transferred via physical QR scan.
                </p>
              </div>
              <button
                onClick={() => setKeyModalOpen(false)}
                className="w-8 h-8 rounded-lg bg-white border border-emerald-200 text-[#2e5947] hover:bg-rose-50 hover:text-rose-700 cursor-pointer shrink-0"
              >
                ✕
              </button>
            </div>

            {vaultKey && (
              <div className="space-y-2.5">
                <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-xl font-mono text-[11px] text-[#05281c] break-all">
                  {vaultKey}
                </div>
                <div className="flex gap-2">
                  <button
                    onClick={copyVaultKey}
                    className="flex-1 py-2.5 rounded-xl bg-white hover:bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-bold uppercase tracking-wider cursor-pointer"
                  >
                    {keyCopied ? 'Copied!' : 'Copy Key'}
                  </button>
                  <button
                    onClick={downloadVaultKeyFile}
                    className="flex-1 py-2.5 rounded-xl btn-gradient text-xs font-bold uppercase tracking-wider cursor-pointer"
                  >
                    Download Backup
                  </button>
                </div>
              </div>
            )}

            <div className="pt-3 border-t border-emerald-100 space-y-2">
              <label htmlFor="patient-import-vault-key" className="text-[10px] font-bold uppercase tracking-wider text-[#3e6353]">
                Restore Key on a New Device
              </label>
              <input
                id="patient-import-vault-key"
                name="importVaultKey"
                value={importKeyInput}
                onChange={(e) => setImportKeyInput(e.target.value)}
                placeholder="Paste 256-bit recovery key..."
                className="w-full field-input rounded-xl px-3.5 py-2.5 text-xs font-mono"
              />
              <button
                onClick={handleSaveImportedKey}
                disabled={!importKeyInput.trim()}
                className="w-full py-2.5 rounded-xl btn-forest text-xs font-bold uppercase tracking-wider disabled:opacity-40 cursor-pointer"
              >
                Restore Recovery Key
              </button>
              {keyNotice && <p className="text-xs font-semibold text-emerald-800 text-center">{keyNotice}</p>}
            </div>
          </div>
        </div>
      )}
      {/* Delete Record Confirmation Modal */}
      {deleteTarget && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Remove ${deleteTarget.title}`}
          className="fixed inset-0 z-50 flex items-center justify-center bg-emerald-950/36 backdrop-blur-md p-4 animate-enter"
        >
          <div className="glass-card-static w-full max-w-sm p-7 rounded-[2rem] text-center border-rose-200">
            <div className="w-14 h-14 rounded-2xl bg-rose-50 border border-rose-200 text-rose-600 flex items-center justify-center mx-auto mb-4">
              <svg className="w-7 h-7" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
              </svg>
            </div>
            <h3 className="font-serif text-2xl font-bold text-[#05281c] mb-2">Remove Record?</h3>
            <p className="text-[#2e5947] text-sm mb-6">
              Permanently remove <strong>{deleteTarget.title}</strong> from your QuRe ledger?
            </p>
            <div className="flex gap-3">
              <button
                onClick={() => setDeleteTarget(null)}
                disabled={deleting}
                className="flex-1 py-3 rounded-xl bg-white border border-emerald-200 text-[#2e5947] font-bold uppercase text-xs cursor-pointer"
              >
                Cancel
              </button>
              <button
                onClick={confirmDeleteRecord}
                disabled={deleting}
                className="flex-1 py-3 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-bold uppercase text-xs cursor-pointer disabled:opacity-50"
              >
                {deleting ? 'Removing...' : 'Remove'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default PatientDashboard;

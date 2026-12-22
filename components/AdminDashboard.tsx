import React, { useState, useEffect, useMemo, useRef } from 'react';
import { UserProfile, UserRole, AccessLog, HospitalRegistryEntry, AdminStats } from '../types';
import { supabase } from '../services/supabase';

const AdminDashboard: React.FC<{ user: UserProfile }> = ({ user }) => {
  const [view, setView] = useState<'OVERVIEW' | 'HOSPITALS' | 'PATIENTS' | 'LOGS'>('OVERVIEW');
  const [users, setUsers] = useState<UserProfile[]>([]);
  const [allowlist, setAllowlist] = useState<HospitalRegistryEntry[]>([]);
  const [logs, setLogs] = useState<AccessLog[]>([]);
  const [stats, setStats] = useState<AdminStats>({
    active_hospitals: 0,
    pending_hospitals: 0,
    patients: 0,
    unclaimed: 0,
    logs: 0,
    reports: 0,
  });
  const [loading, setLoading] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [toast, setToast] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [newHospital, setNewHospital] = useState({ name: '', email: '' });
  const [editingUser, setEditingUser] = useState<UserProfile | null>(null);
  const [editForm, setEditForm] = useState({ full_name: '', is_verified: false });
  const [deleteTarget, setDeleteTarget] = useState<UserProfile | null>(null);
  const [registryDeleteEmail, setRegistryDeleteEmail] = useState<string | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const notify = (type: 'ok' | 'err', text: string) => {
    setToast({ type, text });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 4500);
  };

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const refreshAll = async () => {
    const [uRes, aRes, lRes, sRes] = await Promise.all([
      supabase.from('profiles').select('*').order('created_at', { ascending: false }),
      supabase.from('hospital_allowlist').select('*').order('created_at', { ascending: false }),
      supabase.from('access_logs').select('*').order('accessed_at', { ascending: false }).limit(200),
      supabase.rpc('get_admin_stats'),
    ]);

    const firstErr = uRes.error || aRes.error || lRes.error || sRes.error;
    if (firstErr) notify('err', `Could not refresh console data: ${firstErr.message}`);

    if (uRes.data) setUsers(uRes.data as UserProfile[]);
    if (aRes.data) setAllowlist(aRes.data as HospitalRegistryEntry[]);
    if (lRes.data) setLogs(lRes.data as AccessLog[]);
    if (sRes.data) setStats(sRes.data as AdminStats);
  };

  useEffect(() => {
    refreshAll();
  }, []);

  useEffect(() => {
    if (!editingUser && !deleteTarget && !registryDeleteEmail) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !loading) {
        setEditingUser(null);
        setDeleteTarget(null);
        setRegistryDeleteEmail(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editingUser, deleteTarget, registryDeleteEmail, loading]);

  const registerNode = async (e: React.FormEvent) => {
    e.preventDefault();
    const email = newHospital.email.toLowerCase().trim();
    const hospitalName = newHospital.name.trim();
    if (!email || !hospitalName) return;

    setLoading(true);
    try {
      const existingUser = users.find((u) => u.email.toLowerCase() === email);
      if (existingUser?.role === UserRole.ADMIN) {
        throw new Error('That email belongs to an administrator account and cannot be registered as a hospital node.');
      }

      const { error: regError } = await supabase.from('hospital_allowlist').upsert({
        email,
        hospital_name: hospitalName,
        created_by: user.id,
      });
      if (regError) throw regError;

      if (existingUser) {
        const { error: profErr } = await supabase
          .from('profiles')
          .update({
            is_verified: true,
            role: UserRole.HOSPITAL,
            full_name: hospitalName,
          })
          .eq('id', existingUser.id);
        if (profErr) throw profErr;
        notify('ok', 'Hospital added to registry and existing account authorized.');
      } else {
        notify('ok', 'Hospital pre-authorized. They will activate upon sign-up.');
      }

      setNewHospital({ name: '', email: '' });
      await refreshAll();
    } catch (err: any) {
      notify('err', err?.message || 'Registration failed.');
    } finally {
      setLoading(false);
    }
  };

  const verifyHospital = async (u: UserProfile) => {
    setLoading(true);
    try {
      const { error: profErr } = await supabase
        .from('profiles')
        .update({ is_verified: true })
        .eq('id', u.id);
      if (profErr) throw profErr;

      const { error: allowErr } = await supabase.from('hospital_allowlist').upsert({
        email: u.email.toLowerCase(),
        hospital_name: u.full_name,
        created_by: user.id,
      });
      if (allowErr) console.warn('Allowlist sync warning:', allowErr.message);

      await refreshAll();
      notify('ok', `${u.full_name} authorized.`);
    } catch (err: any) {
      notify('err', err?.message || 'Verification failed.');
    } finally {
      setLoading(false);
    }
  };

  const deleteRegistryEntry = (email: string) => {
    setRegistryDeleteEmail(email);
  };

  const confirmDeleteRegistryEntry = async () => {
    if (!registryDeleteEmail) return;
    setLoading(true);
    try {
      const { error } = await supabase.from('hospital_allowlist').delete().eq('email', registryDeleteEmail);
      if (error) throw error;
      await refreshAll();
      setRegistryDeleteEmail(null);
      notify('ok', 'Registry entry removed.');
    } catch (err: any) {
      notify('err', err?.message || 'Delete failed.');
    } finally {
      setLoading(false);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setLoading(true);
    try {
      const { error: rpcError } = await supabase.rpc('admin_delete_user', {
        target_user_id: deleteTarget.id,
      });
      if (rpcError) throw rpcError;

      if (deleteTarget.role === UserRole.HOSPITAL) {
        const { error: allowDelErr } = await supabase
          .from('hospital_allowlist')
          .delete()
          .eq('email', deleteTarget.email.toLowerCase());
        if (allowDelErr) {
          notify('err', `User deleted, but allowlist cleanup failed: ${allowDelErr.message}`);
          await refreshAll();
          setDeleteTarget(null);
          return;
        }
      }

      await refreshAll();
      setDeleteTarget(null);
      notify('ok', 'Account permanently deleted.');
    } catch (err: any) {
      notify('err', err?.message || 'Could not delete user.');
    } finally {
      setLoading(false);
    }
  };

  const revokeLog = async (logId: string) => {
    const { error } = await supabase.rpc('revoke_clinical_session', { p_session_id: logId });
    if (error) {
      notify('err', error.message);
      return;
    }
    await refreshAll();
    notify('ok', 'Clinical session revoked.');
  };

  const openEdit = (u: UserProfile) => {
    setEditingUser(u);
    setEditForm({ full_name: u.full_name, is_verified: Boolean(u.is_verified) });
  };

  const saveEdit = async () => {
    if (!editingUser) return;
    const trimmedName = editForm.full_name.trim();
    if (!trimmedName) {
      notify('err', 'Full name cannot be empty.');
      return;
    }
    setLoading(true);
    try {
      const { error } = await supabase
        .from('profiles')
        .update({
          full_name: trimmedName,
          is_verified: editForm.is_verified,
        })
        .eq('id', editingUser.id);
      if (error) throw error;

      if (editingUser.role === UserRole.HOSPITAL) {
        if (editForm.is_verified) {
          const { error: allowErr } = await supabase.from('hospital_allowlist').upsert({
            email: editingUser.email.toLowerCase(),
            hospital_name: trimmedName,
            created_by: user.id,
          });
          if (allowErr) console.warn('Allowlist sync warning:', allowErr.message);
        } else {
          const { error: allowDelErr } = await supabase
            .from('hospital_allowlist')
            .delete()
            .eq('email', editingUser.email.toLowerCase());
          if (allowDelErr) console.warn('Allowlist removal warning:', allowDelErr.message);
        }
      }

      await refreshAll();
      setEditingUser(null);
      notify('ok', 'Profile updated.');
    } catch (err: any) {
      notify('err', err?.message || 'Update failed.');
    } finally {
      setLoading(false);
    }
  };

  const q = searchQuery.trim().toLowerCase();

  const pendingHospitals = useMemo(
    () =>
      users.filter(
        (u) =>
          u.role === UserRole.HOSPITAL &&
          !u.is_verified &&
          (!q || u.full_name.toLowerCase().includes(q) || u.email.toLowerCase().includes(q))
      ),
    [users, q]
  );

  const activeHospitals = useMemo(
    () =>
      users.filter(
        (u) =>
          u.role === UserRole.HOSPITAL &&
          u.is_verified &&
          (!q || u.full_name.toLowerCase().includes(q) || u.email.toLowerCase().includes(q))
      ),
    [users, q]
  );

  const patients = useMemo(
    () =>
      users.filter(
        (u) =>
          u.role === UserRole.PATIENT &&
          (!q || u.full_name.toLowerCase().includes(q) || u.email.toLowerCase().includes(q))
      ),
    [users, q]
  );

  const unclaimedNodes = useMemo(
    () =>
      allowlist.filter(
        (entry) =>
          !users.some((u) => u.email.toLowerCase() === entry.email.toLowerCase()) &&
          (!q || entry.hospital_name.toLowerCase().includes(q) || entry.email.toLowerCase().includes(q))
      ),
    [allowlist, users, q]
  );

  const filteredLogs = useMemo(
    () =>
      logs.filter(
        (l) => !q || l.hospital_name.toLowerCase().includes(q) || l.patient_id.toLowerCase().includes(q)
      ),
    [logs, q]
  );

  const tabs: { id: typeof view; label: string }[] = [
    { id: 'OVERVIEW', label: 'Overview' },
    { id: 'HOSPITALS', label: 'Nodes' },
    { id: 'PATIENTS', label: 'Users' },
    { id: 'LOGS', label: 'Logs' },
  ];
  const tabIndex = tabs.findIndex((t) => t.id === view);

  const statCards = [
    {
      label: 'Active Nodes',
      value: stats.active_hospitals,
      tile: 'from-emerald-100 to-green-50 text-emerald-800',
      icon: (
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16m14 0h2m-2 0h-5m-9 0H3m2 0h5M9 7h1m-1 4h1m4-4h1m-1 4h1m-5 10v-5a1 1 0 011-1h2a1 1 0 011 1v5m-4 0h4" />
      ),
    },
    {
      label: 'Patients',
      value: stats.patients,
      tile: 'from-green-100 to-lime-50 text-emerald-800',
      icon: (
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z" />
      ),
    },
    {
      label: 'Pending / Registry',
      value: stats.pending_hospitals + stats.unclaimed,
      tile: 'from-amber-100 to-lime-50 text-amber-800',
      icon: (
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
      ),
    },
    {
      label: 'Ledger Records',
      value: stats.reports,
      tile: 'from-teal-100 to-emerald-50 text-teal-800',
      icon: (
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
      ),
    },
    {
      label: 'Audit Events',
      value: stats.logs,
      tile: 'from-lime-100 to-emerald-50 text-emerald-900',
      icon: (
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z" />
      ),
    },
  ];

  return (
    <div className="max-w-7xl mx-auto animate-enter px-1 sm:px-3">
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

      <div className="flex flex-col md:flex-row justify-between items-start md:items-end mb-8 gap-5">
        <div>
          <p className="text-[10px] font-bold uppercase tracking-[0.24em] text-emerald-700 mb-1">
            Network Infrastructure &amp; Audit
          </p>
          <h1 className="text-3xl md:text-4xl font-serif font-bold text-gradient tracking-tight">
            Governance Console
          </h1>
        </div>

        <div className="grid grid-cols-4 bg-white/80 p-1 rounded-2xl border border-emerald-200 backdrop-blur-md shadow-sm w-full md:w-[420px] relative">
          <div
            className="absolute top-1 bottom-1 w-[calc((100%-8px)/4)] btn-forest rounded-xl transition-transform duration-300 ease-out"
            style={{ transform: `translateX(${tabIndex * 100}%)`, left: '4px' }}
          />
          {tabs.map((t) => (
            <button
              key={t.id}
              onClick={() => {
                setView(t.id);
                setSearchQuery('');
              }}
              className={`relative z-10 py-2.5 rounded-xl text-[10px] sm:text-xs font-bold uppercase tracking-wider transition cursor-pointer ${
                view === t.id ? 'text-white' : 'text-[#2e5947] hover:text-[#05281c]'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {view === 'OVERVIEW' && (
        <div className="space-y-6 animate-enter">
          {stats.pending_hospitals > 0 && (
            <div className="glass-panel p-5 rounded-2xl border-l-4 border-l-amber-500 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <p className="text-sm font-bold text-[#05281c]">
                  {stats.pending_hospitals} hospital request{stats.pending_hospitals === 1 ? '' : 's'} awaiting approval
                </p>
                <p className="text-xs text-[#3e6353] mt-0.5">
                  Review and authorize verified clinical facilities in the Nodes tab.
                </p>
              </div>
              <button
                onClick={() => setView('HOSPITALS')}
                className="px-4 py-2 rounded-xl btn-gradient text-xs font-bold uppercase tracking-wider cursor-pointer shrink-0"
              >
                Review Requests
              </button>
            </div>
          )}

          <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
            {statCards.map((c) => (
              <div key={c.label} className="glass-panel p-6 rounded-[1.8rem]">
                <div className={`w-11 h-11 rounded-xl bg-gradient-to-br ${c.tile} border border-emerald-200/70 flex items-center justify-center mb-4 shadow-sm`}>
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    {c.icon}
                  </svg>
                </div>
                <h3 className="text-3xl font-serif font-bold text-[#05281c] leading-none">{c.value}</h3>
                <p className="text-emerald-800/75 text-[10px] font-bold uppercase tracking-widest mt-1.5">
                  {c.label}
                </p>
              </div>
            ))}
          </div>
        </div>
      )}

      {view === 'HOSPITALS' && (
        <div className="grid lg:grid-cols-3 gap-6 animate-enter">
          <div className="lg:col-span-1">
            <div className="glass-panel rounded-[2rem] sticky top-24 overflow-hidden">
              <div className="h-1.5 w-full bg-gradient-to-r from-emerald-500 via-green-400 to-lime-300" />
              <div className="p-6">
                <h3 className="text-xl font-serif font-bold text-[#05281c] mb-1">Register Clinical Node</h3>
                <p className="text-xs text-[#3e6353] mb-5">Pre-authorize a facility before they sign up.</p>
                <form onSubmit={registerNode} className="space-y-4">
                  <div>
                    <label htmlFor="admin-hospital-name" className="text-[10px] uppercase font-bold tracking-wider text-[#3e6353] pl-1">
                      Institution Name
                    </label>
                    <input
                      id="admin-hospital-name"
                      name="hospitalName"
                      required
                      value={newHospital.name}
                      onChange={(e) => setNewHospital({ ...newHospital, name: e.target.value })}
                      className="w-full mt-1 field-input rounded-xl px-4 py-3 text-sm"
                      placeholder="e.g. St. Mary's General"
                    />
                  </div>
                  <div>
                    <label htmlFor="admin-hospital-email" className="text-[10px] uppercase font-bold tracking-wider text-[#3e6353] pl-1">
                      Official Email
                    </label>
                    <input
                      id="admin-hospital-email"
                      name="hospitalEmail"
                      required
                      type="email"
                      value={newHospital.email}
                      onChange={(e) => setNewHospital({ ...newHospital, email: e.target.value })}
                      className="w-full mt-1 field-input rounded-xl px-4 py-3 text-sm"
                      placeholder="admin@stmarys.org"
                    />
                  </div>
                  <button
                    disabled={loading}
                    className="w-full py-3.5 btn-gradient rounded-xl font-bold uppercase tracking-widest text-xs cursor-pointer disabled:opacity-50"
                  >
                    {loading ? 'Processing...' : 'Add to Registry'}
                  </button>
                </form>
              </div>
            </div>
          </div>

          <div className="lg:col-span-2 space-y-6">
            <div className="relative">
              <svg className="w-4 h-4 text-[#3e6353] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-4.35-4.35m0 0A7.5 7.5 0 105.5 5.5a7.5 7.5 0 0011.15 11.15z" />
              </svg>
              <input
                id="admin-search-nodes"
                name="searchNodes"
                aria-label="Search hospitals or emails"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search hospitals or emails..."
                className="w-full field-input rounded-xl pl-10 pr-8 py-2.5 text-sm"
              />
              {searchQuery && (
                <button
                  onClick={() => setSearchQuery('')}
                  aria-label="Clear search"
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-[#3e6353] hover:text-[#05281c] cursor-pointer"
                >
                  ×
                </button>
              )}
            </div>

            {unclaimedNodes.length > 0 && (
              <div className="space-y-3">
                <h3 className="text-lg font-serif font-bold text-[#05281c]">
                  Pre-Authorized Registry ({unclaimedNodes.length})
                </h3>
                {unclaimedNodes.map((node) => (
                  <div key={node.email} className="glass-panel p-5 rounded-2xl flex justify-between items-center gap-4 border-l-4 border-l-lime-500">
                    <div className="min-w-0">
                      <h4 className="font-bold text-[#05281c] truncate">{node.hospital_name}</h4>
                      <p className="text-xs font-mono text-[#3e6353] truncate">{node.email}</p>
                    </div>
                    <button
                      onClick={() => deleteRegistryEntry(node.email)}
                      className="px-3.5 py-2 rounded-xl bg-rose-50 hover:bg-rose-600 text-rose-700 hover:text-white border border-rose-200 text-[10px] font-bold uppercase cursor-pointer"
                    >
                      Remove
                    </button>
                  </div>
                ))}
              </div>
            )}

            {pendingHospitals.length > 0 && (
              <div className="space-y-3">
                <h3 className="text-lg font-serif font-bold text-[#05281c]">
                  Pending Requests ({pendingHospitals.length})
                </h3>
                {pendingHospitals.map((u) => (
                  <div key={u.id} className="glass-panel p-5 rounded-2xl flex flex-col sm:flex-row justify-between sm:items-center gap-4 border-l-4 border-l-amber-500">
                    <div className="min-w-0">
                      <h4 className="font-bold text-[#05281c] truncate">{u.full_name}</h4>
                      <p className="text-xs font-mono text-[#3e6353] truncate">{u.email}</p>
                    </div>
                    <div className="flex gap-2">
                      <button onClick={() => openEdit(u)} className="px-4 py-2 rounded-xl bg-white border border-emerald-200 text-xs font-bold uppercase text-[#2e5947] cursor-pointer">
                        Edit
                      </button>
                      <button onClick={() => verifyHospital(u)} className="px-4 py-2 rounded-xl btn-gradient text-xs font-bold uppercase cursor-pointer">
                        Authorize
                      </button>
                      <button onClick={() => setDeleteTarget(u)} className="px-4 py-2 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold uppercase cursor-pointer">
                        Reject
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div className="space-y-3">
              <h3 className="text-lg font-serif font-bold text-[#05281c]">
                Active Clinical Nodes ({activeHospitals.length})
              </h3>
              {activeHospitals.length === 0 ? (
                <div className="glass-panel p-8 rounded-2xl text-center text-[#3e6353] text-sm">
                  No active hospitals yet.
                </div>
              ) : (
                activeHospitals.map((u) => (
                  <div key={u.id} className="glass-panel p-5 rounded-2xl flex flex-col sm:flex-row justify-between sm:items-center gap-3 border-l-4 border-l-emerald-500">
                    <div className="min-w-0">
                      <h4 className="font-bold text-[#05281c] truncate">{u.full_name}</h4>
                      <p className="text-xs font-mono text-emerald-700 truncate">{u.email}</p>
                    </div>
                    <div className="flex gap-2">
                      <button onClick={() => openEdit(u)} className="px-4 py-2 rounded-xl bg-white border border-emerald-200 text-xs font-bold uppercase text-[#2e5947] cursor-pointer">
                        Edit
                      </button>
                      <button onClick={() => setDeleteTarget(u)} className="px-4 py-2 rounded-xl bg-rose-50 hover:bg-rose-600 hover:text-white border border-rose-200 text-rose-700 text-xs font-bold uppercase cursor-pointer transition">
                        Revoke
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {view === 'PATIENTS' && (
        <div className="animate-enter space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <h3 className="text-2xl font-serif font-bold text-[#05281c]">
              Registered Patients ({patients.length})
            </h3>
            <div className="relative sm:w-64">
              <svg className="w-4 h-4 text-[#3e6353] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-4.35-4.35m0 0A7.5 7.5 0 105.5 5.5a7.5 7.5 0 0011.15 11.15z" />
              </svg>
              <input
                id="admin-search-patients"
                name="searchPatients"
                aria-label="Search patients"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search patients..."
                className="w-full field-input rounded-xl pl-10 pr-8 py-2 text-sm"
              />
              {searchQuery && (
                <button
                  onClick={() => setSearchQuery('')}
                  aria-label="Clear search"
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-[#3e6353] hover:text-[#05281c] cursor-pointer"
                >
                  ×
                </button>
              )}
            </div>
          </div>

          <div className="grid md:grid-cols-2 lg:grid-cols-3 gap-4">
            {patients.map((u) => (
              <div key={u.id} className="glass-panel p-5 rounded-2xl flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-11 h-11 rounded-full bg-gradient-to-br from-emerald-600 to-green-500 text-white flex items-center justify-center font-serif font-bold shrink-0 shadow-sm">
                    {u.full_name.charAt(0).toUpperCase()}
                  </div>
                  <div className="min-w-0">
                    <h4 className="font-bold text-[#05281c] truncate text-sm">{u.full_name}</h4>
                    <p className="text-xs font-mono text-[#3e6353] truncate">{u.email}</p>
                  </div>
                </div>
                <div className="flex gap-1.5 shrink-0">
                  <button onClick={() => openEdit(u)} className="px-2.5 py-1.5 rounded-lg bg-white border border-emerald-200 text-emerald-800 text-[10px] font-bold uppercase cursor-pointer">
                    Edit
                  </button>
                  <button onClick={() => setDeleteTarget(u)} className="px-2.5 py-1.5 rounded-lg bg-rose-50 hover:bg-rose-600 hover:text-white border border-rose-200 text-rose-700 text-[10px] font-bold uppercase cursor-pointer transition">
                    Del
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {view === 'LOGS' && (
        <div className="animate-enter space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <h3 className="text-2xl font-serif font-bold text-[#05281c]">
              Security Audit Trail{' '}
              <span className="text-sm font-sans font-bold text-emerald-700">({stats.logs} total)</span>
            </h3>
            <div className="flex gap-2">
              <input
                id="admin-search-logs"
                name="searchLogs"
                aria-label="Filter hospital or patient ID"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter hospital or ID..."
                className="sm:w-56 field-input rounded-xl px-3.5 py-2 text-xs"
              />
              <button onClick={refreshAll} className="px-4 py-2 rounded-xl bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-emerald-800 text-[10px] font-bold uppercase tracking-wider cursor-pointer shrink-0">
                Refresh
              </button>
            </div>
          </div>

          <div className="glass-panel rounded-[2rem] overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-emerald-200/70 bg-emerald-50/75">
                    <th className="p-4 text-[10px] uppercase font-bold text-emerald-900 tracking-wider">Timestamp</th>
                    <th className="p-4 text-[10px] uppercase font-bold text-emerald-900 tracking-wider">Clinical Node</th>
                    <th className="p-4 text-[10px] uppercase font-bold text-emerald-900 tracking-wider">Patient ID</th>
                    <th className="p-4 text-[10px] uppercase font-bold text-emerald-900 tracking-wider">Status</th>
                    <th className="p-4 text-[10px] uppercase font-bold text-emerald-900 tracking-wider">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-emerald-100">
                  {filteredLogs.map((log) => {
                    const isActive =
                      !log.revoked_at && Date.now() - new Date(log.accessed_at).getTime() < 24 * 60 * 60 * 1000;
                    return (
                      <tr key={log.id} className="hover:bg-emerald-50/50 transition">
                        <td className="p-4 text-xs font-mono text-[#2e5947]">
                          {new Date(log.accessed_at).toLocaleString()}
                        </td>
                        <td className="p-4 text-sm font-bold text-[#05281c]">{log.hospital_name}</td>
                        <td className="p-4 text-xs font-mono text-emerald-700">{log.patient_id.slice(0, 8)}...</td>
                        <td className="p-4">
                          <span
                            className={`text-[10px] font-bold uppercase px-2.5 py-0.5 rounded-full border ${
                              isActive
                                ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                : log.revoked_at
                                  ? 'bg-rose-50 text-rose-700 border-rose-200'
                                  : 'bg-slate-100 text-slate-600 border-slate-200'
                            }`}
                          >
                            {isActive ? 'Active' : log.revoked_at ? 'Revoked' : 'Expired'}
                          </span>
                        </td>
                        <td className="p-4">
                          {isActive ? (
                            <button
                              onClick={() => revokeLog(log.id)}
                              className="px-3 py-1 rounded-lg bg-rose-50 hover:bg-rose-600 text-rose-700 hover:text-white border border-rose-200 text-[10px] font-bold uppercase cursor-pointer"
                            >
                              Revoke
                            </button>
                          ) : (
                            <span className="text-[10px] text-[#567a69]">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                  {filteredLogs.length === 0 && (
                    <tr>
                      <td colSpan={5} className="p-10 text-center text-[#3e6353] text-sm">
                        No matching audit events found.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* Edit Modal */}
      {editingUser && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Edit account ${editingUser.email}`}
          className="fixed inset-0 z-50 flex items-center justify-center bg-emerald-950/32 backdrop-blur-md p-4 animate-enter"
        >
          <div className="glass-card-static w-full max-w-md p-7 rounded-[2rem]">
            <h3 className="font-serif text-2xl font-bold text-[#05281c]">Edit Account</h3>
            <p className="text-xs font-mono text-[#3e6353] mt-1 mb-5">{editingUser.email}</p>

            <div className="space-y-4">
              <div>
                <label htmlFor="admin-edit-full-name" className="text-[10px] uppercase font-bold tracking-wider text-[#3e6353]">
                  Full Name
                </label>
                <input
                  id="admin-edit-full-name"
                  name="fullName"
                  value={editForm.full_name}
                  onChange={(e) => setEditForm({ ...editForm, full_name: e.target.value })}
                  className="w-full mt-1 field-input rounded-xl px-4 py-3 text-sm"
                />
              </div>
              <div className="flex items-center justify-between bg-white/85 p-3.5 rounded-xl border border-emerald-200">
                <span className="text-xs font-bold uppercase tracking-wider text-[#2e5947]">Verified Status</span>
                <button
                  type="button"
                  onClick={() => setEditForm({ ...editForm, is_verified: !editForm.is_verified })}
                  className={`w-12 h-6 rounded-full relative transition-colors cursor-pointer ${
                    editForm.is_verified ? 'bg-emerald-600' : 'bg-slate-300'
                  }`}
                >
                  <div
                    className={`w-4 h-4 rounded-full bg-white absolute top-1 transition-all ${
                      editForm.is_verified ? 'left-7' : 'left-1'
                    }`}
                  />
                </button>
              </div>
              <div className="flex gap-3 pt-2">
                <button onClick={() => setEditingUser(null)} className="flex-1 py-3 rounded-xl bg-white border border-emerald-200 text-[#2e5947] font-bold uppercase text-xs cursor-pointer">
                  Cancel
                </button>
                <button onClick={saveEdit} disabled={loading} className="flex-1 py-3 rounded-xl btn-gradient font-bold uppercase text-xs cursor-pointer">
                  Save
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {deleteTarget && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Confirm delete ${deleteTarget.full_name}`}
          className="fixed inset-0 z-50 flex items-center justify-center bg-emerald-950/36 backdrop-blur-md p-4 animate-enter"
        >
          <div className="glass-card-static w-full max-w-sm p-7 rounded-[2rem] text-center border-rose-200">
            <div className="w-14 h-14 rounded-2xl bg-rose-50 border border-rose-200 text-rose-600 flex items-center justify-center mx-auto mb-4">
              <svg className="w-7 h-7" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" />
              </svg>
            </div>
            <h3 className="font-serif text-2xl font-bold text-[#05281c] mb-2">Delete Account?</h3>
            <p className="text-[#2e5947] text-sm mb-6">
              Permanently remove <strong>{deleteTarget.full_name}</strong>? This action cannot be undone.
            </p>
            <div className="flex gap-3">
              <button onClick={() => setDeleteTarget(null)} className="flex-1 py-3 rounded-xl bg-white border border-emerald-200 text-[#2e5947] font-bold uppercase text-xs cursor-pointer">
                Cancel
              </button>
              <button
                onClick={confirmDelete}
                disabled={loading}
                className="flex-1 py-3 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-bold uppercase text-xs cursor-pointer"
              >
                {loading ? 'Removing...' : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Registry Entry Removal Modal */}
      {registryDeleteEmail && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Remove registry entry ${registryDeleteEmail}`}
          className="fixed inset-0 z-50 flex items-center justify-center bg-emerald-950/36 backdrop-blur-md p-4 animate-enter"
        >
          <div className="glass-card-static w-full max-w-sm p-7 rounded-[2rem] text-center border-rose-200">
            <div className="w-14 h-14 rounded-2xl bg-rose-50 border border-rose-200 text-rose-600 flex items-center justify-center mx-auto mb-4">
              <svg className="w-7 h-7" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" />
              </svg>
            </div>
            <h3 className="font-serif text-2xl font-bold text-[#05281c] mb-2">Remove Entry?</h3>
            <p className="text-[#2e5947] text-sm mb-6 break-all">
              Remove <strong>{registryDeleteEmail}</strong> from the pre-authorized registry?
            </p>
            <div className="flex gap-3">
              <button
                onClick={() => setRegistryDeleteEmail(null)}
                disabled={loading}
                className="flex-1 py-3 rounded-xl bg-white border border-emerald-200 text-[#2e5947] font-bold uppercase text-xs cursor-pointer"
              >
                Cancel
              </button>
              <button
                onClick={confirmDeleteRegistryEntry}
                disabled={loading}
                className="flex-1 py-3 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-bold uppercase text-xs cursor-pointer disabled:opacity-50"
              >
                {loading ? 'Removing...' : 'Remove'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default AdminDashboard;

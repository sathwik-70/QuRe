import React, { useState, useEffect, useCallback, useRef, Suspense } from 'react';
import { supabase, isSupabaseConfigured } from './services/supabase';
import { clearDriveCache } from './services/driveService';
import { UserProfile, UserRole } from './types';
import { ErrorBoundary } from './components/ErrorBoundary';

const PatientDashboard = React.lazy(() => import('./components/PatientDashboard'));
const HospitalDashboard = React.lazy(() => import('./components/HospitalDashboard'));
const AdminDashboard = React.lazy(() => import('./components/AdminDashboard'));

const TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
const WARNING_MS = 60 * 1000; // 60 seconds warning

const App: React.FC = () => {
  const [user, setUser] = useState<UserProfile | null>(null);
  const userRef = useRef<UserProfile | null>(null);
  const [loading, setLoading] = useState(true);

  // Login state
  const [board, setBoard] = useState<'PATIENT' | 'PROVIDER'>('PATIENT');
  const [providerMode, setProviderMode] = useState<'LOGIN' | 'REGISTER'>('LOGIN');
  const [creds, setCreds] = useState({ email: '', password: '', hospitalName: '' });
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Idle timeout state (hospital sessions)
  const [lastActive, setLastActive] = useState(Date.now());
  const [showIdleWarning, setShowIdleWarning] = useState(false);
  const [countdown, setCountdown] = useState(60);

  // Subtle short intro splash (900ms)
  const [showSplash, setShowSplash] = useState(true);
  const [isFadingOut, setIsFadingOut] = useState(false);

  useEffect(() => {
    userRef.current = user;
  }, [user]);

  useEffect(() => {
    const fadeTimer = setTimeout(() => setIsFadingOut(true), 900);
    const removeTimer = setTimeout(() => setShowSplash(false), 1300);
    return () => {
      clearTimeout(fadeTimer);
      clearTimeout(removeTimer);
    };
  }, []);

  const logout = useCallback(async (reason?: string) => {
    const prevRole = userRef.current?.role;
    setLoading(true);
    clearDriveCache();
    await supabase.auth.signOut();
    setUser(null);
    userRef.current = null;
    setLoading(false);
    setCreds({ email: '', password: '', hospitalName: '' });
    setShowIdleWarning(false);
    setNotice('');
    if (reason) {
      if (prevRole === UserRole.HOSPITAL || prevRole === UserRole.ADMIN) {
        setBoard('PROVIDER');
      }
      setError(reason);
    }
  }, []);

  const syncUser = useCallback(async (authUser: { id: string }) => {
    if (userRef.current?.id === authUser.id) {
      setLoading(false);
      return;
    }

    let profile: UserProfile | null = null;
    for (let i = 0; i < 4; i++) {
      const { data, error: fetchErr } = await supabase
        .from('profiles')
        .select('*')
        .eq('id', authUser.id)
        .maybeSingle();
      if (fetchErr) {
        console.error('Error fetching profile:', fetchErr.message);
      }
      if (data) {
        profile = data as UserProfile;
        break;
      }
      if (i < 3) await new Promise((r) => setTimeout(r, 700));
    }

    if (!profile) {
      const { error: rpcError } = await supabase.rpc('sync_my_profile');
      if (!rpcError) {
        const { data } = await supabase
          .from('profiles')
          .select('*')
          .eq('id', authUser.id)
          .maybeSingle();
        if (data) profile = data as UserProfile;
      }
    }

    if (profile) {
      setUser(profile);
      userRef.current = profile;
      setLastActive(Date.now());
      setError('');
    } else {
      clearDriveCache();
      await supabase.auth.signOut();
      setError('Profile synchronization failed. Please try signing in again or contact governance.');
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    if (!isSupabaseConfigured) {
      setLoading(false);
      setError('Supabase environment variables are missing. Check your .env file.');
      return;
    }

    supabase.auth.getSession().then(({ data: { session }, error: sessErr }) => {
      if (sessErr) {
        console.warn('Session error:', sessErr.message);
        supabase.auth.signOut();
        setLoading(false);
        return;
      }
      if (session?.user) {
        syncUser(session.user);
      } else {
        setLoading(false);
      }
    });

    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_IN' && session?.user) {
        if (userRef.current?.id !== session.user.id) {
          setLoading(true);
          syncUser(session.user);
        }
      } else if (event === 'SIGNED_OUT') {
        clearDriveCache();
        setUser(null);
        userRef.current = null;
        setLoading(false);
      }
    });

    return () => subscription.unsubscribe();
  }, [syncUser]);

  // Activity tracker for hospital accounts
  useEffect(() => {
    if (user?.role !== UserRole.HOSPITAL) return;
    let lastTick = 0;
    const handleActivity = () => {
      if (showIdleWarning) return;
      const now = Date.now();
      if (now - lastTick > 2000) {
        lastTick = now;
        setLastActive(now);
      }
    };
    window.addEventListener('mousemove', handleActivity);
    window.addEventListener('keydown', handleActivity);
    window.addEventListener('click', handleActivity);
    window.addEventListener('scroll', handleActivity);
    return () => {
      window.removeEventListener('mousemove', handleActivity);
      window.removeEventListener('keydown', handleActivity);
      window.removeEventListener('click', handleActivity);
      window.removeEventListener('scroll', handleActivity);
    };
  }, [showIdleWarning, user]);

  useEffect(() => {
    if (!user || user.role !== UserRole.HOSPITAL) return;
    const interval = setInterval(() => {
      const timeIdle = Date.now() - lastActive;
      if (timeIdle > TIMEOUT_MS) {
        logout('Clinical session expired due to inactivity.');
      } else if (timeIdle > TIMEOUT_MS - WARNING_MS) {
        setShowIdleWarning(true);
        setCountdown(Math.max(0, Math.ceil((TIMEOUT_MS - timeIdle) / 1000)));
      } else {
        setShowIdleWarning(false);
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [user, lastActive, logout]);

  const extendSession = () => {
    setLastActive(Date.now());
    setShowIdleWarning(false);
  };

  const handlePatientLogin = async () => {
    setError('');
    setNotice('');
    setLoading(true);
    const { error: oauthErr } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo: window.location.origin,
        scopes: 'https://www.googleapis.com/auth/drive.file',
      },
    });
    if (oauthErr) {
      setError(oauthErr.message || 'Google sign-in failed. Ensure Google OAuth is enabled in Supabase.');
      setLoading(false);
    }
  };

  const handleProviderAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    setBoard('PROVIDER');
    setLoading(true);
    setError('');
    setNotice('');

    try {
      if (providerMode === 'REGISTER') {
        if (!creds.hospitalName.trim()) throw new Error('Hospital name is required.');
        if (creds.password.length < 8) throw new Error('Password must be at least 8 characters.');

        const { data, error: signUpErr } = await supabase.auth.signUp({
          email: creds.email.trim().toLowerCase(),
          password: creds.password,
          options: {
            data: {
              full_name: creds.hospitalName.trim(),
              role_request: 'HOSPITAL',
            },
          },
        });
        if (signUpErr) throw signUpErr;

        if (data.session) {
          await supabase.auth.signOut();
        }
        setNotice('Access request submitted. Your clinical node will activate after admin authorization.');
        setCreds({ email: '', password: '', hospitalName: '' });
        setProviderMode('LOGIN');
        setLoading(false);
      } else {
        const { error: signInErr } = await supabase.auth.signInWithPassword({
          email: creds.email.trim().toLowerCase(),
          password: creds.password,
        });
        if (signInErr) throw signInErr;
      }
    } catch (err: any) {
      setError(err?.message || 'Authentication failed.');
      setLoading(false);
    }
  };

  if (showSplash) {
    return (
      <div className={`min-h-screen flex flex-col items-center justify-center relative overflow-hidden ${isFadingOut ? 'animate-fade-out' : 'animate-enter'}`}>
        <div className="ambient-light"><div className="ambient-orb-3"></div></div>
        <div className="relative z-10 flex flex-col items-center">
          <div className="w-20 h-20 rounded-3xl glass-panel flex items-center justify-center mb-5 shadow-lg">
            <img src="/logo.png" alt="QuRe Logo" className="w-11 h-11 object-contain" />
          </div>
          <h1 className="text-6xl md:text-8xl font-serif font-bold text-gradient tracking-tight">
            QuRe
          </h1>
          <p className="mt-4 text-emerald-800/70 font-bold tracking-[0.42em] uppercase text-[11px]">
            Sovereign Health Vault
          </p>
        </div>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center relative overflow-hidden">
        <div className="ambient-light"><div className="ambient-orb-3"></div></div>
        <div className="relative z-10 glass-panel w-28 h-28 rounded-3xl flex items-center justify-center animate-pulse">
          <img src="/logo.png" alt="QuRe Logo" className="w-14 h-14 object-contain" />
        </div>
        <div className="mt-6 text-emerald-800 font-bold tracking-[0.28em] uppercase text-[11px] bg-white/70 px-5 py-2 rounded-full border border-emerald-200 backdrop-blur-md">
          Securing Link
        </div>
      </div>
    );
  }

  // Logged-in dashboard shell
  if (user) {
    return (
      <ErrorBoundary>
        <div className="min-h-screen relative">
          <div className="ambient-light"><div className="ambient-orb-3"></div></div>

          <nav className="fixed top-0 w-full z-40 px-4 md:px-6 py-3">
            <div className="max-w-7xl mx-auto glass-panel rounded-2xl px-4 md:px-6 py-3 flex justify-between items-center">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 bg-gradient-to-br from-emerald-100 to-green-50 rounded-xl flex items-center justify-center border border-emerald-200 shadow-sm">
                  <img src="/logo.png" alt="QuRe Logo" className="w-5 h-5 object-contain" />
                </div>
                <div>
                  <span className="font-serif font-bold text-xl tracking-tight text-[#062b1f] leading-none block">
                    QuRe
                  </span>
                  <span className="text-[9px] font-bold uppercase tracking-[0.2em] text-emerald-700 hidden sm:block">
                    V4.0 • E2EE
                  </span>
                </div>
              </div>

              <div className="flex items-center gap-4">
                <div className="text-right hidden sm:block">
                  <p className="font-bold text-sm text-[#062b1f] leading-tight">{user.full_name}</p>
                  <p className="text-[10px] text-emerald-700 font-bold uppercase tracking-widest">
                    {user.role} {user.role === UserRole.HOSPITAL && !user.is_verified ? '• PENDING' : 'PORTAL'}
                  </p>
                </div>
                <button
                  onClick={() => logout()}
                  title="Sign out"
                  aria-label="Sign out"
                  className="w-10 h-10 rounded-xl flex items-center justify-center bg-white/80 border border-emerald-200 text-[#335c4b] hover:bg-rose-50 hover:text-rose-700 hover:border-rose-200 transition cursor-pointer"
                >
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />
                  </svg>
                </button>
              </div>
            </div>
          </nav>

          <main className="pt-24 pb-16 relative z-10 px-4">
            <Suspense
              fallback={
                <div className="flex justify-center py-24">
                  <div className="w-10 h-10 border-4 border-emerald-500 border-t-transparent rounded-full animate-spin" />
                </div>
              }
            >
              {user.role === UserRole.PATIENT && <PatientDashboard user={user} />}
              {user.role === UserRole.HOSPITAL && <HospitalDashboard user={user} />}
              {user.role === UserRole.ADMIN && <AdminDashboard user={user} />}
            </Suspense>
          </main>

          {showIdleWarning && (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-emerald-950/30 backdrop-blur-md p-4 animate-enter">
              <div className="glass-panel p-8 rounded-[2rem] max-w-sm w-full text-center border-amber-200">
                <div className="w-14 h-14 rounded-2xl bg-amber-50 border border-amber-200 flex items-center justify-center mx-auto mb-5 text-amber-700">
                  <svg className="w-7 h-7" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                </div>
                <h3 className="text-2xl font-serif font-bold text-[#062b1f] mb-2">Session Expiring</h3>
                <p className="text-[#335c4b] text-sm mb-5">
                  For patient privacy, your clinical session will close in:
                </p>
                <div className="text-5xl font-mono font-bold text-amber-700 mb-6 tabular-nums">
                  00:{countdown.toString().padStart(2, '0')}
                </div>
                <button
                  onClick={extendSession}
                  className="w-full py-3.5 btn-gradient rounded-xl font-bold uppercase tracking-widest text-xs cursor-pointer"
                >
                  Stay Signed In
                </button>
                <button
                  onClick={() => logout('Signed out by user.')}
                  className="mt-3 text-[#5d8272] text-[11px] font-bold uppercase tracking-widest hover:text-[#062b1f] transition cursor-pointer"
                >
                  Log Out Now
                </button>
              </div>
            </div>
          )}
        </div>
      </ErrorBoundary>
    );
  }

  // Split login screen
  return (
    <div className="min-h-screen flex flex-col items-center justify-center p-4 py-12 relative z-10">
      <div className="ambient-light"><div className="ambient-orb-3"></div></div>

      <div className="text-center mb-10 max-w-2xl">
        <div className="inline-flex items-center gap-2.5 bg-white/75 border border-emerald-200 px-4 py-1.5 rounded-full backdrop-blur-md shadow-sm mb-5">
          <img src="/logo.png" alt="QuRe" className="w-4 h-4 object-contain" />
          <span className="text-[11px] font-bold uppercase tracking-[0.22em] text-emerald-800">
            QuRe • Sovereign Health V4.0
          </span>
        </div>
        <h1 className="text-4xl md:text-5xl font-serif font-bold text-gradient tracking-tight">
          Your medical records, under your key.
        </h1>
        <p className="text-[#335c4b] text-sm md:text-base mt-3 max-w-xl mx-auto">
          End-to-end encrypted Google Drive storage paired with single-use rotating QR handshakes for verified clinics.
        </p>
      </div>

      <div className="max-w-5xl w-full grid grid-cols-1 md:grid-cols-2 gap-6 items-stretch">
        {/* Patient Access */}
        <div
          id="patient-board"
          onClick={() => {
            setBoard('PATIENT');
            setError('');
          }}
          className={`glass-panel p-7 md:p-9 rounded-[2rem] cursor-pointer transition-all duration-300 flex flex-col justify-between ${
            board === 'PATIENT'
              ? 'ring-2 ring-emerald-400/70 bg-white/90 shadow-xl'
              : 'opacity-80 hover:opacity-100'
          }`}
        >
          <div className="mb-7">
            <div className="w-14 h-14 bg-gradient-to-br from-emerald-100 via-green-100 to-lime-100 rounded-2xl flex items-center justify-center text-emerald-800 mb-5 border border-emerald-200 shadow-sm">
              <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.7} stroke="currentColor" className="w-7 h-7">
                <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 6a3.75 3.75 0 1 1-7.5 0 3.75 3.75 0 0 1 7.5 0ZM4.501 20.118a7.5 7.5 0 0 1 14.998 0A17.933 17.933 0 0 1 12 21.75c-2.676 0-5.216-.584-7.499-1.632Z" />
              </svg>
            </div>
            <h2 className="text-2xl md:text-3xl font-serif font-bold text-[#062b1f] mb-2">Patient Vault</h2>
            <p className="text-[#335c4b] text-sm leading-relaxed">
              Encrypt and store your medical records in your personal Google Drive. Share access only with a live 60-second QR key.
            </p>
          </div>

          <div className="space-y-3">
            {board === 'PATIENT' && error && (
              <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-rose-700 text-xs font-semibold">
                {error}
              </div>
            )}
            <button
              id="btn-patient-login"
              onClick={(e) => {
                e.stopPropagation();
                setBoard('PATIENT');
                handlePatientLogin();
              }}
              className="w-full py-3.5 btn-gradient rounded-xl font-bold flex items-center justify-center gap-3 text-sm cursor-pointer"
            >
              <svg className="w-5 h-5" viewBox="0 0 24 24">
                <path fill="currentColor" d="M12.48 10.92v3.28h7.84c-.24 1.84-.908 3.152-1.896 4.136-1.248 1.248-3.224 2.632-7.344 2.632-6.616 0-11.744-5.352-11.744-11.968S4.584 2.36 11.2 2.36c3.576 0 6.16 1.416 8.136 3.296l2.32-2.32C19.216 1.136 15.656 0 11.2 0 5.016 0 0 5.016 0 11.2s5.016 11.2 11.2 11.2c3.336 0 5.88-1.104 7.84-3.152 2.016-2.016 2.648-4.84 2.648-7.12 0-.68-.048-1.32-.144-1.92h-9.064z" />
              </svg>
              Continue with Google
            </button>
            <div className="flex items-center justify-center gap-3 text-[10px] text-[#5d8272] uppercase tracking-widest font-bold pt-1">
              <span>AES-256-GCM</span>
              <span>•</span>
              <span>Drive Sovereign</span>
            </div>
          </div>
        </div>

        {/* Clinical Node Access */}
        <div
          id="provider-board"
          onClick={() => {
            setBoard('PROVIDER');
            setError('');
          }}
          className={`glass-panel p-7 md:p-9 rounded-[2rem] cursor-pointer transition-all duration-300 flex flex-col justify-between ${
            board === 'PROVIDER'
              ? 'ring-2 ring-emerald-700/50 bg-white/90 shadow-xl'
              : 'opacity-80 hover:opacity-100'
          }`}
        >
          <div className="mb-6">
            <div className="w-14 h-14 bg-gradient-to-br from-emerald-800 to-emerald-600 rounded-2xl flex items-center justify-center text-white mb-5 shadow-md">
              <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.7} stroke="currentColor" className="w-7 h-7">
                <path strokeLinecap="round" strokeLinejoin="round" d="M2.25 21h19.5m-18-18v18m10.5-18v18m6-13.5V21M6.75 6.75h.75m-.75 3h.75m-.75 3h.75m3-6h.75m-.75 3h.75m-.75 3h.75M6.75 21v-3.375c0-.621.504-1.125 1.125-1.125h2.25c.621 0 1.125.504 1.125 1.125V21M3 3h12m-.75 4.5H21m-3.75 3.75h.008v.008h-.008v-.008Zm0 3h.008v.008h-.008v-.008Zm0 3h.008v.008h-.008v-.008Z" />
              </svg>
            </div>
            <h2 className="text-2xl md:text-3xl font-serif font-bold text-[#062b1f] mb-2">Clinical Node</h2>
            <p className="text-[#335c4b] text-sm leading-relaxed">
              Verified hospitals &amp; governance portal. Scan a patient&apos;s expiring QR key to establish an audited 24-hour session.
            </p>
          </div>

          <div onClick={(e) => e.stopPropagation()}>
            {board === 'PROVIDER' && error && (
              <div className="mb-3 p-3 bg-rose-50 border border-rose-200 rounded-xl text-rose-700 text-xs font-semibold">
                {error}
              </div>
            )}
            {board === 'PROVIDER' && notice && (
              <div className="mb-3 p-3 bg-emerald-50 border border-emerald-200 rounded-xl text-emerald-800 text-xs font-semibold">
                {notice}
              </div>
            )}

            <form onSubmit={handleProviderAuth} className="space-y-3">
              {providerMode === 'REGISTER' && (
                <div>
                  <label className="text-[10px] uppercase font-bold text-[#5d8272] pl-1">Institution Name</label>
                  <input
                    required
                    type="text"
                    placeholder="e.g. City General Hospital"
                    className="w-full mt-1 bg-white/90 border border-emerald-200 rounded-xl px-4 py-3 outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-200 transition text-sm text-[#062b1f] placeholder-[#7aa08e]"
                    value={creds.hospitalName}
                    onChange={(e) => setCreds({ ...creds, hospitalName: e.target.value })}
                  />
                </div>
              )}
              <div>
                <label className="text-[10px] uppercase font-bold text-[#5d8272] pl-1">Node Email</label>
                <input
                  required
                  type="email"
                  placeholder="clinic@hospital.org"
                  className="w-full mt-1 bg-white/90 border border-emerald-200 rounded-xl px-4 py-3 outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-200 transition text-sm text-[#062b1f] placeholder-[#7aa08e]"
                  value={creds.email}
                  onChange={(e) => setCreds({ ...creds, email: e.target.value })}
                />
              </div>
              <div>
                <label className="text-[10px] uppercase font-bold text-[#5d8272] pl-1">Password</label>
                <input
                  required
                  type="password"
                  id="provider-password"
                  placeholder={providerMode === 'REGISTER' ? 'At least 8 characters' : '••••••••'}
                  className="w-full mt-1 bg-white/90 border border-emerald-200 rounded-xl px-4 py-3 outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-200 transition text-sm text-[#062b1f] placeholder-[#7aa08e]"
                  value={creds.password}
                  onChange={(e) => setCreds({ ...creds, password: e.target.value })}
                />
              </div>
              <button
                id="btn-provider-submit"
                type="submit"
                className="w-full py-3.5 btn-forest rounded-xl font-bold uppercase tracking-widest text-xs cursor-pointer mt-1"
              >
                {providerMode === 'LOGIN' ? 'Access Portal' : 'Submit Access Request'}
              </button>
            </form>

            <div className="mt-4 text-center pt-3 border-t border-emerald-100">
              <button
                type="button"
                onClick={() => {
                  setBoard('PROVIDER');
                  setProviderMode(providerMode === 'LOGIN' ? 'REGISTER' : 'LOGIN');
                  setError('');
                  setNotice('');
                }}
                className="text-emerald-800/75 text-[11px] font-bold hover:text-emerald-950 transition uppercase tracking-wider cursor-pointer"
              >
                {providerMode === 'LOGIN' ? 'New Facility? Request Access' : 'Back to Login'}
              </button>
            </div>
          </div>
        </div>
      </div>

      <footer className="mt-10 text-[#5d8272] text-[10px] uppercase tracking-[0.28em] font-bold">
        QuRe Health Governance • Zero-Trust RLS &amp; E2EE
      </footer>
    </div>
  );
};

export default App;

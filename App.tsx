import React, { useState, useEffect, useCallback, useRef, Suspense } from 'react';
import { supabase, isSupabaseConfigured } from './services/supabase';
import { clearDriveCache } from './services/driveService';
import { checkLeakedPassword } from './services/passwordSecurity';
import { UserProfile, UserRole } from './types';
import { ErrorBoundary } from './components/ErrorBoundary';

const PatientDashboard = React.lazy(() => import('./components/PatientDashboard'));
const HospitalDashboard = React.lazy(() => import('./components/HospitalDashboard'));
const AdminDashboard = React.lazy(() => import('./components/AdminDashboard'));

const TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
const WARNING_MS = 60 * 1000; // 60 seconds warning

const ROLE_LABELS: Record<UserRole, string> = {
  [UserRole.PATIENT]: 'Patient Vault',
  [UserRole.HOSPITAL]: 'Clinical Node',
  [UserRole.ADMIN]: 'Governance',
};

const App: React.FC = () => {
  const [user, setUser] = useState<UserProfile | null>(null);
  const userRef = useRef<UserProfile | null>(null);
  const [loading, setLoading] = useState(true);

  // Login state
  const [board, setBoard] = useState<'PATIENT' | 'PROVIDER'>('PATIENT');
  const [providerMode, setProviderMode] = useState<'LOGIN' | 'REGISTER'>('LOGIN');
  const [showPassword, setShowPassword] = useState(false);
  const [creds, setCreds] = useState({ email: '', password: '', hospitalName: '' });
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Idle timeout state (hospital sessions)
  const [lastActive, setLastActive] = useState(Date.now());
  const [showIdleWarning, setShowIdleWarning] = useState(false);
  const [countdown, setCountdown] = useState(60);

  // Smooth short splash (900ms)
  const [showSplash, setShowSplash] = useState(true);
  const [isFadingOut, setIsFadingOut] = useState(false);

  useEffect(() => {
    userRef.current = user;
  }, [user]);

  useEffect(() => {
    const fadeTimer = setTimeout(() => setIsFadingOut(true), 850);
    const removeTimer = setTimeout(() => setShowSplash(false), 1250);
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
    setShowPassword(false);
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

        // Client-side SHA-1 k-anonymity check (sends only first 5 hex chars to HIBP)
        const breach = await checkLeakedPassword(creds.password);
        if (breach.breached) {
          throw new Error(
            `This password appeared in ${breach.count.toLocaleString()} known data breaches. Please choose a unique password.`
          );
        }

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
          <p className="mt-3 text-emerald-800/75 font-bold tracking-[0.38em] uppercase text-[11px]">
            Sovereign Health Vault
          </p>
          <div className="w-40 h-1 bg-emerald-100 rounded-full overflow-hidden mt-6">
            <div className="h-full bg-gradient-to-r from-emerald-500 to-green-400 rounded-full splash-progress" />
          </div>
        </div>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center relative overflow-hidden">
        <div className="ambient-light"><div className="ambient-orb-3"></div></div>
        <div className="relative z-10 glass-panel w-24 h-24 rounded-3xl flex items-center justify-center">
          <img src="/logo.png" alt="QuRe Logo" className="w-12 h-12 object-contain animate-pulse" />
        </div>
        <div className="mt-5 flex items-center gap-2 text-emerald-800 font-bold tracking-[0.24em] uppercase text-[10px] bg-white/80 px-5 py-2 rounded-full border border-emerald-200 backdrop-blur-md shadow-sm">
          <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-ping" />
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

          <nav className="fixed top-0 w-full z-40 px-3 sm:px-6 py-3">
            <div className="max-w-7xl mx-auto glass-card-static rounded-2xl px-4 md:px-5 py-2.5 flex justify-between items-center gap-4">
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-9 h-9 bg-gradient-to-br from-emerald-100 via-green-50 to-lime-50 rounded-xl flex items-center justify-center border border-emerald-200/90 shadow-sm shrink-0">
                  <img src="/logo.png" alt="QuRe Logo" className="w-5 h-5 object-contain" />
                </div>
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="font-serif font-bold text-xl tracking-tight text-[#05281c] leading-none">
                    QuRe
                  </span>
                  <span className="hidden sm:inline-flex items-center gap-1.5 text-[9px] font-bold uppercase tracking-[0.18em] text-emerald-800 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                    {ROLE_LABELS[user.role]}
                    {user.role === UserRole.HOSPITAL && !user.is_verified ? ' • Pending' : ''}
                  </span>
                </div>
              </div>

              <div className="flex items-center gap-3 shrink-0">
                <div className="hidden md:flex items-center gap-2.5 pr-3 border-r border-emerald-200/70">
                  <div className="w-8 h-8 rounded-full bg-gradient-to-br from-emerald-600 to-green-500 text-white text-xs font-serif font-bold flex items-center justify-center shadow-sm">
                    {user.full_name.charAt(0).toUpperCase()}
                  </div>
                  <div className="text-left max-w-[180px]">
                    <p className="font-bold text-xs text-[#05281c] truncate leading-tight">{user.full_name}</p>
                    <p className="text-[10px] text-[#3e6353] truncate leading-tight">{user.email}</p>
                  </div>
                </div>
                <button
                  onClick={() => logout()}
                  title="Sign out"
                  aria-label="Sign out"
                  className="px-3 py-2 rounded-xl flex items-center gap-1.5 bg-white/85 border border-emerald-200 text-[#2e5947] hover:bg-rose-50 hover:text-rose-700 hover:border-rose-200 transition cursor-pointer text-[11px] font-bold uppercase tracking-wider"
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />
                  </svg>
                  <span className="hidden sm:inline">Sign Out</span>
                </button>
              </div>
            </div>
          </nav>

          <main className="pt-22 pb-16 relative z-10 px-3 sm:px-4">
            <Suspense
              fallback={
                <div className="flex flex-col items-center justify-center py-28 gap-3">
                  <div className="w-10 h-10 border-4 border-emerald-200 border-t-emerald-600 rounded-full animate-spin" />
                  <span className="text-[10px] font-bold uppercase tracking-widest text-emerald-800/70">Loading Portal</span>
                </div>
              }
            >
              {user.role === UserRole.PATIENT && <PatientDashboard user={user} />}
              {user.role === UserRole.HOSPITAL && <HospitalDashboard user={user} />}
              {user.role === UserRole.ADMIN && <AdminDashboard user={user} />}
            </Suspense>
          </main>

          {showIdleWarning && (
            <div
              role="dialog"
              aria-modal="true"
              aria-label="Session expiring warning"
              className="fixed inset-0 z-50 flex items-center justify-center bg-emerald-950/30 backdrop-blur-md p-4 animate-enter"
            >
              <div className="glass-panel p-8 rounded-[2rem] max-w-sm w-full text-center border-amber-200">
                <div className="w-14 h-14 rounded-2xl bg-amber-50 border border-amber-200 flex items-center justify-center mx-auto mb-5 text-amber-700">
                  <svg className="w-7 h-7" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                </div>
                <h3 className="text-2xl font-serif font-bold text-[#05281c] mb-2">Session Expiring</h3>
                <p className="text-[#2e5947] text-sm mb-5">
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
                  className="mt-3 text-[#3e6353] text-[11px] font-bold uppercase tracking-widest hover:text-[#05281c] transition cursor-pointer"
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

  // Flagship Split Login Screen
  return (
    <div className="min-h-screen flex flex-col items-center justify-center p-4 py-10 md:py-14 relative z-10">
      <div className="ambient-light"><div className="ambient-orb-3"></div></div>

      {/* Hero Header */}
      <div className="text-center mb-10 max-w-3xl animate-enter">
        <div className="inline-flex items-center gap-2.5 bg-white/85 border border-emerald-200/90 px-4 py-1.5 rounded-full backdrop-blur-md shadow-sm mb-6">
          <img src="/logo.png" alt="QuRe" className="w-4 h-4 object-contain" />
          <span className="text-[11px] font-bold uppercase tracking-[0.2em] text-emerald-800">
            QuRe • Sovereign Health V4.0
          </span>
        </div>
        <h1 className="text-4xl sm:text-5xl md:text-6xl font-serif font-bold text-gradient tracking-tight leading-[1.08] text-balance">
          Your medical records,
          <br className="hidden sm:block" />{' '}
          strictly under your key.
        </h1>
        <p className="text-[#2e5947] text-sm md:text-base mt-4 max-w-xl mx-auto leading-relaxed text-balance">
          Patient-owned Google Drive vault protected with client-side <span className="whitespace-nowrap">AES-256-GCM</span> encryption and single-use rotating QR handshakes.
        </p>

        <div className="flex flex-wrap items-center justify-center gap-2 mt-6">
          {[
            'AES-256-GCM E2EE',
            '60s Single-Use QR',
            'Google Drive Vault',
            'Zero-Trust RLS',
          ].map((tag) => (
            <span
              key={tag}
              className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white/75 border border-emerald-200/75 text-[10px] font-bold uppercase tracking-wider text-emerald-900 shadow-sm"
            >
              <svg className="w-3 h-3 text-emerald-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.4} d="M5 13l4 4L19 7" />
              </svg>
              {tag}
            </span>
          ))}
        </div>
      </div>

      {/* Split Portal Cards */}
      <div className="max-w-5xl w-full grid grid-cols-1 md:grid-cols-2 gap-6 items-stretch animate-enter">
        {/* Patient Access */}
        <div
          id="patient-board"
          onClick={() => {
            setBoard('PATIENT');
            setError('');
          }}
          className={`glass-panel rounded-[2rem] cursor-pointer transition-all duration-300 flex flex-col justify-between ${
            board === 'PATIENT'
              ? 'ring-2 ring-emerald-400/75 bg-white/95 shadow-xl'
              : 'opacity-88 hover:opacity-100'
          }`}
        >
          <div className="h-1.5 w-full bg-gradient-to-r from-emerald-500 via-green-400 to-lime-300" />
          <div className="p-7 md:p-9 flex flex-col flex-1 justify-between">
            <div>
              <div className="flex items-center justify-between mb-6">
                <div className="w-14 h-14 bg-gradient-to-br from-emerald-100 via-green-50 to-lime-100 rounded-2xl flex items-center justify-center text-emerald-800 border border-emerald-200 shadow-sm">
                  <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.7} stroke="currentColor" className="w-7 h-7">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 6a3.75 3.75 0 1 1-7.5 0 3.75 3.75 0 0 1 7.5 0ZM4.501 20.118a7.5 7.5 0 0 1 14.998 0A17.933 17.933 0 0 1 12 21.75c-2.676 0-5.216-.584-7.499-1.632Z" />
                  </svg>
                </div>
                <span className="text-[10px] font-bold uppercase tracking-widest text-emerald-800 bg-emerald-50 border border-emerald-200 px-2.5 py-1 rounded-full">
                  For Patients
                </span>
              </div>

              <h2 className="text-2xl md:text-3xl font-serif font-bold text-[#05281c] mb-2">Patient Vault</h2>
              <p className="text-[#2e5947] text-sm leading-relaxed">
                Keep every lab report, scan, and prescription encrypted in your personal Google Drive and share temporary clinic access only when you approve.
              </p>

              <ul className="mt-6 space-y-2.5 text-xs text-[#2e5947]">
                {[
                  'Encrypted client-side before leaving your device',
                  'Live consent log with instant one-click revoke',
                  'Built-in Gemini Health Concierge grounded in metadata',
                ].map((item) => (
                  <li key={item} className="flex items-start gap-2.5">
                    <span className="w-4 h-4 rounded-full bg-emerald-100 text-emerald-700 flex items-center justify-center shrink-0 mt-0.5">
                      <svg className="w-2.5 h-2.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7" />
                      </svg>
                    </span>
                    <span className="font-medium leading-snug">{item}</span>
                  </li>
                ))}
              </ul>
            </div>

            <div className="space-y-3 mt-8 pt-6 border-t border-emerald-100">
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
                <svg className="w-5 h-5 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
                  <path fill="currentColor" d="M12.24 10.285V14.4h6.806c-.275 1.765-2.056 5.174-6.806 5.174-4.095 0-7.439-3.389-7.439-7.574s3.345-7.574 7.439-7.574c2.33 0 3.891.989 4.785 1.849l3.254-3.138C18.189 1.186 15.479 0 12.24 0c-6.635 0-12 5.365-12 12s5.365 12 12 12c6.926 0 11.52-4.869 11.52-11.726 0-.788-.085-1.39-.189-1.989H12.24z" />
                </svg>
                Continue with Google
              </button>
              <p className="text-center text-[10px] text-[#3e6353] uppercase tracking-widest font-bold">
                OAuth Drive Scope • You Own Your Files
              </p>
            </div>
          </div>
        </div>

        {/* Clinical Node & Governance Access */}
        <div
          id="provider-board"
          onClick={() => {
            setBoard('PROVIDER');
            setError('');
          }}
          className={`glass-panel rounded-[2rem] cursor-pointer transition-all duration-300 flex flex-col justify-between ${
            board === 'PROVIDER'
              ? 'ring-2 ring-emerald-700/55 bg-white/95 shadow-xl'
              : 'opacity-88 hover:opacity-100'
          }`}
        >
          <div className="h-1.5 w-full bg-gradient-to-r from-emerald-900 via-emerald-700 to-emerald-500" />
          <div className="p-7 md:p-9 flex flex-col flex-1 justify-between">
            <div>
              <div className="flex items-center justify-between mb-6">
                <div className="w-14 h-14 bg-gradient-to-br from-emerald-800 to-emerald-600 rounded-2xl flex items-center justify-center text-white shadow-md">
                  <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.7} stroke="currentColor" className="w-7 h-7">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M2.25 21h19.5m-18-18v18m10.5-18v18m6-13.5V21M6.75 6.75h.75m-.75 3h.75m-.75 3h.75m3-6h.75m-.75 3h.75m-.75 3h.75M6.75 21v-3.375c0-.621.504-1.125 1.125-1.125h2.25c.621 0 1.125.504 1.125 1.125V21M3 3h12m-.75 4.5H21m-3.75 3.75h.008v.008h-.008v-.008Zm0 3h.008v.008h-.008v-.008Zm0 3h.008v.008h-.008v-.008Z" />
                  </svg>
                </div>
                <span className="text-[10px] font-bold uppercase tracking-widest text-emerald-950 bg-emerald-100/80 border border-emerald-300/80 px-2.5 py-1 rounded-full">
                  Clinics &amp; Admin
                </span>
              </div>

              <h2 className="text-2xl md:text-3xl font-serif font-bold text-[#05281c] mb-2">Clinical Node</h2>
              <p className="text-[#2e5947] text-sm leading-relaxed mb-5">
                Verified facilities and governance admins. Scan a patient&apos;s expiring QR key for an audited 24-hour consultation session.
              </p>

              {/* Mode Segmented Toggle */}
              <div
                onClick={(e) => e.stopPropagation()}
                className="grid grid-cols-2 bg-emerald-50/90 p-1 rounded-xl border border-emerald-200/80 mb-5"
              >
                <button
                  type="button"
                  onClick={() => {
                    setBoard('PROVIDER');
                    setProviderMode('LOGIN');
                    setError('');
                    setNotice('');
                  }}
                  className={`py-2.5 min-h-[42px] rounded-lg text-[11px] font-bold uppercase tracking-wider transition cursor-pointer ${
                    providerMode === 'LOGIN'
                      ? 'bg-white text-emerald-900 shadow-sm border border-emerald-200/70'
                      : 'text-[#3e6353] hover:text-[#05281c]'
                  }`}
                >
                  Sign In
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setBoard('PROVIDER');
                    setProviderMode('REGISTER');
                    setError('');
                    setNotice('');
                  }}
                  className={`py-2.5 min-h-[42px] rounded-lg text-[11px] font-bold uppercase tracking-wider transition cursor-pointer ${
                    providerMode === 'REGISTER'
                      ? 'bg-white text-emerald-900 shadow-sm border border-emerald-200/70'
                      : 'text-[#3e6353] hover:text-[#05281c]'
                  }`}
                >
                  Request Access
                </button>
              </div>
            </div>

            <div onClick={(e) => e.stopPropagation()}>
              {board === 'PROVIDER' && error && (
                <div className="mb-3 p-3 bg-rose-50 border border-rose-200 rounded-xl text-rose-700 text-xs font-semibold flex items-start gap-2">
                  <svg className="w-4 h-4 shrink-0 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" />
                  </svg>
                  <span>{error}</span>
                </div>
              )}
              {board === 'PROVIDER' && notice && (
                <div className="mb-3 p-3 bg-emerald-50 border border-emerald-200 rounded-xl text-emerald-800 text-xs font-semibold flex items-start gap-2">
                  <svg className="w-4 h-4 shrink-0 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                  <span>{notice}</span>
                </div>
              )}

              <form onSubmit={handleProviderAuth} className="space-y-3">
                {providerMode === 'REGISTER' && (
                  <>
                    <div className="p-2.5 bg-emerald-50/90 border border-emerald-200/80 rounded-xl text-emerald-900 text-[11px] font-medium flex items-start gap-2">
                      <svg className="w-4 h-4 shrink-0 mt-0.5 text-emerald-700" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                      </svg>
                      <span>New clinical nodes remain pending until approved by a QuRe governance administrator. Passwords are screened locally via SHA-1 k-anonymity (only 5 hash characters leave your device).</span>
                    </div>
                    <div>
                      <label htmlFor="provider-hospital-name" className="text-[10px] uppercase font-bold tracking-wider text-[#3e6353] pl-1">
                        Institution Name
                      </label>
                      <input
                        id="provider-hospital-name"
                        name="hospitalName"
                        required
                        type="text"
                        autoComplete="organization"
                        placeholder="e.g. City General Hospital"
                        className="w-full mt-1 field-input rounded-xl px-4 py-3 text-sm"
                        value={creds.hospitalName}
                        onChange={(e) => setCreds({ ...creds, hospitalName: e.target.value })}
                      />
                    </div>
                  </>
                )}
                <div>
                  <label htmlFor="provider-email" className="text-[10px] uppercase font-bold tracking-wider text-[#3e6353] pl-1">
                    Email Address
                  </label>
                  <input
                    id="provider-email"
                    name="email"
                    required
                    type="email"
                    autoComplete="email"
                    placeholder="clinic@hospital.org"
                    className="w-full mt-1 field-input rounded-xl px-4 py-3 text-sm"
                    value={creds.email}
                    onChange={(e) => setCreds({ ...creds, email: e.target.value })}
                  />
                </div>
                <div>
                  <label htmlFor="provider-password" className="text-[10px] uppercase font-bold tracking-wider text-[#3e6353] pl-1">
                    Password
                  </label>
                  <div className="relative mt-1">
                    <input
                      required
                      name="password"
                      type={showPassword ? 'text' : 'password'}
                      id="provider-password"
                      autoComplete={providerMode === 'LOGIN' ? 'current-password' : 'new-password'}
                      placeholder={providerMode === 'REGISTER' ? 'At least 8 characters' : '••••••••'}
                      className="w-full field-input rounded-xl pl-4 pr-11 py-3 text-sm"
                      value={creds.password}
                      onChange={(e) => setCreds({ ...creds, password: e.target.value })}
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((v) => !v)}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-[#3e6353] hover:text-emerald-800 p-1 cursor-pointer"
                    >
                      {showPassword ? (
                        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21" />
                        </svg>
                      ) : (
                        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                        </svg>
                      )}
                    </button>
                  </div>
                </div>
                <button
                  id="btn-provider-submit"
                  type="submit"
                  className="w-full py-3.5 btn-forest rounded-xl font-bold uppercase tracking-widest text-xs cursor-pointer mt-2"
                >
                  {providerMode === 'LOGIN' ? 'Access Portal' : 'Submit Access Request'}
                </button>
              </form>
            </div>
          </div>
        </div>
      </div>

      <footer className="mt-10 flex flex-col sm:flex-row items-center justify-center gap-1.5 sm:gap-3 text-center text-[#3e6353] text-[10px] uppercase tracking-[0.24em] font-bold">
        <span>QuRe Health Governance V4.0</span>
        <span className="hidden sm:inline text-emerald-500">•</span>
        <span>Zero-Trust RLS &amp; Client-Side E2EE</span>
      </footer>
    </div>
  );
};

export default App;

import * as React from 'react';

interface Props {
  children?: React.ReactNode;
}

interface State {
  hasError: boolean;
  error: Error | null;
}

export class ErrorBoundary extends React.Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = {
      hasError: false,
      error: null,
    };
  }

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo) {
    console.error('Uncaught error:', error, errorInfo);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen flex items-center justify-center p-4 text-center relative">
          <div className="ambient-light"><div className="ambient-orb-3"></div></div>
          <div role="alert" className="glass-panel p-10 rounded-[2rem] border-rose-200 max-w-lg w-full relative z-10">
            <div className="w-16 h-16 mx-auto mb-5 rounded-2xl bg-rose-50 border border-rose-200 flex items-center justify-center text-rose-600">
              <svg className="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" />
              </svg>
            </div>
            <h1 className="text-3xl font-serif font-bold text-[#05281c] mb-2">Interface Interrupted</h1>
            <p className="text-[#2e5947] text-sm mb-6 leading-relaxed">
              The portal encountered an unexpected runtime error. Reload to restore your encrypted session.
            </p>
            <div className="bg-emerald-50/80 p-4 rounded-xl text-rose-700 text-xs font-mono mb-6 text-left overflow-auto max-h-32 border border-rose-200/70">
              {this.state.error?.message || 'Unknown error'}
            </div>
            <button
              onClick={() => window.location.reload()}
              className="w-full py-3.5 btn-gradient rounded-xl text-xs font-bold uppercase tracking-[0.18em] cursor-pointer"
            >
              Reload Portal
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import type { UserDTO } from '@flowera/shared';
import { Squircle } from '../components/Squircle';
import { ThemeIcon } from '../components/Icons';
import { ApiError, apiFetch } from '../lib/api';
import { useTheme } from '../lib/theme';
import '../styles/auth.css';

type AuthMode = 'signin' | 'signup' | 'forgot';
type ProviderKey = 'google' | 'apple' | 'github' | 'microsoft';

const PROVIDERS: Array<{ id: ProviderKey; label: string; envHint: string; glyph: ReactNode }> = [
  {
    id: 'google',
    label: 'Google',
    envHint: 'GOOGLE_CLIENT_ID & GOOGLE_CLIENT_SECRET',
    glyph: (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <path d="M20.5 12.2H12v3.4h4.9a4.6 4.6 0 0 1-4.9 3.6 5.2 5.2 0 1 1 3.5-9l2.5-2.5A8.7 8.7 0 1 0 12 20.7c4.8 0 8.5-3.4 8.5-8.5Z" />
      </svg>
    ),
  },
  {
    id: 'apple',
    label: 'Apple',
    envHint: 'APPLE_CLIENT_ID, APPLE_TEAM_ID, APPLE_KEY_ID & APPLE_PRIVATE_KEY',
    glyph: (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M16.7 12.7c0-2.1 1.7-3.2 1.8-3.3-1-1.4-2.5-1.6-3-1.7-1.3-.1-2.5.8-3.2.8-.7 0-1.7-.8-2.8-.8-1.4 0-2.8.8-3.5 2.1-1.5 2.6-.4 6.5 1.1 8.6.7 1 1.6 2.2 2.7 2.1 1.1 0 1.5-.7 2.8-.7 1.3 0 1.7.7 2.8.7 1.2 0 1.9-1 2.6-2.1.8-1.2 1.2-2.4 1.2-2.5-.1 0-2.5-.9-2.5-3.2ZM14.6 6.3c.6-.7 1-1.7.9-2.7-.9 0-1.9.6-2.5 1.3-.5.6-1 1.6-.9 2.6 1 .1 1.9-.5 2.5-1.2Z" />
      </svg>
    ),
  },
  {
    id: 'github',
    label: 'GitHub',
    envHint: 'GITHUB_CLIENT_ID & GITHUB_CLIENT_SECRET',
    glyph: (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M15 21v-3.5c0-1 .1-1.4-.5-2 2.8-.3 5.5-1.4 5.5-6a4.6 4.6 0 0 0-1.3-3.2 4.2 4.2 0 0 0-.1-3.2s-1.1-.3-3.5 1.3a12.3 12.3 0 0 0-6.2 0C6.5 2.8 5.4 3.1 5.4 3.1a4.2 4.2 0 0 0-.1 3.2A4.6 4.6 0 0 0 4 9.5c0 4.6 2.7 5.7 5.5 6-.6.6-.6 1.2-.5 2V21" />
        <path d="M9 18c-4.5 1.5-5-2.5-7-3" />
      </svg>
    ),
  },
  {
    id: 'microsoft',
    label: 'Microsoft',
    envHint: 'MICROSOFT_CLIENT_ID & MICROSOFT_CLIENT_SECRET',
    glyph: (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <rect x="3.5" y="3.5" width="7.5" height="7.5" />
        <rect x="13" y="3.5" width="7.5" height="7.5" />
        <rect x="3.5" y="13" width="7.5" height="7.5" />
        <rect x="13" y="13" width="7.5" height="7.5" />
      </svg>
    ),
  },
];

export function AuthPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { dark, toggle } = useTheme();

  const planParam = params.get('plan')?.toUpperCase() ?? null;
  const initialMode: AuthMode = params.get('mode') === 'signin' ? 'signin' : planParam ? 'signup' : 'signin';

  const [mode, setMode] = useState<AuthMode>(initialMode);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(params.get('error'));
  const [info, setInfo] = useState<string | null>(null);
  const [oauthState, setOauthState] = useState<Record<ProviderKey, boolean>>({
    google: false,
    apple: false,
    github: false,
    microsoft: false,
  });

  useEffect(() => {
    let active = true;
    apiFetch<{ user: UserDTO; auth: { viaSession: boolean } }>('/api/auth/me')
      .then((r) => {
        if (active && r.auth.viaSession) navigate('/platform', { replace: true });
      })
      .catch(() => {});

    apiFetch<{ providers: Record<ProviderKey, boolean> }>('/api/auth/providers')
      .then((r) => {
        if (active && r.providers) setOauthState(r.providers);
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, [navigate]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setInfo(null);
    setBusy(true);
    try {
      if (mode === 'forgot') {
        await apiFetch('/api/auth/password/forgot', {
          method: 'POST',
          body: JSON.stringify({ email }),
        });
        setInfo('If an account exists for that email, a 30-minute reset link has been dispatched (check server logs in local dev when SMTP_URL is unset).');
      } else if (mode === 'signup') {
        await apiFetch<{ user: UserDTO }>('/api/auth/register', {
          method: 'POST',
          body: JSON.stringify({ email, password, displayName, plan: planParam }),
        });
        navigate('/platform', { replace: true });
      } else {
        await apiFetch<{ user: UserDTO }>('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ email, password, plan: planParam }),
        });
        navigate('/platform', { replace: true });
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Authentication request failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-shell">
      <header className="auth-top">
        <Link to="/" className="wordmark">
          <span>FlowEra</span>
          <span className="wordmark__dot" aria-hidden="true" />
        </Link>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <Link to="/pair" className="btn btn--sm btn--ghost">
            Pair a Device Code
          </Link>
          <button type="button" className="icon-btn" onClick={toggle} aria-label="Toggle color theme">
            <ThemeIcon dark={dark} />
          </button>
        </div>
      </header>

      <main className="auth-main">
        <div className="auth-card-wrap">
          <Squircle variant="glass">
            <div className="sq__content" style={{ padding: 32, gap: 22 }}>
              <div style={{ display: 'grid', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span className="eyebrow">Identity &amp; Mesh Access</span>
                  {planParam && (
                    <span className="badge">
                      Plan: {planParam}
                    </span>
                  )}
                </div>
                <h1 style={{ fontSize: 28 }}>
                  {mode === 'signup' ? 'Create your FlowEra ID' : mode === 'forgot' ? 'Reset password' : 'Sign in to FlowEra'}
                </h1>
              </div>

              {mode !== 'forgot' && (
                <div className="auth-tabs" role="tablist" aria-label="Authentication mode">
                  <button
                    type="button"
                    role="tab"
                    className="auth-tab"
                    aria-selected={mode === 'signin'}
                    onClick={() => { setMode('signin'); setError(null); setInfo(null); }}
                  >
                    Sign In
                  </button>
                  <button
                    type="button"
                    role="tab"
                    className="auth-tab"
                    aria-selected={mode === 'signup'}
                    onClick={() => { setMode('signup'); setError(null); setInfo(null); }}
                  >
                    Create Account
                  </button>
                </div>
              )}

              {error && (
                <div className="notice notice--alert" role="alert">
                  <span>{error}</span>
                </div>
              )}
              {info && (
                <div className="notice" role="status">
                  <span>{info}</span>
                </div>
              )}

              <form className="auth-form" onSubmit={handleSubmit}>
                {mode === 'signup' && (
                  <div className="field">
                    <label htmlFor="fx-name">Display name</label>
                    <input
                      id="fx-name"
                      className="input"
                      type="text"
                      autoComplete="name"
                      placeholder="Ada Lovelace"
                      value={displayName}
                      onChange={(e) => setDisplayName(e.target.value)}
                    />
                  </div>
                )}

                <div className="field">
                  <label htmlFor="fx-email">Email address</label>
                  <input
                    id="fx-email"
                    className="input"
                    type="email"
                    required
                    autoComplete="email"
                    placeholder="name@domain.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </div>

                {mode !== 'forgot' && (
                  <div className="field">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
                      <label htmlFor="fx-password">Password</label>
                      {mode === 'signin' && (
                        <button
                          type="button"
                          onClick={() => { setMode('forgot'); setError(null); setInfo(null); }}
                          style={{ background: 'none', border: 0, padding: 0, fontSize: 12, color: 'var(--ink-65)', cursor: 'pointer', textDecoration: 'underline' }}
                        >
                          Forgot password?
                        </button>
                      )}
                    </div>
                    <input
                      id="fx-password"
                      className="input"
                      type="password"
                      required
                      minLength={mode === 'signup' ? 10 : 1}
                      autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
                      placeholder={mode === 'signup' ? 'Minimum 10 characters' : 'Enter password'}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                    {mode === 'signup' && (
                      <span className="pw-hint">
                        Hashed with Argon2id. Minimum 10 characters combining at least three of uppercase, lowercase, digits, and symbols.
                      </span>
                    )}
                  </div>
                )}

                <button type="submit" className="btn btn--solid btn--block" disabled={busy}>
                  {busy ? <span className="spinner" /> : <span className="dot" />}
                  <span>
                    {mode === 'signup' ? 'Create Account & Continue' : mode === 'forgot' ? 'Send Reset Link' : 'Sign In'}
                  </span>
                </button>

                {mode === 'forgot' && (
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    onClick={() => { setMode('signin'); setError(null); setInfo(null); }}
                  >
                    Back to Sign In
                  </button>
                )}
              </form>

              {mode !== 'forgot' && (
                <>
                  <div className="divider-line">OAuth 2.0 / OIDC</div>
                  <div className="oauth-grid">
                    {PROVIDERS.map((p) => {
                      const enabled = oauthState[p.id];
                      const href = `/api/auth/oauth/${p.id}${planParam ? `?plan=${encodeURIComponent(planParam)}` : ''}`;
                      if (enabled) {
                        return (
                          <a key={p.id} href={href} className="oauth-btn">
                            <span className="oauth-btn__left">
                              {p.glyph}
                              <span>{p.label}</span>
                            </span>
                            <span className="oauth-tag">OIDC</span>
                          </a>
                        );
                      }
                      return (
                        <button
                          key={p.id}
                          type="button"
                          className="oauth-btn"
                          aria-disabled="true"
                          title={`Set ${p.envHint} in .env to enable ${p.label} OAuth`}
                          onClick={() => setInfo(`${p.label} OAuth is not configured on this server. Set ${p.envHint} in .env to activate.`)}
                        >
                          <span className="oauth-btn__left">
                            {p.glyph}
                            <span>{p.label}</span>
                          </span>
                          <span className="oauth-tag">Not configured</span>
                        </button>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          </Squircle>
        </div>
      </main>

      <footer className="auth-foot">
        <span>HttpOnly SameSite=Lax sessions · Argon2id · ECDH P-256 E2EE</span>
        <Link to="/" className="muted">Return to Overview</Link>
      </footer>
    </div>
  );
}

export function PasswordResetPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const token = params.get('token') ?? '';
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await apiFetch('/api/auth/password/reset', {
        method: 'POST',
        body: JSON.stringify({ token, password }),
      });
      navigate('/platform', { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not reset password.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-shell">
      <header className="auth-top">
        <Link to="/" className="wordmark">
          <span>FlowEra</span>
          <span className="wordmark__dot" aria-hidden="true" />
        </Link>
      </header>
      <main className="auth-main">
        <div className="auth-card-wrap">
          <Squircle variant="glass">
            <div className="sq__content" style={{ padding: 32, gap: 20 }}>
              <span className="eyebrow">Credential Recovery</span>
              <h1 style={{ fontSize: 26 }}>Choose a new password</h1>
              {error && <div className="notice notice--alert">{error}</div>}
              <form className="auth-form" onSubmit={onSubmit}>
                <div className="field">
                  <label htmlFor="fx-new-pw">New password</label>
                  <input
                    id="fx-new-pw"
                    className="input"
                    type="password"
                    required
                    minLength={10}
                    autoComplete="new-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                  <span className="pw-hint">Minimum 10 characters across at least 3 character classes.</span>
                </div>
                <button type="submit" className="btn btn--solid btn--block" disabled={busy || !token}>
                  {busy ? <span className="spinner" /> : <span className="dot" />}
                  <span>Update Password &amp; Sign In</span>
                </button>
              </form>
            </div>
          </Squircle>
        </div>
      </main>
      <footer className="auth-foot">
        <Link to="/auth" className="muted">Back to Sign In</Link>
      </footer>
    </div>
  );
}

import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import QRCode from 'qrcode';
import type { DeviceDTO } from '@flowera/shared';
import { Squircle } from '../components/Squircle';
import { CheckIcon, OsIcon, ThemeIcon } from '../components/Icons';
import { ApiError, apiFetch } from '../lib/api';
import { detectCapabilities, detectLocalDeviceMeta } from '../lib/deviceMeta';
import { preparePendingIdentity } from '../lib/keystore';
import { useTheme } from '../lib/theme';
import '../styles/auth.css';

export function PairPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { dark, toggle } = useTheme();

  const urlToken = params.get('token') ?? '';
  const detected = detectLocalDeviceMeta();

  const [mode, setMode] = useState<'code' | 'showqr'>('code');
  const [deviceName, setDeviceName] = useState(detected.name);
  const [code, setCode] = useState('');
  const [tokenAccount, setTokenAccount] = useState<string | null>(null);
  const [tokenExpires, setTokenExpires] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pairedFingerprint, setPairedFingerprint] = useState<string | null>(null);

  // Reverse QR request state (when this new device displays a QR for an authenticated device to scan)
  const [reverseQr, setReverseQr] = useState<{ qrDataUrl: string; claimSecret: string; fingerprint: string; pendingCommit: (id: string) => Promise<void> } | null>(null);

  useEffect(() => {
    if (!urlToken) return;
    apiFetch<{ valid: boolean; accountName: string | null; expiresIn: number }>(`/api/pairing/inspect?token=${encodeURIComponent(urlToken)}`)
      .then((r) => {
        setTokenAccount(r.accountName);
        setTokenExpires(r.expiresIn);
      })
      .catch((err) => {
        setError(err instanceof ApiError ? err.message : 'This pairing link has expired.');
      });
  }, [urlToken]);

  const formatCodeInput = (val: string) => {
    const digits = val.replace(/\D/g, '').slice(0, 8);
    return digits.length > 4 ? `${digits.slice(0, 4)}-${digits.slice(4)}` : digits;
  };

  const handleComplete = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const pending = await preparePendingIdentity();
      const caps = detectCapabilities();
      const res = await apiFetch<{ device: DeviceDTO; fingerprint: string }>('/api/pairing/complete', {
        method: 'POST',
        body: JSON.stringify({
          ...(urlToken ? { token: urlToken } : { code }),
          name: deviceName.trim() || detected.name,
          osFamily: detected.osFamily,
          deviceType: detected.deviceType,
          clientMode: 'WEB_PWA',
          publicKeyJwk: pending.publicKeyJwk,
          capabilities: caps,
        }),
      });
      await pending.commit(res.device.id);
      setPairedFingerprint(res.fingerprint);
      setTimeout(() => navigate('/platform', { replace: true }), 800);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Pairing failed.');
    } finally {
      setBusy(false);
    }
  };

  // Start reverse QR join request & poll claim
  useEffect(() => {
    if (mode !== 'showqr' || urlToken) return;
    let active = true;
    let pollTimer: ReturnType<typeof setInterval> | null = null;

    (async () => {
      try {
        const pending = await preparePendingIdentity();
        const caps = detectCapabilities();
        const req = await apiFetch<{ requestToken: string; claimSecret: string; qrUrl: string; fingerprint: string }>('/api/pairing/request', {
          method: 'POST',
          body: JSON.stringify({
            name: deviceName.trim() || detected.name,
            osFamily: detected.osFamily,
            deviceType: detected.deviceType,
            clientMode: 'WEB_PWA',
            publicKeyJwk: pending.publicKeyJwk,
            capabilities: caps,
          }),
        });
        const qrDataUrl = await QRCode.toDataURL(req.qrUrl, {
          margin: 1,
          width: 220,
          color: { dark: '#141517', light: '#F4F3EF' },
        });
        if (!active) return;
        setReverseQr({ qrDataUrl, claimSecret: req.claimSecret, fingerprint: req.fingerprint, pendingCommit: pending.commit });

        pollTimer = setInterval(async () => {
          try {
            const claim = await apiFetch<{ status: 'PENDING' | 'APPROVED'; deviceId?: string }>('/api/pairing/request/claim', {
              method: 'POST',
              body: JSON.stringify({ claimSecret: req.claimSecret }),
            });
            if (claim.status === 'APPROVED' && claim.deviceId) {
              if (pollTimer) clearInterval(pollTimer);
              await pending.commit(claim.deviceId);
              setPairedFingerprint(req.fingerprint);
              setTimeout(() => navigate('/platform', { replace: true }), 700);
            }
          } catch { /* ignore transient */ }
        }, 2000);
      } catch (err) {
        if (active) setError(err instanceof ApiError ? err.message : 'Could not generate join QR.');
      }
    })();

    return () => {
      active = false;
      if (pollTimer) clearInterval(pollTimer);
    };
  }, [detected.deviceType, detected.name, detected.osFamily, deviceName, mode, navigate, urlToken]);

  return (
    <div className="auth-shell">
      <header className="auth-top">
        <Link to="/" className="wordmark">
          <span>FlowEra</span>
          <span className="wordmark__dot" aria-hidden="true" />
        </Link>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <Link to="/platform" className="btn btn--sm btn--ghost">Dashboard</Link>
          <button type="button" className="icon-btn" onClick={toggle} aria-label="Toggle color theme">
            <ThemeIcon dark={dark} />
          </button>
        </div>
      </header>

      <main className="auth-main">
        <div className="auth-card-wrap">
          <Squircle variant="glass">
            <div className="sq__content" style={{ padding: 32, gap: 20 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="eyebrow">ECDH P-256 Mesh Onboarding</span>
                <span className="badge">
                  <OsIcon os={detected.osFamily} size={13} />
                  <span>{detected.osFamily.replace('APPLE_', '')}</span>
                </span>
              </div>

              <h1 style={{ fontSize: 28 }}>
                {urlToken ? 'Confirm Device Pairing' : 'Join a FlowEra Mesh'}
              </h1>

              {tokenAccount && (
                <div className="notice">
                  <span>
                    Joining <strong>{tokenAccount}</strong>’s FlowEra mesh
                    {tokenExpires ? ` (expires in ${Math.max(1, Math.ceil(tokenExpires / 60))}m)` : ''}.
                  </span>
                </div>
              )}

              {!urlToken && (
                <div className="auth-tabs" role="tablist">
                  <button type="button" role="tab" className="auth-tab" aria-selected={mode === 'code'} onClick={() => setMode('code')}>
                    Enter 8-Digit Code
                  </button>
                  <button type="button" role="tab" className="auth-tab" aria-selected={mode === 'showqr'} onClick={() => setMode('showqr')}>
                    Show QR to Scan
                  </button>
                </div>
              )}

              {error && <div className="notice notice--alert">{error}</div>}

              {pairedFingerprint ? (
                <div className="notice" style={{ alignItems: 'center' }}>
                  <CheckIcon size={18} />
                  <div>
                    <strong>Device paired &amp; verified.</strong>
                    <div className="mono" style={{ fontSize: 12, marginTop: 2 }}>
                      Key fingerprint: {pairedFingerprint}. Opening mesh…
                    </div>
                  </div>
                </div>
              ) : mode === 'code' || urlToken ? (
                <form className="auth-form" onSubmit={handleComplete}>
                  <div className="field">
                    <label htmlFor="pair-device-name">This device’s name</label>
                    <input
                      id="pair-device-name"
                      className="input"
                      type="text"
                      required
                      maxLength={64}
                      value={deviceName}
                      onChange={(e) => setDeviceName(e.target.value)}
                    />
                  </div>

                  {!urlToken && (
                    <div className="field">
                      <label htmlFor="pair-8digit">8-Digit Pairing Code</label>
                      <input
                        id="pair-8digit"
                        className="input mono tnum"
                        type="text"
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        placeholder="4829-1074"
                        required
                        style={{ fontSize: 22, letterSpacing: '0.08em', textAlign: 'center' }}
                        value={code}
                        onChange={(e) => setCode(formatCodeInput(e.target.value))}
                      />
                    </div>
                  )}

                  <button type="submit" className="btn btn--solid btn--block" disabled={busy || (!urlToken && code.replace(/\D/g, '').length !== 8)}>
                    {busy ? <span className="spinner" /> : <span className="dot" />}
                    <span>Generate ECDH Key &amp; Pair Device</span>
                  </button>
                </form>
              ) : (
                <div style={{ display: 'grid', gap: 14, justifyItems: 'center', textAlign: 'center' }}>
                  {reverseQr ? (
                    <>
                      <img src={reverseQr.qrDataUrl} alt="Join request QR code" width={210} height={210} style={{ borderRadius: 14, border: 'var(--hairline)' }} />
                      <div className="mono" style={{ fontSize: 12 }}>
                        Key Fingerprint: <strong>{reverseQr.fingerprint}</strong>
                      </div>
                      <p className="muted" style={{ fontSize: 13 }}>
                        On an already signed-in device, click the <strong>+</strong> button → <strong>Scan QR with Camera</strong> to approve this device.
                      </p>
                    </>
                  ) : (
                    <div className="mono muted" style={{ padding: 32, fontSize: 13 }}>Generating P-256 keypair…</div>
                  )}
                </div>
              )}
            </div>
          </Squircle>
        </div>
      </main>

      <footer className="auth-foot">
        <span>Private ECDH P-256 key stays non-extractable in IndexedDB</span>
        <Link to="/auth" className="muted">Sign in with account instead</Link>
      </footer>
    </div>
  );
}

export function PairApprovePage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const reqToken = params.get('req') ?? '';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const approve = async () => {
    setBusy(true);
    setError(null);
    try {
      await apiFetch('/api/pairing/approve', {
        method: 'POST',
        body: JSON.stringify({ requestToken: reqToken }),
      });
      setDone(true);
      setTimeout(() => navigate('/platform', { replace: true }), 800);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        navigate('/auth', { replace: true });
        return;
      }
      setError(err instanceof ApiError ? err.message : 'Approval failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-shell">
      <header className="auth-top">
        <Link to="/platform" className="wordmark">
          <span>FlowEra</span>
          <span className="wordmark__dot" />
        </Link>
      </header>
      <main className="auth-main">
        <div className="auth-card-wrap">
          <Squircle variant="glass">
            <div className="sq__content" style={{ padding: 32, gap: 18 }}>
              <span className="eyebrow">Approve Device Join Request</span>
              <h1 style={{ fontSize: 26 }}>Add this device to your mesh?</h1>
              {error && <div className="notice notice--alert">{error}</div>}
              {done ? (
                <div className="notice"><CheckIcon size={16} /><span>Approved! Redirecting to dashboard…</span></div>
              ) : (
                <button type="button" className="btn btn--solid btn--block" disabled={busy || !reqToken} onClick={approve}>
                  {busy ? <span className="spinner" /> : <span className="dot" />}
                  <span>Approve &amp; Bind Public Key</span>
                </button>
              )}
            </div>
          </Squircle>
        </div>
      </main>
    </div>
  );
}

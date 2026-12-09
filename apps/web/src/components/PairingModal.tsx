import { useCallback, useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import type { PairingStatus } from '@flowera/shared';
import { Squircle } from './Squircle';
import { CheckIcon, CloseIcon } from './Icons';
import { ApiError, apiFetch } from '../lib/api';
import { useMesh } from '../lib/mesh';

interface CreatedPairing {
  pairingId: string;
  status: PairingStatus;
  qrUrl: string;
  code: string;
  expiresAt: string;
  ttlSeconds: number;
}

export function PairingModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { pairingEvents, refreshDevices } = useMesh();
  const [tab, setTab] = useState<'generate' | 'scan'>('generate');
  const [session, setSession] = useState<CreatedPairing | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [status, setStatus] = useState<PairingStatus>('CREATED');
  const [fingerprint, setFingerprint] = useState<string | null>(null);
  const [secondsLeft, setSecondsLeft] = useState<number>(300);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);

  const sessionIdRef = useRef<string | null>(null);
  sessionIdRef.current = session?.pairingId ?? null;

  const generateSession = useCallback(async (replacesId?: string | null) => {
    setBusy(true);
    setError(null);
    setStatus('CREATED');
    setFingerprint(null);
    try {
      const created = await apiFetch<CreatedPairing>('/api/pairing/create', {
        method: 'POST',
        body: JSON.stringify(replacesId ? { replaces: replacesId } : {}),
      });
      setSession(created);
      setStatus('AWAITING_PEER');
      setSecondsLeft(Math.max(0, Math.round((new Date(created.expiresAt).getTime() - Date.now()) / 1000)));
      const dataUrl = await QRCode.toDataURL(created.qrUrl, {
        margin: 1,
        width: 224,
        errorCorrectionLevel: 'M',
        color: { dark: '#141517', light: '#F4F3EF' },
      });
      setQrDataUrl(dataUrl);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not create pairing token.');
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setTab('generate');
    void generateSession(null);
  }, [generateSession, open]);

  // Live countdown timer
  useEffect(() => {
    if (!open || !session || status === 'PAIRED_ACTIVE' || status === 'EXPIRED' || status === 'REVOKED') return;
    const iv = setInterval(() => {
      const rem = Math.max(0, Math.round((new Date(session.expiresAt).getTime() - Date.now()) / 1000));
      setSecondsLeft(rem);
      if (rem <= 0) setStatus('EXPIRED');
    }, 1000);
    return () => clearInterval(iv);
  }, [open, session, status]);

  // Listen for live WebSocket state transitions on this pairing session
  useEffect(() => {
    if (!pairingEvents || !session || pairingEvents.pairingId !== session.pairingId) return;
    setStatus(pairingEvents.status);
    if (pairingEvents.fingerprint) setFingerprint(pairingEvents.fingerprint);
    if (pairingEvents.status === 'PAIRED_ACTIVE') {
      void refreshDevices();
      const t = setTimeout(() => onClose(), 1100);
      return () => clearTimeout(t);
    }
  }, [onClose, pairingEvents, refreshDevices, session]);

  // Optional camera QR scanner tab (html5-qrcode)
  useEffect(() => {
    if (!open || tab !== 'scan') return;
    let cancelled = false;
    let scannerInstance: { stop: () => Promise<void>; clear: () => void } | null = null;

    (async () => {
      try {
        const { Html5Qrcode } = await import('html5-qrcode');
        if (cancelled) return;
        const qr = new Html5Qrcode('fx-camera-reader');
        scannerInstance = qr;
        await qr.start(
          { facingMode: 'environment' },
          { fps: 10, qrbox: { width: 220, height: 220 } },
          async (decodedText) => {
            try {
              const u = new URL(decodedText);
              const reqToken = u.searchParams.get('req');
              const pairToken = u.searchParams.get('token');
              if (reqToken) {
                await qr.stop().catch(() => {});
                await apiFetch('/api/pairing/approve', {
                  method: 'POST',
                  body: JSON.stringify({ requestToken: reqToken }),
                });
                await refreshDevices();
                onClose();
              } else if (pairToken) {
                await qr.stop().catch(() => {});
                window.location.href = `/pair?token=${encodeURIComponent(pairToken)}`;
              }
            } catch (e) {
              setError(e instanceof ApiError ? e.message : 'Scanned QR code is not an active FlowEra pairing token.');
            }
          },
          () => {},
        );
      } catch {
        if (!cancelled) {
          setError('Camera unavailable or permission denied. Use the QR / 8-Digit Code tab instead.');
        }
      }
    })();

    return () => {
      cancelled = true;
      if (scannerInstance) {
        scannerInstance.stop().catch(() => {}).finally(() => {
          try { scannerInstance?.clear(); } catch { /* ignore */ }
        });
      }
    };
  }, [onClose, open, refreshDevices, tab]);

  if (!open) return null;

  const mins = String(Math.floor(secondsLeft / 60)).padStart(2, '0');
  const secs = String(secondsLeft % 60).padStart(2, '0');

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Pair a new device"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-card">
        <Squircle variant="glass">
          <div className="sq__content" style={{ padding: 28, gap: 20 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
              <div>
                <span className="eyebrow">Cryptographic Pairing Engine</span>
                <h2 style={{ fontSize: 22, marginTop: 4 }}>Connect a Device</h2>
              </div>
              <button type="button" className="icon-btn" onClick={onClose} aria-label="Close pairing dialog">
                <CloseIcon />
              </button>
            </div>

            <div className="auth-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                className="auth-tab"
                aria-selected={tab === 'generate'}
                onClick={() => { setTab('generate'); setError(null); }}
              >
                QR &amp; 8-Digit Code
              </button>
              <button
                type="button"
                role="tab"
                className="auth-tab"
                aria-selected={tab === 'scan'}
                onClick={() => { setTab('scan'); setError(null); }}
              >
                Scan QR with Camera
              </button>
            </div>

            {error && <div className="notice notice--alert">{error}</div>}

            {tab === 'generate' ? (
              <div style={{ display: 'grid', gap: 18 }}>
                <div className="pair-grid">
                  <div className="pair-qr-box">
                    {qrDataUrl && status !== 'EXPIRED' ? (
                      <img src={qrDataUrl} alt="Scannable FlowEra device pairing QR code" width={196} height={196} style={{ borderRadius: 12 }} />
                    ) : (
                      <div className="mono muted" style={{ width: 196, height: 196, display: 'grid', placeItems: 'center', fontSize: 12 }}>
                        {busy ? 'Generating token…' : 'Token expired'}
                      </div>
                    )}
                  </div>

                  <div style={{ display: 'grid', gap: 12, alignContent: 'space-between' }}>
                    <div>
                      <div className="eyebrow">8-Digit Single-Use Code</div>
                      <div className="mono tnum" style={{ fontSize: 30, fontWeight: 600, letterSpacing: '0.04em', marginTop: 6 }}>
                        {session ? session.code : '---- ----'}
                      </div>
                      <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="btn btn--xs"
                          disabled={!session}
                          onClick={async () => {
                            if (!session) return;
                            await navigator.clipboard.writeText(session.code).catch(() => {});
                            setCopiedCode(true);
                            setTimeout(() => setCopiedCode(false), 1800);
                          }}
                        >
                          {copiedCode ? <CheckIcon size={13} /> : null}
                          <span>{copiedCode ? 'Copied' : 'Copy Code'}</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn--xs"
                          disabled={busy}
                          onClick={() => void generateSession(sessionIdRef.current)}
                        >
                          <span>Regenerate Code</span>
                        </button>
                      </div>
                    </div>

                    <div style={{ display: 'grid', gap: 6 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }} className="mono">
                        <span className="muted">State: <strong style={{ color: 'var(--ink)' }}>{status}</strong></span>
                        <span className="tnum">{mins}:{secs}</span>
                      </div>
                      {fingerprint && (
                        <div className="mono" style={{ fontSize: 12 }}>
                          ECDH Key Fingerprint: <strong>{fingerprint}</strong>
                        </div>
                      )}
                      <p className="muted" style={{ fontSize: 13 }}>
                        Scan the QR code with any phone/tablet camera, or open <span className="mono">{window.location.origin}/pair</span> on the target device and enter the 8-digit code.
                      </p>
                    </div>
                  </div>
                </div>

                {/* Companion Agent CLI one-liner */}
                <div className="hairline" style={{ borderRadius: 12, padding: '10px 14px', background: 'var(--ink-06)', display: 'grid', gap: 4 }}>
                  <span className="eyebrow">Native Companion Agent (macOS · Windows · Linux)</span>
                  <code className="mono" style={{ fontSize: 12, overflowX: 'auto' }}>
                    npm run agent -- pair {session ? session.code : 'XXXX-XXXX'} --server {window.location.origin}
                  </code>
                </div>
              </div>
            ) : (
              <div style={{ display: 'grid', gap: 12 }}>
                <div
                  id="fx-camera-reader"
                  style={{
                    width: '100%',
                    minHeight: 250,
                    borderRadius: 16,
                    overflow: 'hidden',
                    border: 'var(--hairline)',
                    background: 'var(--ink-06)',
                  }}
                />
                <p className="muted" style={{ fontSize: 13 }}>
                  Point your camera at a FlowEra Join-Request QR code displayed on another device at <span className="mono">/pair</span>.
                </p>
              </div>
            )}
          </div>
        </Squircle>
      </div>
    </div>
  );
}

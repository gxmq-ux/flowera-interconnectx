import { useEffect, useState } from 'react';
import { Link, Navigate } from 'react-router-dom';
import { publicKeyFingerprint } from '@flowera/shared';
import { Squircle } from '../components/Squircle';
import {
  CloseIcon,
  OsIcon,
  osLabel,
  PlusIcon,
  SidebarToggleIcon,
  ThemeIcon,
} from '../components/Icons';
import { PairingModal } from '../components/PairingModal';
import { DeviceModules } from '../components/DeviceModules';
import { MeshProvider, useMesh } from '../lib/mesh';
import { useTheme } from '../lib/theme';
import '../styles/platform.css';

function PlatformInner() {
  const {
    loading,
    unauthenticated,
    user,
    devices,
    currentDeviceId,
    selectedDeviceId,
    setSelectedDeviceId,
    socketConnected,
    latencyByDevice,
    incomingMediaPrompt,
    respondIncomingMedia,
    toasts,
    dismissToast,
    registerCurrentBrowser,
    renameDevice,
    pingDevice,
    signOut,
  } = useMesh();

  const { dark, toggle } = useTheme();

  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('fx:sidebar-collapsed') === 'true';
    } catch {
      return false;
    }
  });
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [pairingOpen, setPairingOpen] = useState(false);
  const [agentModalOpen, setAgentModalOpen] = useState(false);
  const [registerBusy, setRegisterBusy] = useState(false);
  const [registerErr, setRegisterErr] = useState<string | null>(null);

  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [selectedFingerprint, setSelectedFingerprint] = useState<string>('');

  const selectedDevice = devices.find((d) => d.id === selectedDeviceId) ?? null;

  useEffect(() => {
    if (!selectedDevice) {
      setSelectedFingerprint('');
      return;
    }
    setEditingName(false);
    setDraftName(selectedDevice.name);
    publicKeyFingerprint(selectedDevice.publicKeyJwk)
      .then(setSelectedFingerprint)
      .catch(() => setSelectedFingerprint(''));
  }, [selectedDevice]);

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('fx:sidebar-collapsed', String(next));
      } catch { /* ignore */ }
      return next;
    });
  };

  if (loading) {
    return (
      <div style={{ minHeight: '100dvh', display: 'grid', placeItems: 'center' }}>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 12 }} className="mono muted">
          <span className="spinner" />
          <span>Authenticating mesh session…</span>
        </div>
      </div>
    );
  }

  if (unauthenticated || !user) {
    return <Navigate to="/auth" replace />;
  }

  const handleRegisterCurrent = async () => {
    setRegisterBusy(true);
    setRegisterErr(null);
    try {
      await registerCurrentBrowser();
    } catch (err) {
      setRegisterErr(err instanceof Error ? err.message : 'Could not register this browser.');
    } finally {
      setRegisterBusy(false);
    }
  };

  const latency = selectedDevice ? latencyByDevice[selectedDevice.id] : null;
  const incomingPeerName = incomingMediaPrompt
    ? devices.find((d) => d.id === incomingMediaPrompt.fromDeviceId)?.name ?? 'Paired device'
    : '';

  return (
    <div className="platform-layout" data-collapsed={collapsed}>
      {/* Collapsible Left Devices & Sessions Panel */}
      <aside className="devices-sidebar" data-mobile-open={mobileMenuOpen} aria-label="Paired devices and sessions">
        <div className="sidebar-top">
          <Link to="/" className="wordmark" title="FlowEra Home">
            <span>{collapsed ? 'F' : 'FlowEra'}</span>
            <span className="wordmark__dot" aria-hidden="true" />
          </Link>
          <button
            type="button"
            className="icon-btn"
            onClick={toggleCollapsed}
            aria-label={collapsed ? 'Expand devices sidebar' : 'Collapse devices sidebar'}
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            <SidebarToggleIcon collapsed={collapsed} />
          </button>
        </div>

        {/* + Circle Add Device Trigger (always accessible in rail and expanded modes) */}
        <button
          type="button"
          className="add-device-trigger"
          onClick={() => {
            setMobileMenuOpen(false);
            setPairingOpen(true);
          }}
          aria-label="Pair a new device"
          title="Pair a new device (QR or 8-Digit Code)"
        >
          <span className="add-device-circle">
            <PlusIcon size={18} />
          </span>
          <span className="hide-when-collapsed" style={{ display: 'grid', gap: 1 }}>
            <span style={{ fontWeight: 600, fontSize: 14 }}>Pair Device</span>
            <span className="mono muted" style={{ fontSize: 11 }}>QR or 8-digit code</span>
          </span>
        </button>

        {/* Real Persisted Device List — Zero Dummy Data */}
        <div className="devices-list" role="listbox" aria-label="Connected devices">
          {devices.length === 0 ? (
            <div className="sidebar-empty hide-when-collapsed">
              <strong style={{ color: 'var(--ink)' }}>No devices connected yet</strong>
              <span>
                Click the <strong>+</strong> button above to pair a phone, tablet, or computer, or register this current browser window.
              </span>
            </div>
          ) : (
            devices.map((d) => {
              const isSelected = d.id === selectedDevice?.id;
              const isThis = d.id === currentDeviceId;
              const transportLabel = isThis ? 'THIS' : d.clientMode === 'COMPANION_AGENT' ? 'RELAY' : 'P2P';
              return (
                <button
                  key={d.id}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className="device-row"
                  data-selected={isSelected}
                  title={`${d.name} (${d.isOnline ? 'Online' : 'Offline'})`}
                  onClick={() => {
                    setSelectedDeviceId(d.id);
                    setMobileMenuOpen(false);
                  }}
                >
                  <span className="device-row__glyph">
                    <OsIcon os={d.osFamily} size={17} />
                    <span className={`status-dot ${d.isOnline ? 'status-dot--live' : ''}`} />
                  </span>
                  <span className="device-row__body hide-when-collapsed">
                    <span className="device-row__name">{d.name}</span>
                    <span className="device-row__meta">
                      <span>{d.isOnline ? 'Online' : 'Offline'}</span>
                      <span>·</span>
                      <span>{osLabel(d.osFamily)}</span>
                    </span>
                  </span>
                  <span className="device-row__badge hide-when-collapsed">{transportLabel}</span>
                </button>
              );
            })
          )}
        </div>

        {/* Account & Companion Agent Controls */}
        <div className="sidebar-bottom">
          <div className="hide-when-collapsed" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0 4px' }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {user.displayName}
              </div>
              <div className="mono muted" style={{ fontSize: 11 }}>
                {user.planTier} · {socketConnected ? 'Mesh Live' : 'Reconnecting'}
              </div>
            </div>
            <button type="button" className="icon-btn" onClick={toggle} aria-label="Toggle theme">
              <ThemeIcon dark={dark} />
            </button>
          </div>

          <div className="hide-when-collapsed" style={{ display: 'flex', gap: 6 }}>
            <button type="button" className="btn btn--xs" style={{ flex: 1 }} onClick={() => setAgentModalOpen(true)}>
              <span>Companion Agent</span>
            </button>
            <button type="button" className="btn btn--xs btn--ghost" onClick={() => void signOut()}>
              <span>Sign Out</span>
            </button>
          </div>

          {collapsed && (
            <button type="button" className="icon-btn" style={{ margin: '0 auto' }} onClick={toggle} aria-label="Toggle theme">
              <ThemeIcon dark={dark} />
            </button>
          )}
        </div>
      </aside>

      {/* Main Workspace */}
      <main className="platform-main">
        {/* Mobile header bar */}
        <div className="mobile-rail-bar">
          <button type="button" className="btn btn--sm" onClick={() => setMobileMenuOpen((v) => !v)}>
            <span>Devices ({devices.length})</span>
          </button>
          <button type="button" className="btn btn--solid btn--sm" onClick={() => setPairingOpen(true)}>
            <span className="dot" />
            <span>+ Pair</span>
          </button>
        </div>

        {!selectedDevice ? (
          /* Authentic Zero-Device Empty State */
          <div style={{ flex: 1, display: 'grid', placeItems: 'center', padding: '32px 0' }}>
            <div style={{ width: '100%', maxWidth: 620 }}>
              <Squircle variant="glass">
                <div className="sq__content" style={{ padding: 36, gap: 22 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                    <span className="eyebrow">Mesh Status · 0 Paired Endpoints</span>
                    <span className="badge">{socketConnected ? 'Signaling Connected' : 'Connecting'}</span>
                  </div>

                  <h1 style={{ fontSize: clampTitle }}>No devices connected yet.</h1>

                  <p className="muted" style={{ fontSize: 15 }}>
                    FlowEra never populates dummy devices or simulated telemetry. Pair your phone, tablet, workstation, or a second browser window using a cryptographic QR token or 8-digit code — or register this current browser first to act as a live mesh endpoint.
                  </p>

                  {registerErr && <div className="notice notice--alert">{registerErr}</div>}

                  <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                    <button type="button" className="btn btn--solid" onClick={() => setPairingOpen(true)}>
                      <span className="dot" />
                      <span>Pair a Device (QR / 8-Digit Code)</span>
                    </button>

                    {!currentDeviceId && (
                      <button type="button" className="btn" disabled={registerBusy} onClick={handleRegisterCurrent}>
                        {registerBusy ? <span className="spinner" /> : null}
                        <span>Register This Current Browser as a Device</span>
                      </button>
                    )}
                  </div>

                  <div className="hairline" style={{ borderRadius: 14, padding: '12px 16px', background: 'rgba(var(--canvas-rgb), 0.45)', display: 'grid', gap: 6 }}>
                    <span className="eyebrow">Two-Window Quick Verification</span>
                    <p className="muted" style={{ fontSize: 13 }}>
                      1. Click <strong>Register This Current Browser as a Device</strong>. 2. Click <strong>+ Pair Device</strong> to generate a live 8-digit code. 3. Open an Incognito window (or your phone) to <span className="mono">{window.location.origin}/pair</span> and enter the code to test real WebRTC P2P file transfers, encrypted clipboard, and geolocation live.
                    </p>
                  </div>
                </div>
              </Squircle>
            </div>
          </div>
        ) : (
          <>
            {/* Selected Device Header */}
            <header className="device-header">
              <div style={{ display: 'grid', gap: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <span className={`status-dot ${selectedDevice.isOnline ? 'status-dot--live' : ''}`} />
                  <span className="eyebrow">
                    {selectedDevice.isOnline ? 'Online' : 'Offline'} · {osLabel(selectedDevice.osFamily)} ·{' '}
                    {selectedDevice.clientMode === 'COMPANION_AGENT' ? 'Native Companion Agent' : 'Web / PWA'}
                  </span>
                  {selectedDevice.id === currentDeviceId && <span className="badge">Current Browser</span>}
                </div>

                {editingName ? (
                  <form
                    style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}
                    onSubmit={async (e) => {
                      e.preventDefault();
                      if (draftName.trim()) {
                        await renameDevice(selectedDevice.id, draftName.trim());
                      }
                      setEditingName(false);
                    }}
                  >
                    <input
                      className="input"
                      style={{ height: 42, width: 280, fontSize: 18, fontWeight: 600 }}
                      value={draftName}
                      autoFocus
                      onChange={(e) => setDraftName(e.target.value)}
                    />
                    <button type="submit" className="btn btn--solid btn--sm"><span>Save</span></button>
                    <button type="button" className="btn btn--sm" onClick={() => setEditingName(false)}><span>Cancel</span></button>
                  </form>
                ) : (
                  <h1 className="device-header__title">
                    <OsIcon os={selectedDevice.osFamily} size={28} />
                    <span>{selectedDevice.name}</span>
                  </h1>
                )}
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span className="badge">
                  Transport: {selectedDevice.id === currentDeviceId ? 'Local' : selectedDevice.clientMode === 'COMPANION_AGENT' ? 'E2EE Relay' : 'WebRTC P2P'}
                </span>
                <span className="badge">
                  RTT: {latency !== null && latency !== undefined ? `${latency} ms` : selectedDevice.isOnline ? 'Measuring…' : '—'}
                </span>
                {selectedFingerprint && (
                  <span className="badge" title="ECDH P-256 Public Key Fingerprint">
                    Key: {selectedFingerprint}
                  </span>
                )}
                {selectedDevice.isOnline && selectedDevice.id !== currentDeviceId && (
                  <button
                    type="button"
                    className="btn btn--xs"
                    onClick={() => void pingDevice(selectedDevice.id)}
                  >
                    <span>Ping</span>
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn--xs"
                  onClick={() => {
                    setDraftName(selectedDevice.name);
                    setEditingName(true);
                  }}
                >
                  <span>Rename</span>
                </button>
              </div>
            </header>

            <DeviceModules device={selectedDevice} onOpenAgentGuide={() => setAgentModalOpen(true)} />
          </>
        )}
      </main>

      {/* Real QR & 8-Digit Pairing Modal */}
      <PairingModal open={pairingOpen} onClose={() => setPairingOpen(false)} />

      {/* Companion Agent Setup Modal */}
      {agentModalOpen && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Companion Agent setup"
          onClick={(e) => {
            if (e.target === e.currentTarget) setAgentModalOpen(false);
          }}
        >
          <div className="modal-card">
            <Squircle variant="glass">
              <div className="sq__content" style={{ padding: 28, gap: 16 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div>
                    <span className="eyebrow">Native OS Telemetry &amp; Pasteboard Daemon</span>
                    <h2 style={{ fontSize: 22, marginTop: 4 }}>FlowEra Companion Agent</h2>
                  </div>
                  <button type="button" className="icon-btn" onClick={() => setAgentModalOpen(false)} aria-label="Close">
                    <CloseIcon />
                  </button>
                </div>

                <p className="muted" style={{ fontSize: 14 }}>
                  Run the lightweight cross-platform Node daemon on macOS, Windows, or Linux to unlock real OS-level CPU utilization, physical RAM, disk mounts, network interface throughput, background system clipboard sync, and encrypted relay file reception.
                </p>

                <div className="hairline" style={{ borderRadius: 12, padding: 14, background: 'var(--ink-06)', display: 'grid', gap: 8 }}>
                  <span className="eyebrow">1. Generate an 8-Digit Code via the + button, then pair:</span>
                  <code className="mono" style={{ fontSize: 12, overflowX: 'auto' }}>
                    npm run agent -- pair XXXX-XXXX --server {window.location.origin}
                  </code>
                  <span className="eyebrow" style={{ marginTop: 6 }}>2. Run the background daemon anytime:</span>
                  <code className="mono" style={{ fontSize: 12, overflowX: 'auto' }}>
                    npm run agent -- run
                  </code>
                </div>
              </div>
            </Squircle>
          </div>
        </div>
      )}

      {/* Explicit Consent Modal for Incoming WebRTC Camera / Screen Requests */}
      {incomingMediaPrompt && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Incoming continuity stream request">
          <div className="modal-card" style={{ maxWidth: 440 }}>
            <Squircle variant="glass">
              <div className="sq__content" style={{ padding: 28, gap: 18 }}>
                <span className="eyebrow">Explicit Media Consent</span>
                <h2 style={{ fontSize: 22 }}>
                  Share your {incomingMediaPrompt.kind} with {incomingPeerName}?
                </h2>
                <p className="muted" style={{ fontSize: 14 }}>
                  {incomingPeerName} requested a live peer-to-peer WebRTC {incomingMediaPrompt.kind} stream. Media flows directly over DTLS-SRTP and stops whenever you close it.
                </p>
                <div style={{ display: 'flex', gap: 10 }}>
                  <button type="button" className="btn btn--solid" style={{ flex: 1 }} onClick={() => void respondIncomingMedia(true)}>
                    <span className="dot" />
                    <span>Allow &amp; Stream</span>
                  </button>
                  <button type="button" className="btn" onClick={() => void respondIncomingMedia(false)}>
                    <span>Decline</span>
                  </button>
                </div>
              </div>
            </Squircle>
          </div>
        </div>
      )}

      {/* Non-Intrusive E2EE Toast Banner Stack */}
      {toasts.length > 0 && (
        <div className="toast-stack" role="region" aria-label="Live continuity notifications">
          {toasts.map((t) => (
            <div key={t.id} className="toast-card">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <strong style={{ fontSize: 13 }}>{t.title}</strong>
                <button
                  type="button"
                  onClick={() => dismissToast(t.id)}
                  aria-label="Dismiss notification"
                  style={{ background: 'none', border: 0, color: 'inherit', opacity: 0.7, cursor: 'pointer', padding: 2 }}
                >
                  ×
                </button>
              </div>
              {t.body && (
                <div className="mono" style={{ fontSize: 12, opacity: 0.85, wordBreak: 'break-word' }}>
                  {t.body}
                </div>
              )}
              {t.actionLabel && t.onAction && (
                <button
                  type="button"
                  className="btn btn--xs"
                  style={{
                    justifySelf: 'start',
                    background: 'var(--wild)',
                    color: 'var(--on-wild)',
                    borderColor: 'var(--wild)',
                    fontWeight: 600,
                  }}
                  onClick={() => {
                    t.onAction?.();
                    dismissToast(t.id);
                  }}
                >
                  <span>{t.actionLabel}</span>
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const clampTitle = 'clamp(28px, 4vw, 40px)';

export function PlatformPage() {
  return (
    <MeshProvider>
      <PlatformInner />
    </MeshProvider>
  );
}

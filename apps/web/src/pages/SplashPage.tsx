import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Squircle } from '../components/Squircle';
import { ArrowUpRightIcon, CheckIcon, CloseIcon, OsIcon, ThemeIcon } from '../components/Icons';
import { detectCapabilities, detectLocalDeviceMeta } from '../lib/deviceMeta';
import { useTheme } from '../lib/theme';
import '../styles/splash.css';

type SectionId = 'overview' | 'features' | 'ecosystems' | 'pricing';

interface FeatureModuleSpec {
  id: string;
  index: string;
  title: string;
  summary: string;
  transport: string;
  crypto: string;
  apiSurface: string;
  detail: string[];
}

const FEATURE_MODULES: FeatureModuleSpec[] = [
  {
    id: 'transfer',
    index: '01',
    title: 'Direct P2P File, Video & Photo Stream',
    summary: 'Zero-bottleneck binary streaming between any two paired devices across ecosystems, with automatic encrypted relay fallback across strict NATs.',
    transport: 'WebRTC RTCDataChannel (64 KB chunks)',
    crypto: 'DTLS-SRTP + SHA-256 integrity + AES-GCM-256 relay',
    apiSurface: 'RTCPeerConnection · backpressure control',
    detail: [
      'Streams arbitrary files in 64 KB ArrayBuffer frames using bufferedAmountLowThreshold backpressure so multi-gigabyte videos never exhaust tab memory.',
      'Computes full SHA-256 digest on the sender and verifies byte-for-byte integrity on the receiver before committing the download.',
      'Falls back seamlessly to client-encrypted 1 MB chunks that the relay deletes immediately on receipt.',
    ],
  },
  {
    id: 'clipboard',
    index: '02',
    title: 'Universal Encrypted Clipboard',
    summary: 'Push or pull text and PNG clipboard payloads across macOS, Windows, iOS, Android, and Linux without touching plaintext cloud storage.',
    transport: 'WebSocket E2EE RPC',
    crypto: 'ECDH P-256 -> HKDF-SHA256 -> AES-GCM-256',
    apiSurface: 'navigator.clipboard · system clipboard daemon',
    detail: [
      'Every snippet is sealed with a fresh 96-bit IV and event-bound Additional Authenticated Data before leaving the source device.',
      'Companion Agent writes directly to the native OS pasteboard; strict mobile browsers surface a single-tap gesture commit.',
    ],
  },
  {
    id: 'location',
    index: '03',
    title: 'On-Demand Encrypted Location Ping',
    summary: 'Trigger a live high-accuracy GPS / Wi-Fi triangulation lookup on a paired device and inspect accuracy radius on a monochrome vector map.',
    transport: 'rpc:location:request -> rpc:location:response',
    crypto: 'Pairwise AES-GCM-256 envelope',
    apiSurface: 'navigator.geolocation (enableHighAccuracy)',
    detail: [
      'Coordinates, altitude, and meter accuracy are encrypted directly to the requesting peer; the server stores only opaque ciphertext.',
      'Transparently reports offline or permission-denied states without fabricating coordinates.',
    ],
  },
  {
    id: 'telemetry',
    index: '04',
    title: 'Honest Hardware & Browser Telemetry',
    summary: 'Live hardware metrics derived strictly from real browser capabilities or the native Companion Agent — never fabricated.',
    transport: 'Subscribed WebSocket telemetry stream (throttled)',
    crypto: 'Pairwise AES-GCM-256 envelope',
    apiSurface: 'Battery · StorageManager · HardwareConcurrency · Native OS',
    detail: [
      'Web sessions report verified logical cores, storage quota, battery state, memory tier, and network RTT, explicitly marking browser-sandboxed APIs.',
      'Companion Agent unlocks native per-interval CPU load, physical RAM, disk mounts, GPU utilization, and interface throughput.',
    ],
  },
  {
    id: 'pairing',
    index: '05',
    title: 'Cryptographic QR & 8-Digit Pairing',
    summary: 'Single-use 300-second pairing tokens bind each device’s non-extractable Web Crypto ECDH P-256 keypair directly into your account mesh.',
    transport: 'REST atomic token consumption + live WebSocket push',
    crypto: 'Web Crypto non-extractable ECDH P-256 in IndexedDB',
    apiSurface: 'QR camera scan · XXXX-XXXX tabular code',
    detail: [
      'Supports scanning from a mobile camera, typing an 8-digit code (rate-limited to 5 attempts / 10 min), or camera approval from the dashboard.',
      'Private keys remain non-extractable inside IndexedDB; paired devices verify key fingerprints out-of-band.',
    ],
  },
  {
    id: 'continuity',
    index: '06',
    title: 'Tab Handoff, Camera/Screen Stream & Find Chime',
    summary: 'Instant URL handoff, peer-to-peer live camera or screen continuity with explicit target consent, Web Audio locator beacon, and synced scratchpad.',
    transport: 'WebRTC MediaStream + E2EE RPC + Web Push VAPID',
    crypto: 'DTLS-SRTP media + AES-GCM-256 signaling',
    apiSurface: 'getUserMedia · getDisplayMedia · Web Audio API',
    detail: [
      'Turn a paired phone into a wireless continuity camera or share a workstation display directly peer-to-peer.',
      'Trigger an unmistakable harmonic Web Audio chime to locate a misplaced device nearby.',
    ],
  },
];

const ECOSYSTEM_ROWS = [
  {
    os: 'APPLE_MACOS' as const,
    name: 'Apple macOS',
    webMode: 'Full P2P Transfer, Clipboard, Location, Handoff, Camera/Screen, Web Telemetry',
    agentMode: 'Native CPU/RAM/Disk/Network Telemetry, Background Clipboard, CLI/Daemon',
  },
  {
    os: 'APPLE_IOS' as const,
    name: 'Apple iOS & iPadOS',
    webMode: 'QR Camera Pairing, P2P & Relay File Transfer, GPS Location, Handoff, Gesture Clipboard, Camera Stream',
    agentMode: 'Runs as Home-Screen Web PWA (Safari WebKit sandbox honestly reported)',
  },
  {
    os: 'WINDOWS' as const,
    name: 'Windows 10 / 11',
    webMode: 'Full P2P Transfer, Clipboard, Battery/Storage/Network Telemetry, Screen Continuity, Web Push',
    agentMode: 'Native CPU/RAM/GPU/Disk Telemetry, Background Clipboard, Instant File Drop',
  },
  {
    os: 'ANDROID' as const,
    name: 'Android Smartphones & Tablets',
    webMode: 'QR Pairing, P2P File Stream, High-Accuracy GPS, Battery & Network Telemetry, Camera Stream, Web Push',
    agentMode: 'Installable Standalone PWA with Service Worker Push',
  },
  {
    os: 'LINUX' as const,
    name: 'Linux Workstations',
    webMode: 'Full P2P Transfer, Clipboard, Location, Screen Share, Handoff, Locator Chime',
    agentMode: 'Systemd-ready Node Daemon with Native Sensors & Pasteboard Sync',
  },
  {
    os: 'WEB_GENERIC' as const,
    name: 'Any Browser-Capable Device',
    webMode: '8-Digit Code Pairing, E2EE Relay & P2P Continuity over Wi-Fi or Cellular',
    agentMode: 'Zero-install browser runtime',
  },
];

export function SplashPage() {
  const { dark, toggle } = useTheme();
  const [activeNav, setActiveNav] = useState<SectionId>('overview');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [selectedFeature, setSelectedFeature] = useState<string>(FEATURE_MODULES[0].id);
  const [annual, setAnnual] = useState(false);

  // Live capability snapshot of the visitor's own browser — 100% real, zero fake marketing counters
  const [localProbe] = useState(() => ({
    meta: detectLocalDeviceMeta(),
    caps: detectCapabilities(),
    cores: typeof navigator.hardwareConcurrency === 'number' ? navigator.hardwareConcurrency : null,
  }));

  // Damped cursor-parallax geometric depth physics (lerp 0.07, max 6px-18px displacement)
  const shapeRefs = useRef<Array<HTMLDivElement | null>>([]);
  useEffect(() => {
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const coarse = window.matchMedia('(pointer: coarse)').matches;
    if (reduced) return;

    const depths = [
      { max: 14, rot: 0 },   // 0: glass squircle crossing headline edge
      { max: 9, rot: 0 },    // 1: glass disc crossing headline left edge
      { max: 18, rot: 0 },   // 2: ink ring
      { max: 11, rot: 0 },   // 3: ink block
      { max: 7, rot: 32 },   // 4: diagonal hairline
      { max: 16, rot: 0 },   // 5: wild-card vermilion dot
      { max: 12, rot: 0 },   // 6: glass bar
      { max: 15, rot: 0 },   // 7: wild-card vermilion rule
    ];

    let targetX = 0;
    let targetY = 0;
    let currX = 0;
    let currY = 0;
    let raf = 0;

    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      const nx = (e.clientX / window.innerWidth - 0.5) * 2;  // -1 .. 1
      const ny = (e.clientY / window.innerHeight - 0.5) * 2; // -1 .. 1
      targetX = Math.max(-1, Math.min(1, nx));
      targetY = Math.max(-1, Math.min(1, ny));
    };

    const onScroll = () => {
      if (!coarse) return;
      const sy = Math.min(1, window.scrollY / 600);
      targetY = -sy * 0.65;
    };

    const tick = () => {
      currX += (targetX - currX) * 0.07;
      currY += (targetY - currY) * 0.07;
      for (let i = 0; i < depths.length; i++) {
        const el = shapeRefs.current[i];
        if (!el) continue;
        const d = depths[i];
        const dx = (currX * d.max).toFixed(2);
        const dy = (currY * d.max).toFixed(2);
        el.style.transform = d.rot
          ? `translate3d(${dx}px, ${dy}px, 0) rotate(${d.rot}deg)`
          : `translate3d(${dx}px, ${dy}px, 0)`;
      }
      raf = requestAnimationFrame(tick);
    };

    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('scroll', onScroll, { passive: true });
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('scroll', onScroll);
    };
  }, []);

  // Track active section while scrolling
  useEffect(() => {
    const ids: SectionId[] = ['overview', 'features', 'ecosystems', 'pricing'];
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setActiveNav(entry.target.id as SectionId);
          }
        }
      },
      { rootMargin: '-35% 0px -55% 0px' },
    );
    ids.forEach((id) => {
      const el = document.getElementById(id);
      if (el) io.observe(el);
    });
    const onResize = () => {
      if (window.innerWidth > 780) setDrawerOpen(false);
    };
    window.addEventListener('resize', onResize, { passive: true });
    return () => {
      io.disconnect();
      window.removeEventListener('resize', onResize);
    };
  }, []);

  const jumpTo = (id: SectionId) => {
    setActiveNav(id);
    setDrawerOpen(false);
    const el = document.getElementById(id);
    if (el) el.scrollIntoView({ behavior: 'smooth' });
  };

  const activeFeature = FEATURE_MODULES.find((f) => f.id === selectedFeature) ?? FEATURE_MODULES[0];

  return (
    <div className="splash">
      {/* Top Navigation Bar */}
      <header className="splash-nav-wrap">
        <div className="splash-nav">
          <a
            href="#overview"
            className="wordmark"
            onClick={(e) => {
              e.preventDefault();
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }}
          >
            <span>FlowEra</span>
            <span className="wordmark__dot" aria-hidden="true" />
          </a>

          <div className="splash-nav__right">
            <nav className="tab-organizer" aria-label="Primary sections">
              {(['overview', 'features', 'ecosystems', 'pricing'] as SectionId[]).map((id) => (
                <a
                  key={id}
                  href={`#${id}`}
                  className="tab-organizer__link"
                  data-active={activeNav === id}
                  onClick={(e) => {
                    e.preventDefault();
                    jumpTo(id);
                  }}
                >
                  {id[0].toUpperCase() + id.slice(1)}
                </a>
              ))}
            </nav>

            <button type="button" className="icon-btn" onClick={toggle} aria-label="Toggle color theme">
              <ThemeIcon dark={dark} />
            </button>

            <Link to="/auth" className="btn btn--solid btn--sm">
              <span className="dot" />
              <span>Try Now</span>
            </Link>

            <button
              type="button"
              className="icon-btn mobile-menu-btn"
              aria-label="Open section menu"
              onClick={() => setDrawerOpen(true)}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                <path d="M4 8h16M4 16h16" />
              </svg>
            </button>
          </div>
        </div>
      </header>

      {drawerOpen && (
        <div className="mobile-drawer" role="dialog" aria-modal="true" aria-label="Navigation menu">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span className="wordmark">
              <span>FlowEra</span>
              <span className="wordmark__dot" />
            </span>
            <button type="button" className="icon-btn" onClick={() => setDrawerOpen(false)} aria-label="Close menu">
              <CloseIcon />
            </button>
          </div>
          <nav className="mobile-drawer__links">
            {(['overview', 'features', 'ecosystems', 'pricing'] as SectionId[]).map((id) => (
              <a
                key={id}
                href={`#${id}`}
                className="mobile-drawer__link"
                onClick={(e) => {
                  e.preventDefault();
                  jumpTo(id);
                }}
              >
                <span>{id[0].toUpperCase() + id.slice(1)}</span>
                <ArrowUpRightIcon size={22} />
              </a>
            ))}
          </nav>
          <div style={{ display: 'grid', gap: 10 }}>
            <Link to="/auth" className="btn btn--solid btn--block" onClick={() => setDrawerOpen(false)}>
              <span className="dot" />
              <span>Try Now</span>
            </Link>
            <Link to="/pair" className="btn btn--block" onClick={() => setDrawerOpen(false)}>
              <span>Enter 8-Digit Pairing Code</span>
            </Link>
          </div>
        </div>
      )}

      {/* Hero Section with Back & Front Overlapping Geometric Depth Planes */}
      <section id="overview" className="hero">
        <div className="geo-stage geo-stage--back" aria-hidden="true">
          <div ref={(el) => { shapeRefs.current[2] = el; }} className="geo geo--ink-ring" />
          <div ref={(el) => { shapeRefs.current[3] = el; }} className="geo geo--ink-block" />
          <div ref={(el) => { shapeRefs.current[4] = el; }} className="geo geo--ink-diagonal" style={{ transform: 'rotate(32deg)' }} />
          <div ref={(el) => { shapeRefs.current[5] = el; }} className="geo geo--wild-dot" />
        </div>

        <div className="hero__copy">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <span className="eyebrow">FlowEra InterConnectX · Cross-Ecosystem Continuity</span>
            <span className="badge">ECDH P-256 + WebRTC</span>
          </div>

          <h1 className="hero__headline">
            Every device.
            <br />
            One ecosystem.
            <br />
            Zero walls.
          </h1>

          <p className="hero__sub">
            Native-grade file streaming, universal encrypted clipboard, live location ping, hardware telemetry, and instant tab handoff across Apple, Windows, Android, Linux, and any modern browser.
          </p>

          <div className="hero__actions">
            <Link to="/auth" className="btn btn--solid">
              <span className="dot" />
              <span>Try Now</span>
              <ArrowUpRightIcon />
            </Link>
            <Link to="/pair" className="btn">
              <span>Pair with 8-Digit Code</span>
            </Link>
          </div>

          {/* Real live capability readout of the user's current browser */}
          <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', paddingTop: 12 }} className="mono muted">
            <span style={{ fontSize: 12 }}>
              Detected host: <strong style={{ color: 'var(--ink)' }}>{localProbe.meta.name}</strong>
            </span>
            <span style={{ fontSize: 12 }}>
              WebRTC P2P: <strong style={{ color: 'var(--ink)' }}>{localProbe.caps.webrtc ? 'Ready' : 'Unavailable'}</strong>
            </span>
            <span style={{ fontSize: 12 }}>
              Web Crypto E2EE: <strong style={{ color: 'var(--ink)' }}>{typeof crypto?.subtle !== 'undefined' ? 'P-256 Ready' : 'HTTPS Required'}</strong>
            </span>
            {localProbe.cores && (
              <span style={{ fontSize: 12 }}>
                Logical cores: <strong style={{ color: 'var(--ink)' }}>{localProbe.cores}</strong>
              </span>
            )}
          </div>
        </div>

        {/* Translucent depth plane intentionally overlapping headline edges with pointer-events: none */}
        <div className="geo-stage geo-stage--front" aria-hidden="true">
          <div ref={(el) => { shapeRefs.current[0] = el; }} className="geo geo--glass-squircle" />
          <div ref={(el) => { shapeRefs.current[1] = el; }} className="geo geo--glass-disc" />
          <div ref={(el) => { shapeRefs.current[6] = el; }} className="geo geo--glass-bar" />
          <div ref={(el) => { shapeRefs.current[7] = el; }} className="geo geo--wild-rule" />
        </div>
      </section>

      {/* Feature Architecture Showcase */}
      <section id="features" className="splash-section">
        <div className="section-head">
          <div>
            <span className="eyebrow">01 / Feature Architecture</span>
            <h2 className="section-title" style={{ marginTop: 10 }}>
              Continuity without a single hardware vendor lock.
            </h2>
          </div>
          <p className="muted">
            Every module executes real peer-to-peer WebRTC or end-to-end encrypted WebSocket RPC operations. Inspect each subsystem below.
          </p>
        </div>

        <div className="arch-layout">
          <div className="arch-list" role="tablist" aria-label="Platform subsystems">
            {FEATURE_MODULES.map((m) => (
              <button
                key={m.id}
                type="button"
                role="tab"
                className="arch-item"
                aria-selected={m.id === activeFeature.id}
                onClick={() => setSelectedFeature(m.id)}
              >
                <span style={{ fontWeight: 500, fontSize: 15 }}>{m.title}</span>
                <span className="arch-item__index">{m.index}</span>
              </button>
            ))}
          </div>

          <Squircle variant="glass">
            <div className="sq__content" style={{ padding: 32, gap: 22 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                <span className="eyebrow">Subsystem {activeFeature.index}</span>
                <span className="badge">{activeFeature.transport}</span>
              </div>

              <h3 style={{ fontSize: 28 }}>{activeFeature.title}</h3>
              <p className="muted" style={{ fontSize: 16, maxWidth: 680 }}>{activeFeature.summary}</p>

              <ul className="price-list">
                {activeFeature.detail.map((line) => (
                  <li key={line}>
                    <span style={{ marginTop: 3, flex: 'none' }}><CheckIcon size={15} /></span>
                    <span>{line}</span>
                  </li>
                ))}
              </ul>

              <div className="arch-spec-grid">
                <div>
                  <div className="eyebrow">Transport</div>
                  <div className="mono" style={{ fontSize: 13, marginTop: 4 }}>{activeFeature.transport}</div>
                </div>
                <div>
                  <div className="eyebrow">Cryptography</div>
                  <div className="mono" style={{ fontSize: 13, marginTop: 4 }}>{activeFeature.crypto}</div>
                </div>
                <div>
                  <div className="eyebrow">Runtime Surface</div>
                  <div className="mono" style={{ fontSize: 13, marginTop: 4 }}>{activeFeature.apiSurface}</div>
                </div>
              </div>
            </div>
          </Squircle>
        </div>
      </section>

      {/* Cross-Ecosystem Interoperability Matrix */}
      <section id="ecosystems" className="splash-section">
        <div className="section-head">
          <div>
            <span className="eyebrow">02 / Interoperability Matrix</span>
            <h2 className="section-title" style={{ marginTop: 10 }}>
              Honest capabilities across Web and Companion Agent.
            </h2>
          </div>
          <p className="muted">
            Browsers sandbox raw kernel sensors. FlowEra uses every standard Web API immediately in the browser and pairs an optional lightweight Companion Agent where native OS access is required.
          </p>
        </div>

        <div className="matrix-wrap">
          <table className="matrix-table">
            <thead>
              <tr>
                <th>Ecosystem</th>
                <th>Instant Browser / PWA Capabilities</th>
                <th>With Companion Agent</th>
              </tr>
            </thead>
            <tbody>
              {ECOSYSTEM_ROWS.map((row) => (
                <tr key={row.os}>
                  <td style={{ fontWeight: 600, whiteSpace: 'nowrap' }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
                      <OsIcon os={row.os} size={18} />
                      <span>{row.name}</span>
                    </span>
                  </td>
                  <td>{row.webMode}</td>
                  <td className="muted">{row.agentMode}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Pricing Section */}
      <section id="pricing" className="splash-section">
        <div className="section-head">
          <div>
            <span className="eyebrow">03 / Pricing</span>
            <h2 className="section-title" style={{ marginTop: 10 }}>
              Direct P2P is free. Pay only for scale and relay capacity.
            </h2>
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-start', alignItems: 'center', gap: 12 }}>
            <div className="billing-switch" role="group" aria-label="Billing interval">
              <button type="button" aria-pressed={!annual} onClick={() => setAnnual(false)}>
                Monthly
              </button>
              <button type="button" aria-pressed={annual} onClick={() => setAnnual(true)}>
                Annual (Save 19%)
              </button>
            </div>
          </div>
        </div>

        <div className="pricing-grid">
          {/* Core (Free) */}
          <Squircle variant="glass">
            <div className="sq__content" style={{ padding: 28, justifyContent: 'space-between', gap: 24 }}>
              <div style={{ display: 'grid', gap: 16 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span className="eyebrow">Core</span>
                  <span className="badge">Free Forever</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
                  <span className="price-num tnum">$0</span>
                  <span className="muted" style={{ fontSize: 14 }}>/ month</span>
                </div>
                <p className="muted" style={{ fontSize: 14 }}>
                  Complete peer-to-peer continuity for personal multi-OS setups.
                </p>
                <hr className="rule" />
                <ul className="price-list">
                  <li><CheckIcon size={15} /><span>Up to 3 paired devices</span></li>
                  <li><CheckIcon size={15} /><span>Unlimited P2P local &amp; WebRTC file transfers</span></li>
                  <li><CheckIcon size={15} /><span>Universal E2EE Clipboard &amp; Handoff</span></li>
                  <li><CheckIcon size={15} /><span>Live Location Ping &amp; Find Chime</span></li>
                  <li><CheckIcon size={15} /><span>Honest Web API Telemetry</span></li>
                </ul>
              </div>
              <Link to="/auth?plan=core" className="btn btn--block">
                <span>Start with Core</span>
              </Link>
            </div>
          </Squircle>

          {/* Pro */}
          <Squircle variant="ink" interactive={false}>
            <div className="sq__content" style={{ padding: 28, justifyContent: 'space-between', gap: 24 }}>
              <div style={{ display: 'grid', gap: 16 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span className="mono" style={{ fontSize: 12, textTransform: 'uppercase', letterSpacing: '0.08em', opacity: 0.72 }}>
                    Pro
                  </span>
                  <span
                    className="mono"
                    style={{
                      fontSize: 11,
                      padding: '2px 8px',
                      borderRadius: 999,
                      background: 'var(--wild)',
                      color: 'var(--on-wild)',
                      fontWeight: 600,
                    }}
                  >
                    Unlimited Mesh
                  </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
                  <span className="price-num tnum">{annual ? '$58' : '$6'}</span>
                  <span style={{ fontSize: 14, opacity: 0.72 }}>{annual ? '/ year' : '/ month'}</span>
                </div>
                <p style={{ fontSize: 14, opacity: 0.76 }}>
                  For power users crossing strict firewalls with desktop &amp; mobile fleets.
                </p>
                <div style={{ height: 1, background: 'rgba(244,243,239,0.16)' }} />
                <ul className="price-list">
                  <li><CheckIcon size={15} /><span>Unlimited paired devices</span></li>
                  <li><CheckIcon size={15} /><span>Encrypted relay fallback up to 10 GB / file</span></li>
                  <li><CheckIcon size={15} /><span>Full Companion Agent native OS telemetry</span></li>
                  <li><CheckIcon size={15} /><span>Remote camera &amp; screen WebRTC continuity</span></li>
                  <li><CheckIcon size={15} /><span>Session clipboard history &amp; priority sync</span></li>
                </ul>
              </div>
              <Link
                to="/auth?plan=pro"
                className="btn btn--block"
                style={{ background: 'var(--canvas)', color: 'var(--ink)', borderColor: 'var(--canvas)' }}
              >
                <span className="dot" style={{ background: 'var(--wild)' }} />
                <span>Choose Pro</span>
              </Link>
            </div>
          </Squircle>

          {/* Mesh / Team */}
          <Squircle variant="glass">
            <div className="sq__content" style={{ padding: 28, justifyContent: 'space-between', gap: 24 }}>
              <div style={{ display: 'grid', gap: 16 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span className="eyebrow">Mesh / Team</span>
                  <span className="badge">Shared Pools</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
                  <span className="price-num tnum">{annual ? '$134' : '$14'}</span>
                  <span className="muted" style={{ fontSize: 14 }}>{annual ? '/ user / year' : '/ user / month'}</span>
                </div>
                <p className="muted" style={{ fontSize: 14 }}>
                  Hardware labs, QA device walls, and multi-OS engineering teams.
                </p>
                <hr className="rule" />
                <ul className="price-list">
                  <li><CheckIcon size={15} /><span>Shared team device pools &amp; test benches</span></li>
                  <li><CheckIcon size={15} /><span>Cryptographic pairing &amp; transfer audit logs</span></li>
                  <li><CheckIcon size={15} /><span>SSO / OIDC enforcement (Google, Microsoft, GitHub, Apple)</span></li>
                  <li><CheckIcon size={15} /><span>Priority TURN relay infrastructure</span></li>
                </ul>
              </div>
              <Link to="/auth?plan=mesh" className="btn btn--block">
                <span>Start Mesh Trial</span>
              </Link>
            </div>
          </Squircle>
        </div>
      </section>

      {/* Minimal Footer */}
      <footer className="splash-footer">
        <div style={{ display: 'grid', gap: 8, maxWidth: 420 }}>
          <span className="wordmark">
            <span>FlowEra</span>
            <span className="wordmark__dot" />
          </span>
          <p className="muted" style={{ fontSize: 13 }}>
            Cross-ecosystem continuity engineered with zero-knowledge ECDH P-256 end-to-end encryption and direct WebRTC peer transport.
          </p>
        </div>

        <div style={{ display: 'flex', gap: 28, flexWrap: 'wrap', fontSize: 14 }}>
          <a href="#features" onClick={(e) => { e.preventDefault(); jumpTo('features'); }}>Features</a>
          <a href="#ecosystems" onClick={(e) => { e.preventDefault(); jumpTo('ecosystems'); }}>Ecosystems</a>
          <a href="#pricing" onClick={(e) => { e.preventDefault(); jumpTo('pricing'); }}>Pricing</a>
          <Link to="/pair">Pair Device</Link>
          <Link to="/auth">Sign In</Link>
        </div>

        <div className="mono muted" style={{ fontSize: 12 }}>
          © {new Date().getFullYear()} FlowEra InterConnectX. E2EE by default.
        </div>
      </footer>
    </div>
  );
}

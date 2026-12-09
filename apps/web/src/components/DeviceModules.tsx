import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { DeviceDTO } from '@flowera/shared';
import { Squircle } from './Squircle';
import { ArrowUpRightIcon, CheckIcon } from './Icons';
import { MonochromeMap } from './MonochromeMap';
import { useMesh } from '../lib/mesh';
import { triggerBrowserDownload } from '../lib/webrtc';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / 1024 ** i;
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[i]}`;
}

function Sparkline({ values }: { values: number[] }) {
  if (values.length < 2) return null;
  const w = 180;
  const h = 34;
  const pts = values.map((v, idx) => {
    const x = (idx / (values.length - 1)) * w;
    const y = h - (Math.max(0, Math.min(100, v)) / 100) * (h - 6) - 3;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true" style={{ overflow: 'visible' }}>
      <polyline fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" points={pts.join(' ')} />
    </svg>
  );
}

export function DeviceModules({ device, onOpenAgentGuide }: { device: DeviceDTO; onOpenAgentGuide: () => void }) {
  const {
    currentDeviceId,
    hasLocalKey,
    locationsByDevice,
    telemetryByDevice,
    telemetryHistoryByDevice,
    clipboardHistory,
    handoffHistory,
    transfers,
    scratchpad,
    liveMedia,
    registerCurrentBrowser,
    requestLocation,
    pushClipboardToDevice,
    pullClipboardFromDevice,
    copyEntryToLocalClipboard,
    sendHandoffUrl,
    ringDevice,
    unpairDevice,
    sendNotificationToDevice,
    updateScratchpad,
    sendFilesToDevice,
    requestMediaFromDevice,
    shareLocalMediaToDevice,
    stopLiveMedia,
    enableWebPush,
  } = useMesh();

  const isSelf = device.id === currentDeviceId;
  const canRpcToPeer = Boolean(currentDeviceId && hasLocalKey && !isSelf);

  // --- Module 1: Location ---
  const [locBusy, setLocBusy] = useState(false);
  const [locNotice, setLocNotice] = useState<string | null>(null);
  const loc = locationsByDevice[device.id];

  const handleUpdateLocation = async () => {
    setLocBusy(true);
    setLocNotice(null);
    try {
      const res = await requestLocation(device.id);
      if (!res.ok) setLocNotice(res.message);
    } catch (err) {
      setLocNotice(err instanceof Error ? err.message : 'Location request failed.');
    } finally {
      setLocBusy(false);
    }
  };

  // --- Module 2: Telemetry ---
  const tel = telemetryByDevice[device.id];
  const spark = telemetryHistoryByDevice[device.id] ?? [];

  // --- Module 3: Universal Clipboard ---
  const [clipBusy, setClipBusy] = useState(false);
  const [clipMsg, setClipMsg] = useState<string | null>(null);
  const [manualClip, setManualClip] = useState('');
  const [autoSyncClip, setAutoSyncClip] = useState(false);
  const lastAutoSentRef = useRef<string>('');

  useEffect(() => {
    if (!autoSyncClip || !canRpcToPeer || !device.isOnline) return;
    const onFocus = async () => {
      try {
        const text = await navigator.clipboard.readText();
        if (text && text !== lastAutoSentRef.current) {
          lastAutoSentRef.current = text;
          await pushClipboardToDevice(device.id, text);
          setClipMsg('Auto-synced clipboard on focus.');
        }
      } catch { /* ignore permission restrictions on passive focus */ }
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [autoSyncClip, canRpcToPeer, device.id, device.isOnline, pushClipboardToDevice]);

  const latestClip = clipboardHistory[0];

  // --- Module 4: File Transfer (WebRTC P2P + Encrypted Relay) ---
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [forceRelay, setForceRelay] = useState(false);
  const [transferErr, setTransferErr] = useState<string | null>(null);

  const handleFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setTransferErr(null);
    try {
      await sendFilesToDevice(device.id, Array.from(fileList), forceRelay);
    } catch (err) {
      setTransferErr(err instanceof Error ? err.message : 'File transfer failed.');
    }
  };

  const deviceTransfers = transfers.filter((t) => t.peerDeviceId === device.id);

  // --- Module 5: Handoff ---
  const [handoffInput, setHandoffInput] = useState('');
  const [handoffStatus, setHandoffStatus] = useState<string | null>(null);

  const onHandoffSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!handoffInput.trim()) return;
    setHandoffStatus(null);
    try {
      await sendHandoffUrl(device.id, handoffInput);
      setHandoffInput('');
      setHandoffStatus('Opened on target device.');
    } catch (err) {
      setHandoffStatus(err instanceof Error ? err.message : 'Could not push URL.');
    }
  };

  // --- Module 6: Camera & Screen Continuity ---
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [mediaNotice, setMediaNotice] = useState<string | null>(null);

  useEffect(() => {
    if (videoRef.current && liveMedia?.stream) {
      videoRef.current.srcObject = liveMedia.stream;
    }
  }, [liveMedia]);

  // --- Module 7: Find & Ring ---
  const [ringBusy, setRingBusy] = useState(false);
  const [ringMsg, setRingMsg] = useState<string | null>(null);
  const [confirmUnpair, setConfirmUnpair] = useState(false);

  // --- Module 8: Notifications & Quick-Drop Scratchpad ---
  const [notifTitle, setNotifTitle] = useState('');
  const [notifBody, setNotifBody] = useState('');
  const [notifStatus, setNotifStatus] = useState<string | null>(null);
  const [pushEnabled, setPushEnabled] = useState(false);

  return (
    <div style={{ display: 'grid', gap: 20 }}>
      {/* Prompt to register current browser if user signed in via account session but hasn't registered this browser's ECDH key yet */}
      {!currentDeviceId && (
        <div className="notice notice--alert" style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap' }}>
          <span>
            <strong>End-to-end encryption key required on this browser:</strong> Register this browser as a mesh endpoint so it can derive pairwise ECDH P-256 keys with <strong>{device.name}</strong>.
          </span>
          <button type="button" className="btn btn--solid btn--sm" onClick={() => void registerCurrentBrowser()}>
            <span className="dot" />
            <span>Register This Browser</span>
          </button>
        </div>
      )}

      <div className="modules-grid">
        {/* ==================== MODULE 1: DEVICE LOCATION ==================== */}
        <Squircle variant="glass" className="mod-col-6">
          <div className="sq__content">
            <div className="mod-head">
              <div>
                <span className="eyebrow">Module 01 · Geolocation RPC</span>
                <h3 className="mod-title">Device Location</h3>
              </div>
              <button
                type="button"
                className="btn btn--solid btn--sm"
                disabled={locBusy || (!isSelf && (!canRpcToPeer || !device.isOnline))}
                onClick={handleUpdateLocation}
              >
                {locBusy ? <span className="spinner" /> : <span className="dot" />}
                <span>Update Location</span>
              </button>
            </div>

            {loc && loc.ok ? (
              <>
                <MonochromeMap lat={loc.lat} lng={loc.lng} accuracy={loc.accuracy} />
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }} className="mono">
                  <span style={{ fontSize: 12 }}>
                    {loc.lat.toFixed(5)}°, {loc.lng.toFixed(5)}°
                  </span>
                  <span className="muted" style={{ fontSize: 12 }}>
                    ±{Math.round(loc.accuracy)} m · {new Date(loc.timestamp).toLocaleTimeString()}
                  </span>
                </div>
              </>
            ) : (
              <div
                className="hairline"
                style={{
                  minHeight: 196,
                  borderRadius: 16,
                  padding: 20,
                  display: 'grid',
                  placeItems: 'center',
                  textAlign: 'center',
                  background: 'rgba(var(--canvas-rgb), 0.35)',
                }}
              >
                <div style={{ maxWidth: 340, display: 'grid', gap: 6 }}>
                  <span className="mono" style={{ fontSize: 13, fontWeight: 600 }}>
                    {!device.isOnline && !isSelf
                      ? 'Device offline — no cached coordinates yet'
                      : loc && !loc.ok
                        ? loc.message
                        : 'No coordinates queried yet'}
                  </span>
                  <span className="muted" style={{ fontSize: 13 }}>
                    Click Update Location to send an E2EE geolocation request to {device.name}.
                  </span>
                </div>
              </div>
            )}

            {locNotice && <div className="notice">{locNotice}</div>}
          </div>
        </Squircle>

        {/* ==================== MODULE 2: RESOURCE USAGE & LIVE TELEMETRY ==================== */}
        <Squircle variant="glass" className="mod-col-6">
          <div className="sq__content">
            <div className="mod-head">
              <div>
                <span className="eyebrow">
                  Module 02 · {device.clientMode === 'COMPANION_AGENT' ? 'Native OS Agent Telemetry' : 'Honest Web API Telemetry'}
                </span>
                <h3 className="mod-title">Resource Usage</h3>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <Sparkline values={spark} />
                <span className="badge">{tel ? new Date(tel.at).toLocaleTimeString() : device.isOnline || isSelf ? 'Subscribing' : 'Offline'}</span>
              </div>
            </div>

            {!tel ? (
              <div className="notice">
                <span>
                  {device.isOnline || isSelf
                    ? 'Awaiting encrypted telemetry frame from device…'
                    : 'Device is offline. Live telemetry streams automatically while the device is online and selected.'}
                </span>
              </div>
            ) : tel.source === 'agent' ? (
              <div className="telemetry-grid">
                <div className="metric-tile">
                  <span className="eyebrow">CPU Utilization</span>
                  <span className="metric-val">{tel.cpu.loadPercent.toFixed(1)}%</span>
                  <div className="meter-bar"><div className="meter-bar__fill" style={{ width: `${Math.min(100, tel.cpu.loadPercent)}%` }} /></div>
                  <span className="mono muted" style={{ fontSize: 11 }}>
                    {tel.cpu.cores} cores · {tel.cpu.brand}
                    {tel.cpu.temperatureC !== null ? ` · ${tel.cpu.temperatureC.toFixed(0)}°C` : ''}
                  </span>
                </div>

                <div className="metric-tile">
                  <span className="eyebrow">Physical Memory</span>
                  <span className="metric-val">
                    {formatBytes(tel.memory.usedBytes)} / {formatBytes(tel.memory.totalBytes)}
                  </span>
                  <div className="meter-bar">
                    <div className="meter-bar__fill" style={{ width: `${Math.min(100, (tel.memory.usedBytes / Math.max(1, tel.memory.totalBytes)) * 100)}%` }} />
                  </div>
                  <span className="mono muted" style={{ fontSize: 11 }}>
                    {Math.round((tel.memory.usedBytes / Math.max(1, tel.memory.totalBytes)) * 100)}% allocated
                  </span>
                </div>

                <div className="metric-tile">
                  <span className="eyebrow">Primary Disk</span>
                  {tel.disks[0] ? (
                    <>
                      <span className="metric-val">{formatBytes(tel.disks[0].usedBytes)}</span>
                      <div className="meter-bar">
                        <div className="meter-bar__fill" style={{ width: `${Math.min(100, (tel.disks[0].usedBytes / Math.max(1, tel.disks[0].sizeBytes)) * 100)}%` }} />
                      </div>
                      <span className="mono muted" style={{ fontSize: 11 }}>
                        {tel.disks[0].mount} · {formatBytes(tel.disks[0].sizeBytes)} total
                      </span>
                    </>
                  ) : (
                    <span className="mono muted" style={{ fontSize: 12 }}>No mount reported</span>
                  )}
                </div>

                <div className="metric-tile">
                  <span className="eyebrow">Network &amp; Power</span>
                  <span className="metric-val">
                    ↓{formatBytes(tel.network.rxBytesPerSec)}/s
                  </span>
                  <span className="mono muted" style={{ fontSize: 11 }}>
                    ↑{formatBytes(tel.network.txBytesPerSec)}/s · {tel.network.iface || 'iface'}
                    {tel.battery.hasBattery && tel.battery.percent !== null ? ` · Bat ${tel.battery.percent}%` : ' · AC Power'}
                  </span>
                </div>
              </div>
            ) : (
              <>
                <div className="telemetry-grid">
                  <div className="metric-tile">
                    <span className="eyebrow">Battery</span>
                    {tel.battery.status === 'ok' && tel.battery.value ? (
                      <>
                        <span className="metric-val">{tel.battery.value.level}%</span>
                        <div className="meter-bar"><div className="meter-bar__fill" style={{ width: `${tel.battery.value.level}%` }} /></div>
                        <span className="mono muted" style={{ fontSize: 11 }}>
                          {tel.battery.value.charging ? 'Charging' : 'On battery'}
                        </span>
                      </>
                    ) : (
                      <span className="muted" style={{ fontSize: 12 }}>{tel.battery.note}</span>
                    )}
                  </div>

                  <div className="metric-tile">
                    <span className="eyebrow">Logical CPU Cores</span>
                    {tel.logicalCores.status === 'ok' ? (
                      <>
                        <span className="metric-val">{tel.logicalCores.value} cores</span>
                        <span className="mono muted" style={{ fontSize: 11 }}>
                          Per-core load restricted in browser
                        </span>
                      </>
                    ) : (
                      <span className="muted" style={{ fontSize: 12 }}>{tel.logicalCores.note}</span>
                    )}
                  </div>

                  <div className="metric-tile">
                    <span className="eyebrow">Memory &amp; JS Heap</span>
                    {tel.deviceMemoryGb.status === 'ok' || tel.jsHeap.status === 'ok' ? (
                      <>
                        <span className="metric-val">
                          {tel.deviceMemoryGb.status === 'ok' ? `~${tel.deviceMemoryGb.value} GB` : formatBytes(tel.jsHeap.value!.used)}
                        </span>
                        <span className="mono muted" style={{ fontSize: 11 }}>
                          {tel.jsHeap.status === 'ok' && tel.jsHeap.value
                            ? `Heap ${formatBytes(tel.jsHeap.value.used)} / ${formatBytes(tel.jsHeap.value.limit)}`
                            : 'JS heap hidden by browser'}
                        </span>
                      </>
                    ) : (
                      <span className="muted" style={{ fontSize: 12 }}>{tel.deviceMemoryGb.note}</span>
                    )}
                  </div>

                  <div className="metric-tile">
                    <span className="eyebrow">Origin Storage &amp; Network</span>
                    {tel.storage.status === 'ok' && tel.storage.value ? (
                      <>
                        <span className="metric-val">{formatBytes(tel.storage.value.usage)}</span>
                        <span className="mono muted" style={{ fontSize: 11 }}>
                          Quota {formatBytes(tel.storage.value.quota)}
                          {tel.network.status === 'ok' && tel.network.value
                            ? ` · ${tel.network.value.effectiveType.toUpperCase()}${tel.network.value.rttMs !== null ? ` (${tel.network.value.rttMs}ms)` : ''}`
                            : ''}
                        </span>
                      </>
                    ) : (
                      <span className="muted" style={{ fontSize: 12 }}>{tel.storage.note}</span>
                    )}
                  </div>
                </div>

                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <span className="muted" style={{ fontSize: 12 }}>
                    Want real OS CPU %, physical RAM, disk &amp; throughput?
                  </span>
                  <button type="button" className="btn btn--xs" onClick={onOpenAgentGuide}>
                    <span>Install Companion Agent</span>
                  </button>
                </div>
              </>
            )}
          </div>
        </Squircle>

        {/* ==================== MODULE 4: SEND FILES / DOCS / VIDEOS / PHOTOS ==================== */}
        <Squircle variant="glass" className="mod-col-6">
          <div className="sq__content">
            <div className="mod-head">
              <div>
                <span className="eyebrow">Module 03 · WebRTC DataChannel &amp; AES-GCM Relay</span>
                <h3 className="mod-title">Send Files, Photos &amp; Videos</h3>
              </div>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }} className="mono muted">
                <input
                  type="checkbox"
                  checked={forceRelay}
                  onChange={(e) => setForceRelay(e.target.checked)}
                />
                <span>Relay mode</span>
              </label>
            </div>

            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="sr-only"
              onChange={(e) => {
                void handleFiles(e.target.files);
                e.target.value = '';
              }}
            />

            <div
              className="dropzone"
              data-over={dragOver}
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                if (!canRpcToPeer) return;
                void handleFiles(e.dataTransfer.files);
              }}
            >
              {isSelf ? (
                <p className="muted" style={{ fontSize: 14, maxWidth: 340 }}>
                  You are viewing this current browser. Click <strong>+</strong> in the left panel to pair a second window, phone, or computer for peer-to-peer transfers.
                </p>
              ) : (
                <>
                  <div style={{ fontWeight: 600, fontSize: 15 }}>
                    Drop any PDF, photo, video, or archive here
                  </div>
                  <p className="muted" style={{ fontSize: 13 }}>
                    Streams in 64 KB chunks over WebRTC P2P with SHA-256 checksum verification (falls back to E2EE Relay if NAT blocks P2P).
                  </p>
                  <button
                    type="button"
                    className="btn btn--solid btn--sm"
                    disabled={!canRpcToPeer || !device.isOnline}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <span className="dot" />
                    <span>Send Files</span>
                  </button>
                </>
              )}
            </div>

            {transferErr && <div className="notice notice--alert">{transferErr}</div>}

            {deviceTransfers.length > 0 && (
              <div style={{ display: 'grid', gap: 8, maxHeight: 210, overflowY: 'auto' }}>
                {deviceTransfers.map((t) => {
                  const pct = t.totalBytes > 0 ? Math.min(100, Math.round((t.transferredBytes / t.totalBytes) * 100)) : 100;
                  return (
                    <div key={t.id} className="transfer-item">
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                        <span style={{ fontWeight: 600, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {t.direction === 'send' ? '↑ ' : '↓ '}{t.fileName}
                        </span>
                        <span className="badge">{t.transport === 'WEBRTC_P2P' ? 'Direct P2P' : 'Encrypted Relay'}</span>
                      </div>
                      <div className="meter-bar">
                        <div className="meter-bar__fill" style={{ width: `${pct}%`, background: t.status === 'COMPLETED' ? 'var(--ink)' : 'var(--wild)' }} />
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11 }} className="mono muted">
                        <span>
                          {formatBytes(t.transferredBytes)} / {formatBytes(t.totalBytes)} · {(t.bytesPerSec / 1048576).toFixed(2)} MB/s
                        </span>
                        <span>
                          {t.status === 'COMPLETED' && t.verified ? 'SHA-256 Verified' : t.status}
                        </span>
                      </div>
                      {t.downloadUrl && (
                        <button
                          type="button"
                          className="btn btn--xs"
                          onClick={() => triggerBrowserDownload(t.downloadUrl!, t.fileName)}
                        >
                          <span>Save File Again</span>
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </Squircle>

        {/* ==================== MODULE 3: UNIVERSAL CLIPBOARD ==================== */}
        <Squircle variant="glass" className="mod-col-6">
          <div className="sq__content">
            <div className="mod-head">
              <div>
                <span className="eyebrow">Module 04 · AES-GCM-256 Pasteboard</span>
                <h3 className="mod-title">Universal Clipboard</h3>
              </div>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }} className="mono muted">
                <input
                  type="checkbox"
                  checked={autoSyncClip}
                  onChange={(e) => setAutoSyncClip(e.target.checked)}
                />
                <span>Auto-sync on focus</span>
              </label>
            </div>

            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn--solid btn--sm"
                disabled={clipBusy || !canRpcToPeer || !device.isOnline}
                onClick={async () => {
                  setClipBusy(true);
                  setClipMsg(null);
                  try {
                    await pushClipboardToDevice(device.id);
                    setClipMsg(`Encrypted clipboard sent to ${device.name}.`);
                  } catch (err) {
                    setClipMsg(err instanceof Error ? err.message : 'Clipboard read blocked — paste snippet below to push.');
                  } finally {
                    setClipBusy(false);
                  }
                }}
              >
                <span className="dot" />
                <span>Send Clipboard</span>
              </button>

              <button
                type="button"
                className="btn btn--sm"
                disabled={clipBusy || !canRpcToPeer || !device.isOnline}
                onClick={async () => {
                  setClipBusy(true);
                  setClipMsg(null);
                  try {
                    const pulled = await pullClipboardFromDevice(device.id);
                    await copyEntryToLocalClipboard(pulled).catch(() => {});
                    setClipMsg(`Pulled encrypted clipboard from ${device.name}.`);
                  } catch (err) {
                    setClipMsg(err instanceof Error ? err.message : 'Clipboard pull failed.');
                  } finally {
                    setClipBusy(false);
                  }
                }}
              >
                <span>Pull from Device</span>
              </button>
            </div>

            <form
              style={{ display: 'flex', gap: 8 }}
              onSubmit={async (e) => {
                e.preventDefault();
                if (!manualClip.trim()) return;
                setClipBusy(true);
                setClipMsg(null);
                try {
                  await pushClipboardToDevice(device.id, manualClip);
                  setManualClip('');
                  setClipMsg(`Snippet encrypted & delivered to ${device.name}.`);
                } catch (err) {
                  setClipMsg(err instanceof Error ? err.message : 'Send failed.');
                } finally {
                  setClipBusy(false);
                }
              }}
            >
              <input
                className="input"
                style={{ height: 38, fontSize: 14 }}
                type="text"
                placeholder="Or type/paste snippet to push directly…"
                value={manualClip}
                onChange={(e) => setManualClip(e.target.value)}
              />
              <button type="submit" className="btn btn--sm" disabled={clipBusy || !canRpcToPeer || !device.isOnline || !manualClip.trim()}>
                <span>Push</span>
              </button>
            </form>

            {clipMsg && <div className="notice">{clipMsg}</div>}

            {latestClip ? (
              <div className="hairline" style={{ borderRadius: 14, padding: 12, background: 'rgba(var(--canvas-rgb), 0.45)', display: 'grid', gap: 8 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span className="eyebrow">
                    Latest Encrypted Snippet ({latestClip.direction === 'in' ? 'Received' : 'Sent'})
                  </span>
                  <button
                    type="button"
                    className="btn btn--xs"
                    onClick={() => void copyEntryToLocalClipboard(latestClip)}
                  >
                    <CheckIcon size={12} />
                    <span>Copy</span>
                  </button>
                </div>
                {latestClip.kind === 'image' && latestClip.imagePng ? (
                  <img
                    src={`data:image/png;base64,${latestClip.imagePng}`}
                    alt="Synced clipboard preview"
                    style={{ maxHeight: 110, borderRadius: 8, objectFit: 'contain' }}
                  />
                ) : (
                  <pre className="mono" style={{ margin: 0, fontSize: 12, whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 84, overflowY: 'auto' }}>
                    {latestClip.text}
                  </pre>
                )}
              </div>
            ) : (
              <p className="muted" style={{ fontSize: 13 }}>
                No clipboard payloads exchanged in this session yet.
              </p>
            )}
          </div>
        </Squircle>

        {/* ==================== MODULE 5: HANDOFF & LINK CONTINUITY ==================== */}
        <Squircle variant="glass" className="mod-col-4">
          <div className="sq__content">
            <div>
              <span className="eyebrow">Module 05 · Tab Continuity</span>
              <h3 className="mod-title">Instant Link Handoff</h3>
            </div>

            <form onSubmit={onHandoffSubmit} style={{ display: 'grid', gap: 10 }}>
              <input
                className="input"
                style={{ height: 42, fontSize: 14 }}
                type="text"
                placeholder="https://developer.mozilla.org/..."
                value={handoffInput}
                onChange={(e) => setHandoffInput(e.target.value)}
              />
              <button
                type="submit"
                className="btn btn--solid btn--sm"
                disabled={!canRpcToPeer || !device.isOnline || !handoffInput.trim()}
              >
                <span className="dot" />
                <span>Open on {device.name}</span>
                <ArrowUpRightIcon />
              </button>
            </form>

            {handoffStatus && <div className="notice">{handoffStatus}</div>}

            {handoffHistory.length > 0 && (
              <div style={{ display: 'grid', gap: 6, maxHeight: 130, overflowY: 'auto' }}>
                {handoffHistory.slice(0, 5).map((h) => (
                  <a
                    key={h.id}
                    href={h.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="hairline mono"
                    style={{
                      padding: '8px 10px',
                      borderRadius: 10,
                      fontSize: 12,
                      textDecoration: 'none',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 8,
                    }}
                  >
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {h.direction === 'in' ? '← ' : '→ '}{h.url}
                    </span>
                    <ArrowUpRightIcon size={13} />
                  </a>
                ))}
              </div>
            )}
          </div>
        </Squircle>

        {/* ==================== MODULE 6: CAMERA & SCREEN CONTINUITY ==================== */}
        <Squircle variant="glass" className="mod-col-4">
          <div className="sq__content">
            <div>
              <span className="eyebrow">Module 06 · WebRTC MediaStream</span>
              <h3 className="mod-title">Camera &amp; Screen Continuity</h3>
            </div>

            {liveMedia && liveMedia.peerDeviceId === device.id ? (
              <div style={{ display: 'grid', gap: 10 }}>
                <video
                  ref={videoRef}
                  autoPlay
                  playsInline
                  muted={liveMedia.direction === 'outgoing'}
                  style={{
                    width: '100%',
                    maxHeight: 200,
                    borderRadius: 14,
                    background: '#0F1012',
                    border: 'var(--hairline)',
                    objectFit: 'contain',
                  }}
                />
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span className="badge">
                    {liveMedia.direction === 'incoming' ? 'Receiving' : 'Streaming'} {liveMedia.kind}
                  </span>
                  <button type="button" className="btn btn--xs btn--danger" onClick={stopLiveMedia}>
                    <span>End Stream</span>
                  </button>
                </div>
              </div>
            ) : (
              <div style={{ display: 'grid', gap: 8 }}>
                <p className="muted" style={{ fontSize: 13 }}>
                  Stream a phone camera as a wireless webcam or share a screen peer-to-peer (target user must approve).
                </p>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn--sm"
                    disabled={!canRpcToPeer || !device.isOnline || device.clientMode === 'COMPANION_AGENT'}
                    onClick={async () => {
                      setMediaNotice(null);
                      try {
                        await requestMediaFromDevice(device.id, 'camera');
                        setMediaNotice(`Requested camera consent on ${device.name}…`);
                      } catch (err) {
                        setMediaNotice(err instanceof Error ? err.message : 'Request failed.');
                      }
                    }}
                  >
                    <span>Request Camera</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn--sm"
                    disabled={!canRpcToPeer || !device.isOnline || device.clientMode === 'COMPANION_AGENT'}
                    onClick={async () => {
                      setMediaNotice(null);
                      try {
                        await requestMediaFromDevice(device.id, 'screen');
                        setMediaNotice(`Requested screen consent on ${device.name}…`);
                      } catch (err) {
                        setMediaNotice(err instanceof Error ? err.message : 'Request failed.');
                      }
                    }}
                  >
                    <span>Request Screen</span>
                  </button>
                </div>
                <button
                  type="button"
                  className="btn btn--sm btn--ghost"
                  disabled={!canRpcToPeer || !device.isOnline || device.clientMode === 'COMPANION_AGENT'}
                  onClick={async () => {
                    setMediaNotice(null);
                    try {
                      await shareLocalMediaToDevice(device.id, 'screen');
                    } catch (err) {
                      setMediaNotice(err instanceof Error ? err.message : 'Screen capture cancelled.');
                    }
                  }}
                >
                  <span>Share My Screen to {device.name}</span>
                </button>
                {mediaNotice && <div className="notice">{mediaNotice}</div>}
              </div>
            )}
          </div>
        </Squircle>

        {/* ==================== MODULE 7: FIND & RING + SECURITY ==================== */}
        <Squircle variant="glass" className="mod-col-4">
          <div className="sq__content" style={{ justifyContent: 'space-between' }}>
            <div style={{ display: 'grid', gap: 10 }}>
              <div>
                <span className="eyebrow">Module 07 · Locator &amp; Trust</span>
                <h3 className="mod-title">Find &amp; Security</h3>
              </div>
              <p className="muted" style={{ fontSize: 13 }}>
                Trigger an audible synthesized beacon on {device.name} or permanently revoke its ECDH device credential.
              </p>

              <button
                type="button"
                className="btn btn--solid btn--sm"
                disabled={ringBusy || (!isSelf && (!canRpcToPeer || !device.isOnline))}
                onClick={async () => {
                  setRingBusy(true);
                  setRingMsg(null);
                  try {
                    const played = await ringDevice(device.id);
                    setRingMsg(played ? 'Locator chime played on device.' : 'Device received ring (tap banner on device if muted).');
                  } catch (err) {
                    setRingMsg(err instanceof Error ? err.message : 'Could not ring device.');
                  } finally {
                    setRingBusy(false);
                  }
                }}
              >
                {ringBusy ? <span className="spinner" /> : <span className="dot" />}
                <span>Play Sound</span>
              </button>

              {ringMsg && <div className="notice">{ringMsg}</div>}
            </div>

            <div style={{ borderTop: 'var(--hairline)', paddingTop: 12 }}>
              {!confirmUnpair ? (
                <button
                  type="button"
                  className="btn btn--sm btn--danger btn--block"
                  onClick={() => setConfirmUnpair(true)}
                >
                  <span>Revoke &amp; Unpair Device</span>
                </button>
              ) : (
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn--sm btn--solid"
                    style={{ flex: 1, background: 'var(--wild)', color: 'var(--on-wild)', borderColor: 'var(--wild)' }}
                    onClick={() => void unpairDevice(device.id)}
                  >
                    <span>Confirm Revoke</span>
                  </button>
                  <button type="button" className="btn btn--sm" onClick={() => setConfirmUnpair(false)}>
                    <span>Cancel</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </Squircle>

        {/* ==================== MODULE 8: NOTIFICATION & QUICK-DROP SCRATCHPAD ==================== */}
        <Squircle variant="glass" className="mod-col-12">
          <div className="sq__content">
            <div className="mod-head" style={{ flexWrap: 'wrap' }}>
              <div>
                <span className="eyebrow">Module 08 · Synchronized E2EE Buffer &amp; Web Push</span>
                <h3 className="mod-title">Quick-Drop Scratchpad &amp; Cross-Device Alert</h3>
              </div>
              <button
                type="button"
                className="btn btn--xs"
                disabled={!currentDeviceId || pushEnabled}
                onClick={async () => {
                  const ok = await enableWebPush();
                  setPushEnabled(ok);
                  setNotifStatus(ok ? 'Service Worker VAPID Web Push enabled for this browser.' : 'Web Push permission declined or unsupported.');
                }}
              >
                <span>{pushEnabled ? 'Web Push Active' : 'Enable Web Push'}</span>
              </button>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 18 }}>
              <div className="field">
                <label htmlFor="fx-scratch">
                  Live E2EE Scratchpad {scratchpad.updatedAt ? `· synced ${new Date(scratchpad.updatedAt).toLocaleTimeString()}` : ''}
                </label>
                <textarea
                  id="fx-scratch"
                  className="input mono"
                  style={{ minHeight: 112, fontSize: 13 }}
                  placeholder="Type notes, commands, Wi-Fi passwords, or code snippets — encrypted live to online mesh peers…"
                  value={scratchpad.text}
                  onChange={(e) => void updateScratchpad(e.target.value)}
                />
              </div>

              <form
                style={{ display: 'grid', gap: 10, alignContent: 'start' }}
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!notifBody.trim()) return;
                  setNotifStatus(null);
                  try {
                    const res = await sendNotificationToDevice(device.id, notifTitle.trim() || 'FlowEra Ping', notifBody.trim());
                    setNotifBody('');
                    setNotifStatus(
                      res.delivered
                        ? `Delivered live to ${device.name}.`
                        : res.pushed
                          ? `${device.name} is offline — wake-up Web Push dispatched.`
                          : `${device.name} is offline.`,
                    );
                  } catch (err) {
                    setNotifStatus(err instanceof Error ? err.message : 'Notification failed.');
                  }
                }}
              >
                <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--ink-65)' }}>
                  Push Alert to {device.name}
                </span>
                <input
                  className="input"
                  style={{ height: 40, fontSize: 14 }}
                  type="text"
                  placeholder="Title (optional)"
                  value={notifTitle}
                  onChange={(e) => setNotifTitle(e.target.value)}
                />
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    className="input"
                    style={{ height: 40, fontSize: 14 }}
                    type="text"
                    placeholder="Message payload…"
                    value={notifBody}
                    onChange={(e) => setNotifBody(e.target.value)}
                  />
                  <button type="submit" className="btn btn--solid btn--sm" disabled={!canRpcToPeer || !notifBody.trim()}>
                    <span className="dot" />
                    <span>Send</span>
                  </button>
                </div>
                {notifStatus && <div className="notice">{notifStatus}</div>}
              </form>
            </div>
          </div>
        </Squircle>
      </div>
    </div>
  );
}

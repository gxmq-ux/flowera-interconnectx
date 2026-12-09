import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { io, type Socket } from 'socket.io-client';
import {
  b64ToBytes,
  bytesToB64,
  HEARTBEAT_INTERVAL_MS,
  openJson,
  randomId,
  RELAY_EVENTS,
  sealJson,
  type ClipboardPayload,
  type DeviceDTO,
  type DevicePresenceEvent,
  type EncryptedEnvelope,
  type LocationError,
  type LocationPayload,
  type PairingStatusEvent,
  type RelayEvent,
  type RelayOfferPayload,
  type TelemetryPayload,
  type UserDTO,
} from '@flowera/shared';
import { apiFetch, getPublicConfig } from './api';
import {
  collectWebTelemetry,
  detectCapabilities,
  detectLocalDeviceMeta,
  playLocatorChime,
  requestLocalGeolocation,
} from './deviceMeta';
import { deleteDeviceIdentity, getPairwiseKey, loadDeviceIdentity, preparePendingIdentity } from './keystore';
import { PeerTransportManager, type ActiveTransfer, type SignalPayload } from './webrtc';

export interface HandoffEntry {
  id: string;
  url: string;
  title?: string;
  fromDeviceId: string;
  toDeviceId: string;
  at: number;
  direction: 'in' | 'out';
}

export interface ClipboardHistoryEntry extends ClipboardPayload {
  id: string;
  fromDeviceId: string;
  direction: 'in' | 'out';
  autoApplied: boolean;
}

export interface ToastItem {
  id: string;
  title: string;
  body: string;
  actionLabel?: string;
  onAction?: () => void;
}

export interface IncomingMediaPrompt {
  sessionId: string;
  fromDeviceId: string;
  kind: 'camera' | 'screen';
}

export interface LiveMediaSession {
  sessionId: string;
  peerDeviceId: string;
  kind: 'camera' | 'screen';
  direction: 'incoming' | 'outgoing';
  stream: MediaStream;
  stop: () => void;
}

interface MeshContextValue {
  loading: boolean;
  unauthenticated: boolean;
  user: UserDTO | null;
  viaSession: boolean;
  devices: DeviceDTO[];
  currentDeviceId: string | null;
  hasLocalKey: boolean;
  selectedDeviceId: string | null;
  setSelectedDeviceId: (id: string | null) => void;
  socketConnected: boolean;

  // Live state per device
  latencyByDevice: Record<string, number | null>;
  locationsByDevice: Record<string, LocationPayload | LocationError>;
  telemetryByDevice: Record<string, TelemetryPayload>;
  telemetryHistoryByDevice: Record<string, number[]>;
  clipboardHistory: ClipboardHistoryEntry[];
  handoffHistory: HandoffEntry[];
  transfers: ActiveTransfer[];
  scratchpad: { text: string; updatedAt: number; fromDeviceId?: string };
  toasts: ToastItem[];
  dismissToast: (id: string) => void;
  pairingEvents: PairingStatusEvent | null;
  incomingMediaPrompt: IncomingMediaPrompt | null;
  liveMedia: LiveMediaSession | null;

  // Actions
  refreshDevices: () => Promise<void>;
  registerCurrentBrowser: (customName?: string) => Promise<DeviceDTO>;
  renameDevice: (deviceId: string, name: string) => Promise<void>;
  unpairDevice: (deviceId: string) => Promise<void>;
  signOut: () => Promise<void>;

  pingDevice: (deviceId: string) => Promise<number | null>;
  requestLocation: (deviceId: string) => Promise<LocationPayload | LocationError>;
  pushClipboardToDevice: (deviceId: string, manualText?: string) => Promise<void>;
  pullClipboardFromDevice: (deviceId: string) => Promise<ClipboardPayload>;
  copyEntryToLocalClipboard: (entry: ClipboardPayload) => Promise<void>;
  sendHandoffUrl: (deviceId: string, url: string) => Promise<void>;
  ringDevice: (deviceId: string) => Promise<boolean>;
  sendNotificationToDevice: (deviceId: string, title: string, body: string) => Promise<{ delivered: boolean; pushed?: boolean }>;
  updateScratchpad: (text: string, targetDeviceId?: string) => Promise<void>;
  sendFilesToDevice: (deviceId: string, files: File[], forceRelay?: boolean) => Promise<void>;
  requestMediaFromDevice: (deviceId: string, kind: 'camera' | 'screen') => Promise<void>;
  shareLocalMediaToDevice: (deviceId: string, kind: 'camera' | 'screen') => Promise<void>;
  respondIncomingMedia: (accept: boolean) => Promise<void>;
  stopLiveMedia: () => void;
  enableWebPush: () => Promise<boolean>;
}

const MeshContext = createContext<MeshContextValue | null>(null);

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export function MeshProvider({ children }: { children: ReactNode }) {
  const [loading, setLoading] = useState(true);
  const [unauthenticated, setUnauthenticated] = useState(false);
  const [user, setUser] = useState<UserDTO | null>(null);
  const [viaSession, setViaSession] = useState(false);
  const [devices, setDevices] = useState<DeviceDTO[]>([]);
  const [currentDeviceId, setCurrentDeviceId] = useState<string | null>(null);
  const [hasLocalKey, setHasLocalKey] = useState(false);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);
  const [socketConnected, setSocketConnected] = useState(false);
  const [socketNonce, setSocketNonce] = useState(0);

  const [latencyByDevice, setLatencyByDevice] = useState<Record<string, number | null>>({});
  const [locationsByDevice, setLocationsByDevice] = useState<Record<string, LocationPayload | LocationError>>({});
  const [telemetryByDevice, setTelemetryByDevice] = useState<Record<string, TelemetryPayload>>({});
  const [telemetryHistoryByDevice, setTelemetryHistoryByDevice] = useState<Record<string, number[]>>({});
  const [clipboardHistory, setClipboardHistory] = useState<ClipboardHistoryEntry[]>([]);
  const [handoffHistory, setHandoffHistory] = useState<HandoffEntry[]>([]);
  const [transfers, setTransfers] = useState<ActiveTransfer[]>([]);
  const [scratchpad, setScratchpad] = useState<{ text: string; updatedAt: number; fromDeviceId?: string }>(() => {
    try {
      const saved = localStorage.getItem('fx:scratchpad');
      if (saved) return JSON.parse(saved);
    } catch { /* ignore */ }
    return { text: '', updatedAt: 0 };
  });
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [pairingEvents, setPairingEvents] = useState<PairingStatusEvent | null>(null);
  const [incomingMediaPrompt, setIncomingMediaPrompt] = useState<IncomingMediaPrompt | null>(null);
  const [liveMedia, setLiveMedia] = useState<LiveMediaSession | null>(null);

  const socketRef = useRef<Socket | null>(null);
  const devicesRef = useRef<DeviceDTO[]>([]);
  devicesRef.current = devices;
  const currentDeviceIdRef = useRef<string | null>(null);
  currentDeviceIdRef.current = currentDeviceId;

  const pendingRpc = useRef(new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>());
  const pingSentAt = useRef(new Map<string, number>());
  const telemetrySubscribers = useRef(new Map<string, number>()); // subscriberDeviceId -> expiresAtMs
  const transportRef = useRef<PeerTransportManager | null>(null);

  const addToast = useCallback((toast: Omit<ToastItem, 'id'>) => {
    const id = randomId(6);
    setToasts((prev) => [{ id, ...toast }, ...prev].slice(0, 4));
    if (!toast.onAction) {
      setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 6500);
    }
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const getPeerKey = useCallback(async (peerId: string): Promise<CryptoKey> => {
    const myId = currentDeviceIdRef.current;
    if (!myId) throw new Error('Register this browser as a device to establish end-to-end encryption.');
    const peer = devicesRef.current.find((d) => d.id === peerId);
    if (!peer) throw new Error('Target device not found in mesh.');
    return getPairwiseKey(myId, peer.id, peer.publicKeyJwk);
  }, []);

  const sendEncrypted = useCallback(
    async (toDeviceId: string, event: RelayEvent | string, payload: unknown, rid?: string): Promise<{ delivered: boolean; reason?: string; pushed?: boolean }> => {
      const sock = socketRef.current;
      const myId = currentDeviceIdRef.current;
      if (!sock || !myId) throw new Error('This browser must be registered as a device to send E2EE commands.');
      const key = await getPeerKey(toDeviceId);
      const env = await sealJson(key, myId, toDeviceId, event, payload);
      return new Promise((resolve) => {
        sock.timeout(8000).emit(event, { to: toDeviceId, rid, env }, (err: unknown, resp?: { delivered: boolean; reason?: string; pushed?: boolean }) => {
          if (err || !resp) resolve({ delivered: false, reason: 'TIMEOUT' });
          else resolve(resp);
        });
      });
    },
    [getPeerKey],
  );

  // Upsert active transfer state
  const upsertTransfer = useCallback((t: ActiveTransfer) => {
    setTransfers((prev) => {
      const idx = prev.findIndex((x) => x.id === t.id);
      if (idx === -1) return [t, ...prev].slice(0, 25);
      const copy = [...prev];
      copy[idx] = { ...copy[idx], ...t };
      return copy;
    });
  }, []);

  // Initialize PeerTransportManager
  useEffect(() => {
    const mgr = new PeerTransportManager(
      () => currentDeviceIdRef.current,
      getPeerKey,
      sendEncrypted,
      upsertTransfer,
      (sessionId, peerId, stream, kind) => {
        setLiveMedia({
          sessionId,
          peerDeviceId: peerId,
          kind,
          direction: 'incoming',
          stream,
          stop: () => void mgr.stopMediaSession(sessionId, peerId),
        });
      },
      (sessionId) => {
        setLiveMedia((curr) => (curr && curr.sessionId === sessionId ? null : curr));
      },
    );
    transportRef.current = mgr;
    return () => mgr.dispose();
  }, [getPeerKey, sendEncrypted, upsertTransfer]);

  const refreshDevices = useCallback(async () => {
    const res = await apiFetch<{ devices: DeviceDTO[]; currentDeviceId: string | null }>('/api/devices');
    setDevices(res.devices);
    setCurrentDeviceId(res.currentDeviceId);
    if (res.currentDeviceId) {
      const localId = await loadDeviceIdentity(res.currentDeviceId);
      setHasLocalKey(Boolean(localId));
    } else {
      setHasLocalKey(false);
    }
    setSelectedDeviceId((prev) => {
      if (prev && res.devices.some((d) => d.id === prev)) return prev;
      // Prefer selecting a peer device if one exists, otherwise first device, otherwise null (zero dummy data!)
      const peer = res.devices.find((d) => d.id !== res.currentDeviceId);
      return peer?.id ?? res.devices[0]?.id ?? null;
    });
  }, []);

  // Initial session + devices bootstrap
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const me = await apiFetch<{ user: UserDTO; auth: { viaSession: boolean; deviceId: string | null } }>('/api/auth/me');
        if (!active) return;
        setUser(me.user);
        setViaSession(me.auth.viaSession);
        await refreshDevices();
      } catch {
        if (active) setUnauthenticated(true);
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [refreshDevices]);

  // Decrypt persisted lastLocationEnc for any device once we have a local key
  useEffect(() => {
    if (!currentDeviceId || !hasLocalKey) return;
    devices.forEach((d) => {
      if (!d.lastLocationEnc || locationsByDevice[d.id]) return;
      const env = d.lastLocationEnc;
      if (env.to !== currentDeviceId && env.from !== currentDeviceId) return;
      const peerId = env.from === currentDeviceId ? env.to : env.from;
      getPeerKey(peerId)
        .then((k) => openJson<LocationPayload | LocationError>(k, 'rpc:location:response', env))
        .then((loc) => setLocationsByDevice((prev) => (prev[d.id] ? prev : { ...prev, [d.id]: loc })))
        .catch(() => {});
    });
  }, [currentDeviceId, devices, getPeerKey, hasLocalKey, locationsByDevice]);

  const copyEntryToLocalClipboard = useCallback(async (entry: ClipboardPayload) => {
    if (entry.kind === 'image' && entry.imagePng && navigator.clipboard?.write) {
      const bytes = b64ToBytes(entry.imagePng);
      const blob = new Blob([bytes as BlobPart], { type: 'image/png' });
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      return;
    }
    if (entry.text !== undefined && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(entry.text);
    }
  }, []);

  // Live Socket.IO connection & full E2EE RPC responder loop
  useEffect(() => {
    if (loading || unauthenticated || !user) return;

    const sock = io({
      withCredentials: true,
      transports: ['websocket', 'polling'],
    });
    socketRef.current = sock;

    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

    sock.on('connect', () => {
      setSocketConnected(true);
      if (currentDeviceIdRef.current) {
        sock.emit('device:heartbeat', detectCapabilities());
      }
      heartbeatTimer = setInterval(() => {
        if (currentDeviceIdRef.current) {
          sock.emit('device:heartbeat', detectCapabilities());
        }
      }, HEARTBEAT_INTERVAL_MS);
    });

    sock.on('disconnect', () => {
      setSocketConnected(false);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
    });

    sock.on('device:paired', ({ device }: { device: DeviceDTO }) => {
      setDevices((prev) => {
        const exists = prev.some((d) => d.id === device.id);
        return exists ? prev.map((d) => (d.id === device.id ? device : d)) : [...prev, device];
      });
      setSelectedDeviceId((curr) => (device.id !== currentDeviceIdRef.current ? device.id : curr ?? device.id));
    });

    sock.on('device:updated', ({ device }: { device: DeviceDTO }) => {
      setDevices((prev) => prev.map((d) => (d.id === device.id ? device : d)));
    });

    sock.on('device:removed', ({ deviceId }: { deviceId: string }) => {
      setDevices((prev) => {
        const next = prev.filter((d) => d.id !== deviceId);
        setSelectedDeviceId((sel) => (sel === deviceId ? next[0]?.id ?? null : sel));
        return next;
      });
    });

    sock.on('device:revoked', async ({ deviceId }: { deviceId: string }) => {
      if (deviceId === currentDeviceIdRef.current) {
        await deleteDeviceIdentity(deviceId).catch(() => {});
        setCurrentDeviceId(null);
        setHasLocalKey(false);
        addToast({ title: 'Device unpaired', body: 'This browser session was unpaired from the mesh.' });
        if (!viaSession) setUnauthenticated(true);
      }
    });

    sock.on('device:presence', (ev: DevicePresenceEvent) => {
      setDevices((prev) =>
        prev.map((d) =>
          d.id === ev.deviceId
            ? {
                ...d,
                isOnline: ev.isOnline,
                lastSeenAt: ev.lastSeenAt,
                capabilities: ev.capabilities ? { ...d.capabilities, ...ev.capabilities } : d.capabilities,
              }
            : d,
        ),
      );
    });

    sock.on('pairing:status', (ev: PairingStatusEvent) => {
      setPairingEvents(ev);
    });

    // Attach decrypting listener for every relayed E2EE event
    const handleRelay = (event: RelayEvent) => async (msg: { from: string; rid?: string; env: EncryptedEnvelope }) => {
      try {
        const key = await getPeerKey(msg.from);
        const data = await openJson<Record<string, unknown>>(key, event, msg.env);
        const peerName = devicesRef.current.find((d) => d.id === msg.from)?.name ?? 'Paired device';

        switch (event) {
          case 'rpc:ping': {
            await sendEncrypted(msg.from, 'rpc:pong', { sentAt: data.sentAt }, msg.rid);
            break;
          }
          case 'rpc:pong': {
            if (msg.rid && pingSentAt.current.has(msg.rid)) {
              const rtt = Math.max(1, Math.round(performance.now() - pingSentAt.current.get(msg.rid)!));
              pingSentAt.current.delete(msg.rid);
              setLatencyByDevice((prev) => ({ ...prev, [msg.from]: rtt }));
            }
            if (msg.rid && pendingRpc.current.has(msg.rid)) {
              const p = pendingRpc.current.get(msg.rid)!;
              clearTimeout(p.timer);
              pendingRpc.current.delete(msg.rid);
              p.resolve(data);
            }
            break;
          }
          case 'rpc:location:request': {
            const loc = await requestLocalGeolocation();
            await sendEncrypted(msg.from, 'rpc:location:response', loc, msg.rid);
            break;
          }
          case 'rpc:location:response': {
            const loc = data as unknown as LocationPayload | LocationError;
            setLocationsByDevice((prev) => ({ ...prev, [msg.from]: loc }));
            if (msg.rid && pendingRpc.current.has(msg.rid)) {
              const p = pendingRpc.current.get(msg.rid)!;
              clearTimeout(p.timer);
              pendingRpc.current.delete(msg.rid);
              p.resolve(loc);
            }
            break;
          }
          case 'rpc:telemetry:subscribe': {
            telemetrySubscribers.current.set(msg.from, Date.now() + 45_000);
            const snap = await collectWebTelemetry();
            await sendEncrypted(msg.from, 'rpc:telemetry:update', snap);
            break;
          }
          case 'rpc:telemetry:unsubscribe': {
            telemetrySubscribers.current.delete(msg.from);
            break;
          }
          case 'rpc:telemetry:update': {
            const tel = data as unknown as TelemetryPayload;
            setTelemetryByDevice((prev) => ({ ...prev, [msg.from]: tel }));
            const metricPoint =
              tel.source === 'agent'
                ? tel.cpu.loadPercent
                : tel.jsHeap.status === 'ok' && tel.jsHeap.value
                  ? Math.round((tel.jsHeap.value.used / tel.jsHeap.value.limit) * 100)
                  : tel.battery.status === 'ok' && tel.battery.value
                    ? tel.battery.value.level
                    : null;
            if (metricPoint !== null) {
              setTelemetryHistoryByDevice((prev) => ({
                ...prev,
                [msg.from]: [...(prev[msg.from] ?? []).slice(-23), metricPoint],
              }));
            }
            break;
          }
          case 'rpc:clipboard:push': {
            const clip = data as unknown as ClipboardPayload;
            let wroteAutomatically = false;
            try {
              if (document.hasFocus()) {
                await copyEntryToLocalClipboard(clip);
                wroteAutomatically = true;
              }
            } catch {
              wroteAutomatically = false;
            }
            const entry: ClipboardHistoryEntry = {
              ...clip,
              id: randomId(6),
              fromDeviceId: msg.from,
              direction: 'in',
              autoApplied: wroteAutomatically,
            };
            setClipboardHistory((prev) => [entry, ...prev].slice(0, 20));
            addToast({
              title: wroteAutomatically ? `Clipboard synced from ${peerName}` : `Clipboard received from ${peerName}`,
              body: clip.kind === 'image' ? 'Encrypted PNG image ready.' : (clip.text ?? '').slice(0, 90),
              ...(wroteAutomatically
                ? {}
                : {
                    actionLabel: 'Copy to System Clipboard',
                    onAction: () => {
                      void copyEntryToLocalClipboard(clip);
                    },
                  }),
            });
            break;
          }
          case 'rpc:clipboard:pull': {
            let clip: ClipboardPayload | { error: string };
            try {
              const text = await navigator.clipboard.readText();
              clip = { kind: 'text', text, at: Date.now() };
            } catch {
              clip = {
                error: 'Target browser requires focus or explicit clipboard-read permission. Use Send Clipboard on that device or install Companion Agent.',
              };
            }
            await sendEncrypted(msg.from, 'rpc:clipboard:pull:response', clip, msg.rid);
            break;
          }
          case 'rpc:clipboard:pull:response': {
            if (msg.rid && pendingRpc.current.has(msg.rid)) {
              const p = pendingRpc.current.get(msg.rid)!;
              clearTimeout(p.timer);
              pendingRpc.current.delete(msg.rid);
              if (typeof data.error === 'string') p.reject(new Error(data.error));
              else p.resolve(data);
            }
            break;
          }
          case 'rpc:handoff:open': {
            const url = String(data.url ?? '');
            if (!/^https?:\/\//i.test(url)) break;
            const entry: HandoffEntry = {
              id: randomId(6),
              url,
              title: typeof data.title === 'string' ? data.title : undefined,
              fromDeviceId: msg.from,
              toDeviceId: currentDeviceIdRef.current ?? '',
              at: Date.now(),
              direction: 'in',
            };
            setHandoffHistory((prev) => [entry, ...prev].slice(0, 20));
            addToast({
              title: `Tab Handoff from ${peerName}`,
              body: url,
              actionLabel: 'Open Tab',
              onAction: () => {
                window.open(url, '_blank', 'noopener,noreferrer');
              },
            });
            break;
          }
          case 'rpc:find:ring': {
            const played = await playLocatorChime();
            addToast({
              title: `Locator Beacon triggered by ${peerName}`,
              body: played ? 'Playing harmonic locator chime on this device.' : 'Audio muted by browser autoplay policy — tap to chime.',
              ...(played
                ? {}
                : {
                    actionLabel: 'Play Sound',
                    onAction: () => void playLocatorChime(),
                  }),
            });
            await sendEncrypted(msg.from, 'rpc:find:ring:ack', { played, at: Date.now() }, msg.rid);
            break;
          }
          case 'rpc:find:ring:ack': {
            if (msg.rid && pendingRpc.current.has(msg.rid)) {
              const p = pendingRpc.current.get(msg.rid)!;
              clearTimeout(p.timer);
              pendingRpc.current.delete(msg.rid);
              p.resolve(data);
            }
            break;
          }
          case 'rpc:notify': {
            const title = String(data.title ?? `Message from ${peerName}`);
            const body = String(data.body ?? '');
            addToast({ title: `${peerName}: ${title}`, body });
            if ('Notification' in window && Notification.permission === 'granted') {
              new Notification(title, { body, icon: '/favicon.svg' });
            }
            break;
          }
          case 'rpc:scratch:update': {
            const next = {
              text: String(data.text ?? ''),
              updatedAt: Number(data.updatedAt ?? Date.now()),
              fromDeviceId: msg.from,
            };
            setScratchpad((curr) => {
              if (next.updatedAt < curr.updatedAt) return curr;
              try {
                localStorage.setItem('fx:scratchpad', JSON.stringify(next));
              } catch { /* ignore */ }
              return next;
            });
            break;
          }
          case 'rpc:media:request': {
            const kind = data.kind === 'screen' ? 'screen' : 'camera';
            const sessionId = String(data.sessionId ?? randomId(10));
            setIncomingMediaPrompt({ sessionId, fromDeviceId: msg.from, kind });
            break;
          }
          case 'rpc:media:response': {
            if (data.accepted === false) {
              addToast({ title: 'Continuity stream declined', body: `${peerName} declined the ${String(data.kind)} stream request.` });
            }
            break;
          }
          case 'rpc:media:stop': {
            const sid = String(data.sessionId ?? '');
            setLiveMedia((curr) => {
              if (curr && curr.sessionId === sid) {
                curr.stop();
                return null;
              }
              return curr;
            });
            break;
          }
          case 'rpc:transfer:relay-offer': {
            void transportRef.current?.receiveEncryptedRelay(msg.from, data as unknown as RelayOfferPayload);
            break;
          }
          case 'webrtc:offer':
          case 'webrtc:answer':
          case 'webrtc:ice-candidate':
          case 'webrtc:close': {
            await transportRef.current?.handleSignal(msg.from, event, data as unknown as SignalPayload);
            break;
          }
          default:
            break;
        }
      } catch (err) {
        console.warn(`[mesh] Failed handling ${event}`, err);
      }
    };

    for (const event of RELAY_EVENTS) {
      sock.on(event, handleRelay(event));
    }

    // Periodic telemetry publisher while another dashboard has subscribed to us
    const pubTimer = setInterval(async () => {
      const now = Date.now();
      for (const [subId, exp] of telemetrySubscribers.current) {
        if (exp <= now) {
          telemetrySubscribers.current.delete(subId);
          continue;
        }
        const snap = await collectWebTelemetry();
        await sendEncrypted(subId, 'rpc:telemetry:update', snap).catch(() => {});
      }
    }, 3000);

    return () => {
      clearInterval(pubTimer);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      sock.disconnect();
      socketRef.current = null;
    };
  }, [addToast, copyEntryToLocalClipboard, getPeerKey, loading, sendEncrypted, socketNonce, unauthenticated, user, viaSession]);

  // Subscribe to telemetry + measure RTT latency whenever selectedDeviceId changes
  useEffect(() => {
    if (!selectedDeviceId) return;
    const selected = devicesRef.current.find((d) => d.id === selectedDeviceId);
    if (!selected) return;

    // Local self-telemetry if viewing this registered browser
    if (selectedDeviceId === currentDeviceId) {
      let cancelled = false;
      const pollLocal = async () => {
        const snap = await collectWebTelemetry();
        if (cancelled) return;
        setTelemetryByDevice((prev) => ({ ...prev, [selectedDeviceId]: snap }));
        setLatencyByDevice((prev) => ({ ...prev, [selectedDeviceId]: 0 }));
      };
      void pollLocal();
      const iv = setInterval(() => void pollLocal(), 3000);
      return () => {
        cancelled = true;
        clearInterval(iv);
      };
    }

    if (!currentDeviceId || !hasLocalKey || !socketConnected || !selected.isOnline) return;

    const renew = () => {
      void sendEncrypted(selectedDeviceId, 'rpc:telemetry:subscribe', { at: Date.now() }).catch(() => {});
      const rid = randomId(8);
      pingSentAt.current.set(rid, performance.now());
      void sendEncrypted(selectedDeviceId, 'rpc:ping', { sentAt: Date.now() }, rid).catch(() => {});
    };

    renew();
    const timer = setInterval(renew, 12_000);
    return () => {
      clearInterval(timer);
      void sendEncrypted(selectedDeviceId, 'rpc:telemetry:unsubscribe', {}).catch(() => {});
    };
  }, [currentDeviceId, hasLocalKey, selectedDeviceId, sendEncrypted, socketConnected]);

  // ---- High-level controller actions ----
  const registerCurrentBrowser = useCallback(async (customName?: string): Promise<DeviceDTO> => {
    const meta = detectLocalDeviceMeta();
    const caps = detectCapabilities();
    const pending = await preparePendingIdentity();
    const res = await apiFetch<{ device: DeviceDTO }>('/api/devices/register-current', {
      method: 'POST',
      body: JSON.stringify({
        name: customName?.trim() || meta.name,
        osFamily: meta.osFamily,
        deviceType: meta.deviceType,
        publicKeyJwk: pending.publicKeyJwk,
        capabilities: caps,
      }),
    });
    await pending.commit(res.device.id);
    setCurrentDeviceId(res.device.id);
    setHasLocalKey(true);
    setDevices((prev) => (prev.some((d) => d.id === res.device.id) ? prev : [...prev, { ...res.device, isOnline: true }]));
    setSelectedDeviceId((curr) => curr ?? res.device.id);
    // Reconnect socket so the new HttpOnly fx_device cookie authenticates the device room
    setSocketNonce((n) => n + 1);
    return res.device;
  }, []);

  const renameDevice = useCallback(async (deviceId: string, name: string) => {
    const res = await apiFetch<{ device: DeviceDTO }>(`/api/devices/${deviceId}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    });
    setDevices((prev) => prev.map((d) => (d.id === deviceId ? res.device : d)));
  }, []);

  const unpairDevice = useCallback(async (deviceId: string) => {
    await apiFetch(`/api/devices/${deviceId}`, { method: 'DELETE' });
    if (deviceId === currentDeviceIdRef.current) {
      await deleteDeviceIdentity(deviceId).catch(() => {});
      setCurrentDeviceId(null);
      setHasLocalKey(false);
      setSocketNonce((n) => n + 1);
    }
    setDevices((prev) => {
      const next = prev.filter((d) => d.id !== deviceId);
      setSelectedDeviceId((sel) => (sel === deviceId ? next[0]?.id ?? null : sel));
      return next;
    });
  }, []);

  const signOut = useCallback(async () => {
    if (viaSession) {
      await apiFetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
    }
    window.location.href = '/auth';
  }, [viaSession]);

  const callRpcWithReply = useCallback(
    <T,>(toDeviceId: string, event: RelayEvent, payload: unknown, timeoutMs = 12_000): Promise<T> => {
      const rid = randomId(8);
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingRpc.current.delete(rid);
          reject(new Error('Target device did not respond in time.'));
        }, timeoutMs);
        pendingRpc.current.set(rid, { resolve: resolve as (v: unknown) => void, reject, timer });
        sendEncrypted(toDeviceId, event, payload, rid)
          .then((ack) => {
            if (!ack.delivered) {
              clearTimeout(timer);
              pendingRpc.current.delete(rid);
              reject(new Error(ack.reason === 'OFFLINE' ? 'Target device is currently offline.' : `Delivery failed (${ack.reason ?? 'error'})`));
            }
          })
          .catch((err) => {
            clearTimeout(timer);
            pendingRpc.current.delete(rid);
            reject(err instanceof Error ? err : new Error('RPC failed'));
          });
      });
    },
    [sendEncrypted],
  );

  const pingDevice = useCallback(
    async (deviceId: string): Promise<number | null> => {
      if (deviceId === currentDeviceIdRef.current) return 0;
      const rid = randomId(8);
      pingSentAt.current.set(rid, performance.now());
      try {
        const ack = await sendEncrypted(deviceId, 'rpc:ping', { sentAt: Date.now() }, rid);
        if (!ack.delivered) {
          pingSentAt.current.delete(rid);
          return null;
        }
        return latencyByDevice[deviceId] ?? null;
      } catch {
        pingSentAt.current.delete(rid);
        return null;
      }
    },
    [latencyByDevice, sendEncrypted],
  );

  const requestLocation = useCallback(
    async (deviceId: string): Promise<LocationPayload | LocationError> => {
      if (deviceId === currentDeviceIdRef.current) {
        const loc = await requestLocalGeolocation();
        setLocationsByDevice((prev) => ({ ...prev, [deviceId]: loc }));
        return loc;
      }
      const loc = await callRpcWithReply<LocationPayload | LocationError>(deviceId, 'rpc:location:request', { at: Date.now() }, 14_000);
      setLocationsByDevice((prev) => ({ ...prev, [deviceId]: loc }));
      return loc;
    },
    [callRpcWithReply],
  );

  const pushClipboardToDevice = useCallback(
    async (deviceId: string, manualText?: string) => {
      let payload: ClipboardPayload | null = null;
      if (manualText !== undefined) {
        payload = { kind: 'text', text: manualText, at: Date.now() };
      } else {
        // Try rich clipboard first (PNG image), then text
        if (navigator.clipboard?.read) {
          try {
            const items = await navigator.clipboard.read();
            for (const item of items) {
              if (item.types.includes('image/png')) {
                const blob = await item.getType('image/png');
                const bytes = new Uint8Array(await blob.arrayBuffer());
                payload = { kind: 'image', imagePng: bytesToB64(bytes), at: Date.now() };
                break;
              }
            }
          } catch { /* fall back to readText */ }
        }
        if (!payload) {
          const text = await navigator.clipboard.readText();
          if (!text) throw new Error('Your local clipboard is empty.');
          payload = { kind: 'text', text, at: Date.now() };
        }
      }
      const ack = await sendEncrypted(deviceId, 'rpc:clipboard:push', payload);
      if (!ack.delivered) throw new Error(ack.reason === 'OFFLINE' ? 'Target device is offline.' : 'Could not deliver clipboard.');
      const outEntry: ClipboardHistoryEntry = {
        ...payload!,
        id: randomId(6),
        fromDeviceId: currentDeviceIdRef.current ?? '',
        direction: 'out',
        autoApplied: true,
      };
      setClipboardHistory((prev) => [outEntry, ...prev].slice(0, 20));
    },
    [sendEncrypted],
  );

  const pullClipboardFromDevice = useCallback(
    async (deviceId: string): Promise<ClipboardPayload> => {
      const clip = await callRpcWithReply<ClipboardPayload>(deviceId, 'rpc:clipboard:pull', { at: Date.now() });
      const entry: ClipboardHistoryEntry = {
        ...clip,
        id: randomId(6),
        fromDeviceId: deviceId,
        direction: 'in',
        autoApplied: false,
      };
      setClipboardHistory((prev) => [entry, ...prev].slice(0, 20));
      return clip;
    },
    [callRpcWithReply],
  );

  const sendHandoffUrl = useCallback(
    async (deviceId: string, rawUrl: string) => {
      let normalized = rawUrl.trim();
      if (!/^https?:\/\//i.test(normalized)) normalized = `https://${normalized}`;
      const parsed = new URL(normalized);
      const ack = await sendEncrypted(deviceId, 'rpc:handoff:open', { url: parsed.toString(), at: Date.now() });
      if (!ack.delivered) throw new Error(ack.reason === 'OFFLINE' ? 'Target device is offline.' : 'Could not deliver handoff link.');
      const outHandoff: HandoffEntry = {
        id: randomId(6),
        url: parsed.toString(),
        fromDeviceId: currentDeviceIdRef.current ?? '',
        toDeviceId: deviceId,
        at: Date.now(),
        direction: 'out',
      };
      setHandoffHistory((prev) => [outHandoff, ...prev].slice(0, 20));
    },
    [sendEncrypted],
  );

  const ringDevice = useCallback(
    async (deviceId: string): Promise<boolean> => {
      if (deviceId === currentDeviceIdRef.current) {
        return playLocatorChime();
      }
      const ack = await callRpcWithReply<{ played: boolean }>(deviceId, 'rpc:find:ring', { at: Date.now() }, 8000);
      return Boolean(ack.played);
    },
    [callRpcWithReply],
  );

  const sendNotificationToDevice = useCallback(
    async (deviceId: string, title: string, body: string) => {
      return sendEncrypted(deviceId, 'rpc:notify', { title, body, at: Date.now() });
    },
    [sendEncrypted],
  );

  const updateScratchpad = useCallback(
    async (text: string, targetDeviceId?: string) => {
      const next = { text, updatedAt: Date.now(), fromDeviceId: currentDeviceIdRef.current ?? undefined };
      setScratchpad(next);
      try {
        localStorage.setItem('fx:scratchpad', JSON.stringify(next));
      } catch { /* ignore */ }
      if (!currentDeviceIdRef.current || !hasLocalKey) return;
      const targets = targetDeviceId
        ? devicesRef.current.filter((d) => d.id === targetDeviceId && d.id !== currentDeviceIdRef.current && d.isOnline)
        : devicesRef.current.filter((d) => d.id !== currentDeviceIdRef.current && d.isOnline);
      await Promise.all(targets.map((peer) => sendEncrypted(peer.id, 'rpc:scratch:update', next).catch(() => {})));
    },
    [hasLocalKey, sendEncrypted],
  );

  const sendFilesToDevice = useCallback(async (deviceId: string, files: File[], forceRelay = false) => {
    const target = devicesRef.current.find((d) => d.id === deviceId);
    if (!target) throw new Error('Target device not found.');
    if (!transportRef.current) throw new Error('Transport engine not initialized.');
    for (const file of files) {
      await transportRef.current.sendFile(file, target, forceRelay);
    }
  }, []);

  const requestMediaFromDevice = useCallback(
    async (deviceId: string, kind: 'camera' | 'screen') => {
      const sessionId = randomId(10);
      const ack = await sendEncrypted(deviceId, 'rpc:media:request', { sessionId, kind, at: Date.now() });
      if (!ack.delivered) throw new Error('Target device is offline.');
    },
    [sendEncrypted],
  );

  const shareLocalMediaToDevice = useCallback(async (deviceId: string, kind: 'camera' | 'screen') => {
    if (!transportRef.current) throw new Error('Transport not ready.');
    const stream =
      kind === 'screen'
        ? await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })
        : await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
    const sessionId = randomId(10);
    const stop = await transportRef.current.startOutgoingMedia(sessionId, deviceId, stream, kind);
    setLiveMedia({
      sessionId,
      peerDeviceId: deviceId,
      kind,
      direction: 'outgoing',
      stream,
      stop,
    });
  }, []);

  const respondIncomingMedia = useCallback(
    async (accept: boolean) => {
      const prompt = incomingMediaPrompt;
      setIncomingMediaPrompt(null);
      if (!prompt || !transportRef.current) return;
      if (!accept) {
        await sendEncrypted(prompt.fromDeviceId, 'rpc:media:response', {
          sessionId: prompt.sessionId,
          kind: prompt.kind,
          accepted: false,
        }).catch(() => {});
        return;
      }
      try {
        const stream =
          prompt.kind === 'screen'
            ? await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })
            : await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        await sendEncrypted(prompt.fromDeviceId, 'rpc:media:response', {
          sessionId: prompt.sessionId,
          kind: prompt.kind,
          accepted: true,
        });
        const stop = await transportRef.current.startOutgoingMedia(prompt.sessionId, prompt.fromDeviceId, stream, prompt.kind);
        setLiveMedia({
          sessionId: prompt.sessionId,
          peerDeviceId: prompt.fromDeviceId,
          kind: prompt.kind,
          direction: 'outgoing',
          stream,
          stop,
        });
      } catch (err) {
        addToast({
          title: 'Media permission denied',
          body: err instanceof Error ? err.message : 'Could not start camera/screen capture.',
        });
      }
    },
    [addToast, incomingMediaPrompt, sendEncrypted],
  );

  const stopLiveMedia = useCallback(() => {
    if (!liveMedia) return;
    liveMedia.stop();
    setLiveMedia(null);
  }, [liveMedia]);

  const enableWebPush = useCallback(async (): Promise<boolean> => {
    if (!currentDeviceIdRef.current || !('serviceWorker' in navigator) || !('PushManager' in window)) return false;
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') return false;
    const reg = await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
    const cfg = await getPublicConfig();
    if (!cfg.vapidPublicKey) return false;
    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(cfg.vapidPublicKey) as BufferSource,
    });
    await apiFetch(`/api/devices/${currentDeviceIdRef.current}/push-subscription`, {
      method: 'PUT',
      body: JSON.stringify(sub.toJSON()),
    });
    return true;
  }, []);

  const value = useMemo<MeshContextValue>(
    () => ({
      loading,
      unauthenticated,
      user,
      viaSession,
      devices,
      currentDeviceId,
      hasLocalKey,
      selectedDeviceId,
      setSelectedDeviceId,
      socketConnected,
      latencyByDevice,
      locationsByDevice,
      telemetryByDevice,
      telemetryHistoryByDevice,
      clipboardHistory,
      handoffHistory,
      transfers,
      scratchpad,
      toasts,
      dismissToast,
      pairingEvents,
      incomingMediaPrompt,
      liveMedia,
      refreshDevices,
      registerCurrentBrowser,
      renameDevice,
      unpairDevice,
      signOut,
      pingDevice,
      requestLocation,
      pushClipboardToDevice,
      pullClipboardFromDevice,
      copyEntryToLocalClipboard,
      sendHandoffUrl,
      ringDevice,
      sendNotificationToDevice,
      updateScratchpad,
      sendFilesToDevice,
      requestMediaFromDevice,
      shareLocalMediaToDevice,
      respondIncomingMedia,
      stopLiveMedia,
      enableWebPush,
    }),
    [
      clipboardHistory,
      copyEntryToLocalClipboard,
      currentDeviceId,
      devices,
      dismissToast,
      enableWebPush,
      handoffHistory,
      hasLocalKey,
      incomingMediaPrompt,
      latencyByDevice,
      liveMedia,
      loading,
      locationsByDevice,
      pairingEvents,
      pingDevice,
      pullClipboardFromDevice,
      pushClipboardToDevice,
      refreshDevices,
      registerCurrentBrowser,
      renameDevice,
      requestLocation,
      requestMediaFromDevice,
      respondIncomingMedia,
      ringDevice,
      scratchpad,
      selectedDeviceId,
      sendFilesToDevice,
      sendHandoffUrl,
      sendNotificationToDevice,
      shareLocalMediaToDevice,
      signOut,
      socketConnected,
      stopLiveMedia,
      telemetryByDevice,
      telemetryHistoryByDevice,
      toasts,
      transfers,
      unauthenticated,
      unpairDevice,
      updateScratchpad,
      user,
      viaSession,
    ],
  );

  return <MeshContext.Provider value={value}>{children}</MeshContext.Provider>;
}

export function useMesh(): MeshContextValue {
  const ctx = useContext(MeshContext);
  if (!ctx) throw new Error('useMesh must be used inside MeshProvider');
  return ctx;
}

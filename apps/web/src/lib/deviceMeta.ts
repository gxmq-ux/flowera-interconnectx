import type { DeviceCapabilities, DeviceType, LocationError, LocationPayload, OsFamily, WebTelemetry } from '@flowera/shared';

interface NavigatorWithExtras extends Navigator {
  userAgentData?: { platform?: string; mobile?: boolean; brands?: Array<{ brand: string; version: string }> };
  getBattery?: () => Promise<{
    level: number;
    charging: boolean;
    chargingTime: number;
    dischargingTime: number;
  }>;
  deviceMemory?: number;
  connection?: {
    effectiveType?: string;
    downlink?: number;
    rtt?: number;
    type?: string;
  };
}

interface PerformanceWithMemory extends Performance {
  memory?: {
    usedJSHeapSize: number;
    totalJSHeapSize: number;
    jsHeapSizeLimit: number;
  };
}

export function detectLocalDeviceMeta(): { name: string; osFamily: OsFamily; deviceType: DeviceType } {
  const nav = navigator as NavigatorWithExtras;
  const ua = navigator.userAgent || '';
  const platform = (nav.userAgentData?.platform || navigator.platform || '').toLowerCase();

  let osFamily: OsFamily = 'WEB_GENERIC';
  let osPretty = 'Browser';

  if (/iphone|ipad|ipod/i.test(ua) || (platform.includes('mac') && navigator.maxTouchPoints > 1)) {
    osFamily = 'APPLE_IOS';
    osPretty = /ipad/i.test(ua) || navigator.maxTouchPoints > 1 && !/iphone/i.test(ua) ? 'iPadOS' : 'iOS';
  } else if (/android/i.test(ua)) {
    osFamily = 'ANDROID';
    osPretty = 'Android';
  } else if (platform.includes('mac') || /macintosh|mac os x/i.test(ua)) {
    osFamily = 'APPLE_MACOS';
    osPretty = 'macOS';
  } else if (platform.includes('win') || /windows/i.test(ua)) {
    osFamily = 'WINDOWS';
    osPretty = 'Windows';
  } else if (platform.includes('linux') || /linux/i.test(ua)) {
    osFamily = 'LINUX';
    osPretty = 'Linux';
  }

  let browser = 'Browser';
  if (/edg\//i.test(ua)) browser = 'Edge';
  else if (/firefox\//i.test(ua)) browser = 'Firefox';
  else if (/chrome\//i.test(ua) && !/edg\//i.test(ua)) browser = 'Chrome';
  else if (/safari\//i.test(ua) && !/chrome\//i.test(ua)) browser = 'Safari';

  let deviceType: DeviceType = 'DESKTOP';
  if (/ipad|tablet/i.test(ua) || (osFamily === 'APPLE_IOS' && osPretty === 'iPadOS')) {
    deviceType = 'TABLET';
  } else if (nav.userAgentData?.mobile || /mobi|iphone|android/i.test(ua)) {
    deviceType = 'MOBILE';
  }

  return {
    name: `${osPretty} · ${browser}`,
    osFamily,
    deviceType,
  };
}

export function detectCapabilities(): DeviceCapabilities {
  const nav = navigator as NavigatorWithExtras;
  const perf = performance as PerformanceWithMemory;
  return {
    geolocation: 'geolocation' in navigator,
    battery: typeof nav.getBattery === 'function',
    deviceMemory: typeof nav.deviceMemory === 'number',
    jsHeap: Boolean(perf.memory && typeof perf.memory.usedJSHeapSize === 'number'),
    storageEstimate: Boolean(navigator.storage && typeof navigator.storage.estimate === 'function'),
    networkInfo: Boolean(nav.connection),
    clipboardRead: Boolean(navigator.clipboard && typeof navigator.clipboard.readText === 'function'),
    clipboardWrite: Boolean(navigator.clipboard && typeof navigator.clipboard.writeText === 'function'),
    webrtc: typeof RTCPeerConnection === 'function',
    camera: Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function'),
    screenShare: Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function'),
    notifications: 'Notification' in window,
    webAudio: typeof AudioContext === 'function' || typeof (window as unknown as { webkitAudioContext?: unknown }).webkitAudioContext === 'function',
    nativeTelemetry: false,
    userAgent: navigator.userAgent.slice(0, 180),
  };
}

/**
 * Collects 100% real Web API metrics. Never fabricates numbers; any browser-sandboxed API
 * is transparently flagged as `status: 'restricted'`.
 */
export async function collectWebTelemetry(): Promise<WebTelemetry> {
  const nav = navigator as NavigatorWithExtras;
  const perf = performance as PerformanceWithMemory;

  let battery: WebTelemetry['battery'] = {
    status: 'restricted',
    note: 'Restricted by browser — Install Companion Agent for full telemetry',
  };
  if (typeof nav.getBattery === 'function') {
    try {
      const b = await nav.getBattery();
      battery = {
        status: 'ok',
        value: {
          level: Math.round(b.level * 100),
          charging: b.charging,
          chargingTime: Number.isFinite(b.chargingTime) ? b.chargingTime : null,
          dischargingTime: Number.isFinite(b.dischargingTime) ? b.dischargingTime : null,
        },
      };
    } catch {
      battery = { status: 'restricted', note: 'Battery API blocked by browser privacy policy' };
    }
  }

  const deviceMemoryGb: WebTelemetry['deviceMemoryGb'] =
    typeof nav.deviceMemory === 'number'
      ? { status: 'ok', value: nav.deviceMemory }
      : { status: 'restricted', note: 'Restricted by browser — Install Companion Agent for full telemetry' };

  const jsHeap: WebTelemetry['jsHeap'] =
    perf.memory && typeof perf.memory.usedJSHeapSize === 'number'
      ? { status: 'ok', value: { used: perf.memory.usedJSHeapSize, limit: perf.memory.jsHeapSizeLimit } }
      : { status: 'restricted', note: 'JS heap metrics unexposed by this browser engine' };

  const logicalCores: WebTelemetry['logicalCores'] =
    typeof navigator.hardwareConcurrency === 'number' && navigator.hardwareConcurrency > 0
      ? { status: 'ok', value: navigator.hardwareConcurrency }
      : { status: 'restricted', note: 'Restricted by browser' };

  let storage: WebTelemetry['storage'] = {
    status: 'restricted',
    note: 'StorageManager API unavailable in this context',
  };
  if (navigator.storage && typeof navigator.storage.estimate === 'function') {
    try {
      const est = await navigator.storage.estimate();
      if (typeof est.quota === 'number' && typeof est.usage === 'number') {
        storage = { status: 'ok', value: { usage: est.usage, quota: est.quota } };
      }
    } catch {
      storage = { status: 'restricted', note: 'Storage quota query blocked' };
    }
  }

  const conn = nav.connection;
  const network: WebTelemetry['network'] = conn
    ? {
        status: 'ok',
        value: {
          effectiveType: conn.effectiveType ?? 'unknown',
          downlinkMbps: typeof conn.downlink === 'number' ? conn.downlink : null,
          rttMs: typeof conn.rtt === 'number' ? conn.rtt : null,
          type: conn.type,
        },
      }
    : { status: 'restricted', note: 'Network Information API restricted — Install Companion Agent for live throughput' };

  return {
    source: 'browser',
    at: Date.now(),
    battery,
    deviceMemoryGb,
    jsHeap,
    logicalCores,
    storage,
    network,
  };
}

export function requestLocalGeolocation(): Promise<LocationPayload | LocationError> {
  return new Promise((resolve) => {
    if (!('geolocation' in navigator)) {
      resolve({ ok: false, reason: 'UNSUPPORTED', message: 'Geolocation API is not supported on this device.' });
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        resolve({
          ok: true,
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracy: pos.coords.accuracy,
          altitude: pos.coords.altitude,
          timestamp: pos.timestamp || Date.now(),
        });
      },
      (err) => {
        const reason =
          err.code === 1 ? 'PERMISSION_DENIED' : err.code === 2 ? 'POSITION_UNAVAILABLE' : 'TIMEOUT';
        resolve({
          ok: false,
          reason,
          message:
            reason === 'PERMISSION_DENIED'
              ? 'Geolocation permission denied on target device.'
              : reason === 'TIMEOUT'
                ? 'Location lookup timed out on target device.'
                : 'Position currently unavailable on target device.',
        });
      },
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 0 },
    );
  });
}

/** Synthesizes an unmistakable, crisp multi-tone architectural locator chime via Web Audio API. */
export async function playLocatorChime(): Promise<boolean> {
  const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return false;
  const ctx = new Ctx();
  if (ctx.state === 'suspended') {
    await ctx.resume().catch(() => {});
  }
  const notes = [880, 1318.51, 1760, 1318.51, 1760]; // A5 - E6 - A6 crisp beacon pattern
  const now = ctx.currentTime;
  notes.forEach((freq, idx) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, now + idx * 0.16);
    gain.gain.setValueAtTime(0.0001, now + idx * 0.16);
    gain.gain.exponentialRampToValueAtTime(0.28, now + idx * 0.16 + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.16 + 0.15);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now + idx * 0.16);
    osc.stop(now + idx * 0.16 + 0.16);
  });
  setTimeout(() => void ctx.close().catch(() => {}), 1400);
  return true;
}

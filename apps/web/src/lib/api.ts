export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public retryAfter?: number,
  ) {
    super(message);
  }
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !(init.body instanceof Uint8Array) && !(init.body instanceof ArrayBuffer) && !(init.body instanceof Blob) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(path, {
    credentials: 'include',
    ...init,
    headers,
  });
  const ct = res.headers.get('content-type') ?? '';
  if (!res.ok) {
    let code = `HTTP_${res.status}`;
    let message = `Request failed (${res.status})`;
    let retryAfter: number | undefined;
    if (ct.includes('application/json')) {
      const err = (await res.json().catch(() => ({}))) as { error?: string; message?: string; retryAfter?: number };
      code = err.error ?? code;
      message = err.message ?? err.error ?? message;
      retryAfter = err.retryAfter;
    }
    throw new ApiError(res.status, code, message, retryAfter);
  }
  if (ct.includes('application/json')) return (await res.json()) as T;
  return (await res.arrayBuffer()) as unknown as T;
}

export interface PublicConfig {
  iceServers: RTCIceServer[];
  turnConfigured: boolean;
  vapidPublicKey: string;
  oauth: Record<'google' | 'github' | 'microsoft' | 'apple', boolean>;
}

let cachedConfig: Promise<PublicConfig> | null = null;
export function getPublicConfig(): Promise<PublicConfig> {
  if (!cachedConfig) {
    cachedConfig = apiFetch<PublicConfig>('/api/config/public').catch((err) => {
      cachedConfig = null;
      throw err;
    });
  }
  return cachedConfig;
}

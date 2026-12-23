import { io, type Socket } from 'socket.io-client';
import { db } from '../db/dexie';

export const API_BASE_URL = (import.meta.env.VITE_API_URL || '').replace(/\/+$/, '');

export function apiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return `${API_BASE_URL}${normalized}`;
}

export interface DeviceCredentials {
  deviceCode: string;
  deviceSecret: string;
}

export interface StoredAuthSession {
  accessToken: string;
  refreshToken: string;
  offlineExpiresAt: string;
  user: {
    id: string;
    username: string;
    fullName: string;
    role: string;
    permissions: string[];
    facilityId: string;
  };
  device: {
    id: string;
    deviceCode: string;
    facilityId: string;
  };
}

export async function getDeviceCredentials(): Promise<DeviceCredentials | null> {
  const row = await db.syncMeta.get('deviceCredentials');
  return (row?.value as DeviceCredentials | undefined) ?? null;
}

export async function setDeviceCredentials(creds: DeviceCredentials): Promise<void> {
  await db.syncMeta.put({
    key: 'deviceCredentials',
    value: creds,
    updatedAt: new Date().toISOString(),
  });
}

export async function ensureDeviceCredentials(): Promise<DeviceCredentials> {
  const existing = await getDeviceCredentials();
  if (existing?.deviceCode && existing?.deviceSecret) {
    return existing;
  }
  return rotateDeviceCredentials();
}

export async function rotateDeviceCredentials(): Promise<DeviceCredentials> {
  const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase();
  const randBytes = crypto.getRandomValues(new Uint8Array(24));
  const secret = Array.from(randBytes, (b) => b.toString(16).padStart(2, '0')).join('');
  const created: DeviceCredentials = {
    deviceCode: `TERM-${suffix}`,
    deviceSecret: secret,
  };
  await setDeviceCredentials(created);
  return created;
}

export async function getStoredAuth(): Promise<StoredAuthSession | null> {
  const row = await db.syncMeta.get('authSession');
  if (!row) return null;
  const session = row.value as StoredAuthSession;
  if (new Date(session.offlineExpiresAt).getTime() < Date.now()) {
    return null;
  }
  return session;
}

export async function setStoredAuth(session: StoredAuthSession): Promise<void> {
  await db.syncMeta.put({
    key: 'authSession',
    value: session,
    updatedAt: new Date().toISOString(),
  });
}

export async function clearStoredAuth(): Promise<void> {
  await db.syncMeta.delete('authSession');
}

export interface ApiFetchOptions extends RequestInit {
  rawBody?: boolean;
  skipAuth?: boolean;
}

export async function apiFetch<T = unknown>(
  url: string,
  options: ApiFetchOptions = {}
): Promise<T> {
  const device = await getDeviceCredentials();
  const auth = await getStoredAuth();

  const headers = new Headers(options.headers);
  if (!options.rawBody && options.body && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  if (device) {
    headers.set('x-device-code', device.deviceCode);
    headers.set('x-device-secret', device.deviceSecret);
  }
  if (!options.skipAuth && auth?.accessToken) {
    headers.set('authorization', `Bearer ${auth.accessToken}`);
  }

  let response = await fetch(apiUrl(url), {
    ...options,
    headers,
    credentials: 'include',
  });

  // Attempt automatic refresh-token rotation on 401
  if (response.status === 401 && !options.skipAuth && auth?.refreshToken && device) {
    const refreshed = await attemptTokenRefresh(auth, device);
    if (refreshed) {
      headers.set('authorization', `Bearer ${refreshed.accessToken}`);
      response = await fetch(apiUrl(url), { ...options, headers, credentials: 'include' });
    }
  }

  if (!response.ok) {
    let message = `HTTP ${response.status}`;
    try {
      const errJson = (await response.json()) as { message?: string; error?: string };
      message = errJson.message || errJson.error || message;
    } catch {
      // ignore non-json
    }
    throw new Error(message);
  }

  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    return (await response.json()) as T;
  }
  return (await response.text()) as unknown as T;
}

async function attemptTokenRefresh(
  current: StoredAuthSession,
  device: DeviceCredentials
): Promise<StoredAuthSession | null> {
  try {
    const res = await fetch(apiUrl('/api/v1/auth/refresh'), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-device-code': device.deviceCode,
        'x-device-secret': device.deviceSecret,
      },
      body: JSON.stringify({ refreshToken: current.refreshToken }),
      credentials: 'include',
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { accessToken: string; refreshToken: string };
    const updated: StoredAuthSession = {
      ...current,
      accessToken: data.accessToken,
      refreshToken: data.refreshToken,
    };
    await setStoredAuth(updated);
    return updated;
  } catch {
    return null;
  }
}

let socketInstance: Socket | null = null;

export async function connectLocalSocket(onEvent: (eventName: string, data: unknown) => void): Promise<Socket | null> {
  const auth = await getStoredAuth();
  const device = await getDeviceCredentials();
  if (!auth?.accessToken || !device) return null;

  if (socketInstance) {
    socketInstance.disconnect();
  }

  socketInstance = io(API_BASE_URL || '/', {
    path: '/socket.io',
    auth: {
      token: auth.accessToken,
      deviceCode: device.deviceCode,
      deviceSecret: device.deviceSecret,
    },
    transports: ['websocket', 'polling'],
  });

  const events = ['session:entry', 'session:exit', 'payment:recorded', 'rate:updated', 'chat:message', 'sync:cloud_updated'];
  for (const evt of events) {
    socketInstance.on(evt, (payload) => onEvent(evt, payload));
  }
  socketInstance.on('connect', () => {
    onEvent('connect', {});
  });

  return socketInstance;
}

export function disconnectLocalSocket(): void {
  if (socketInstance) {
    socketInstance.disconnect();
    socketInstance = null;
  }
}

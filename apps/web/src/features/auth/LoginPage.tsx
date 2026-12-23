import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { KeyRound } from 'lucide-react';
import {
  apiUrl,
  ensureDeviceCredentials,
  rotateDeviceCredentials,
  setStoredAuth,
  type StoredAuthSession,
} from '../../api/client';
import { syncEngine } from '../../sync/syncEngine';
import { Button, Card, CardContent, CardHeader, Input, PasswordInput } from '../../components/ui';

export function LoginPage({ onLoggedIn }: { onLoggedIn: (session: StoredAuthSession) => void }) {
  const navigate = useNavigate();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function attemptLogin(device: { deviceCode: string; deviceSecret: string }) {
    return fetch(apiUrl('/api/v1/auth/login'), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-device-code': device.deviceCode,
        'x-device-secret': device.deviceSecret,
      },
      credentials: 'include',
      body: JSON.stringify({
        username: username.trim(),
        password,
      }),
    });
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      let device = await ensureDeviceCredentials();
      let res = await attemptLogin(device);

      // If browser cached a stale pre-reseed device credential, rotate to a fresh terminal identity and retry once
      if (res.status === 403) {
        const errBody = (await res.clone().json().catch(() => ({}))) as { error?: string };
        if (errBody.error === 'INVALID_DEVICE_CREDENTIAL') {
          device = await rotateDeviceCredentials();
          res = await attemptLogin(device);
        }
      }

      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(data.message || `Login failed (${res.status})`);
      }

      const data = (await res.json()) as {
        accessToken: string;
        refreshToken: string;
        offlineGraceHours: number;
        user: StoredAuthSession['user'];
        device: StoredAuthSession['device'];
      };

      const session: StoredAuthSession = {
        accessToken: data.accessToken,
        refreshToken: data.refreshToken,
        offlineExpiresAt: new Date(
          Date.now() + (data.offlineGraceHours || 8) * 60 * 60 * 1000
        ).toISOString(),
        user: data.user,
        device: data.device,
      };

      await setStoredAuth(session);
      onLoggedIn(session);
      void syncEngine.runSyncCycle(true);
      navigate('/');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to sign in');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-stone-100 p-4">
      <Card className="w-full max-w-md border-stone-200 bg-white shadow-md">
        <CardHeader>
          <div className="flex items-center gap-2.5">
            <img
              src="/icon.svg"
              alt="Basement Parking Logo"
              className="h-10 w-10 shrink-0 rounded-lg shadow-sm"
            />
            <div>
              <h1 className="text-lg font-bold text-zinc-900">Basement Parking Terminal</h1>
              <p className="text-xs text-zinc-500">Offline-First Facility Access · Managed by Super Admin</p>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="space-y-4">
            {error && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                {error}
              </div>
            )}

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">Username</label>
              <Input
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="Enter username"
                required
                autoComplete="username"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">Password</label>
              <PasswordInput
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••••••"
                required
                autoComplete="current-password"
              />
            </div>

            <Button type="submit" disabled={loading} className="w-full">
              <KeyRound className="h-4 w-4" />
              {loading ? 'Signing In…' : 'Sign In'}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}

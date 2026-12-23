import React, { useEffect, useState } from 'react';
import { ShieldCheck, DatabaseBackup, Laptop, FileText, Users, KeyRound, Building2, Layers } from 'lucide-react';
import { ROLE_NAMES } from '@parking/shared';
import { apiFetch } from '../../api/client';
import { syncEngine } from '../../sync/syncEngine';
import { Badge, Button, Card, CardContent, CardHeader, Input, PasswordInput, Select } from '../../components/ui';

interface FacilityItem {
  id: string;
  code: string;
  name: string;
  address?: string | null;
  totalCapacity: number;
  qrIdentifiers: Array<{ publicToken: string }>;
  zones: Array<{ id: string; code: string; name: string; floorLevel: string; _count: { slots: number } }>;
  _count: { users: number; devices: number; sessions: number };
}

interface UserItem {
  id: string;
  username: string;
  fullName: string;
  isActive: boolean;
  facilityId: string | null;
  facility?: { id: string; code: string; name: string } | null;
  role: { name: string };
}

export function AdminPage() {
  const [facilities, setFacilities] = useState<FacilityItem[]>([]);
  const [devices, setDevices] = useState<Array<{ id: string; facilityId: string; facility?: { id: string; code: string; name: string } | null; deviceCode: string; name: string; deviceType: string; status: string }>>([]);
  const [users, setUsers] = useState<UserItem[]>([]);
  const [backups, setBackups] = useState<Array<{ name: string; sizeBytes: number; createdAt: string }>>([]);
  const [auditLogs, setAuditLogs] = useState<Array<{ id: string; action: string; entityType: string; createdAt: string }>>([]);

  // Create Basement state
  const [facCode, setFacCode] = useState('');
  const [facName, setFacName] = useState('');
  const [facAddress, setFacAddress] = useState('');

  // Create Zone & Slots state
  const [zoneFacId, setZoneFacId] = useState('');
  const [zoneCode, setZoneCode] = useState('');
  const [zoneName, setZoneName] = useState('');
  const [zoneFloor, setZoneFloor] = useState('B2');
  const [carSlots, setCarSlots] = useState('6');
  const [bikeSlots, setBikeSlots] = useState('6');
  const [suvSlots, setSuvSlots] = useState('2');
  const [commercialSlots, setCommercialSlots] = useState('2');

  // Create / Assign User state
  const [newUsername, setNewUsername] = useState('');
  const [newFullName, setNewFullName] = useState('');
  const [newUserPassword, setNewUserPassword] = useState('');
  const [newUserRole, setNewUserRole] = useState<(typeof ROLE_NAMES)[number]>('PARKING_OPERATOR');
  const [newUserFacilityId, setNewUserFacilityId] = useState('');
  const [assignUserId, setAssignUserId] = useState('');
  const [assignFacilityId, setAssignFacilityId] = useState('');
  const [assignRole, setAssignRole] = useState<(typeof ROLE_NAMES)[number]>('PARKING_OPERATOR');
  const [resetTargetId, setResetTargetId] = useState('');
  const [resetPasswordVal, setResetPasswordVal] = useState('');

  // Device state
  const [deviceFacId, setDeviceFacId] = useState('');
  const [newDeviceCode, setNewDeviceCode] = useState('');
  const [newDeviceName, setNewDeviceName] = useState('');
  const [newDeviceType, setNewDeviceType] = useState<'TABLET' | 'KIOSK' | 'SCANNER' | 'WORKSTATION'>('TABLET');
  const [provisionedSecret, setProvisionedSecret] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  async function loadAll() {
    try {
      const [facRes, devRes, usrRes, bkpRes, audRes] = await Promise.all([
        apiFetch<{ facilities: FacilityItem[] }>('/api/v1/facilities').catch(() => ({ facilities: [] })),
        apiFetch<{ devices: typeof devices }>('/api/v1/devices').catch(() => ({ devices: [] })),
        apiFetch<{ users: UserItem[] }>('/api/v1/users').catch(() => ({ users: [] })),
        apiFetch<{ backups: typeof backups }>('/api/v1/ops/backups').catch(() => ({ backups: [] })),
        apiFetch<{ logs: typeof auditLogs }>('/api/v1/users/audit-logs?limit=25').catch(() => ({ logs: [] })),
      ]);
      setFacilities(facRes.facilities);
      if (facRes.facilities.length > 0) {
        const firstId = facRes.facilities[0]!.id;
        setZoneFacId((prev) => prev || firstId);
        setDeviceFacId((prev) => prev || firstId);
      }
      setDevices(devRes.devices);
      setUsers(usrRes.users);
      setBackups(bkpRes.backups);
      setAuditLogs(audRes.logs);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Unable to load admin resources (requires online LAN connection)');
    }
  }

  useEffect(() => {
    void loadAll();
  }, []);

  async function handleCreateFacility(e: React.FormEvent) {
    e.preventDefault();
    setStatusMsg(null);
    try {
      const res = await apiFetch<{ facility: FacilityItem }>('/api/v1/facilities', {
        method: 'POST',
        body: JSON.stringify({
          code: facCode.trim().toUpperCase(),
          name: facName.trim(),
          address: facAddress.trim() || undefined,
        }),
      });
      setStatusMsg(`Created basement ${res.facility.name} (${res.facility.code}) with permanent QR FAC-${res.facility.code}.`);
      setFacCode('');
      setFacName('');
      setFacAddress('');
      await loadAll();
      void syncEngine.pullFromLocalServer();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Failed to create basement');
    }
  }

  async function handleCreateZone(e: React.FormEvent) {
    e.preventDefault();
    if (!zoneFacId) return;
    setStatusMsg(null);
    try {
      await apiFetch(`/api/v1/facilities/${zoneFacId}/zones`, {
        method: 'POST',
        body: JSON.stringify({
          code: zoneCode.trim().toUpperCase(),
          name: zoneName.trim(),
          floorLevel: zoneFloor.trim().toUpperCase(),
          carSlots: Number(carSlots || 0),
          bikeSlots: Number(bikeSlots || 0),
          suvSlots: Number(suvSlots || 0),
          commercialSlots: Number(commercialSlots || 0),
        }),
      });
      setStatusMsg(`Created zone ${zoneCode.trim().toUpperCase()} with slots and permanent zone QR.`);
      setZoneCode('');
      setZoneName('');
      await loadAll();
      void syncEngine.pullFromLocalServer();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Failed to create zone');
    }
  }

  async function handleCreateUser(e: React.FormEvent) {
    e.preventDefault();
    setStatusMsg(null);
    try {
      await apiFetch('/api/v1/users', {
        method: 'POST',
        body: JSON.stringify({
          username: newUsername.trim(),
          fullName: newFullName.trim(),
          password: newUserPassword,
          roleName: newUserRole,
          facilityId: newUserFacilityId || null,
        }),
      });
      const assignedLabel = newUserFacilityId
        ? facilities.find((f) => f.id === newUserFacilityId)?.code ?? 'selected basement'
        : 'All Basements';
      setStatusMsg(`Created user ${newUsername.trim()} (${newUserRole}) assigned to ${assignedLabel}.`);
      setNewUsername('');
      setNewFullName('');
      setNewUserPassword('');
      await loadAll();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'User creation failed');
    }
  }

  async function handleReassignUser(e: React.FormEvent) {
    e.preventDefault();
    if (!assignUserId) return;
    setStatusMsg(null);
    try {
      await apiFetch(`/api/v1/users/${assignUserId}/assignment`, {
        method: 'PATCH',
        body: JSON.stringify({
          facilityId: assignFacilityId || null,
          roleName: assignRole,
        }),
      });
      setStatusMsg('Updated user basement assignment and role.');
      setAssignUserId('');
      await loadAll();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Failed to reassign user');
    }
  }

  async function handleResetUserPassword(e: React.FormEvent) {
    e.preventDefault();
    if (!resetTargetId || resetPasswordVal.length < 10) return;
    setStatusMsg(null);
    try {
      await apiFetch(`/api/v1/users/${resetTargetId}/password`, {
        method: 'PATCH',
        body: JSON.stringify({ password: resetPasswordVal }),
      });
      setStatusMsg('User password updated and active sessions revoked.');
      setResetTargetId('');
      setResetPasswordVal('');
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Password reset failed');
    }
  }

  async function handleProvisionDevice(e: React.FormEvent) {
    e.preventDefault();
    setProvisionedSecret(null);
    setStatusMsg(null);
    try {
      const targetFacId = deviceFacId || facilities[0]?.id;
      if (!targetFacId) throw new Error('Create a basement first.');
      const res = await apiFetch<{ device: { deviceCode: string }; deviceSecret: string }>(
        '/api/v1/devices/provision',
        {
          method: 'POST',
          body: JSON.stringify({
            facilityId: targetFacId,
            deviceCode: newDeviceCode.trim().toUpperCase(),
            name: newDeviceName.trim(),
            deviceType: newDeviceType,
          }),
        }
      );
      setProvisionedSecret(`Device ${res.device.deviceCode} provisioned. One-time secret: ${res.deviceSecret}`);
      setNewDeviceCode('');
      setNewDeviceName('');
      await loadAll();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Provisioning failed');
    }
  }

  async function toggleDeviceStatus(id: string, status: 'ACTIVE' | 'REVOKED') {
    await apiFetch(`/api/v1/devices/${id}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    });
    await loadAll();
  }

  async function assignDeviceFacility(id: string, facilityId: string) {
    await apiFetch(`/api/v1/devices/${id}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ facilityId }),
    });
    setStatusMsg('Updated device basement assignment.');
    await loadAll();
  }

  async function triggerBackup() {
    setStatusMsg(null);
    try {
      const res = await apiFetch<{ filePath: string; sizeBytes: number }>('/api/v1/ops/backups/run', {
        method: 'POST',
      });
      setStatusMsg(`Backup created: ${res.filePath} (${res.sizeBytes} bytes)`);
      await loadAll();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Backup failed');
    }
  }

  return (
    <div className="space-y-6">
      <h2 className="text-xl font-bold text-slate-900">Basements, Staff Assignment, Devices & Backups</h2>

      {statusMsg && (
        <div className="rounded-lg border border-teal-200 bg-teal-50 p-3 text-xs text-teal-900">
          {statusMsg}
        </div>
      )}

      {provisionedSecret && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 font-mono text-xs text-emerald-900">
          {provisionedSecret}
        </div>
      )}

      {/* Basement & Zone Builder */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <h3 className="flex items-center gap-2 text-sm font-semibold">
              <Building2 className="h-4 w-4 text-teal-700" /> Create New Basement Facility
            </h3>
          </CardHeader>
          <CardContent className="space-y-4">
            <form onSubmit={handleCreateFacility} className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <Input
                value={facCode}
                onChange={(e) => setFacCode(e.target.value)}
                placeholder="Code (e.g. B2-EAST)"
                required
              />
              <Input
                value={facName}
                onChange={(e) => setFacName(e.target.value)}
                placeholder="Basement Level 2 - East"
                required
              />
              <Input
                value={facAddress}
                onChange={(e) => setFacAddress(e.target.value)}
                placeholder="Location / Tower (optional)"
              />
              <Button type="submit" size="sm" className="sm:col-span-3">
                Create Basement & Permanent QR
              </Button>
            </form>

            <div className="space-y-2 text-xs">
              {facilities.map((f) => (
                <div key={f.id} className="rounded border border-slate-200 p-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <span className="font-mono font-bold text-slate-900">{f.code}</span> · {f.name}
                    </div>
                    <Badge tone="info">{f.totalCapacity} slots</Badge>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-3 text-[11px] text-slate-500">
                    <span>QR: {f.qrIdentifiers[0]?.publicToken ?? `FAC-${f.code}`}</span>
                    <span>Zones: {f.zones.length}</span>
                    <span>Staff: {f._count.users}</span>
                    <span>Devices: {f._count.devices}</span>
                  </div>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <h3 className="flex items-center gap-2 text-sm font-semibold">
              <Layers className="h-4 w-4 text-emerald-600" /> Add Zone & Parking Slots to Basement
            </h3>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleCreateZone} className="space-y-3">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <Select value={zoneFacId} onChange={(e) => setZoneFacId(e.target.value)} required>
                  <option value="">Select basement…</option>
                  {facilities.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.code} — {f.name}
                    </option>
                  ))}
                </Select>
                <Input
                  value={zoneFloor}
                  onChange={(e) => setZoneFloor(e.target.value)}
                  placeholder="Floor (e.g. B2)"
                  required
                />
                <Input
                  value={zoneCode}
                  onChange={(e) => setZoneCode(e.target.value)}
                  placeholder="Zone Code (e.g. ZONE-C)"
                  required
                />
                <Input
                  value={zoneName}
                  onChange={(e) => setZoneName(e.target.value)}
                  placeholder="Zone Name"
                  required
                />
              </div>

              <div className="grid grid-cols-4 gap-2 text-xs">
                <div>
                  <label className="mb-1 block text-[11px] text-slate-500">Car Slots</label>
                  <Input type="number" min="0" value={carSlots} onChange={(e) => setCarSlots(e.target.value)} />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-slate-500">Bike Slots</label>
                  <Input type="number" min="0" value={bikeSlots} onChange={(e) => setBikeSlots(e.target.value)} />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-slate-500">SUV Slots</label>
                  <Input type="number" min="0" value={suvSlots} onChange={(e) => setSuvSlots(e.target.value)} />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-slate-500">Commercial</label>
                  <Input type="number" min="0" value={commercialSlots} onChange={(e) => setCommercialSlots(e.target.value)} />
                </div>
              </div>

              <Button type="submit" size="sm" className="w-full">
                Create Zone, Slots & Permanent Zone QR
              </Button>
            </form>
          </CardContent>
        </Card>
      </div>

      {/* Staff Accounts & Basement Assignment */}
      <Card>
        <CardHeader>
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            <Users className="h-4 w-4 text-amber-600" /> Staff Accounts, Roles & Basement Assignment
          </h3>
        </CardHeader>
        <CardContent className="space-y-4">
          <form onSubmit={handleCreateUser} className="grid grid-cols-1 gap-2 sm:grid-cols-6">
            <Input
              value={newUsername}
              onChange={(e) => setNewUsername(e.target.value)}
              placeholder="username"
              required
            />
            <Input
              value={newFullName}
              onChange={(e) => setNewFullName(e.target.value)}
              placeholder="Full Name"
              required
            />
            <Select value={newUserRole} onChange={(e) => setNewUserRole(e.target.value as (typeof ROLE_NAMES)[number])}>
              {ROLE_NAMES.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </Select>
            <Select value={newUserFacilityId} onChange={(e) => setNewUserFacilityId(e.target.value)}>
              <option value="">All Basements (Global)</option>
              {facilities.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.code} — {f.name}
                </option>
              ))}
            </Select>
            <PasswordInput
              value={newUserPassword}
              onChange={(e) => setNewUserPassword(e.target.value)}
              placeholder="Unique password (10+)"
              minLength={10}
              required
            />
            <Button type="submit" size="sm">Create User</Button>
          </form>

          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            <form onSubmit={handleReassignUser} className="flex flex-wrap gap-2 rounded-lg border border-slate-200 bg-slate-50 p-3">
              <Select
                value={assignUserId}
                onChange={(e) => {
                  const id = e.target.value;
                  setAssignUserId(id);
                  const found = users.find((u) => u.id === id);
                  if (found) {
                    setAssignFacilityId(found.facilityId ?? '');
                    setAssignRole(found.role.name as (typeof ROLE_NAMES)[number]);
                  }
                }}
                className="min-w-[160px] flex-1"
              >
                <option value="">Select user to reassign…</option>
                {users.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.username} ({u.facility?.code ?? 'ALL'})
                  </option>
                ))}
              </Select>
              <Select value={assignFacilityId} onChange={(e) => setAssignFacilityId(e.target.value)} className="min-w-[150px] flex-1">
                <option value="">All Basements (Global)</option>
                {facilities.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.code} — {f.name}
                  </option>
                ))}
              </Select>
              <Select value={assignRole} onChange={(e) => setAssignRole(e.target.value as (typeof ROLE_NAMES)[number])} className="min-w-[150px] flex-1">
                {ROLE_NAMES.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </Select>
              <Button type="submit" size="sm" variant="secondary">Assign Basement</Button>
            </form>

            <form onSubmit={handleResetUserPassword} className="flex flex-wrap gap-2 rounded-lg border border-slate-200 bg-slate-50 p-3">
              <Select value={resetTargetId} onChange={(e) => setResetTargetId(e.target.value)} className="min-w-[160px] flex-1">
                <option value="">Select user to reset password…</option>
                {users.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.username} ({u.role.name})
                  </option>
                ))}
              </Select>
              <div className="min-w-[180px] flex-1">
                <PasswordInput
                  value={resetPasswordVal}
                  onChange={(e) => setResetPasswordVal(e.target.value)}
                  placeholder="New unique password (10+ chars)"
                  minLength={10}
                />
              </div>
              <Button type="submit" size="sm" variant="outline">
                <KeyRound className="h-3.5 w-3.5" /> Reset Password
              </Button>
            </form>
          </div>

          <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2 lg:grid-cols-3">
            {users.map((u) => (
              <div key={u.id} className="flex items-center justify-between rounded border border-slate-200 p-2.5">
                <div>
                  <span className="font-semibold text-slate-900">{u.username}</span> · {u.fullName}
                  <div className="mt-0.5 flex flex-wrap gap-1.5 text-[11px] text-slate-500">
                    <span>{u.role.name}</span>
                    <span>·</span>
                    <span className="font-semibold text-teal-700">
                      {u.facility ? `${u.facility.code}` : 'All Basements'}
                    </span>
                  </div>
                </div>
                <Badge tone={u.isActive ? 'success' : 'danger'}>{u.isActive ? 'ACTIVE' : 'INACTIVE'}</Badge>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      {/* Devices & Backups */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <h3 className="flex items-center gap-2 text-sm font-semibold">
              <Laptop className="h-4 w-4 text-teal-700" /> Authorized Facility Devices
            </h3>
          </CardHeader>
          <CardContent className="space-y-4">
            <form onSubmit={handleProvisionDevice} className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <Select value={deviceFacId} onChange={(e) => setDeviceFacId(e.target.value)} required>
                <option value="">Select basement…</option>
                {facilities.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.code} — {f.name}
                  </option>
                ))}
              </Select>
              <Input
                value={newDeviceCode}
                onChange={(e) => setNewDeviceCode(e.target.value)}
                placeholder="TAB-B2-01"
                required
              />
              <Input
                value={newDeviceName}
                onChange={(e) => setNewDeviceName(e.target.value)}
                placeholder="B2 Entry Tablet"
                required
              />
              <Select value={newDeviceType} onChange={(e) => setNewDeviceType(e.target.value as typeof newDeviceType)}>
                <option value="TABLET">Tablet</option>
                <option value="SCANNER">Scanner</option>
                <option value="KIOSK">Kiosk</option>
                <option value="WORKSTATION">Workstation</option>
              </Select>
              <Button type="submit" size="sm" className="sm:col-span-2">
                <ShieldCheck className="h-3.5 w-3.5" /> Provision Active Device
              </Button>
            </form>

            <div className="space-y-2 text-xs">
              {devices.map((d) => (
                <div key={d.id} className="flex flex-wrap items-center justify-between gap-2 rounded border border-slate-200 p-2.5">
                  <div>
                    <span className="font-mono font-bold">{d.deviceCode}</span> · {d.name} ({d.deviceType})
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Select
                      value={d.facilityId}
                      onChange={(e) => void assignDeviceFacility(d.id, e.target.value)}
                      className="w-36 py-1 text-xs"
                    >
                      {facilities.map((f) => (
                        <option key={f.id} value={f.id}>
                          {f.code}
                        </option>
                      ))}
                    </Select>
                    <Badge tone={d.status === 'ACTIVE' ? 'success' : d.status === 'PENDING_APPROVAL' ? 'warning' : 'danger'}>
                      {d.status}
                    </Badge>
                    {d.status === 'ACTIVE' ? (
                      <Button size="sm" variant="danger" onClick={() => void toggleDeviceStatus(d.id, 'REVOKED')}>
                        Revoke
                      </Button>
                    ) : (
                      <Button size="sm" variant="outline" onClick={() => void toggleDeviceStatus(d.id, 'ACTIVE')}>
                        Activate
                      </Button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex items-center justify-between">
            <h3 className="flex items-center gap-2 text-sm font-semibold">
              <DatabaseBackup className="h-4 w-4 text-emerald-600" /> Local PostgreSQL Backups
            </h3>
            <Button size="sm" onClick={() => void triggerBackup()}>
              Run pg_dump Backup
            </Button>
          </CardHeader>
          <CardContent className="space-y-2 text-xs">
            {backups.length === 0 ? (
              <p className="text-slate-500">No backups recorded yet.</p>
            ) : (
              backups.map((b) => (
                <div key={b.name} className="flex justify-between rounded border border-slate-200 p-2">
                  <span className="font-mono">{b.name}</span>
                  <span className="text-slate-500">{(b.sizeBytes / 1024).toFixed(1)} KB</span>
                </div>
              ))
            )}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            <FileText className="h-4 w-4 text-slate-600" /> Recent Security & Operational Audit Trail
          </h3>
        </CardHeader>
        <CardContent className="space-y-1.5 text-xs">
          {auditLogs.map((l) => (
            <div key={l.id} className="flex justify-between border-b border-slate-100 py-1.5">
              <span>
                <span className="font-mono font-semibold text-slate-800">{l.action}</span> · {l.entityType}
              </span>
              <span className="text-slate-500">{new Date(l.createdAt).toLocaleString()}</span>
            </div>
          ))}
        </CardContent>
      </Card>
    </div>
  );
}

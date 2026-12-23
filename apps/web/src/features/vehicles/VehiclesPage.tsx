import React, { useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { Search, PlusCircle, CheckCircle2, History, Edit3 } from 'lucide-react';
import { normalizeRegistrationNumber } from '@parking/shared';
import { db, type LocalVehicle } from '../../db/dexie';
import { createOfflineVehicleAndEntry } from '../../db/offlineMutations';
import { syncEngine } from '../../sync/syncEngine';
import { Badge, Button, Card, CardContent, CardHeader, Input, Pagination, Select, SyncStatePill } from '../../components/ui';
import { QRImage } from '../../components/QRDisplay';

export function VehiclesPage() {
  const [search, setSearch] = useState('');
  const [slotFilter, setSlotFilter] = useState('');
  const [onlyParked, setOnlyParked] = useState(false);
  const [page, setPage] = useState(1);
  const pageSize = 5;

  // Registration & entry form state
  const [regNo, setRegNo] = useState('');
  const [vehicleType, setVehicleType] = useState<'CAR' | 'BIKE' | 'SUV' | 'COMMERCIAL'>('CAR');
  const [brand, setBrand] = useState('');
  const [model, setModel] = useState('');
  const [color, setColor] = useState('');
  const [ownerName, setOwnerName] = useState('');
  const [ownerPhone, setOwnerPhone] = useState('');
  const [selectedFacilityId, setSelectedFacilityId] = useState('');
  const [slotId, setSlotId] = useState('');
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string; qrUrl?: string; sessionCode?: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [selectedVehicle, setSelectedVehicle] = useState<LocalVehicle | null>(null);
  const [editColor, setEditColor] = useState('');

  const facilities = useLiveQuery(() => db.facilities.toArray(), [], []);
  const facility = facilities.find((f) => f.id === selectedFacilityId) ?? facilities[0];
  const zones = useLiveQuery(() => db.zones.toArray(), [], []);
  const slots = useLiveQuery(() => db.slots.orderBy('slotNumber').toArray(), [], []);
  const vehicles = useLiveQuery(() => db.vehicles.orderBy('updatedAt').reverse().toArray(), [], []);
  const sessions = useLiveQuery(() => db.parkingSessions.orderBy('entryTime').reverse().toArray(), [], []);

  const facilityZoneIds = useMemo(() => {
    if (!facility) return null;
    return new Set(zones.filter((z) => z.facilityId === facility.id).map((z) => z.id));
  }, [zones, facility]);

  const availableSlots = useMemo(
    () =>
      slots.filter(
        (s) =>
          s.status === 'AVAILABLE' &&
          s.vehicleType === vehicleType &&
          (!facilityZoneIds || facilityZoneIds.has(s.zoneId))
      ),
    [slots, vehicleType, facilityZoneIds]
  );

  const activeSessionByVehicle = useMemo(() => {
    const map = new Map<string, (typeof sessions)[number]>();
    for (const s of sessions) {
      if (s.parkingStatus === 'PARKED' && !map.has(s.vehicleId)) {
        map.set(s.vehicleId, s);
      }
    }
    return map;
  }, [sessions]);

  const filteredVehicles = useMemo(() => {
    const q = search.trim().toLowerCase();
    const sFilter = slotFilter.trim().toLowerCase();
    return vehicles.filter((v) => {
      const active = activeSessionByVehicle.get(v.id);
      if (onlyParked && !active) return false;
      if (sFilter && (!active || !active.slotNumber.toLowerCase().includes(sFilter))) return false;
      if (!q) return true;
      return (
        v.registrationNumber.toLowerCase().includes(q) ||
        v.ownerName.toLowerCase().includes(q) ||
        (active?.slotNumber.toLowerCase().includes(q) ?? false)
      );
    });
  }, [vehicles, search, slotFilter, onlyParked, activeSessionByVehicle]);

  const totalPages = Math.max(1, Math.ceil(filteredVehicles.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pagedVehicles = filteredVehicles.slice((safePage - 1) * pageSize, safePage * pageSize);

  const selectedHistory = useMemo(() => {
    if (!selectedVehicle) return [];
    return sessions.filter((s) => s.vehicleId === selectedVehicle.id);
  }, [selectedVehicle, sessions]);

  async function handleEntrySubmit(e: React.FormEvent) {
    e.preventDefault();
    setFeedback(null);
    setSubmitting(true);
    try {
      const targetSlotId = slotId || availableSlots[0]?.id;
      if (!targetSlotId) {
        throw new Error(`No AVAILABLE slot found for ${vehicleType}.`);
      }

      const facilityId = facility?.id ?? '00000000-0000-0000-0000-000000000001';
      const { session } = await createOfflineVehicleAndEntry({
        facilityId,
        slotId: targetSlotId,
        registrationNumber: normalizeRegistrationNumber(regNo),
        vehicleType,
        brand: brand.trim() || undefined,
        model: model.trim() || undefined,
        color: color.trim() || undefined,
        ownerName: ownerName.trim(),
        ownerPhone: ownerPhone.trim(),
      });

      const origin = facility?.localOriginUrl || window.location.origin;
      const qrUrl = `${origin.replace(/\/+$/, '')}/q/ses/${session.qrPublicToken}`;

      // Automatically synchronize immediately if local server is reachable
      await syncEngine.runSyncCycle(true);
      const isConnected = syncEngine.getState().localServerReachable;

      setFeedback({
        type: 'ok',
        text: isConnected
          ? `${session.registrationNumber} parked in ${session.slotNumber}.`
          : `${session.registrationNumber} parked in ${session.slotNumber} (saved on device — will sync automatically when connected).`,
        qrUrl,
        sessionCode: session.sessionCode,
      });

      setRegNo('');
      setBrand('');
      setModel('');
      setColor('');
      setOwnerName('');
      setOwnerPhone('');
      setSlotId('');
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to save vehicle entry locally.',
      });
    } finally {
      setSubmitting(false);
    }
  }

  async function handleQuickEditColor(vehicle: LocalVehicle) {
    if (!editColor.trim()) return;
    const ts = new Date().toISOString();
    await db.transaction('rw', [db.vehicles, db.outbox], async () => {
      await db.vehicles.update(vehicle.id, {
        color: editColor.trim(),
        version: vehicle.version + 1,
        syncStatus: 'PENDING',
        updatedAt: ts,
      });
      await db.outbox.put({
        id: crypto.randomUUID(),
        idempotencyKey: crypto.randomUUID(),
        entityType: 'VEHICLE',
        entityId: vehicle.id,
        operationType: 'UPDATE',
        dependsOnId: null,
        payloadVersion: vehicle.version,
        payload: { color: editColor.trim() },
        syncStatus: 'PENDING',
        retryCount: 0,
        createdAt: ts,
        updatedAt: ts,
      });
    });
    setSelectedVehicle({ ...vehicle, color: editColor.trim(), version: vehicle.version + 1, syncStatus: 'PENDING' });
    setEditColor('');
    await syncEngine.runSyncCycle(true);
    setSelectedVehicle((prev) =>
      prev ? { ...prev, syncStatus: syncEngine.getState().localServerReachable ? 'SYNCED' : 'PENDING' } : prev
    );
  }

  return (
    <div className="space-y-6">
      <h2 className="text-xl font-bold text-slate-900">Vehicle Registration & Parking Entry</h2>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        {/* Offline-Capable Entry Form */}
        <Card className="lg:col-span-1">
          <CardHeader>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-800">
              <PlusCircle className="h-4 w-4 text-teal-700" /> Register & Park Vehicle
            </h3>
            <p className="text-xs text-slate-500">Persists atomically to IndexedDB even when completely offline</p>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleEntrySubmit} className="space-y-3">
              {feedback && (
                <div
                  className={`rounded-lg border p-3 text-xs ${
                    feedback.type === 'ok'
                      ? 'border-amber-200 bg-amber-50 text-amber-900'
                      : 'border-red-200 bg-red-50 text-red-700'
                  }`}
                >
                  <p className="flex items-center gap-1.5 font-semibold">
                    {feedback.type === 'ok' && <CheckCircle2 className="h-4 w-4 text-amber-700" />}
                    {feedback.text}
                  </p>
                  {feedback.qrUrl && (
                    <div className="mt-3 flex flex-col items-center gap-1 rounded bg-white p-2">
                      <QRImage value={feedback.qrUrl} size={130} alt="Session Ticket QR" />
                      <span className="font-mono text-[11px] font-semibold text-slate-700">
                        {feedback.sessionCode}
                      </span>
                      <Button type="button" size="sm" variant="outline" onClick={() => window.print()}>
                        Print Ticket
                      </Button>
                    </div>
                  )}
                </div>
              )}

              {facilities.length > 1 && (
                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-700">Basement Facility *</label>
                  <Select
                    value={facility?.id ?? ''}
                    onChange={(e) => {
                      setSelectedFacilityId(e.target.value);
                      setSlotId('');
                    }}
                  >
                    {facilities.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.code} — {f.name}
                      </option>
                    ))}
                  </Select>
                </div>
              )}

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700">Registration Number *</label>
                <Input
                  value={regNo}
                  onChange={(e) => setRegNo(e.target.value.toUpperCase())}
                  placeholder="KA01AB1234"
                  required
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-700">Vehicle Type *</label>
                  <Select
                    value={vehicleType}
                    onChange={(e) => {
                      setVehicleType(e.target.value as 'CAR' | 'BIKE' | 'SUV' | 'COMMERCIAL');
                      setSlotId('');
                    }}
                  >
                    <option value="CAR">Car</option>
                    <option value="BIKE">Bike</option>
                    <option value="SUV">SUV</option>
                    <option value="COMMERCIAL">Commercial</option>
                  </Select>
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-700">Slot *</label>
                  <Select value={slotId} onChange={(e) => setSlotId(e.target.value)} required>
                    <option value="">
                      {availableSlots.length > 0 ? 'Select slot…' : 'No available slots'}
                    </option>
                    {availableSlots.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.slotNumber}
                      </option>
                    ))}
                  </Select>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2">
                <Input value={brand} onChange={(e) => setBrand(e.target.value)} placeholder="Brand" />
                <Input value={model} onChange={(e) => setModel(e.target.value)} placeholder="Model" />
                <Input value={color} onChange={(e) => setColor(e.target.value)} placeholder="Color" />
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700">Owner Full Name *</label>
                <Input
                  value={ownerName}
                  onChange={(e) => setOwnerName(e.target.value)}
                  placeholder="Owner name"
                  required
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700">Owner Contact Number *</label>
                <Input
                  value={ownerPhone}
                  onChange={(e) => setOwnerPhone(e.target.value)}
                  placeholder="+91 98765 43210"
                  required
                />
              </div>

              <Button type="submit" disabled={submitting} className="w-full">
                {submitting ? 'Saving Locally…' : 'Save & Generate Ticket QR'}
              </Button>
            </form>
          </CardContent>
        </Card>

        {/* Search & Local Directory */}
        <Card className="lg:col-span-2">
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h3 className="text-sm font-semibold text-slate-800">
                Local Vehicle Directory ({filteredVehicles.length})
              </h3>
              <label className="flex items-center gap-2 text-xs text-slate-600">
                <input
                  type="checkbox"
                  checked={onlyParked}
                  onChange={(e) => {
                    setOnlyParked(e.target.checked);
                    setPage(1);
                  }}
                />
                Currently Parked Only
              </label>
            </div>
            <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="relative">
                <Search className="absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
                <Input
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                    setPage(1);
                  }}
                  placeholder="Search plate, owner, or slot…"
                  className="pl-9"
                />
              </div>
              <Input
                value={slotFilter}
                onChange={(e) => {
                  setSlotFilter(e.target.value);
                  setPage(1);
                }}
                placeholder="Filter by slot (e.g. B1-A-001)"
              />
            </div>
          </CardHeader>
          <CardContent>
            {pagedVehicles.length === 0 ? (
              <p className="py-8 text-center text-sm text-slate-500">
                No matching vehicles found in local storage.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500">
                      <th className="py-2 pr-3">Registration</th>
                      <th className="py-2 pr-3">Type / Details</th>
                      <th className="py-2 pr-3">Owner</th>
                      <th className="py-2 pr-3">Status / Slot</th>
                      <th className="py-2 pr-3">Sync State</th>
                      <th className="py-2">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {pagedVehicles.map((v) => {
                      const active = activeSessionByVehicle.get(v.id);
                      return (
                        <tr key={v.id} className="hover:bg-slate-50">
                          <td className="py-2.5 pr-3 font-mono font-semibold text-slate-900">
                            {v.registrationNumber}
                          </td>
                          <td className="py-2.5 pr-3 text-slate-600">
                            {v.vehicleType}
                            {v.brand ? ` · ${v.brand} ${v.model ?? ''}` : ''}
                            {v.color ? ` (${v.color})` : ''}
                          </td>
                          <td className="py-2.5 pr-3 text-slate-700">
                            {v.ownerName}
                            <span className="ml-1 text-slate-400">***{v.ownerPhoneLast4}</span>
                          </td>
                          <td className="py-2.5 pr-3">
                            {active ? (
                              <Badge tone="info">PARKED · {active.slotNumber}</Badge>
                            ) : (
                              <Badge tone="neutral">Not Parked</Badge>
                            )}
                          </td>
                          <td className="py-2.5 pr-3">
                            <SyncStatePill status={v.syncStatus} />
                          </td>
                          <td className="py-2.5">
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => {
                                setSelectedVehicle(v);
                                setEditColor(v.color ?? '');
                              }}
                            >
                              <History className="h-3.5 w-3.5" /> History
                            </Button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            <Pagination
              page={safePage}
              pageSize={pageSize}
              totalItems={filteredVehicles.length}
              onPageChange={setPage}
            />
          </CardContent>
        </Card>
      </div>

      {/* Selected Vehicle History & Edit Drawer */}
      {selectedVehicle && (
        <Card>
          <CardHeader className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-slate-900">
                Vehicle History: {selectedVehicle.registrationNumber}
              </h3>
              <p className="text-xs text-slate-500">Owner: {selectedVehicle.ownerName}</p>
            </div>
            <div className="flex items-center gap-2">
              <Input
                value={editColor}
                onChange={(e) => setEditColor(e.target.value)}
                placeholder="Update color"
                className="w-36"
              />
              <Button size="sm" variant="outline" onClick={() => void handleQuickEditColor(selectedVehicle)}>
                <Edit3 className="h-3.5 w-3.5" /> Save Edit
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setSelectedVehicle(null)}>
                Close
              </Button>
            </div>
          </CardHeader>
          <CardContent>
            {selectedHistory.length === 0 ? (
              <p className="text-xs text-slate-500">No parking sessions recorded locally.</p>
            ) : (
              <div className="space-y-2 text-xs">
                {selectedHistory.map((s) => (
                  <div key={s.id} className="flex flex-wrap items-center justify-between rounded-lg border border-slate-200 p-3">
                    <div>
                      <span className="font-mono font-semibold">{s.sessionCode}</span> · Slot{' '}
                      <span className="font-semibold">{s.slotNumber}</span>
                      <p className="text-slate-500">
                        Entry: {new Date(s.entryTime).toLocaleString()}
                        {s.exitTime ? ` · Exit: ${new Date(s.exitTime).toLocaleString()}` : ''}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge tone={s.parkingStatus === 'PARKED' ? 'info' : 'neutral'}>{s.parkingStatus}</Badge>
                      <Badge tone={s.paymentStatus === 'PAID' ? 'success' : 'warning'}>{s.paymentStatus}</Badge>
                      <SyncStatePill status={s.syncStatus} />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}

import { useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { LogOut, Printer } from 'lucide-react';
import { calculateParkingFee } from '@parking/shared';
import { db } from '../../db/dexie';
import { recordOfflineExit } from '../../db/offlineMutations';
import { syncEngine } from '../../sync/syncEngine';
import { Badge, Button, Card, CardContent, CardHeader, SyncStatePill } from '../../components/ui';
import { QRImage } from '../../components/QRDisplay';

export function ParkingPage() {
  const [message, setMessage] = useState<string | null>(null);
  const [ticketSessionId, setTicketSessionId] = useState<string | null>(null);

  const facility = useLiveQuery(() => db.facilities.toCollection().first(), []);
  const zones = useLiveQuery(() => db.zones.toArray(), [], []);
  const slots = useLiveQuery(() => db.slots.orderBy('slotNumber').toArray(), [], []);
  const activeSessions = useLiveQuery(
    () => db.parkingSessions.where('parkingStatus').equals('PARKED').toArray(),
    [],
    []
  );

  const ticketSession = activeSessions.find((s) => s.id === ticketSessionId) ?? null;

  async function handleExit(sessionId: string) {
    setMessage(null);
    try {
      const res = await recordOfflineExit(sessionId, 0);
      await syncEngine.runSyncCycle(true);
      const isConnected = syncEngine.getState().localServerReachable;
      setMessage(
        isConnected
          ? `Exit recorded. Duration: ${res.durationMinutes} mins · Final Fee: ₹${res.finalAmount.toFixed(2)}`
          : `Exit saved on this device (will sync automatically when connected). Duration: ${res.durationMinutes} mins · Final Fee: ₹${res.finalAmount.toFixed(2)}`
      );
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Failed to exit vehicle');
    }
  }

  return (
    <div className="space-y-6">
      <h2 className="text-xl font-bold text-slate-900">Basement Slot Map & Active Exits</h2>

      {message && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          {message}
        </div>
      )}

      {/* Visual Zone & Slot Grid */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {zones.map((zone) => {
          const zoneSlots = slots.filter((s) => s.zoneId === zone.id);
          return (
            <Card key={zone.id}>
              <CardHeader className="flex items-center justify-between">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900">{zone.name}</h3>
                  <p className="text-xs text-slate-500">
                    Floor {zone.floorLevel} · {zoneSlots.filter((s) => s.status === 'AVAILABLE').length} /{' '}
                    {zoneSlots.length} available
                  </p>
                </div>
              </CardHeader>
              <CardContent>
                <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
                  {zoneSlots.map((slot) => {
                    const occupied = slot.status === 'OCCUPIED';
                    const occupant = occupied
                      ? activeSessions.find((s) => s.slotId === slot.id)
                      : undefined;
                    return (
                      <div
                        key={slot.id}
                        className={`rounded-lg border p-2 text-center text-xs ${
                          occupied
                            ? 'border-red-200 bg-red-50 text-red-900'
                            : 'border-emerald-200 bg-emerald-50 text-emerald-900'
                        }`}
                      >
                        <div className="font-mono font-bold">{slot.slotNumber}</div>
                        <div className="text-[10px] opacity-75">{slot.vehicleType}</div>
                        <div className="mt-1 truncate text-[10px] font-semibold">
                          {occupant ? occupant.registrationNumber : slot.status}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </CardContent>
            </Card>
          );
        })}
      </div>

      {/* Currently Parked Vehicles Table */}
      <Card>
        <CardHeader>
          <h3 className="text-sm font-semibold text-slate-800">
            Currently Parked Vehicles ({activeSessions.length})
          </h3>
        </CardHeader>
        <CardContent>
          {activeSessions.length === 0 ? (
            <p className="py-6 text-center text-sm text-slate-500">No active parked vehicles.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500">
                    <th className="py-2 pr-3">Session</th>
                    <th className="py-2 pr-3">Vehicle</th>
                    <th className="py-2 pr-3">Slot</th>
                    <th className="py-2 pr-3">Entry Time</th>
                    <th className="py-2 pr-3">Live Estimate</th>
                    <th className="py-2 pr-3">Payment / Sync</th>
                    <th className="py-2">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {activeSessions.map((s) => {
                    const est = calculateParkingFee(s.entryTime, new Date(), s.rateSnapshot);
                    return (
                      <tr key={s.id}>
                        <td className="py-2.5 pr-3 font-mono font-semibold">{s.sessionCode}</td>
                        <td className="py-2.5 pr-3">
                          <span className="font-semibold">{s.registrationNumber}</span>
                          <span className="ml-1 text-slate-500">({s.vehicleType})</span>
                        </td>
                        <td className="py-2.5 pr-3 font-semibold">{s.slotNumber}</td>
                        <td className="py-2.5 pr-3 text-slate-600">
                          {new Date(s.entryTime).toLocaleString()}
                        </td>
                        <td className="py-2.5 pr-3 font-semibold">
                          {est.durationMinutes}m · ₹{est.calculatedFee.toFixed(2)}
                        </td>
                        <td className="py-2.5 pr-3 space-x-1">
                          <Badge tone={s.paymentStatus === 'PAID' ? 'success' : 'warning'}>
                            {s.paymentStatus}
                          </Badge>
                          <SyncStatePill status={s.syncStatus} />
                        </td>
                        <td className="py-2.5 flex gap-1.5">
                          <Button size="sm" variant="outline" onClick={() => setTicketSessionId(s.id)}>
                            <Printer className="h-3.5 w-3.5" /> Ticket QR
                          </Button>
                          <Button size="sm" variant="secondary" onClick={() => void handleExit(s.id)}>
                            <LogOut className="h-3.5 w-3.5" /> Exit
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {ticketSession && (
        <Card className="mx-auto max-w-sm border-slate-300">
          <CardHeader className="text-center">
            <h4 className="text-sm font-bold">Printable Parking Ticket</h4>
            <p className="text-xs text-slate-500">{facility?.name ?? 'Basement Parking'}</p>
          </CardHeader>
          <CardContent className="flex flex-col items-center gap-2 text-xs">
            <QRImage
              value={`${(facility?.localOriginUrl || window.location.origin).replace(/\/+$/, '')}/q/ses/${ticketSession.qrPublicToken}`}
              size={180}
              alt="Parking Session Ticket QR"
            />
            <div className="font-mono text-sm font-bold">{ticketSession.sessionCode}</div>
            <div>
              Vehicle: <span className="font-semibold">{ticketSession.registrationNumber}</span> · Slot{' '}
              <span className="font-semibold">{ticketSession.slotNumber}</span>
            </div>
            <div>Entry: {new Date(ticketSession.entryTime).toLocaleString()}</div>
            <div className="no-print mt-2 flex gap-2">
              <Button size="sm" onClick={() => window.print()}>
                Print Ticket
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setTicketSessionId(null)}>
                Close
              </Button>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

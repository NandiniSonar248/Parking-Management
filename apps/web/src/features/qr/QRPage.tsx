import { useEffect, useMemo, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { useParams } from 'react-router-dom';
import { Html5Qrcode } from 'html5-qrcode';
import { Camera, CameraOff, Search, Printer, QrCode, AlertTriangle, History } from 'lucide-react';
import { buildPermanentQRUrl, parseQRInput } from '@parking/shared';
import { db } from '../../db/dexie';
import { apiFetch, apiUrl, getStoredAuth } from '../../api/client';
import { Badge, Button, Card, CardContent, CardHeader, Input, Select } from '../../components/ui';
import { QRImage } from '../../components/QRDisplay';
import {
  clampHistoryMonths,
  resolveQRFromIndexedDB,
  type HistoricalSessionRow,
} from './offlineQrHistory';

interface ResolvedQRResult {
  source: 'LOCAL_SERVER' | 'OFFLINE_INDEXEDDB';
  kind: 'PERMANENT_FACILITY' | 'PERMANENT_ZONE' | 'VEHICLE_SESSION';
  rawTokenInput: string;
  data: Record<string, unknown>;
  historyWarning?: string | null;
}

const MONTH_PRESETS = [1, 3, 6, 12] as const;

export function QRPage() {
  const params = useParams<{ kind?: string; token?: string }>();
  const [manualInput, setManualInput] = useState('');
  const [monthsBack, setMonthsBack] = useState<number>(12);
  const [historyFilter, setHistoryFilter] = useState('');
  const [scanning, setScanning] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [resolved, setResolved] = useState<ResolvedQRResult | null>(null);
  const scannerRef = useRef<Html5Qrcode | null>(null);

  const facility = useLiveQuery(() => db.facilities.toCollection().first(), []);
  const zones = useLiveQuery(() => db.zones.toArray(), [], []);

  async function resolveToken(raw: string, requestedMonths = monthsBack) {
    setLookupError(null);
    const months = clampHistoryMonths(requestedMonths);
    const parsed = parseQRInput(raw);
    if (!parsed) {
      setResolved(null);
      setLookupError('Invalid QR code or reference format.');
      return;
    }

    const auth = await getStoredAuth();

    if (parsed.kind === 'PERMANENT_FACILITY' || parsed.kind === 'PERMANENT_ZONE') {
      const endpointKind = parsed.kind === 'PERMANENT_FACILITY' ? 'facility' : 'zone';
      const path = `/api/v1/qr/${endpointKind}/${encodeURIComponent(parsed.publicToken)}?months=${months}`;
      let historyWarning: string | null = null;

      try {
        if (auth) {
          const json = await apiFetch<Record<string, unknown>>(path);
          const serverPast = (json.pastSessions as HistoricalSessionRow[] | undefined) ?? [];

          if (json.historyAuthorized === false) {
            const reason = String(json.historyAuthReason ?? '');
            historyWarning =
              reason === 'INSUFFICIENT_PERMISSION'
                ? 'Your account role does not have permission to view vehicle history.'
                : 'This terminal session is no longer authorized on the server (e.g. expired session or database reset). Sign Out and Sign In again to re-authorize and sync vehicle history.';

            // Fall back to locally cached IndexedDB history if available
            const offlineRes = await resolveQRFromIndexedDB(parsed, months);
            const cachedPast =
              (offlineRes?.data?.pastSessions as HistoricalSessionRow[] | undefined) ?? [];
            if (cachedPast.length > 0 && serverPast.length === 0) {
              json.pastSessions = cachedPast;
            }
          } else if (serverPast.length === 0) {
            const offlineRes = await resolveQRFromIndexedDB(parsed, months);
            const cachedPast =
              (offlineRes?.data?.pastSessions as HistoricalSessionRow[] | undefined) ?? [];
            if (cachedPast.length > 0) {
              json.pastSessions = cachedPast;
              historyWarning =
                'Showing locally cached vehicle history because the server returned 0 historical sessions.';
            }
          }

          setResolved({
            source: 'LOCAL_SERVER',
            kind: parsed.kind,
            rawTokenInput: raw,
            data: json,
            historyWarning,
          });
          return;
        }

        const res = await fetch(apiUrl(path));
        if (res.ok) {
          const json = (await res.json()) as Record<string, unknown>;
          setResolved({
            source: 'LOCAL_SERVER',
            kind: parsed.kind,
            rawTokenInput: raw,
            data: json,
            historyWarning:
              json.historyAuthorized === false
                ? 'Sign in on an authorized terminal to view protected vehicle history.'
                : null,
          });
          return;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (
          auth &&
          /token|expired|unauthorized|device|401|403/i.test(msg)
        ) {
          historyWarning =
            'Terminal session or device registration expired on the server. Sign Out and Sign In again to sync live vehicle history.';
        }
        // Fallback to local IndexedDB cache when offline or auth failed
      }

      const offlineRes = await resolveQRFromIndexedDB(parsed, months);
      if (offlineRes) {
        setResolved({
          source: 'OFFLINE_INDEXEDDB',
          kind: parsed.kind,
          rawTokenInput: raw,
          data: offlineRes.data,
          historyWarning,
        });
        return;
      }

      // Final non-PII server fallback if IndexedDB has not been populated yet
      try {
        const res = await fetch(apiUrl(path));
        if (res.ok) {
          const json = (await res.json()) as Record<string, unknown>;
          setResolved({
            source: 'LOCAL_SERVER',
            kind: parsed.kind,
            rawTokenInput: raw,
            data: json,
            historyWarning:
              historyWarning ??
              'Sign in on an authorized terminal to view protected vehicle history.',
          });
          return;
        }
      } catch {
        // Offline with no cache
      }

      setResolved(null);
      setLookupError(
        `Permanent ${endpointKind} QR "${parsed.publicToken}" not found locally.`
      );
      return;
    }

    // VEHICLE_SESSION QR (Protected)
    try {
      const json = await apiFetch<Record<string, unknown>>(
        `/api/v1/qr/session/${encodeURIComponent(parsed.publicToken)}?months=${months}`
      );
      setResolved({
        source: 'LOCAL_SERVER',
        kind: 'VEHICLE_SESSION',
        rawTokenInput: raw,
        data: json,
      });
      return;
    } catch {
      const offlineRes = await resolveQRFromIndexedDB(parsed, months);
      if (!offlineRes) {
        setResolved(null);
        setLookupError(
          'Vehicle session QR not found in local device cache and local server is unreachable (or unauthorized).'
        );
        return;
      }
      setResolved({
        source: 'OFFLINE_INDEXEDDB',
        kind: 'VEHICLE_SESSION',
        rawTokenInput: raw,
        data: offlineRes.data,
      });
    }
  }

  // Handle deep links /q/fac/:token, /q/zone/:token, /q/ses/:token
  useEffect(() => {
    if (!params.kind || !params.token) return;
    const prefix = params.kind === 'fac' ? '/q/fac/' : params.kind === 'zone' ? '/q/zone/' : '/q/ses/';
    void resolveToken(`${window.location.origin}${prefix}${params.token}`, monthsBack);
  }, [params.kind, params.token]);

  function handleChangeMonths(nextMonths: number) {
    const clamped = clampHistoryMonths(nextMonths);
    setMonthsBack(clamped);
    if (resolved?.rawTokenInput) {
      void resolveToken(resolved.rawTokenInput, clamped);
    }
  }

  async function startCamera() {
    setCameraError(null);
    try {
      const scanner = new Html5Qrcode('qr-reader-region');
      scannerRef.current = scanner;
      setScanning(true);
      await scanner.start(
        { facingMode: 'environment' },
        { fps: 10, qrbox: { width: 220, height: 220 } },
        (decodedText) => {
          void stopCamera();
          setManualInput(decodedText);
          void resolveToken(decodedText, monthsBack);
        },
        () => {
          // ignore per-frame scan misses
        }
      );
    } catch (err) {
      setScanning(false);
      setCameraError(
        err instanceof Error
          ? `Camera unavailable (${err.message}). Use manual QR/reference lookup below.`
          : 'Camera permission denied or unavailable.'
      );
    }
  }

  async function stopCamera() {
    if (scannerRef.current) {
      try {
        await scannerRef.current.stop();
        scannerRef.current.clear();
      } catch {
        // ignore
      }
      scannerRef.current = null;
    }
    setScanning(false);
  }

  useEffect(() => {
    return () => {
      void stopCamera();
    };
  }, []);

  const pastSessions = useMemo(() => {
    const rawList = (resolved?.data?.pastSessions as HistoricalSessionRow[] | undefined) ?? [];
    const q = historyFilter.trim().toLowerCase();
    if (!q) return rawList;
    return rawList.filter(
      (s) =>
        s.registrationNumber.toLowerCase().includes(q) ||
        s.slotNumber.toLowerCase().includes(q) ||
        s.sessionCode.toLowerCase().includes(q) ||
        (s.brand?.toLowerCase().includes(q) ?? false) ||
        (s.model?.toLowerCase().includes(q) ?? false)
    );
  }, [resolved, historyFilter]);

  const originUrl = facility?.localOriginUrl || window.location.origin;

  return (
    <div className="space-y-6">
      <h2 className="text-xl font-bold text-slate-900">QR Code Scanner & Permanent Signage</h2>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Scanner & Manual Fallback */}
        <Card>
          <CardHeader>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-800">
              <QrCode className="h-4 w-4 text-teal-700" /> Scan Facility or Vehicle Session QR
            </h3>
            <p className="text-xs text-slate-500">
              Retrieves live data or up to 1 year of offline history directly from device storage
            </p>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              {!scanning ? (
                <Button type="button" onClick={() => void startCamera()}>
                  <Camera className="h-4 w-4" /> Start Camera Scanner
                </Button>
              ) : (
                <Button type="button" variant="danger" onClick={() => void stopCamera()}>
                  <CameraOff className="h-4 w-4" /> Stop Camera
                </Button>
              )}

              {/* History Lookback Filter (1–12 months / up to 1 year) */}
              <div className="flex items-center gap-1.5 text-xs">
                <History className="h-3.5 w-3.5 text-zinc-500" />
                <span className="text-zinc-600 font-medium">History:</span>
                <Select
                  value={String(monthsBack)}
                  onChange={(e) => handleChangeMonths(Number(e.target.value))}
                  className="w-36 py-1 text-xs"
                  aria-label="History lookback months"
                >
                  {Array.from({ length: 12 }, (_, idx) => idx + 1).map((m) => (
                    <option key={m} value={m}>
                      Last {m} {m === 1 ? 'Month' : 'Months'} {m === 12 ? '(1 Year)' : ''}
                    </option>
                  ))}
                </Select>
              </div>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {MONTH_PRESETS.map((m) => (
                <Button
                  key={m}
                  type="button"
                  size="sm"
                  variant={monthsBack === m ? 'primary' : 'outline'}
                  onClick={() => handleChangeMonths(m)}
                >
                  {m === 12 ? '1 Year (12M)' : `${m}M`}
                </Button>
              ))}
            </div>

            {cameraError && (
              <div className="flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                {cameraError}
              </div>
            )}

            <div id="qr-reader-region" className="overflow-hidden rounded-lg border border-slate-200" />

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void resolveToken(manualInput, monthsBack);
              }}
              className="flex gap-2"
            >
              <Input
                value={manualInput}
                onChange={(e) => setManualInput(e.target.value)}
                placeholder="Paste QR URL or enter token (e.g. FAC-B1-MAIN or session token)"
              />
              <Button type="submit" variant="secondary">
                <Search className="h-4 w-4" /> Lookup
              </Button>
            </form>

            {lookupError && (
              <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700">
                {lookupError}
              </div>
            )}

            {resolved && (
              <div className="space-y-3 rounded-lg border border-stone-200 bg-stone-50 p-4 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Badge tone="info">
                    {resolved.kind === 'PERMANENT_FACILITY'
                      ? 'Parking Facility'
                      : resolved.kind === 'PERMANENT_ZONE'
                        ? 'Parking Zone'
                        : 'Vehicle Session'}
                  </Badge>
                  <div className="flex items-center gap-1.5">
                    <Badge tone="neutral">Last {monthsBack}M</Badge>
                    <Badge tone={resolved.source === 'LOCAL_SERVER' ? 'success' : 'warning'}>
                      {resolved.source === 'LOCAL_SERVER' ? 'Live Server' : 'Offline Device Cache'}
                    </Badge>
                  </div>
                </div>

                {resolved.kind === 'PERMANENT_FACILITY' && (() => {
                  const fac = resolved.data.facility as Record<string, any> | undefined;
                  if (!fac) return null;
                  return (
                    <div className="space-y-2 rounded-lg border border-stone-200 bg-white p-3">
                      <p className="text-sm font-bold text-zinc-900">{fac.name}</p>
                      <div className="grid grid-cols-3 gap-2 text-center">
                        <div className="rounded bg-stone-50 p-2">
                          <div className="text-zinc-500">Total</div>
                          <div className="text-base font-bold text-zinc-900">{fac.totalSlots ?? 0}</div>
                        </div>
                        <div className="rounded bg-emerald-50 p-2">
                          <div className="text-emerald-700">Available</div>
                          <div className="text-base font-bold text-emerald-700">{fac.availableSlots ?? 0}</div>
                        </div>
                        <div className="rounded bg-red-50 p-2">
                          <div className="text-red-700">Occupied</div>
                          <div className="text-base font-bold text-red-700">{fac.occupiedSlots ?? 0}</div>
                        </div>
                      </div>
                    </div>
                  );
                })()}

                {resolved.kind === 'PERMANENT_ZONE' && (() => {
                  const zone = resolved.data.zone as Record<string, any> | undefined;
                  if (!zone) return null;
                  return (
                    <div className="space-y-2 rounded-lg border border-stone-200 bg-white p-3">
                      <p className="text-sm font-bold text-zinc-900">{zone.name}</p>
                      <p className="text-zinc-600">
                        Floor {zone.floorLevel} · {zone.availableSlots ?? 0} of {zone.totalSlots ?? 0} slots available
                      </p>
                    </div>
                  );
                })()}

                {resolved.kind === 'VEHICLE_SESSION' && (() => {
                  const s = resolved.data.session as Record<string, any> | undefined;
                  const summary = resolved.data.historySummary as
                    | { totalVisits: number; totalPaid: number }
                    | undefined;
                  if (!s) return null;
                  return (
                    <div className="space-y-2 rounded-lg border border-stone-200 bg-white p-3">
                      <div className="flex items-center justify-between">
                        <div>
                          <span className="font-mono text-sm font-bold text-zinc-900">
                            {s.registrationNumber}
                          </span>
                          {(s.brand || s.model || s.color) && (
                            <span className="ml-2 text-zinc-600">
                              {[s.brand, s.model, s.color ? `(${s.color})` : ''].filter(Boolean).join(' ')}
                            </span>
                          )}
                        </div>
                        <Badge tone={s.parkingStatus === 'PARKED' ? 'info' : 'neutral'}>
                          {s.parkingStatus}
                        </Badge>
                      </div>
                      <div className="grid grid-cols-2 gap-1 pt-1 text-zinc-600">
                        <span>Ticket: <strong className="text-zinc-900">{s.sessionCode}</strong></span>
                        <span>Type: <strong className="text-zinc-900">{s.vehicleType}</strong></span>
                        <span>Slot: <strong className="text-zinc-900">{s.slotNumber}</strong></span>
                        <span>Duration: <strong className="text-zinc-900">{s.durationMinutes ?? 0} mins</strong></span>
                        <span>Amount: <strong className="text-zinc-900">₹{Number(s.estimatedOrFinalAmount ?? 0).toFixed(2)}</strong></span>
                        <span>Payment: <strong className="text-zinc-900">{s.paymentStatus}</strong></span>
                        {s.ownerDisplayName && (
                          <span>Owner: <strong className="text-zinc-900">{s.ownerDisplayName}</strong></span>
                        )}
                        {s.ownerPhoneMasked && (
                          <span>Contact: <strong className="text-zinc-900">{s.ownerPhoneMasked}</strong></span>
                        )}
                      </div>
                      <div className="pt-1 text-[11px] text-zinc-500">
                        Entry: {s.entryTime ? new Date(s.entryTime).toLocaleString() : '—'}
                        {s.exitTime ? ` · Exit: ${new Date(s.exitTime).toLocaleString()}` : ''}
                      </div>
                      {summary && (
                        <div className="flex flex-wrap gap-3 border-t border-stone-100 pt-2 text-[11px] font-medium text-teal-800">
                          <span>Visits ({monthsBack}M): {summary.totalVisits}</span>
                          <span>Total Paid ({monthsBack}M): ₹{Number(summary.totalPaid ?? 0).toFixed(2)}</span>
                        </div>
                      )}
                    </div>
                  );
                })()}

                {/* Past Car Details & Parking History (1–12 Months Offline/Online) */}
                <div className="space-y-2 rounded-lg border border-stone-200 bg-white p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h4 className="font-semibold text-zinc-900">
                      Past Car Details ({pastSessions.length} in last {monthsBack}{' '}
                      {monthsBack === 1 ? 'month' : 'months'})
                    </h4>
                    <Input
                      value={historyFilter}
                      onChange={(e) => setHistoryFilter(e.target.value)}
                      placeholder="Filter plate, model, slot…"
                      className="w-44 py-1 text-xs"
                    />
                  </div>
                  {resolved.historyWarning && (
                    <div className="flex items-start gap-2 rounded border border-amber-200 bg-amber-50 p-2 text-[11px] text-amber-800">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>{resolved.historyWarning}</span>
                    </div>
                  )}
                  {pastSessions.length === 0 ? (
                    <p className="py-2 text-zinc-500">
                      No vehicle sessions found in the last {monthsBack}{' '}
                      {monthsBack === 1 ? 'month' : 'months'}.
                    </p>
                  ) : (
                    <div className="max-h-64 space-y-1.5 overflow-y-auto pr-1">
                      {pastSessions.map((ps) => (
                        <div
                          key={ps.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded border border-stone-200 bg-stone-50 p-2"
                        >
                          <div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono font-bold text-zinc-900">
                                {ps.registrationNumber}
                              </span>
                              <span className="text-zinc-600">
                                {ps.vehicleType}
                                {ps.brand ? ` · ${ps.brand} ${ps.model ?? ''}` : ''}
                                {ps.color ? ` (${ps.color})` : ''}
                              </span>
                            </div>
                            <div className="text-[11px] text-zinc-500">
                              {ps.sessionCode} · Slot {ps.slotNumber} ·{' '}
                              {new Date(ps.entryTime).toLocaleDateString()}{' '}
                              {new Date(ps.entryTime).toLocaleTimeString([], {
                                hour: '2-digit',
                                minute: '2-digit',
                              })}
                              {ps.exitTime ? ` → ${new Date(ps.exitTime).toLocaleDateString()}` : ''}
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <span className="font-semibold text-zinc-900">
                              ₹{Number(ps.finalAmount ?? 0).toFixed(2)}
                            </span>
                            <Badge tone={ps.parkingStatus === 'PARKED' ? 'info' : 'neutral'}>
                              {ps.parkingStatus}
                            </Badge>
                            <Badge tone={ps.paymentStatus === 'PAID' ? 'success' : 'warning'}>
                              {ps.paymentStatus}
                            </Badge>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Permanent Non-PII Facility & Zone Signage */}
        <Card>
          <CardHeader className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-semibold text-slate-800">Permanent Facility & Zone QR Codes</h3>
              <p className="text-xs text-slate-500">
                Fixed non-PII identifiers — never need regeneration when records change
              </p>
            </div>
            <Button size="sm" variant="outline" onClick={() => window.print()}>
              <Printer className="h-3.5 w-3.5" /> Print Signage
            </Button>
          </CardHeader>
          <CardContent className="space-y-4">
            {facility && (
              <div className="flex items-center gap-4 rounded-lg border border-slate-200 p-3">
                <QRImage
                  value={buildPermanentQRUrl(originUrl, 'PERMANENT_FACILITY', facility.qrPublicToken)}
                  size={120}
                  alt="Permanent Facility QR"
                />
                <div className="text-xs">
                  <Badge tone="info">FACILITY QR</Badge>
                  <p className="mt-1 font-bold text-slate-900">{facility.name}</p>
                  <p className="font-mono text-[11px] text-slate-500">{facility.qrPublicToken}</p>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="mt-1 px-0 text-teal-700"
                    onClick={() => void resolveToken(facility.qrPublicToken, monthsBack)}
                  >
                    Test Facility QR Lookup →
                  </Button>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {zones.map((z) => {
                if (!z.qrPublicToken) return null;
                return (
                  <div key={z.id} className="flex flex-col items-center rounded-lg border border-slate-200 p-3 text-center text-xs">
                    <QRImage
                      value={buildPermanentQRUrl(originUrl, 'PERMANENT_ZONE', z.qrPublicToken)}
                      size={110}
                      alt={`Zone ${z.code} QR`}
                    />
                    <p className="mt-2 font-semibold text-slate-800">{z.name}</p>
                    <p className="font-mono text-[11px] text-slate-500">{z.qrPublicToken}</p>
                  </div>
                );
              })}
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

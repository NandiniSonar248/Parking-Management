import React, { useEffect, useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  Activity,
  AlertOctagon,
  ArrowDownLeft,
  ArrowUpRight,
  BarChart3,
  Building2,
  Car,
  Clock,
  Cloud,
  Database,
  ParkingCircle,
  PieChart,
  TrendingUp,
  Wallet,
} from 'lucide-react';
import { db } from '../../db/dexie';
import { apiFetch, apiUrl } from '../../api/client';
import { syncEngine, type SyncStatusState } from '../../sync/syncEngine';
import { Badge, Card, CardContent, CardHeader } from '../../components/ui';

interface ServerOverview {
  metrics: {
    totalCapacity: number;
    occupiedSlots: number;
    availableSlots: number;
    parkedVehicles: number;
    todayEntries: number;
    todayExits: number;
    todayRecordedPaymentsTotal: number;
    pendingPaymentsCount: number;
    pendingSyncCount: number;
    failedSyncCount: number;
    conflictSyncCount: number;
    lastCloudSyncAt: string | null;
  };
}

interface MonthlyBucket {
  key: string;
  label: string;
  sessions: number;
  revenue: number;
}

const VEHICLE_TYPES = ['CAR', 'SUV', 'BIKE', 'COMMERCIAL'] as const;

export function DashboardPage() {
  const [syncState, setSyncState] = useState<SyncStatusState>(syncEngine.getState());
  const [selectedFacilityId, setSelectedFacilityId] = useState<string>('ALL');
  const [serverHealth, setServerHealth] = useState<{
    status: string;
    dbOk: boolean;
    storageDriver: string;
  } | null>(null);
  const [serverMetrics, setServerMetrics] = useState<ServerOverview['metrics'] | null>(null);

  useEffect(() => syncEngine.subscribe(setSyncState), []);

  const rawData = useLiveQuery(async () => {
    const [facilities, zones, slots, sessions, payments, txs, pendingOps, failedOps, conflictOps] =
      await Promise.all([
        db.facilities.toArray(),
        db.zones.toArray(),
        db.slots.toArray(),
        db.parkingSessions.toArray(),
        db.payments.toArray(),
        db.paymentTransactions.toArray(),
        db.outbox.where('syncStatus').equals('PENDING').count(),
        db.outbox.where('syncStatus').equals('FAILED').count(),
        db.outbox.where('syncStatus').equals('CONFLICT').count(),
      ]);

    facilities.sort((a, b) => a.code.localeCompare(b.code));
    return { facilities, zones, slots, sessions, payments, txs, pendingOps, failedOps, conflictOps };
  }, []);

  const facilities = rawData?.facilities ?? [];
  const activeFacility =
    selectedFacilityId === 'ALL'
      ? null
      : facilities.find((f) => f.id === selectedFacilityId) ?? null;

  const analytics = useMemo(() => {
    if (!rawData) return null;

    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const dayIso = startOfDay.toISOString();

    const zoneFacilityMap = new Map(rawData.zones.map((z) => [z.id, z.facilityId]));
    const sessionFacilityMap = new Map(rawData.sessions.map((s) => [s.id, s.facilityId]));
    const paymentFacilityMap = new Map<string, string>();
    for (const p of rawData.payments) {
      const fId = sessionFacilityMap.get(p.sessionId);
      if (fId) paymentFacilityMap.set(p.id, fId);
    }

    // Per-basement summary cards
    const perFacility = rawData.facilities.map((fac) => {
      const facZones = rawData.zones.filter((z) => z.facilityId === fac.id);
      const facZoneIds = new Set(facZones.map((z) => z.id));
      const facSlots = rawData.slots.filter((s) => facZoneIds.has(s.zoneId));
      const facSessions = rawData.sessions.filter((s) => s.facilityId === fac.id);
      const facPayments = rawData.payments.filter((p) => paymentFacilityMap.get(p.id) === fac.id);

      const occupied = facSlots.filter((s) => s.status === 'OCCUPIED').length;
      const available = facSlots.filter((s) => s.status === 'AVAILABLE').length;
      const total = facSlots.length || fac.totalCapacity;
      const parked = facSessions.filter((s) => s.parkingStatus === 'PARKED').length;
      const totalRevenue = facPayments.reduce((sum, p) => sum + Number(p.amountPaid ?? 0), 0);

      return {
        id: fac.id,
        code: fac.code,
        name: fac.name,
        address: fac.address,
        zoneCount: facZones.length,
        total,
        available,
        occupied,
        parked,
        sessionCount: facSessions.length,
        totalRevenue,
      };
    });

    const filterFacId = activeFacility?.id ?? null;
    const scopedSlots = rawData.slots.filter((s) => {
      if (!filterFacId) return true;
      return zoneFacilityMap.get(s.zoneId) === filterFacId;
    });
    const scopedSessions = rawData.sessions.filter(
      (s) => !filterFacId || s.facilityId === filterFacId
    );
    const scopedPayments = rawData.payments.filter(
      (p) => !filterFacId || paymentFacilityMap.get(p.id) === filterFacId
    );
    const scopedPaymentIds = new Set(scopedPayments.map((p) => p.id));
    const scopedTxs = rawData.txs.filter((t) => scopedPaymentIds.has(t.paymentId));

    const occupiedSlots = scopedSlots.filter((s) => s.status === 'OCCUPIED').length;
    const availableSlots = scopedSlots.filter((s) => s.status === 'AVAILABLE').length;
    const totalCapacity = scopedSlots.length;
    const parkedVehicles = scopedSessions.filter((s) => s.parkingStatus === 'PARKED').length;
    const todayEntries = scopedSessions.filter((s) => s.entryTime >= dayIso).length;
    const todayExits = scopedSessions.filter((s) => s.exitTime && s.exitTime >= dayIso).length;
    const todayRecordedPaymentsTotal = scopedTxs
      .filter((t) => t.transactionType === 'PAYMENT' && t.recordedAt >= dayIso)
      .reduce((sum, t) => sum + Number(t.amount ?? 0), 0);
    const totalCollectedRevenue = scopedPayments.reduce(
      (sum, p) => sum + Number(p.amountPaid ?? 0),
      0
    );
    const pendingPaymentsCount = scopedPayments.filter((p) =>
      ['UNPAID', 'PARTIALLY_PAID', 'OVERDUE'].includes(p.paymentStatus)
    ).length;

    // 6-Month Chart Buckets (Sessions + Revenue)
    const now = new Date();
    const monthBuckets: MonthlyBucket[] = [];
    const bucketMap = new Map<string, MonthlyBucket>();
    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      const label = d.toLocaleDateString('en-US', { month: 'short' });
      const bucket = { key, label, sessions: 0, revenue: 0 };
      monthBuckets.push(bucket);
      bucketMap.set(key, bucket);
    }

    const sessionPayMap = new Map(scopedPayments.map((p) => [p.sessionId, p]));
    for (const s of scopedSessions) {
      const dt = new Date(s.entryTime);
      const key = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
      const bucket = bucketMap.get(key);
      if (bucket) {
        bucket.sessions += 1;
        const pay = sessionPayMap.get(s.id);
        bucket.revenue += Number(pay?.amountPaid ?? 0);
      }
    }

    // Vehicle Type Breakdown
    const vehicleBreakdown = VEHICLE_TYPES.map((vt) => {
      const matchingSlots = scopedSlots.filter((s) => s.vehicleType === vt);
      const occ = matchingSlots.filter((s) => s.status === 'OCCUPIED').length;
      const tot = matchingSlots.length;
      const historicalCount = scopedSessions.filter((s) => s.vehicleType === vt).length;
      return { type: vt, total: tot, occupied: occ, available: tot - occ, historicalCount };
    });

    // Payment Status & Method Breakdown
    const paidCount = scopedPayments.filter((p) => p.paymentStatus === 'PAID').length;
    const partialCount = scopedPayments.filter((p) => p.paymentStatus === 'PARTIALLY_PAID').length;
    const unpaidCount = scopedPayments.filter((p) =>
      ['UNPAID', 'OVERDUE'].includes(p.paymentStatus)
    ).length;

    const methodMap = new Map<string, number>();
    for (const t of scopedTxs) {
      if (t.transactionType !== 'PAYMENT') continue;
      methodMap.set(t.method, (methodMap.get(t.method) ?? 0) + Number(t.amount ?? 0));
    }
    const paymentMethods = Array.from(methodMap.entries())
      .map(([method, total]) => ({ method, total }))
      .sort((a, b) => b.total - a.total);

    const recentMovements = [...scopedSessions]
      .sort((a, b) => b.entryTime.localeCompare(a.entryTime))
      .slice(0, 5);

    return {
      perFacility,
      totalCapacity,
      occupiedSlots,
      availableSlots,
      parkedVehicles,
      todayEntries,
      todayExits,
      todayRecordedPaymentsTotal,
      totalCollectedRevenue,
      pendingPaymentsCount,
      totalSessions: scopedSessions.length,
      monthBuckets,
      vehicleBreakdown,
      paymentSummary: {
        paidCount,
        partialCount,
        unpaidCount,
        total: scopedPayments.length,
      },
      paymentMethods,
      recentMovements,
      pendingOps: rawData.pendingOps,
      failedOps: rawData.failedOps,
      conflictOps: rawData.conflictOps,
    };
  }, [rawData, activeFacility]);

  useEffect(() => {
    let active = true;
    async function loadServer() {
      if (!syncState.localServerReachable) return;
      try {
        const [health, overview] = await Promise.all([
          fetch(apiUrl('/api/v1/health')).then((r) => r.json()) as Promise<{
            status: string;
            database: { ok: boolean };
            storage: { driver: string };
          }>,
          apiFetch<ServerOverview>('/api/v1/facilities/overview'),
        ]);
        if (!active) return;
        setServerHealth({
          status: health.status,
          dbOk: health.database.ok,
          storageDriver: health.storage.driver,
        });
        setServerMetrics(overview.metrics);
      } catch {
        // Stay on IndexedDB metrics gracefully
      }
    }
    void loadServer();
    return () => {
      active = false;
    };
  }, [syncState.localServerReachable, syncState.lastSuccessfulSyncAt]);

  const m = analytics;
  const headerTitle = activeFacility
    ? `${activeFacility.name} (${activeFacility.code})`
    : facilities.length > 1
      ? `All Parking Basements (${facilities.length})`
      : facilities[0]?.name ?? 'Parking Operations Dashboard';

  return (
    <div className="space-y-6">
      {/* Header & Status Pills */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold text-slate-900">{headerTitle}</h2>
          <p className="text-sm text-slate-500">
            Local-first state backed by IndexedDB and PostgreSQL across all configured basements
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Badge tone={syncState.localServerReachable ? 'success' : 'warning'}>
            Local Server: {syncState.localServerReachable ? 'Connected' : 'Offline Cache Mode'}
          </Badge>
          <Badge tone={serverHealth?.dbOk ? 'success' : 'neutral'}>
            PostgreSQL: {serverHealth ? (serverHealth.dbOk ? 'Healthy' : 'Degraded') : 'Unknown (Offline)'}
          </Badge>
        </div>
      </div>

      {/* Basement Selector Tabs */}
      {facilities.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setSelectedFacilityId('ALL')}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
              selectedFacilityId === 'ALL'
                ? 'border-teal-700 bg-teal-700 text-white'
                : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
            }`}
          >
            <Building2 className="h-3.5 w-3.5" />
            All Basements ({facilities.length})
          </button>
          {m?.perFacility.map((fac) => (
            <button
              key={fac.id}
              type="button"
              onClick={() => setSelectedFacilityId(fac.id)}
              className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                selectedFacilityId === fac.id
                  ? 'border-teal-700 bg-teal-700 text-white'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              <span>
                {fac.code} · {fac.name}
              </span>
              <span
                className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${
                  selectedFacilityId === fac.id
                    ? 'bg-teal-800 text-teal-50'
                    : 'bg-slate-100 text-slate-600'
                }`}
              >
                {fac.available}/{fac.total} free
              </span>
            </button>
          ))}
        </div>
      )}

      {/* KPI Cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <KpiCard
          title="Available / Total Slots"
          value={`${m?.availableSlots ?? 0} / ${m?.totalCapacity ?? 0}`}
          sub={`${m?.occupiedSlots ?? 0} occupied`}
          icon={<ParkingCircle className="h-5 w-5 text-teal-700" />}
        />
        <KpiCard
          title="Currently Parked Vehicles"
          value={String(m?.parkedVehicles ?? 0)}
          sub={`${m?.totalSessions ?? 0} total sessions (6M)`}
          icon={<Car className="h-5 w-5 text-amber-600" />}
        />
        <KpiCard
          title="Today's Entries / Exits"
          value={`${m?.todayEntries ?? 0} / ${m?.todayExits ?? 0}`}
          sub="Local + synced movements"
          icon={
            <span className="flex items-center gap-0.5 text-emerald-600">
              <ArrowDownLeft className="h-4 w-4" />
              <ArrowUpRight className="h-4 w-4" />
            </span>
          }
        />
        <KpiCard
          title="Revenue Collected (6M)"
          value={`₹${(m?.totalCollectedRevenue ?? 0).toFixed(0)}`}
          sub={`Today ₹${(m?.todayRecordedPaymentsTotal ?? 0).toFixed(0)} · ${m?.pendingPaymentsCount ?? 0} unpaid/partial`}
          icon={<Wallet className="h-5 w-5 text-emerald-600" />}
        />
      </div>

      {/* Multi-Basement Breakdown Cards */}
      {m && m.perFacility.length > 0 && (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {m.perFacility.map((fac) => {
            const occPct = fac.total > 0 ? Math.round((fac.occupied / fac.total) * 100) : 0;
            const isSelected = selectedFacilityId === fac.id;
            return (
              <Card
                key={fac.id}
                className={`cursor-pointer transition-all ${
                  isSelected ? 'ring-2 ring-teal-700' : 'hover:border-slate-300'
                }`}
              >
                <button
                  type="button"
                  onClick={() => setSelectedFacilityId(isSelected ? 'ALL' : fac.id)}
                  className="w-full text-left"
                >
                  <CardContent className="space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-2">
                          <Badge tone="info">{fac.code}</Badge>
                          <span className="text-sm font-bold text-slate-900">{fac.name}</span>
                        </div>
                        <p className="mt-0.5 text-xs text-slate-500">
                          {fac.address || 'Basement Facility'} · {fac.zoneCount} zone(s) · {fac.sessionCount} sessions
                        </p>
                      </div>
                      <div className="text-right">
                        <p className="text-sm font-bold text-slate-900">
                          {fac.available} / {fac.total}
                        </p>
                        <p className="text-[11px] text-slate-500">slots available</p>
                      </div>
                    </div>

                    <div className="space-y-1">
                      <div className="flex justify-between text-[11px] text-slate-600">
                        <span>
                          {fac.occupied} occupied ({occPct}%) · {fac.parked} active parked
                        </span>
                        <span className="font-semibold text-emerald-700">
                          ₹{fac.totalRevenue.toFixed(0)} collected
                        </span>
                      </div>
                      <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
                        <div
                          className="h-full rounded-full bg-teal-700 transition-all"
                          style={{ width: `${Math.min(100, occPct)}%` }}
                        />
                      </div>
                    </div>
                  </CardContent>
                </button>
              </Card>
            );
          })}
        </div>
      )}

      {/* Charts Row */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-800">
                <TrendingUp className="h-4 w-4 text-teal-700" /> 6-Month Parking Revenue & Sessions
              </h3>
              <p className="text-xs text-slate-500">
                Computed directly from local IndexedDB session & payment history
              </p>
            </div>
            <Badge tone="neutral">Last 6 Months</Badge>
          </CardHeader>
          <CardContent>
            <MonthlyRevenueChart buckets={m?.monthBuckets ?? []} />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-800">
              <PieChart className="h-4 w-4 text-emerald-600" /> Payment Status & Methods
            </h3>
            <p className="text-xs text-slate-500">Settled vs outstanding & collection channels</p>
          </CardHeader>
          <CardContent className="space-y-4">
            <PaymentDonutChart
              paid={m?.paymentSummary.paidCount ?? 0}
              partial={m?.paymentSummary.partialCount ?? 0}
              unpaid={m?.paymentSummary.unpaidCount ?? 0}
            />
            <div className="space-y-1.5 border-t border-slate-100 pt-3 text-xs">
              {(m?.paymentMethods ?? []).length === 0 ? (
                <p className="text-slate-500">No recorded payment transactions yet.</p>
              ) : (
                m!.paymentMethods.slice(0, 4).map((pm) => (
                  <div key={pm.method} className="flex items-center justify-between">
                    <span className="text-slate-600">{pm.method.replace(/_/g, ' ')}</span>
                    <span className="font-semibold text-slate-900">₹{pm.total.toFixed(0)}</span>
                  </div>
                ))
              )}
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Vehicle Type Occupancy Chart & Recent Activity */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-800">
              <BarChart3 className="h-4 w-4 text-teal-700" /> Capacity & Usage by Vehicle Type
            </h3>
            <p className="text-xs text-slate-500">Live slot allocation + 6-month session share</p>
          </CardHeader>
          <CardContent className="space-y-3">
            {(m?.vehicleBreakdown ?? []).map((vt) => {
              const pct = vt.total > 0 ? Math.round((vt.occupied / vt.total) * 100) : 0;
              return (
                <div key={vt.type} className="space-y-1 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-slate-800">{vt.type}</span>
                    <span className="text-slate-500">
                      {vt.occupied} / {vt.total} occupied ({pct}%) · {vt.historicalCount} visits
                    </span>
                  </div>
                  <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-100">
                    <div
                      className="h-full rounded-full bg-amber-500 transition-all"
                      style={{ width: `${Math.min(100, pct)}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-800">
              <Activity className="h-4 w-4 text-teal-700" /> Recent Vehicle Movements
            </h3>
            <p className="text-xs text-slate-500">Latest 5 entries & exits in selected scope</p>
          </CardHeader>
          <CardContent>
            {(m?.recentMovements ?? []).length === 0 ? (
              <p className="py-4 text-center text-xs text-slate-500">No parking sessions recorded.</p>
            ) : (
              <div className="space-y-2 text-xs">
                {m!.recentMovements.map((s) => (
                  <div
                    key={s.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-100 bg-slate-50/70 px-3 py-2"
                  >
                    <div>
                      <span className="font-mono font-bold text-slate-900">
                        {s.registrationNumber}
                      </span>
                      <span className="ml-2 text-slate-600">
                        {s.vehicleType} · Slot {s.slotNumber}
                      </span>
                      <div className="text-[11px] text-slate-500">
                        {new Date(s.entryTime).toLocaleDateString()}{' '}
                        {new Date(s.entryTime).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Badge tone={s.parkingStatus === 'PARKED' ? 'info' : 'neutral'}>
                        {s.parkingStatus}
                      </Badge>
                      <Badge tone={s.paymentStatus === 'PAID' ? 'success' : 'warning'}>
                        {s.paymentStatus}
                      </Badge>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Sync & Infrastructure Status */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Card>
          <CardHeader>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-800">
              <Clock className="h-4 w-4 text-amber-600" /> Device Outbox Queue
            </h3>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            <div className="flex justify-between">
              <span className="text-slate-600">Pending Submissions</span>
              <span className="font-semibold text-amber-700">{m?.pendingOps ?? 0}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-600">Failed Syncs</span>
              <span className="font-semibold text-red-600">{m?.failedOps ?? 0}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-600">Conflicts Awaiting Review</span>
              <span className="font-semibold text-red-600">{m?.conflictOps ?? 0}</span>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-800">
              <Database className="h-4 w-4 text-teal-700" /> Basement Server & DB
            </h3>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            <div className="flex justify-between">
              <span className="text-slate-600">Server Status</span>
              <span className="font-semibold">{serverHealth?.status ?? 'DISCONNECTED'}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-600">Object Storage Driver</span>
              <span className="font-semibold uppercase">{serverHealth?.storageDriver ?? 'N/A'}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-600">Server Cloud Outbox Pending</span>
              <span className="font-semibold">{serverMetrics?.pendingSyncCount ?? '—'}</span>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-800">
              <Cloud className="h-4 w-4 text-teal-600" /> Cloud Synchronization
            </h3>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            <div className="flex justify-between">
              <span className="text-slate-600">Last Device → Local Sync</span>
              <span className="font-medium">
                {syncState.lastSuccessfulSyncAt
                  ? new Date(syncState.lastSuccessfulSyncAt).toLocaleString()
                  : 'Pending'}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-600">Last Local → Cloud Sync</span>
              <span className="font-medium">
                {serverMetrics?.lastCloudSyncAt
                  ? new Date(serverMetrics.lastCloudSyncAt).toLocaleString()
                  : 'Offline / Not Synced'}
              </span>
            </div>
            {serverMetrics && (serverMetrics.failedSyncCount > 0 || serverMetrics.conflictSyncCount > 0) && (
              <div className="flex items-center gap-1.5 rounded bg-red-50 p-2 text-xs text-red-700">
                <AlertOctagon className="h-4 w-4 shrink-0" />
                {serverMetrics.failedSyncCount + serverMetrics.conflictSyncCount} server sync item(s) need attention
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function MonthlyRevenueChart({ buckets }: { buckets: MonthlyBucket[] }) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const maxRevenue = Math.max(100, ...buckets.map((b) => b.revenue));
  const maxSessions = Math.max(1, ...buckets.map((b) => b.sessions));

  const chartHeight = 160;
  const chartWidth = 540;
  const padX = 28;
  const barGroupWidth = (chartWidth - padX * 2) / Math.max(1, buckets.length);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-4">
          <span className="inline-flex items-center gap-1.5 text-slate-600">
            <span className="h-2.5 w-2.5 rounded-sm bg-teal-700" /> Revenue (₹)
          </span>
          <span className="inline-flex items-center gap-1.5 text-slate-600">
            <span className="h-2.5 w-2.5 rounded-sm bg-amber-500" /> Sessions
          </span>
        </div>
        {hoveredIdx !== null && buckets[hoveredIdx] && (
          <span className="rounded bg-slate-100 px-2 py-0.5 font-medium text-slate-800">
            {buckets[hoveredIdx]!.label}: ₹{buckets[hoveredIdx]!.revenue.toFixed(0)} ·{' '}
            {buckets[hoveredIdx]!.sessions} sessions
          </span>
        )}
      </div>

      <svg
        viewBox={`0 0 ${chartWidth} ${chartHeight + 28}`}
        className="h-48 w-full overflow-visible"
        role="img"
        aria-label="6-month parking revenue and session chart"
      >
        {[0.25, 0.5, 0.75, 1].map((frac) => {
          const y = chartHeight - frac * chartHeight;
          return (
            <line
              key={frac}
              x1={padX}
              x2={chartWidth - padX}
              y1={y}
              y2={y}
              stroke="#e2e8f0"
              strokeDasharray="3 3"
            />
          );
        })}

        {buckets.map((b, idx) => {
          const cx = padX + idx * barGroupWidth + barGroupWidth / 2;
          const revH = Math.max(b.revenue > 0 ? 6 : 2, (b.revenue / maxRevenue) * (chartHeight - 20));
          const sesH = Math.max(b.sessions > 0 ? 6 : 2, (b.sessions / maxSessions) * (chartHeight - 20));
          return (
            <g
              key={b.key}
              onMouseEnter={() => setHoveredIdx(idx)}
              onMouseLeave={() => setHoveredIdx(null)}
              className="cursor-pointer"
            >
              <rect
                x={cx - 18}
                y={chartHeight - revH}
                width={15}
                height={revH}
                rx={3}
                fill={hoveredIdx === idx ? '#115e59' : '#0f766e'}
              />
              <rect
                x={cx + 2}
                y={chartHeight - sesH}
                width={15}
                height={sesH}
                rx={3}
                fill={hoveredIdx === idx ? '#d97706' : '#f59e0b'}
              />
              <text
                x={cx}
                y={chartHeight + 16}
                textAnchor="middle"
                className="fill-slate-500 text-[11px] font-medium"
              >
                {b.label}
              </text>
              {b.revenue > 0 && (
                <text
                  x={cx - 10}
                  y={chartHeight - revH - 5}
                  textAnchor="middle"
                  className="fill-slate-600 text-[9px] font-semibold"
                >
                  ₹{Math.round(b.revenue)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function PaymentDonutChart({
  paid,
  partial,
  unpaid,
}: {
  paid: number;
  partial: number;
  unpaid: number;
}) {
  const total = Math.max(1, paid + partial + unpaid);
  const radius = 36;
  const circumference = 2 * Math.PI * radius;

  const paidLen = (paid / total) * circumference;
  const partialLen = (partial / total) * circumference;
  const unpaidLen = (unpaid / total) * circumference;

  return (
    <div className="flex items-center gap-4">
      <svg width="96" height="96" viewBox="0 0 96 96" className="shrink-0">
        <circle cx="48" cy="48" r={radius} fill="none" stroke="#f1f5f9" strokeWidth="12" />
        {paid + partial + unpaid > 0 && (
          <g transform="rotate(-90 48 48)">
            <circle
              cx="48"
              cy="48"
              r={radius}
              fill="none"
              stroke="#059669"
              strokeWidth="12"
              strokeDasharray={`${paidLen} ${circumference}`}
              strokeDashoffset={0}
            />
            <circle
              cx="48"
              cy="48"
              r={radius}
              fill="none"
              stroke="#d97706"
              strokeWidth="12"
              strokeDasharray={`${partialLen} ${circumference}`}
              strokeDashoffset={-paidLen}
            />
            <circle
              cx="48"
              cy="48"
              r={radius}
              fill="none"
              stroke="#dc2626"
              strokeWidth="12"
              strokeDasharray={`${unpaidLen} ${circumference}`}
              strokeDashoffset={-(paidLen + partialLen)}
            />
          </g>
        )}
        <text
          x="48"
          y="46"
          textAnchor="middle"
          className="fill-slate-900 text-sm font-bold"
        >
          {paid + partial + unpaid}
        </text>
        <text
          x="48"
          y="59"
          textAnchor="middle"
          className="fill-slate-500 text-[9px]"
        >
          bills
        </text>
      </svg>

      <div className="flex-1 space-y-1.5 text-xs">
        <div className="flex items-center justify-between">
          <span className="inline-flex items-center gap-1.5 text-slate-600">
            <span className="h-2.5 w-2.5 rounded-full bg-emerald-600" /> Paid
          </span>
          <span className="font-semibold text-slate-900">{paid}</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="inline-flex items-center gap-1.5 text-slate-600">
            <span className="h-2.5 w-2.5 rounded-full bg-amber-600" /> Partially Paid
          </span>
          <span className="font-semibold text-slate-900">{partial}</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="inline-flex items-center gap-1.5 text-slate-600">
            <span className="h-2.5 w-2.5 rounded-full bg-red-600" /> Unpaid / Overdue
          </span>
          <span className="font-semibold text-slate-900">{unpaid}</span>
        </div>
      </div>
    </div>
  );
}

function KpiCard({
  title,
  value,
  sub,
  icon,
}: {
  title: string;
  value: string;
  sub: string;
  icon: React.ReactNode;
}) {
  return (
    <Card>
      <CardContent className="flex items-start justify-between">
        <div>
          <p className="text-xs font-medium text-slate-500">{title}</p>
          <p className="mt-1 text-2xl font-bold text-slate-900">{value}</p>
          <p className="mt-0.5 text-xs text-slate-500">{sub}</p>
        </div>
        <div className="rounded-lg bg-slate-100 p-2.5">{icon}</div>
      </CardContent>
    </Card>
  );
}

import React, { useEffect, useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  RefreshCw,
  CloudUpload,
  MessageSquare,
  Send,
  RotateCcw,
  Trash2,
  UserCheck,
  Search,
  Car,
  Phone,
} from 'lucide-react';
import type { CrmSyncStatus } from '@parking/shared';
import { db, type OutboxItem } from '../../db/dexie';
import { createOfflineCustomerChatMessage } from '../../db/offlineMutations';
import { apiFetch, getStoredAuth } from '../../api/client';
import { syncEngine } from '../../sync/syncEngine';
import { Badge, Button, Card, CardContent, CardHeader, Input, SyncStatePill } from '../../components/ui';

function CrmStatePill({ status }: { status?: CrmSyncStatus | null }) {
  const effective = status ?? 'PENDING';
  const labelMap: Record<CrmSyncStatus, string> = {
    PENDING: 'Pending',
    SYNCING: 'Syncing',
    SYNCED: 'Synced',
    FAILED: 'Failed',
  };
  const toneMap: Record<CrmSyncStatus, 'warning' | 'info' | 'success' | 'danger'> = {
    PENDING: 'warning',
    SYNCING: 'info',
    SYNCED: 'success',
    FAILED: 'danger',
  };
  return <Badge tone={toneMap[effective]}>CRM: {labelMap[effective]}</Badge>;
}

export function SyncCenterPage() {
  const [cloudResult, setCloudResult] = useState<string | null>(null);
  const [facilityChatText, setFacilityChatText] = useState('');

  // Customer-specific chat state
  const [vehicleSearch, setVehicleSearch] = useState('');
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [selectedVehicleId, setSelectedVehicleId] = useState<string>('');
  const [customerChatText, setCustomerChatText] = useState('');
  const [customerChatError, setCustomerChatError] = useState<string | null>(null);
  const [fetchedOwnerPhone, setFetchedOwnerPhone] = useState<string | null>(null);

  const outbox = useLiveQuery(() => db.outbox.orderBy('createdAt').reverse().toArray(), [], []);
  const messages = useLiveQuery(() => db.chatMessages.orderBy('createdAt').toArray(), [], []);
  const vehicles = useLiveQuery(() => db.vehicles.orderBy('registrationNumber').toArray(), [], []);
  const owners = useLiveQuery(() => db.vehicleOwners.toArray(), [], []);
  const sessions = useLiveQuery(() => db.parkingSessions.orderBy('entryTime').reverse().toArray(), [], []);

  const pendingOps = outbox.filter((o) => o.syncStatus === 'PENDING' || o.syncStatus === 'PROCESSING');
  const failedOps = outbox.filter((o) => o.syncStatus === 'FAILED');
  const conflictOps = outbox.filter((o) => o.syncStatus === 'CONFLICT');

  const selectedVehicle = useMemo(
    () => vehicles.find((v) => v.id === selectedVehicleId) ?? null,
    [vehicles, selectedVehicleId]
  );

  const selectedOwner = useMemo(() => {
    if (!selectedVehicle) return null;
    return owners.find((o) => o.id === selectedVehicle.ownerId) ?? null;
  }, [owners, selectedVehicle]);

  const filteredVehicles = useMemo(() => {
    const q = vehicleSearch.trim().toLowerCase();
    if (!q) return vehicles.slice(0, 25);
    return vehicles
      .filter(
        (v) =>
          v.registrationNumber.toLowerCase().includes(q) ||
          v.ownerName.toLowerCase().includes(q)
      )
      .slice(0, 25);
  }, [vehicles, vehicleSearch]);

  // Automatically retrieve full contact number when vehicle is selected and server is reachable
  useEffect(() => {
    setFetchedOwnerPhone(null);
    if (!selectedVehicle) return;
    if (selectedOwner?.phone) {
      setFetchedOwnerPhone(selectedOwner.phone);
      return;
    }
    let cancelled = false;
    apiFetch<{ vehicle?: { owner?: { phone?: string } } }>(`/api/v1/vehicles/${selectedVehicle.id}`)
      .then((res) => {
        if (!cancelled && res.vehicle?.owner?.phone) {
          setFetchedOwnerPhone(res.vehicle.owner.phone);
        }
      })
      .catch(() => {
        // Offline fallback uses masked phoneLast4 from IndexedDB
      });
    return () => {
      cancelled = true;
    };
  }, [selectedVehicle, selectedOwner]);

  const customerMessages = useMemo(() => {
    if (!selectedVehicle) return [];
    return messages.filter(
      (m) =>
        m.channel === 'CUSTOMER' &&
        (m.vehicleId === selectedVehicle.id ||
          (m.ownerId && m.ownerId === selectedVehicle.ownerId) ||
          m.registrationNumber === selectedVehicle.registrationNumber)
    );
  }, [messages, selectedVehicle]);

  const generalMessages = useMemo(
    () => messages.filter((m) => m.channel !== 'CUSTOMER'),
    [messages]
  );

  async function retryOperation(item: OutboxItem) {
    await db.outbox.update(item.id, {
      syncStatus: 'PENDING',
      nextRetryAt: null,
      updatedAt: new Date().toISOString(),
    });
    await syncEngine.runSyncCycle(true);
  }

  async function acceptServerResolution(item: OutboxItem) {
    await db.outbox.delete(item.id);
    await syncEngine.pullFromLocalServer();
  }

  async function triggerCloudSync() {
    setCloudResult(null);
    try {
      const res = await apiFetch<{
        enabled: boolean;
        cloudReachable: boolean;
        pushedOperations: number;
        pushedFiles: number;
        message: string;
      }>('/api/v1/sync/cloud/trigger', { method: 'POST' });
      setCloudResult(
        `${res.message} (Cloud reachable: ${res.cloudReachable}, ops: ${res.pushedOperations}, files: ${res.pushedFiles})`
      );
    } catch (err) {
      setCloudResult(err instanceof Error ? err.message : 'Cloud sync trigger failed');
    }
  }

  async function sendCustomerChat(e: React.FormEvent) {
    e.preventDefault();
    setCustomerChatError(null);
    if (!selectedVehicle) {
      setCustomerChatError('Please select a vehicle registration number first.');
      return;
    }
    if (!customerChatText.trim()) return;

    const auth = await getStoredAuth();
    const activeSession = sessions.find(
      (s) => s.vehicleId === selectedVehicle.id && s.parkingStatus === 'PARKED'
    );

    await createOfflineCustomerChatMessage({
      vehicleId: selectedVehicle.id,
      ownerId: selectedVehicle.ownerId,
      registrationNumber: selectedVehicle.registrationNumber,
      sessionId: activeSession?.id ?? null,
      messageText: customerChatText,
      senderUserId: auth?.user.id ?? 'local-operator',
      senderName: auth?.user.fullName ?? 'Local Operator',
    });

    setCustomerChatText('');
    await syncEngine.runSyncCycle(true);
  }

  async function retryCustomerCrmSync(messageId: string) {
    try {
      await db.chatMessages.update(messageId, {
        crmSyncStatus: 'SYNCING',
        crmLastError: null,
      });
      await apiFetch(`/api/v1/chat/${messageId}/retry-crm`, { method: 'POST' });
      await syncEngine.pullFromLocalServer();
    } catch (err) {
      await db.chatMessages.update(messageId, {
        crmSyncStatus: 'FAILED',
        crmLastError: err instanceof Error ? err.message : 'CRM retry failed',
      });
    }
  }

  async function sendGeneralChat(e: React.FormEvent) {
    e.preventDefault();
    if (!facilityChatText.trim()) return;
    const text = facilityChatText.trim();
    const auth = await getStoredAuth();
    const msgId = crypto.randomUUID();
    const ts = new Date().toISOString();

    await db.transaction('rw', [db.chatMessages, db.outbox], async () => {
      await db.chatMessages.put({
        id: msgId,
        senderUserId: auth?.user.id ?? null,
        senderName: auth?.user.fullName ?? 'Local Operator',
        channel: 'FACILITY_GENERAL',
        messageText: text,
        syncStatus: 'PENDING',
        crmSyncStatus: null,
        createdAt: ts,
      });
      await db.outbox.put({
        id: crypto.randomUUID(),
        idempotencyKey: crypto.randomUUID(),
        entityType: 'CHAT_MESSAGE',
        entityId: msgId,
        operationType: 'CREATE',
        dependsOnId: null,
        payloadVersion: 1,
        payload: {
          id: msgId,
          channel: 'FACILITY_GENERAL',
          messageText: text,
          createdAt: ts,
        },
        syncStatus: 'PENDING',
        retryCount: 0,
        createdAt: ts,
        updatedAt: ts,
      });
    });

    setFacilityChatText('');
    await syncEngine.runSyncCycle(true);
  }

  const displayPhone =
    fetchedOwnerPhone ??
    selectedOwner?.phone ??
    (selectedVehicle ? `******${selectedVehicle.ownerPhoneLast4}` : '');

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-xl font-bold text-slate-900">Synchronization Center & Chat</h2>
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => void syncEngine.runSyncCycle(true)}>
            <RefreshCw className="h-4 w-4" /> Sync Device → Local Server
          </Button>
          <Button variant="secondary" onClick={() => void triggerCloudSync()}>
            <CloudUpload className="h-4 w-4" /> Trigger Local → Cloud Sync
          </Button>
        </div>
      </div>

      {cloudResult && (
        <div className="rounded-lg border border-teal-200 bg-teal-50 p-3 text-xs text-teal-900">
          {cloudResult}
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <Card>
          <CardContent>
            <p className="text-xs text-slate-500">Pending Local Submissions</p>
            <p className="mt-1 text-2xl font-bold text-amber-700">{pendingOps.length}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent>
            <p className="text-xs text-slate-500">Failed Sync Operations</p>
            <p className="mt-1 text-2xl font-bold text-red-600">{failedOps.length}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent>
            <p className="text-xs text-slate-500">Conflicts Requiring Resolution</p>
            <p className="mt-1 text-2xl font-bold text-red-600">{conflictOps.length}</p>
          </CardContent>
        </Card>
      </div>

      {/* Customer-Specific Chat (Synced to PostgreSQL & Zoho CRM) */}
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-800">
              <UserCheck className="h-4 w-4 text-teal-700" /> Customer-Specific Chat (Zoho CRM Sync)
            </h3>
            <Badge tone="info">Offline-First · PostgreSQL + Zoho CRM</Badge>
          </div>
          <p className="mt-1 text-xs text-slate-500">
            Select a vehicle registration number to view or log customer-specific messages. Messages are stored offline in IndexedDB and synced to Neon PostgreSQL and Zoho CRM.
          </p>
        </CardHeader>
        <CardContent className="space-y-4">
          {/* Searchable Vehicle Registration Dropdown */}
          <div className="relative">
            <label className="mb-1 block text-xs font-medium text-slate-700">
              Search Vehicle Registration Number
            </label>
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <Input
                value={vehicleSearch}
                onFocus={() => setDropdownOpen(true)}
                onChange={(e) => {
                  setVehicleSearch(e.target.value);
                  setDropdownOpen(true);
                }}
                placeholder="Type plate number (e.g. KA01AB1234) or owner name…"
                className="pl-9"
              />
            </div>

            {dropdownOpen && (
              <div className="absolute z-20 mt-1 max-h-56 w-full overflow-y-auto rounded-lg border border-slate-200 bg-white shadow-lg">
                {filteredVehicles.length === 0 ? (
                  <p className="p-3 text-xs text-slate-500">No matching vehicles found.</p>
                ) : (
                  filteredVehicles.map((v) => (
                    <button
                      key={v.id}
                      type="button"
                      onClick={() => {
                        setSelectedVehicleId(v.id);
                        setVehicleSearch(`${v.registrationNumber} · ${v.ownerName}`);
                        setDropdownOpen(false);
                        setCustomerChatError(null);
                      }}
                      className="flex w-full items-center justify-between px-3 py-2 text-left text-xs hover:bg-teal-50"
                    >
                      <span className="font-semibold text-slate-900">{v.registrationNumber}</span>
                      <span className="text-slate-600">
                        {v.ownerName} (••••{v.ownerPhoneLast4})
                      </span>
                    </button>
                  ))
                )}
              </div>
            )}
          </div>

          {/* Automatic Vehicle & Owner Details */}
          {selectedVehicle && (
            <div className="grid grid-cols-1 gap-3 rounded-lg border border-teal-200 bg-teal-50/60 p-3 text-xs sm:grid-cols-3">
              <div className="flex items-center gap-2">
                <Car className="h-4 w-4 text-teal-700" />
                <div>
                  <p className="text-[11px] text-slate-500">Vehicle</p>
                  <p className="font-semibold text-slate-900">{selectedVehicle.registrationNumber}</p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <UserCheck className="h-4 w-4 text-teal-700" />
                <div>
                  <p className="text-[11px] text-slate-500">Vehicle Owner</p>
                  <p className="font-semibold text-slate-900">{selectedVehicle.ownerName}</p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Phone className="h-4 w-4 text-teal-700" />
                <div>
                  <p className="text-[11px] text-slate-500">Contact Number</p>
                  <p className="font-semibold text-slate-900">{displayPhone}</p>
                </div>
              </div>
            </div>
          )}

          {customerChatError && (
            <p className="text-xs font-medium text-red-600">{customerChatError}</p>
          )}

          {/* Customer-Specific Chat History */}
          <div className="max-h-64 space-y-2 overflow-y-auto rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
            {!selectedVehicle ? (
              <p className="text-slate-400">Select a vehicle above to view customer-specific chat history.</p>
            ) : customerMessages.length === 0 ? (
              <p className="text-slate-400">
                No customer-specific messages yet for {selectedVehicle.registrationNumber}.
              </p>
            ) : (
              customerMessages.map((m) => (
                <div key={m.id} className="rounded bg-white p-2.5 shadow-sm">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <span className="font-semibold text-slate-900">{m.senderName}</span>
                      <span className="ml-2 text-[11px] text-slate-400">
                        {new Date(m.createdAt).toLocaleString()}
                      </span>
                      <p className="mt-1 text-slate-700">{m.messageText}</p>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <SyncStatePill status={m.syncStatus} />
                      <CrmStatePill status={m.crmSyncStatus} />
                      {m.syncStatus === 'SYNCED' && m.crmSyncStatus === 'FAILED' && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => void retryCustomerCrmSync(m.id)}
                        >
                          <RotateCcw className="h-3 w-3" /> Retry CRM
                        </Button>
                      )}
                    </div>
                  </div>
                  {m.crmSyncStatus === 'FAILED' && m.crmLastError && (
                    <p className="mt-1 text-[11px] text-red-600">CRM Error: {m.crmLastError}</p>
                  )}
                </div>
              ))
            )}
          </div>

          <form onSubmit={sendCustomerChat} className="flex gap-2">
            <Input
              value={customerChatText}
              onChange={(e) => setCustomerChatText(e.target.value)}
              disabled={!selectedVehicle}
              placeholder={
                selectedVehicle
                  ? `Message for ${selectedVehicle.ownerName} (${selectedVehicle.registrationNumber})…`
                  : 'Select a vehicle first…'
              }
            />
            <Button type="submit" disabled={!selectedVehicle}>
              <Send className="h-4 w-4" /> Send
            </Button>
          </form>
        </CardContent>
      </Card>

      {/* Outbox Queue */}
      <Card>
        <CardHeader>
          <h3 className="text-sm font-semibold text-slate-800">Transactional Outbox ({outbox.length})</h3>
        </CardHeader>
        <CardContent>
          {outbox.length === 0 ? (
            <p className="py-6 text-center text-sm text-slate-500">No outbox items recorded yet.</p>
          ) : (
            <div className="space-y-2 text-xs">
              {outbox.slice(0, 50).map((item) => (
                <div key={item.id} className="rounded-lg border border-slate-200 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <span className="font-semibold text-slate-900">
                        {item.entityType.replace(/_/g, ' ')} · {item.operationType}
                      </span>
                      <span className="ml-2 text-[11px] text-slate-500">
                        {new Date(item.createdAt).toLocaleTimeString()}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge tone="neutral">Retries: {item.retryCount}</Badge>
                      <SyncStatePill status={item.syncStatus} />
                      {(item.syncStatus === 'FAILED' || item.syncStatus === 'PENDING') && (
                        <Button size="sm" variant="outline" onClick={() => void retryOperation(item)}>
                          <RotateCcw className="h-3.5 w-3.5" /> Retry
                        </Button>
                      )}
                      {item.syncStatus === 'CONFLICT' && (
                        <Button size="sm" variant="danger" onClick={() => void acceptServerResolution(item)}>
                          <Trash2 className="h-3.5 w-3.5" /> Accept Server State
                        </Button>
                      )}
                    </div>
                  </div>
                  {(item.lastError || item.conflictReason) && (
                    <p className="mt-1.5 text-red-700">{item.conflictReason || item.lastError}</p>
                  )}
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* General Facility Offline-First Chat (Never synced to Zoho CRM) */}
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-800">
              <MessageSquare className="h-4 w-4 text-teal-700" /> General Facility Operations Chat
            </h3>
            <Badge tone="neutral">Internal Only · Not Synced to CRM</Badge>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="max-h-56 space-y-2 overflow-y-auto rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
            {generalMessages.length === 0 ? (
              <p className="text-slate-400">No facility messages yet.</p>
            ) : (
              generalMessages.map((m) => (
                <div key={m.id} className="flex items-start justify-between gap-2 rounded bg-white p-2 shadow-sm">
                  <div>
                    <span className="font-semibold text-slate-900">{m.senderName}: </span>
                    <span className="text-slate-700">{m.messageText}</span>
                  </div>
                  <SyncStatePill status={m.syncStatus} />
                </div>
              ))
            )}
          </div>
          <form onSubmit={sendGeneralChat} className="flex gap-2">
            <Input
              value={facilityChatText}
              onChange={(e) => setFacilityChatText(e.target.value)}
              placeholder="Post internal shift note or facility remark (works offline)…"
            />
            <Button type="submit">
              <Send className="h-4 w-4" /> Send
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}

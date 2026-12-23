import React, { useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { RefreshCw, CloudUpload, MessageSquare, Send, RotateCcw, Trash2 } from 'lucide-react';
import { db, type OutboxItem } from '../../db/dexie';
import { apiFetch, getStoredAuth } from '../../api/client';
import { syncEngine } from '../../sync/syncEngine';
import { Badge, Button, Card, CardContent, CardHeader, Input, SyncStatePill } from '../../components/ui';

export function SyncCenterPage() {
  const [cloudResult, setCloudResult] = useState<string | null>(null);
  const [chatText, setChatText] = useState('');

  const outbox = useLiveQuery(() => db.outbox.orderBy('createdAt').reverse().toArray(), [], []);
  const messages = useLiveQuery(() => db.chatMessages.orderBy('createdAt').toArray(), [], []);

  const pendingOps = outbox.filter((o) => o.syncStatus === 'PENDING' || o.syncStatus === 'PROCESSING');
  const failedOps = outbox.filter((o) => o.syncStatus === 'FAILED');
  const conflictOps = outbox.filter((o) => o.syncStatus === 'CONFLICT');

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

  async function sendChat(e: React.FormEvent) {
    e.preventDefault();
    if (!chatText.trim()) return;
    const text = chatText.trim();
    const auth = await getStoredAuth();
    const msgId = crypto.randomUUID();
    const ts = new Date().toISOString();

    await db.transaction('rw', [db.chatMessages, db.outbox], async () => {
      await db.chatMessages.put({
        id: msgId,
        senderName: auth?.user.fullName ?? 'Local Operator',
        channel: 'FACILITY_GENERAL',
        messageText: text,
        syncStatus: 'PENDING',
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
        payload: { id: msgId, channel: 'FACILITY_GENERAL', messageText: text },
        syncStatus: 'PENDING',
        retryCount: 0,
        createdAt: ts,
        updatedAt: ts,
      });
    });

    setChatText('');
    await syncEngine.runSyncCycle(true);
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-xl font-bold text-slate-900">Synchronization Center & Facility Chat</h2>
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

      {/* Facility Offline-First Chat */}
      <Card>
        <CardHeader>
          <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-800">
            <MessageSquare className="h-4 w-4 text-teal-700" /> Facility Operations Log / Chat
          </h3>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="max-h-56 space-y-2 overflow-y-auto rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
            {messages.length === 0 ? (
              <p className="text-slate-400">No messages yet.</p>
            ) : (
              messages.map((m) => (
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
          <form onSubmit={sendChat} className="flex gap-2">
            <Input
              value={chatText}
              onChange={(e) => setChatText(e.target.value)}
              placeholder="Post shift note or vehicle remark (works offline)…"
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

import { useEffect, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { Wifi, WifiOff, Server, RefreshCw, AlertTriangle, CheckCircle2, Clock } from 'lucide-react';
import { db } from '../db/dexie';
import { syncEngine, type SyncStatusState } from '../sync/syncEngine';
import { Badge, Button } from './ui';

export function ConnectivityBar() {
  const [syncState, setSyncState] = useState<SyncStatusState>(syncEngine.getState());

  useEffect(() => {
    return syncEngine.subscribe(setSyncState);
  }, []);

  const counts = useLiveQuery(async () => {
    const [pending, failed, conflict] = await Promise.all([
      db.outbox.where('syncStatus').equals('PENDING').count(),
      db.outbox.where('syncStatus').equals('FAILED').count(),
      db.outbox.where('syncStatus').equals('CONFLICT').count(),
    ]);
    return { pending, failed, conflict };
  }, [], { pending: 0, failed: 0, conflict: 0 });

  return (
    <div className="no-print flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800 bg-zinc-900 px-4 py-2 text-xs text-zinc-100">
      <div className="flex flex-wrap items-center gap-2">
        <Badge
          tone={syncState.browserOnline ? 'success' : 'warning'}
          className="border-none bg-zinc-800 text-zinc-100"
        >
          {syncState.browserOnline ? (
            <span className="flex items-center gap-1.5 text-emerald-400">
              <Wifi className="h-3.5 w-3.5" /> ONLINE
            </span>
          ) : (
            <span className="flex items-center gap-1.5 text-amber-400">
              <WifiOff className="h-3.5 w-3.5" /> OFFLINE
            </span>
          )}
        </Badge>

        <Badge
          tone={syncState.localServerReachable ? 'success' : 'danger'}
          className="border-none bg-zinc-800 text-zinc-100"
        >
          <span
            className={`flex items-center gap-1.5 ${
              syncState.localServerReachable ? 'text-teal-400' : 'text-red-400'
            }`}
          >
            <Server className="h-3.5 w-3.5" />
            {syncState.localServerReachable ? 'LOCAL SERVER CONNECTED' : 'LOCAL SERVER DISCONNECTED'}
          </span>
        </Badge>

        {counts.pending > 0 && (
          <Badge tone="warning" className="gap-1">
            <Clock className="h-3 w-3" /> SYNC PENDING ({counts.pending})
          </Badge>
        )}

        {(counts.failed > 0 || counts.conflict > 0) && (
          <Badge tone="danger" className="gap-1">
            <AlertTriangle className="h-3 w-3" /> SYNC FAILED/CONFLICT ({counts.failed + counts.conflict})
          </Badge>
        )}

        {counts.pending === 0 && counts.failed === 0 && counts.conflict === 0 && (
          <Badge tone="success" className="gap-1">
            <CheckCircle2 className="h-3 w-3" /> ALL LOCAL CHANGES SYNCED
          </Badge>
        )}

        {syncState.lastError && (
          <span
            className="max-w-md truncate rounded bg-red-950/70 px-2 py-0.5 text-[11px] text-red-300"
            title={syncState.lastError}
          >
            {syncState.lastError}
          </span>
        )}
      </div>

      <div className="flex items-center gap-3">
        <span className="text-slate-400">
          Last Sync:{' '}
          {syncState.lastSuccessfulSyncAt
            ? new Date(syncState.lastSuccessfulSyncAt).toLocaleTimeString()
            : 'Never'}
        </span>
        <Button
          size="sm"
          variant="outline"
          disabled={syncState.isSyncing}
          onClick={() => void syncEngine.runSyncCycle(true)}
          className="border-zinc-700 bg-zinc-800 text-zinc-100 hover:bg-zinc-700"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${syncState.isSyncing ? 'animate-spin' : ''}`} />
          {syncState.isSyncing ? 'Synchronizing…' : 'Sync Now'}
        </Button>
      </div>
    </div>
  );
}

import { randomUUID } from 'node:crypto';
import { getPrismaClient, type PrismaClient } from '@parking/database';
import { syncCustomer } from './records.js';
import { syncChat, syncAttachment } from './related.js';
import { isZohoCrmEnabled, ZohoCrmError } from './zoho.js';

type Job = { kind: 'customer' | 'chat' | 'file'; source: string; customer: string; attempts: number };

export async function deliverOne(db: PrismaClient): Promise<boolean> {
  if (!isZohoCrmEnabled()) return false;

  // Recover abandoned 'sending' jobs:
  // - 'chat' is idempotent (Customer_Chat_Messages/upsert or Note Message_ID check), so it can safely retry.
  // - 'file' Attachments POST is non-idempotent, so move to 'review'.
  await db.$executeRaw`UPDATE crm_sync.jobs SET state='pending', reason='Retrying after interrupted chat send', lease=NULL
    WHERE kind='chat' AND state='sending' AND due<=now()`;
  await db.$executeRaw`UPDATE crm_sync.jobs SET state='review', reason='Unknown upload result', lease=NULL
    WHERE kind<>'chat' AND state='sending' AND due<=now()`;

  const lease = randomUUID();
  const [job] = await db.$queryRaw<Job[]>`
    WITH next AS (SELECT kind,source FROM crm_sync.jobs
      WHERE state IN ('pending','working') AND due<=now()
      ORDER BY due,kind,source LIMIT 1 FOR UPDATE SKIP LOCKED)
    UPDATE crm_sync.jobs j SET lease=${lease}::uuid, state='working',dirty=false,
    due=now()+interval '10 minutes', attempts=attempts+1 FROM next n
    WHERE j.kind=n.kind AND j.source=n.source RETURNING j.*`;

  if (!job) return false;

  let sending = false;
  async function beforeSend() {
    const changed = await db.$executeRaw`UPDATE crm_sync.jobs SET state='sending',
      due=now()+interval '10 minutes' WHERE lease=${lease}::uuid AND state='working'`;
    if (!changed) throw new Error('Lease lost');
    sending = true;
  }

  try {
    const id =
      job.kind === 'customer'
        ? await syncCustomer(db, job.source)
        : await (job.kind === 'file' ? syncAttachment : syncChat)(db, job.source, job.customer, beforeSend);

    const state = id ? 'sent' : 'skipped';
    await db.$executeRaw`UPDATE crm_sync.jobs SET state=CASE WHEN dirty THEN 'pending' ELSE ${state}::text END,
      remote_id=coalesce(${id}::text,remote_id),reason=NULL,lease=NULL,due=now(),attempts=0
      WHERE lease=${lease}::uuid`;

    if (job.kind === 'chat' && !id) {
      await db.chatMessage.updateMany({
        where: { id: job.source, crmSyncStatus: 'SYNCING' },
        data: { crmSyncStatus: 'FAILED', crmLastError: 'Skipped: missing customer or vehicle link' },
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'CRM sync error';
    const isNonRetryableError =
      (error instanceof ZohoCrmError && !error.retryable) ||
      ['Owner changed', 'Conflicting file links', 'File exceeds upload limit', 'File size mismatch'].includes(message);
    const manual =
      (sending && job.kind !== 'chat') ||
      ['Owner changed', 'Conflicting file links', 'File exceeds upload limit', 'File size mismatch'].includes(message);
    const delay = Math.min(3600, 5 * 2 ** Math.min(job.attempts, 10));
    const reason =
      sending && job.kind !== 'chat'
        ? 'Check CRM before retry'
        : message || 'Check connection, credentials and mapping';

    const nextState = manual ? 'review' : 'pending';
    await db.$executeRaw`UPDATE crm_sync.jobs SET state=${nextState}, reason=${reason},
      lease=NULL, due=now()+${delay}::integer * interval '1 second' WHERE lease=${lease}::uuid`;

    if (job.kind === 'chat') {
      await db.chatMessage.updateMany({
        where: { id: job.source },
        data: {
          crmSyncStatus: 'FAILED',
          crmLastError: isNonRetryableError ? reason : `${reason} (retrying automatically)`,
        },
      });
    }

    console.warn('CRM:', job.kind, job.source, reason);
    return false;
  }

  return true;
}

export function startCrmWorker() {
  if (!isZohoCrmEnabled()) return async () => {};
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function tick() {
    let delay = 5000;
    try {
      if (await deliverOne(getPrismaClient())) delay = 250;
    } catch {
      console.warn('CRM queue unavailable. Check database and queue.sql.');
    }
    if (!stopped) {
      timer = setTimeout(() => {
        active = tick();
      }, delay);
    }
  }
  let active = tick();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await active;
  };
}

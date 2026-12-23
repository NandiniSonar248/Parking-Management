import { randomUUID } from 'node:crypto';
import { getPrismaClient, type PrismaClient } from '@parking/database';
import { syncCustomer } from './records.js';
import { syncChat, syncAttachment } from './related.js';

type Job = {kind:'customer'|'chat'|'file';source:string;customer:string;attempts:number};
export async function deliverOne(db: PrismaClient) {
  if (process.env.ZOHO_CRM_ENABLED !== 'true') return false;
  // After a crash during a non-idempotent POST, check CRM before resending.
  await db.$executeRaw`UPDATE crm_sync.jobs SET state='review',reason='Unknown upload result',lease=NULL
    WHERE state='sending' AND due<=now()`;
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
    const id = job.kind === 'customer' ? await syncCustomer(db,job.source)
      : await (job.kind === 'file' ? syncAttachment : syncChat)(db,job.source,job.customer,beforeSend);
    const state = id ? 'sent' : 'skipped';
    await db.$executeRaw`UPDATE crm_sync.jobs SET state=CASE WHEN dirty THEN 'pending' ELSE ${state}::text END,
      remote_id=coalesce(${id}::text,remote_id),reason=NULL,lease=NULL,due=now(),attempts=0
      WHERE lease=${lease}::uuid`;
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    const manual = sending || ['Owner changed','Conflicting file links','File exceeds upload limit','File size mismatch'].includes(message);
    const delay = Math.min(3600,5 * 2 ** Math.min(job.attempts,10));
    const reason = sending ? 'Check CRM before retry' : manual ? message : 'Check connection, credentials and mapping';
    await db.$executeRaw`UPDATE crm_sync.jobs SET state=${manual?'review':'pending'}, reason=${reason},
      lease=NULL,due=now()+${delay}::integer * interval '1 second' WHERE lease=${lease}::uuid`;
    console.warn('CRM:',job.kind,job.source,reason);
    return false;
  }
  return true;
}

export function startCrmWorker() {
  if (process.env.ZOHO_CRM_ENABLED !== 'true') return async () => {};
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function tick() {
    let delay = 5000;
    try {
      if (await deliverOne(getPrismaClient())) delay = 250;
    } catch {
      console.warn('CRM queue unavailable. Check database and queue.sql.');
    }
    if (!stopped) timer = setTimeout(() => { active = tick(); }, delay);
  }
  let active = tick();
  return async () => { stopped=true; clearTimeout(timer); await active; };
}

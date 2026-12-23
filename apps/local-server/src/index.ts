import { startCrmWorker } from './modules/crm/worker.js';
import http from 'node:http';
import cron from 'node-cron';
import { getPrismaClient } from '@parking/database';
import { getEnv } from './config/env.js';
import { createLocalApp } from './app.js';
import { initSocketIO } from './socket/io.js';
import { getObjectStorage } from './storage/objectStorage.js';
import { recoverInterruptedSyncs, startCloudSyncLoop, stopCloudSyncLoop } from './modules/sync/cloudSyncWorker.js';
import { runDatabaseBackup } from './modules/ops/ops.routes.js';

async function bootstrap() {
  const env = getEnv();
  const app = createLocalApp();
  const server = http.createServer(app);

  initSocketIO(server);

  await getObjectStorage().ensureReady();

  try {
    const recovered = await recoverInterruptedSyncs();
    if (recovered > 0) {
      console.log(`Recovered ${recovered} interrupted sync operations after restart.`);
    }
  } catch (err) {
    console.warn('Database not yet ready for sync recovery:', (err as Error).message);
  }

  startCloudSyncLoop();
  const stopCrmWorker = startCrmWorker();

  const backupTask = env.ENABLE_LOCAL_CRON_BACKUPS
    ? cron.schedule(env.BACKUP_CRON_SCHEDULE, async () => {
        try {
          const res = await runDatabaseBackup();
          console.log(`Scheduled DB backup created: ${res.filePath} (${res.sizeBytes} bytes)`);
        } catch (err) {
          console.error('Scheduled DB backup failed:', (err as Error).message);
        }
      })
    : null;

  const listenPort = env.X_ZOHO_CATALYST_LISTEN_PORT ?? env.PORT ?? env.LOCAL_SERVER_PORT;
  server.listen(listenPort, '0.0.0.0', () => {
    console.log(`Basement Local Parking Server listening on port ${listenPort}`);
  });

  const shutdown = async () => {
    console.log('Shutting down local server gracefully...');
    stopCloudSyncLoop();
    await stopCrmWorker();
    backupTask?.stop();
    server.close(async () => {
      await getPrismaClient().$disconnect();
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

bootstrap().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});

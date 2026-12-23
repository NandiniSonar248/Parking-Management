import { getCloudEnv } from './config/env.js';
import { createCloudApp, getCloudPrisma } from './app.js';

async function bootstrap() {
  const env = getCloudEnv();
  const app = createCloudApp();

  const listenPort = env.PORT ?? env.CLOUD_SERVER_PORT;
  const server = app.listen(listenPort, '0.0.0.0', () => {
    console.log(`Central Cloud Sync Server listening on port ${listenPort}`);
  });

  const shutdown = async () => {
    server.close(async () => {
      await getCloudPrisma().$disconnect();
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

bootstrap().catch((err) => {
  console.error('Cloud server failed to start:', err);
  process.exit(1);
});

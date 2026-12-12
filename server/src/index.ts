import { buildApp } from './app.js';
import { loadSharedProfiles, type SharedProfile } from './lib/sharedProfiles.js';

const port = Number(process.env.PORT ?? 3001);
const host = process.env.HOST ?? '0.0.0.0';

let sharedProfiles: SharedProfile[];
try {
  sharedProfiles = loadSharedProfiles();
} catch (err) {
  // Fail closed: a misconfigured (e.g. PROD) shared profile must not be half-loaded.
  console.error(`LiteMongo: invalid shared profiles: ${(err as Error).message}`);
  process.exit(1);
}

const app = await buildApp({ sharedProfiles });
if (sharedProfiles.length > 0) {
  app.log.info(`shared profiles: ${sharedProfiles.map((p) => `${p.id} (${p.env}${p.readOnly ? ', read-only' : ''})`).join(', ')}`);
}

const shutdown = async (signal: string): Promise<void> => {
  app.log.info(`${signal} received, closing MongoDB clients`);
  await app.close();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

try {
  await app.listen({ port, host });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}

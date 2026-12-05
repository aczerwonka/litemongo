import type { FastifyInstance, FastifyRequest } from 'fastify';
import { HttpError } from '../lib/http.js';
import { scanLocal } from '../lib/dockerScan.js';

const LOOPBACK_IP = /^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/;
const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1|\[::1\]|[\w.-]+\.localhost)(:\d+)?$/i;

/**
 * The scan reads credentials of local containers, so it only answers the
 * developer's own machine: a loopback client AND a loopback Host header (the
 * latter blocks DNS-rebinding pages). On a jump host it is unreachable from
 * remote browsers; DOCKER_SCAN=false switches it off entirely.
 */
export function scanAllowed(request: FastifyRequest): { ok: true } | { ok: false; reason: string } {
  if ((process.env.DOCKER_SCAN ?? '').trim().toLowerCase() === 'false') {
    return { ok: false, reason: 'Docker scan is disabled on this LiteMongo instance (DOCKER_SCAN=false)' };
  }
  if (!LOOPBACK_IP.test(request.ip)) {
    return { ok: false, reason: 'Docker scan is only available when LiteMongo runs on your own machine (localhost)' };
  }
  if (!LOOPBACK_HOST.test(request.headers.host ?? '')) {
    return { ok: false, reason: 'Docker scan must be opened via http://localhost' };
  }
  return { ok: true };
}

export async function dockerRoutes(app: FastifyInstance): Promise<void> {
  /** Lets the UI hide the button where the scan cannot work. */
  app.get('/api/docker/available', async (request) => {
    const allowed = scanAllowed(request);
    return allowed.ok ? { available: true } : { available: false, reason: allowed.reason };
  });

  app.post('/api/docker/scan', async (request) => {
    const allowed = scanAllowed(request);
    if (!allowed.ok) throw new HttpError(403, allowed.reason);
    return scanLocal();
  });
}

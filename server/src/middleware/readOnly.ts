import type { FastifyReply, FastifyRequest } from 'fastify';
import { findSharedProfile } from '../lib/sharedProfiles.js';

/**
 * Read-Only guardrail.
 *
 * Fail-closed: a mutating request is allowed ONLY when
 *   - FORCE_READ_ONLY is not "true" on the container, AND
 *   - the client explicitly sends `X-Read-Only: false`, AND
 *   - for a shared profile (`X-Mongo-Profile`), the profile itself allows writes
 *     (`"readOnly": false` in the server's SHARED_PROFILES); an unknown id is read-only.
 * A missing or malformed header is treated as read-only, so a buggy client or a
 * stray curl can never write through a jump host by accident.
 */

export function isForceReadOnly(): boolean {
  return (process.env.FORCE_READ_ONLY ?? '').trim().toLowerCase() === 'true';
}

export function isRequestReadOnly(request: FastifyRequest): boolean {
  if (isForceReadOnly()) return true;
  const profileHeader = request.headers['x-mongo-profile'];
  const profileId = (Array.isArray(profileHeader) ? profileHeader[0] : profileHeader)?.trim();
  if (profileId && (findSharedProfile(profileId)?.readOnly ?? true)) return true;
  const header = request.headers['x-read-only'];
  const value = (Array.isArray(header) ? header[0] : header)?.trim().toLowerCase();
  return value !== 'false';
}

/** Fastify preHandler for every mutating route. */
export async function requireWritable(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!isRequestReadOnly(request)) return;
  const profileHeader = request.headers['x-mongo-profile'];
  const profileId = (Array.isArray(profileHeader) ? profileHeader[0] : profileHeader)?.trim();
  const reason = isForceReadOnly()
    ? 'FORCE_READ_ONLY is enabled on this LiteMongo instance'
    : profileId && (findSharedProfile(profileId)?.readOnly ?? true)
      ? `shared connection "${profileId}" is read-only on this LiteMongo server`
    : 'connection is in Read-Only mode (send X-Read-Only: false to allow writes)';
  await reply.code(403).send({ error: 'READ_ONLY', message: `Write blocked: ${reason}.` });
}

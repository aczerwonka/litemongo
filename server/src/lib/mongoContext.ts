import type { FastifyRequest } from 'fastify';
import type { Db } from 'mongodb';
import { getClient } from '../db/connection.js';
import { badRequest } from './http.js';
import { findSharedProfile, type SharedProfile } from './sharedProfiles.js';

function headerValue(request: FastifyRequest, name: string): string | undefined {
  const value = request.headers[name];
  return (Array.isArray(value) ? value[0] : value)?.trim() || undefined;
}

/**
 * Shared profile named by `X-Mongo-Profile`, or undefined when the header is absent.
 * An unknown id is a 400 (never falls back to X-Mongo-URI).
 */
export function sharedProfileFrom(request: FastifyRequest): SharedProfile | undefined {
  const id = headerValue(request, 'x-mongo-profile');
  if (!id) return undefined;
  const profile = findSharedProfile(id);
  if (!profile) throw badRequest(`Unknown shared profile "${id}" (not configured on this LiteMongo server)`);
  return profile;
}

/**
 * The connection string for this request: from a shared profile (`X-Mongo-Profile`)
 * or sent by the browser (`X-Mongo-URI`). It is used, never stored or logged.
 */
export function mongoUriFrom(request: FastifyRequest): string {
  const shared = sharedProfileFrom(request);
  if (shared) return shared.uri;
  const uri = headerValue(request, 'x-mongo-uri');
  if (!uri) throw badRequest('Missing X-Mongo-URI (or X-Mongo-Profile) header');
  return uri;
}

/** Database name embedded in the URI path, e.g. mongodb://host/insurance_dev?authSource=admin. */
export function defaultDbFromUri(uri: string): string | undefined {
  const match = /^mongodb(?:\+srv)?:\/\/[^/?]+\/([^?]+)/i.exec(uri);
  const name = match?.[1] ? decodeURIComponent(match[1]) : undefined;
  return name || undefined;
}

export async function dbFor(request: FastifyRequest, dbName?: string): Promise<Db> {
  const uri = mongoUriFrom(request);
  const name = dbName ?? defaultDbFromUri(uri);
  if (!name) {
    throw badRequest('No database selected: pass "db" or include it in the connection string path');
  }
  const client = await getClient(uri);
  return client.db(name);
}

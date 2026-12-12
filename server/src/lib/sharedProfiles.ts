import { readFileSync } from 'node:fs';

/**
 * Shared (server-side) connection profiles — an opt-in exception to the
 * "server never holds credentials" rule, for the web version on a jump host.
 *
 * The administrator lists them in SHARED_PROFILES (JSON) or SHARED_PROFILES_FILE
 * (path to a JSON file, e.g. a mounted Docker/K8s secret). They are read once at
 * start-up and kept in memory only. Browsers get the id, name and environment
 * (plus the URI with its password removed) and send `X-Mongo-Profile: <id>`
 * instead of `X-Mongo-URI`; the password never leaves the server.
 *
 * Only TEST and UAT environments are allowed: a profile for any other
 * environment (prod, client, dev, local) stops the server from starting.
 * Profiles are read-only unless they say `"readOnly": false`.
 */

export const SHARED_PROFILE_ENVS = ['test', 'uat'] as const;
export type SharedProfileEnv = (typeof SHARED_PROFILE_ENVS)[number];

export interface SharedProfile {
  id: string;
  name: string;
  env: SharedProfileEnv;
  uri: string;
  readOnly: boolean;
}

/** What a browser may see about a shared profile. */
export interface PublicSharedProfile {
  id: string;
  name: string;
  env: SharedProfileEnv;
  readOnly: boolean;
  /** Connection string with the password removed (user name and hosts kept). */
  displayUri: string;
}

const URI_PATTERN = /^mongodb(\+srv)?:\/\//i;
const ID_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

let profiles = new Map<string, SharedProfile>();

/** Parse and validate a profile list. Throws with a message naming the bad entry (never the URI). */
export function parseSharedProfiles(raw: unknown): SharedProfile[] {
  if (!Array.isArray(raw)) throw new Error('shared profiles must be a JSON array');
  const seen = new Set<string>();
  return raw.map((entry, i) => {
    const where = `shared profile #${i + 1}`;
    if (typeof entry !== 'object' || entry === null) throw new Error(`${where} must be an object`);
    const p = entry as Record<string, unknown>;
    const id = typeof p.id === 'string' ? p.id.trim() : '';
    if (!ID_PATTERN.test(id)) throw new Error(`${where}: "id" must be 1-64 characters of A-Z a-z 0-9 _ . -`);
    if (seen.has(id)) throw new Error(`${where}: duplicate id "${id}"`);
    seen.add(id);
    const env = typeof p.env === 'string' ? p.env.trim().toLowerCase() : '';
    if (!(SHARED_PROFILE_ENVS as readonly string[]).includes(env)) {
      throw new Error(`${where} ("${id}"): env "${env || '(missing)'}" is not allowed — shared credentials are only for ${SHARED_PROFILE_ENVS.join(' / ')}`);
    }
    const uri = typeof p.uri === 'string' ? p.uri.trim() : '';
    if (!URI_PATTERN.test(uri)) throw new Error(`${where} ("${id}"): "uri" must start with mongodb:// or mongodb+srv://`);
    if (p.readOnly !== undefined && typeof p.readOnly !== 'boolean') throw new Error(`${where} ("${id}"): "readOnly" must be true or false`);
    const name = typeof p.name === 'string' && p.name.trim() ? p.name.trim() : id;
    return { id, name, env: env as SharedProfileEnv, uri, readOnly: p.readOnly !== false };
  });
}

/** Read SHARED_PROFILES / SHARED_PROFILES_FILE. Neither set → no shared profiles. */
export function loadSharedProfiles(env: NodeJS.ProcessEnv = process.env): SharedProfile[] {
  const inline = env.SHARED_PROFILES?.trim();
  const file = env.SHARED_PROFILES_FILE?.trim();
  if (inline && file) throw new Error('Set SHARED_PROFILES or SHARED_PROFILES_FILE, not both');
  const text = inline || (file ? readFileSync(file, 'utf8') : '');
  if (!text) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${inline ? 'SHARED_PROFILES' : 'SHARED_PROFILES_FILE'} is not valid JSON`);
  }
  return parseSharedProfiles(raw);
}

export function setSharedProfiles(list: SharedProfile[]): void {
  profiles = new Map(list.map((p) => [p.id, p]));
}

export function findSharedProfile(id: string): SharedProfile | undefined {
  return profiles.get(id);
}

/** Password removed; `user:***@` when there was one. */
function displayUri(uri: string): string {
  return uri.replace(/^(mongodb(?:\+srv)?:\/\/)([^:@/]*):[^@/]*@/i, '$1$2:***@');
}

export function publicSharedProfiles(): PublicSharedProfile[] {
  return [...profiles.values()].map(({ id, name, env, readOnly, uri }) => ({ id, name, env, readOnly, displayUri: displayUri(uri) }));
}

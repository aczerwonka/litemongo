/**
 * What a request needs to know about a connection. Sent per request, never
 * stored server-side. Dependency-free: the script Web Worker imports it too.
 */
export interface ConnectionContext {
  /** Connection string; for a shared profile only a display form (no password) that is never sent. */
  uri: string;
  /** Shared TEST / UAT profile id: sent as X-Mongo-Profile instead of X-Mongo-URI. */
  sharedProfile?: string;
  readOnly: boolean;
}

/** Headers that identify the connection of a request. */
export function connectionHeaders(conn: ConnectionContext): Record<string, string> {
  return {
    ...(conn.sharedProfile ? { 'X-Mongo-Profile': conn.sharedProfile } : { 'X-Mongo-URI': conn.uri }),
    'X-Read-Only': conn.readOnly ? 'true' : 'false',
  };
}

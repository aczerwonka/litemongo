import type { FastifyInstance } from 'fastify';
import type { Document } from 'mongodb';
import { EJSON } from '../lib/bson.js';
import { asRecord, badRequest, ejsonDocument, HttpError, optionalString, requireString, toEjson } from '../lib/http.js';
import { dbFor } from '../lib/mongoContext.js';
import { requireWritable } from '../middleware/readOnly.js';

/** Upper bound for one delete request (a result page is at most 1000 rows). */
export const MAX_DELETE_IDS = 1000;

/** Parse an EJSON value that is not itself a document (an _id or a list of them). */
function ejsonValue(raw: unknown, field: string): unknown {
  if (raw === undefined || raw === null) throw badRequest(`"${field}" is required`);
  try {
    return (EJSON.deserialize({ v: raw }, { relaxed: false }) as { v: unknown }).v;
  } catch (err) {
    throw badRequest(`"${field}" is not valid Extended JSON: ${(err as Error).message}`);
  }
}

/** Same _id? Compared through canonical EJSON, so the BSON type has to match too. */
function sameId(a: unknown, b: unknown): boolean {
  return JSON.stringify(toEjson(a)) === JSON.stringify(toEjson(b));
}

/**
 * Single-document edit and delete by _id. Every route here mutates and sits
 * behind the read-only guard (fail-closed: needs X-Read-Only: false).
 */
export async function documentRoutes(app: FastifyInstance): Promise<void> {
  /** Full document by _id, without projection: what the editor must start from. */
  app.post('/api/document/get', async (request) => {
    const body = asRecord(request.body, 'body');
    const collection = requireString(body, 'collection');
    const id = ejsonValue(body.id, 'id');
    const db = await dbFor(request, optionalString(body, 'db'));
    const doc = await db.collection(collection).findOne({ _id: id } as Document);
    if (!doc) throw new HttpError(404, 'Document not found (deleted or _id changed)');
    return { document: toEjson(doc) };
  });

  /**
   * Replace one document. The replacement keeps the _id it was loaded with;
   * changing _id means delete + insert, which is not what an edit should do silently.
   */
  app.post('/api/document/update', { preHandler: requireWritable }, async (request) => {
    const body = asRecord(request.body, 'body');
    const collection = requireString(body, 'collection');
    const id = ejsonValue(body.id, 'id');
    const replacement = ejsonDocument(body, 'document');
    if ('_id' in replacement && !sameId(replacement._id, id)) {
      throw badRequest('_id cannot be changed by an edit (it would be a different document)');
    }
    delete replacement._id;
    if (Object.keys(replacement).some((k) => k.startsWith('$'))) {
      throw badRequest('Top-level keys cannot start with "$" (send the whole document, not an update operator)');
    }
    const db = await dbFor(request, optionalString(body, 'db'));
    const res = await db.collection(collection).replaceOne({ _id: id } as Document, replacement);
    if (res.matchedCount === 0) throw new HttpError(404, 'Document not found (deleted or _id changed)');
    return { matched: res.matchedCount, modified: res.modifiedCount };
  });

  /** Delete documents by _id (never by an arbitrary filter: what you see is what goes). */
  app.post('/api/document/delete', { preHandler: requireWritable }, async (request) => {
    const body = asRecord(request.body, 'body');
    const collection = requireString(body, 'collection');
    const ids = ejsonValue(body.ids, 'ids');
    if (!Array.isArray(ids) || ids.length === 0) throw badRequest('"ids" must be a non-empty array of _id values');
    if (ids.length > MAX_DELETE_IDS) throw badRequest(`At most ${MAX_DELETE_IDS} documents per delete`);
    const db = await dbFor(request, optionalString(body, 'db'));
    const res = await db.collection(collection).deleteMany({ _id: { $in: ids } } as Document);
    return { deleted: res.deletedCount };
  });
}

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadSharedProfiles, parseSharedProfiles } from '../src/lib/sharedProfiles.js';

// Never reached: every request below is rejected before a connection is attempted.
const SECRET = 's3cret-pass';
const uri = (db: string) => `mongodb://app_test:${SECRET}@127.0.0.1:1/${db}?authSource=admin`;

describe('parseSharedProfiles', () => {
  it('accepts test and uat, read-only by default', () => {
    const [t, u] = parseSharedProfiles([
      { id: 'test-ro', env: 'test', uri: uri('ins_test') },
      { id: 'uat', name: 'UAT', env: 'UAT', uri: uri('ins_uat'), readOnly: false },
    ]);
    assert.deepEqual([t?.env, t?.readOnly, t?.name], ['test', true, 'test-ro']);
    assert.deepEqual([u?.env, u?.readOnly, u?.name], ['uat', false, 'UAT']);
  });

  for (const env of ['prod', 'client', 'dev', 'local', undefined]) {
    it(`rejects env ${env ?? '(missing)'}`, () => {
      assert.throws(() => parseSharedProfiles([{ id: 'x', env, uri: uri('db') }]), /only for test \/ uat/);
    });
  }

  it('rejects bad ids, duplicate ids and non-mongodb URIs without echoing the URI', () => {
    assert.throws(() => parseSharedProfiles([{ id: 'a b', env: 'test', uri: uri('db') }]), /"id"/);
    assert.throws(() => parseSharedProfiles([{ id: 'a', env: 'test', uri: uri('db') }, { id: 'a', env: 'uat', uri: uri('db') }]), /duplicate/);
    assert.throws(
      () => parseSharedProfiles([{ id: 'a', env: 'test', uri: `http://u:${SECRET}@h` }]),
      (err: Error) => /"uri"/.test(err.message) && !err.message.includes(SECRET),
    );
  });

  it('reads nothing when neither variable is set, refuses both at once', () => {
    assert.deepEqual(loadSharedProfiles({}), []);
    assert.throws(() => loadSharedProfiles({ SHARED_PROFILES: '[]', SHARED_PROFILES_FILE: '/x' }), /not both/);
    assert.throws(() => loadSharedProfiles({ SHARED_PROFILES: '{nope' }), /not valid JSON/);
  });
});

describe('shared profiles over HTTP', () => {
  let app: FastifyInstance;
  before(async () => {
    app = await buildApp({
      logger: false,
      clientDist: '/nonexistent',
      sharedProfiles: parseSharedProfiles([
        { id: 'test-ro', name: 'Test (shared)', env: 'test', uri: uri('ins_test') },
        { id: 'uat-rw', env: 'uat', uri: uri('ins_uat'), readOnly: false },
      ]),
    });
  });
  after(async () => {
    await app.close();
  });

  it('lists profiles without the password', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/shared-profiles' });
    assert.equal(res.statusCode, 200);
    assert.ok(!res.body.includes(SECRET));
    const { profiles } = res.json() as { profiles: { id: string; displayUri: string; readOnly: boolean }[] };
    assert.deepEqual(profiles.map((p) => [p.id, p.readOnly]), [['test-ro', true], ['uat-rw', false]]);
    assert.equal(profiles[0]?.displayUri, 'mongodb://app_test:***@127.0.0.1:1/ins_test?authSource=admin');
  });

  const del = (headers: Record<string, string>) =>
    app.inject({ method: 'POST', url: '/api/document/delete', headers, payload: { db: 'x', collection: 'y', ids: [] } });

  it('a read-only shared profile blocks writes even with X-Read-Only: false', async () => {
    const res = await del({ 'x-mongo-profile': 'test-ro', 'x-read-only': 'false' });
    assert.equal(res.statusCode, 403);
    assert.match(res.json().message, /shared connection "test-ro" is read-only/);
  });

  it('an unknown shared profile is read-only and never falls back to X-Mongo-URI', async () => {
    assert.equal((await del({ 'x-mongo-profile': 'prod', 'x-read-only': 'false' })).statusCode, 403);
    const res = await app.inject({
      method: 'GET',
      url: '/api/databases',
      headers: { 'x-mongo-profile': 'prod', 'x-mongo-uri': uri('other') },
    });
    assert.equal(res.statusCode, 400);
    assert.match(res.json().message, /Unknown shared profile "prod"/);
  });
});

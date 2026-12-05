import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { candidatesFromContainers, type ContainerInspect, isMongoContainer, urisInEnv } from '../src/lib/dockerScan.js';

const mongo: ContainerInspect = {
  Id: 'aaaaaaaaaaaa1111',
  Name: '/proj-mongodb-1',
  State: { Status: 'running' },
  Args: ['mongod', '--replSet', 'rs0', '--bind_ip_all'],
  Config: {
    Image: 'mongo:8.0',
    Env: ['MONGO_INITDB_ROOT_USERNAME=admin', 'MONGO_INITDB_ROOT_PASSWORD=p@ss', 'MONGO_INITDB_DATABASE=shop'],
    Labels: { 'com.docker.compose.project': 'proj', 'com.docker.compose.service': 'mongodb' },
    ExposedPorts: { '27017/tcp': {} },
  },
  NetworkSettings: { Ports: { '27017/tcp': [{ HostIp: '0.0.0.0', HostPort: '27018' }] } },
};

const app: ContainerInspect = {
  Id: 'bbbbbbbbbbbb2222',
  Name: '/proj-api-1',
  Config: { Image: 'node:22', Env: ['MONGO_URL=mongodb://appuser:s%40cret@mongodb:27017/shop?authSource=shop&replicaSet=rs0'] },
};

const express: ContainerInspect = {
  Id: 'cccccccccccc3333',
  Name: '/proj-mongo-express-1',
  Config: { Image: 'mongo-express:latest', Env: ['ME_CONFIG_MONGODB_ADMINUSERNAME=root', 'ME_CONFIG_MONGODB_ADMINPASSWORD=rootpw', 'ME_CONFIG_MONGODB_SERVER=mongodb'] },
};

const bitnami: ContainerInspect = {
  Id: 'dddddddddddd4444',
  Name: '/legacy',
  Config: { Image: 'bitnami/mongodb:7.0', Env: ['MONGODB_ROOT_PASSWORD=r00t', 'MONGODB_USERNAME=u', 'MONGODB_PASSWORD=pw', 'MONGODB_DATABASE=appdb'] },
  NetworkSettings: { Ports: { '27017/tcp': null } },
};

describe('docker scan parsing', () => {
  it('recognises mongo images but not GUIs', () => {
    assert.equal(isMongoContainer(mongo), true);
    assert.equal(isMongoContainer(bitnami), true);
    assert.equal(isMongoContainer(express), false);
    assert.equal(isMongoContainer(app), false);
  });

  it('reads image env, published port, replica set and compose labels', () => {
    const [c] = candidatesFromContainers([{ inspect: mongo, runtime: 'Docker' }]);
    assert.ok(c);
    assert.equal(c.host, 'localhost');
    assert.equal(c.port, 27018);
    assert.equal(c.replicaSet, 'rs0');
    assert.equal(c.database, 'shop');
    assert.equal(c.container?.composeService, 'mongodb');
    assert.deepEqual(c.credentials[0], { username: 'admin', password: 'p@ss', authSource: 'admin', source: 'MONGO_INITDB_ROOT_* (env)' });
  });

  it('borrows credentials from other containers that point at the mongo service', () => {
    const [c] = candidatesFromContainers([
      { inspect: mongo, runtime: 'Docker' },
      { inspect: app, runtime: 'Docker' },
      { inspect: express, runtime: 'Docker' },
    ]);
    const users = c?.credentials.map((x) => `${x.username}:${x.password}@${x.authSource}`);
    assert.deepEqual(users, ['admin:p@ss@admin', 'appuser:s@cret@shop', 'root:rootpw@admin']);
  });

  it('handles Bitnami env and unpublished ports', () => {
    const [c] = candidatesFromContainers([{ inspect: bitnami, runtime: 'Docker' }]);
    assert.equal(c?.port, null);
    assert.deepEqual(
      c?.credentials.map((x) => [x.username, x.authSource]),
      [
        ['root', 'admin'],
        ['u', 'appdb'],
      ],
    );
    assert.ok(c?.notes.some((n) => /not published/.test(n)));
  });

  it('parses multi-host URIs', () => {
    const [entry] = urisInEnv({ X: 'mongodb://a:b@m1:27017,m2:27018/db' });
    assert.deepEqual(entry?.refs.map((r) => `${r.host}:${r.port}/${r.authSource}`), ['m1:27017/db', 'm2:27018/db']);
  });
});

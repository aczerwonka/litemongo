import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { MongoClient } from 'mongodb';
import { redactUri } from '../db/connection.js';

/**
 * Local Docker discovery for the "New connection" dialog.
 *
 * Finds MongoDB containers on the developer's machine and the credentials they
 * were started with, several ways:
 *   1. Docker Engine API over every known socket (Docker Desktop, Colima,
 *      OrbStack, Rancher Desktop, Podman, DOCKER_HOST);
 *   2. the `docker` / `podman` CLI when no socket answers (custom contexts);
 *   3. credentials from the mongo image env (official, Bitnami, MongoDB
 *      community / Atlas local, Percona) and from mongodb:// URIs in the env of
 *      other containers (apps, mongo-express) that point at it;
 *   4. a TCP + `hello` probe of common MongoDB ports on localhost (catches
 *      mongod outside Docker, port-forwards, other runtimes).
 * Every candidate is probed (`hello`, then a ping with each credential set).
 * Nothing is stored; results go back to the requesting browser only.
 */

export interface DockerCredentials {
  username: string;
  password: string;
  authSource: string;
  database?: string;
  /** Where they came from, e.g. "MONGO_INITDB_ROOT_* (env)". */
  source: string;
  /** Result of a real login with these credentials. */
  ok?: boolean;
}

export interface ScanCandidate {
  key: string;
  source: 'docker' | 'port';
  container?: {
    id: string;
    name: string;
    image: string;
    state: string;
    runtime: string;
    composeProject?: string;
    composeService?: string;
  };
  host: string;
  /** Published port on the host; null when the container port is not published. */
  port: number | null;
  internalPort: number;
  database?: string;
  replicaSet?: string;
  credentials: DockerCredentials[];
  notes: string[];
  probe: {
    reachable: boolean;
    version?: string;
    setName?: string;
    /** Server accepts commands without login. */
    noAuth?: boolean;
    error?: string;
  };
}

export interface ScanMethod {
  name: string;
  ok: boolean;
  detail: string;
}

export interface ScanResult {
  methods: ScanMethod[];
  candidates: ScanCandidate[];
  ms: number;
}

/** Subset of `docker inspect` / GET /containers/{id}/json we use. */
export interface ContainerInspect {
  Id: string;
  Name?: string;
  Args?: string[];
  Path?: string;
  State?: { Status?: string; Running?: boolean };
  Config?: {
    Image?: string;
    Env?: string[] | null;
    Cmd?: string[] | null;
    Entrypoint?: string[] | null;
    Labels?: Record<string, string> | null;
    ExposedPorts?: Record<string, unknown> | null;
    Hostname?: string;
  };
  NetworkSettings?: {
    Ports?: Record<string, { HostIp?: string; HostPort?: string }[] | null> | null;
    Networks?: Record<string, { Aliases?: string[] | null; DNSNames?: string[] | null }> | null;
  };
}

/** Common MongoDB ports, probed on localhost besides the ones Docker publishes. */
export const COMMON_PORTS = [27017, 27018, 27019, 27020, 27021, 27022, 27117, 27217, 28017, 37017, 47017];

const NOT_MONGO_IMAGES = /mongo-express|mongoku|nosqlclient|mongoclient|mongo-gui|adminmongo|mongodb-exporter|mongo-seed|mongo-tools/i;

// ---------------------------------------------------------------------------
// Pure parsing (unit-tested)
// ---------------------------------------------------------------------------

export function envMap(env: string[] | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of env ?? []) {
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
  }
  return out;
}

function commandLine(c: ContainerInspect): string[] {
  return [...(c.Config?.Entrypoint ?? []), ...(c.Config?.Cmd ?? []), c.Path ?? '', ...(c.Args ?? [])].filter(Boolean);
}

function argValue(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === flag) return args[i + 1];
    if (a.startsWith(`${flag}=`)) return a.slice(flag.length + 1);
    // `sh -c "mongod --replSet rs0 …"`
    const m = new RegExp(`${flag.replace(/[-]/g, '\\-')}[ =]([^\\s"']+)`).exec(a);
    if (m && a.includes(' ')) return m[1];
  }
  return undefined;
}

export function isMongoContainer(c: ContainerInspect): boolean {
  const image = c.Config?.Image ?? '';
  if (NOT_MONGO_IMAGES.test(image)) return false;
  if (/mongo/i.test(image)) return true;
  if (c.Config?.ExposedPorts && '27017/tcp' in c.Config.ExposedPorts) return true;
  return commandLine(c).some((a) => /(^|\/|\s)mongod(\s|$)/.test(a));
}

/** Credentials the mongo image itself was initialised with. */
export function imageCredentials(env: Record<string, string>, notes: string[]): DockerCredentials[] {
  const out: DockerCredentials[] = [];
  const add = (username: string | undefined, password: string | undefined, authSource: string, source: string, database?: string) => {
    if (!username || !password) return;
    if (out.some((c) => c.username === username && c.password === password && c.authSource === authSource)) return;
    out.push({ username, password, authSource, source, ...(database ? { database } : {}) });
  };
  const fileVars = Object.keys(env).filter((k) => /PASSWORD_FILE$|USERNAME_FILE$/.test(k));
  if (fileVars.length > 0) notes.push(`Credentials come from secret files (${fileVars.join(', ')}); they are not readable from outside the container.`);

  // Official `mongo` image, Percona, MongoDB community server / Atlas local.
  add(env.MONGO_INITDB_ROOT_USERNAME, env.MONGO_INITDB_ROOT_PASSWORD, 'admin', 'MONGO_INITDB_ROOT_* (env)');
  add(env.MONGODB_INITDB_ROOT_USERNAME, env.MONGODB_INITDB_ROOT_PASSWORD, 'admin', 'MONGODB_INITDB_ROOT_* (env)');
  // Bitnami: root user + optional application user in its own database.
  add(env.MONGODB_ROOT_USER ?? (env.MONGODB_ROOT_PASSWORD ? 'root' : undefined), env.MONGODB_ROOT_PASSWORD, 'admin', 'MONGODB_ROOT_* (Bitnami env)');
  const bitnamiDb = env.MONGODB_DATABASE ?? env.MONGODB_DATABASES?.split(',')[0];
  add(env.MONGODB_USERNAME ?? env.MONGODB_USERNAMES?.split(',')[0], env.MONGODB_PASSWORD ?? env.MONGODB_PASSWORDS?.split(',')[0], bitnamiDb ?? 'admin', 'MONGODB_USERNAME (Bitnami env)', bitnamiDb);
  return out;
}

export function defaultDatabase(env: Record<string, string>): string | undefined {
  return env.MONGO_INITDB_DATABASE || env.MONGODB_INITDB_DATABASE || env.MONGODB_DATABASE || undefined;
}

export interface UriRef {
  host: string;
  port: number;
  username?: string;
  password?: string;
  authSource?: string;
  database?: string;
  replicaSet?: string;
}

/** mongodb:// URIs hidden in an env map (MONGO_URL=…, DATABASE_URL=…, ME_CONFIG_MONGODB_URL=…). */
export function urisInEnv(env: Record<string, string>): { variable: string; refs: UriRef[] }[] {
  const out: { variable: string; refs: UriRef[] }[] = [];
  for (const [variable, value] of Object.entries(env)) {
    const m = /mongodb:\/\/(?:([^:@/]*)(?::([^@/]*))?@)?([^/?#\s]+)(?:\/([^?#\s]*))?(?:\?([^#\s]*))?/i.exec(value);
    if (!m) continue;
    const [, user, pass, hosts = '', db, query] = m;
    const opts = new URLSearchParams(query ?? '');
    const dec = (s: string | undefined) => {
      if (s === undefined) return undefined;
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    };
    const database = dec(db) || undefined;
    const refs = hosts.split(',').map((h) => {
      const [host = '', port] = h.split(':');
      const ref: UriRef = { host, port: Number(port) || 27017 };
      const u = dec(user);
      const p = dec(pass);
      if (u) ref.username = u;
      if (p !== undefined) ref.password = p;
      const authSource = opts.get('authSource') ?? (u ? (database ?? 'admin') : undefined);
      if (authSource) ref.authSource = authSource;
      if (database) ref.database = database;
      const rs = opts.get('replicaSet');
      if (rs) ref.replicaSet = rs;
      return ref;
    });
    out.push({ variable, refs });
  }
  // mongo-express split variables.
  if (env.ME_CONFIG_MONGODB_ADMINUSERNAME && env.ME_CONFIG_MONGODB_ADMINPASSWORD) {
    out.push({
      variable: 'ME_CONFIG_MONGODB_ADMIN*',
      refs: [
        {
          host: env.ME_CONFIG_MONGODB_SERVER ?? 'mongo',
          port: Number(env.ME_CONFIG_MONGODB_PORT) || 27017,
          username: env.ME_CONFIG_MONGODB_ADMINUSERNAME,
          password: env.ME_CONFIG_MONGODB_ADMINPASSWORD,
          authSource: env.ME_CONFIG_MONGODB_AUTH_DATABASE ?? 'admin',
        },
      ],
    });
  }
  return out;
}

/** Names other containers can use to reach this one (container name, compose service, network aliases). */
export function containerNames(c: ContainerInspect): Set<string> {
  const names = new Set<string>();
  const name = (c.Name ?? '').replace(/^\//, '');
  if (name) names.add(name.toLowerCase());
  const labels = c.Config?.Labels ?? {};
  if (labels['com.docker.compose.service']) names.add(labels['com.docker.compose.service'].toLowerCase());
  if (c.Config?.Hostname) names.add(c.Config.Hostname.toLowerCase());
  names.add(c.Id.slice(0, 12).toLowerCase());
  for (const net of Object.values(c.NetworkSettings?.Networks ?? {})) {
    for (const a of [...(net.Aliases ?? []), ...(net.DNSNames ?? [])]) names.add(a.toLowerCase());
  }
  return names;
}

function publishedPort(c: ContainerInspect, internalPort: number): { host: string; port: number } | null {
  const bindings = c.NetworkSettings?.Ports?.[`${internalPort}/tcp`];
  if (!bindings || bindings.length === 0) return null;
  // Prefer an IPv4 binding; 0.0.0.0 / :: / 127.0.0.1 all mean "reachable on localhost".
  const b = bindings.find((x) => !x.HostIp?.includes(':')) ?? bindings[0];
  const port = Number(b?.HostPort);
  if (!port) return null;
  const ip = b?.HostIp ?? '';
  const host = ip === '' || ip === '0.0.0.0' || ip === '::' || ip === '127.0.0.1' || ip === '::1' ? 'localhost' : ip;
  return { host, port };
}

/** Turn inspected containers into MongoDB candidates (no network I/O). */
export function candidatesFromContainers(containers: { inspect: ContainerInspect; runtime: string }[]): ScanCandidate[] {
  const mongos = containers.filter((c) => isMongoContainer(c.inspect));
  const candidates: ScanCandidate[] = mongos.map(({ inspect: c, runtime }) => {
    const env = envMap(c.Config?.Env);
    const args = commandLine(c);
    const notes: string[] = [];
    const internalPort = Number(argValue(args, '--port')) || Number(env.MONGODB_PORT_NUMBER) || 27017;
    const published = publishedPort(c, internalPort);
    const labels = c.Config?.Labels ?? {};
    const replicaSet = argValue(args, '--replSet') ?? env.MONGODB_REPLICA_SET_NAME ?? undefined;
    const database = defaultDatabase(env);
    const state = c.State?.Status ?? (c.State?.Running ? 'running' : 'unknown');
    if (!published) notes.push(`Port ${internalPort} is not published to the host (add "ports: - ${internalPort}:${internalPort}").`);
    if (state !== 'running') notes.push(`Container is ${state}.`);
    if (/--auth\b/.test(args.join(' ')) === false && imageCredentials(env, []).length === 0) {
      notes.push('No credentials in the container env; the server may run without auth.');
    }
    return {
      key: `docker:${c.Id}`,
      source: 'docker',
      container: {
        id: c.Id.slice(0, 12),
        name: (c.Name ?? '').replace(/^\//, ''),
        image: c.Config?.Image ?? '',
        state,
        runtime,
        ...(labels['com.docker.compose.project'] ? { composeProject: labels['com.docker.compose.project'] } : {}),
        ...(labels['com.docker.compose.service'] ? { composeService: labels['com.docker.compose.service'] } : {}),
      },
      host: published?.host ?? 'localhost',
      port: published?.port ?? null,
      internalPort,
      ...(database ? { database } : {}),
      ...(replicaSet ? { replicaSet } : {}),
      credentials: imageCredentials(env, notes),
      notes,
      probe: { reachable: false },
    };
  });

  // Credentials other containers use to talk to a mongo container (apps, mongo-express).
  const byName = mongos.map(({ inspect }) => containerNames(inspect));
  for (const { inspect: other } of containers) {
    const otherName = (other.Name ?? '').replace(/^\//, '') || other.Id.slice(0, 12);
    for (const { variable, refs } of urisInEnv(envMap(other.Config?.Env))) {
      for (const ref of refs) {
        const idx = byName.findIndex((names) => names.has(ref.host.toLowerCase()));
        const target = idx >= 0 ? candidates[idx] : undefined;
        if (!target) continue;
        if (ref.replicaSet && !target.replicaSet) target.replicaSet = ref.replicaSet;
        if (ref.database && !target.database) target.database = ref.database;
        if (!ref.username || ref.password === undefined) continue;
        const authSource = ref.authSource ?? 'admin';
        if (target.credentials.some((c) => c.username === ref.username && c.password === ref.password && c.authSource === authSource)) continue;
        target.credentials.push({
          username: ref.username,
          password: ref.password,
          authSource,
          ...(ref.database ? { database: ref.database } : {}),
          source: `${variable} of container ${otherName}`,
        });
      }
    }
  }
  return candidates;
}

// ---------------------------------------------------------------------------
// Docker access
// ---------------------------------------------------------------------------

/** Unix sockets of the usual Docker-compatible runtimes on macOS / Linux. */
export function socketCandidates(): { path: string; runtime: string }[] {
  const home = os.homedir();
  const xdg = process.env.XDG_RUNTIME_DIR;
  const list: { path: string; runtime: string }[] = [];
  const dockerHost = process.env.DOCKER_HOST;
  if (dockerHost?.startsWith('unix://')) list.push({ path: dockerHost.slice('unix://'.length), runtime: 'DOCKER_HOST' });
  list.push(
    { path: '/var/run/docker.sock', runtime: 'Docker' },
    { path: path.join(home, '.docker/run/docker.sock'), runtime: 'Docker Desktop' },
    { path: path.join(home, '.docker/desktop/docker.sock'), runtime: 'Docker Desktop' },
    { path: path.join(home, '.colima/default/docker.sock'), runtime: 'Colima' },
    { path: path.join(home, '.colima/docker.sock'), runtime: 'Colima' },
    { path: path.join(home, '.orbstack/run/docker.sock'), runtime: 'OrbStack' },
    { path: path.join(home, '.rd/docker.sock'), runtime: 'Rancher Desktop' },
    { path: path.join(home, '.lima/default/sock/docker.sock'), runtime: 'Lima' },
    { path: '/run/podman/podman.sock', runtime: 'Podman' },
    { path: path.join(home, '.local/share/containers/podman/machine/podman.sock'), runtime: 'Podman' },
    { path: path.join(home, '.local/share/containers/podman/machine/podman-machine-default/podman.sock'), runtime: 'Podman' },
  );
  if (xdg) {
    list.push({ path: path.join(xdg, 'docker.sock'), runtime: 'Docker (rootless)' }, { path: path.join(xdg, 'podman/podman.sock'), runtime: 'Podman' });
  }
  // One entry per real socket (/var/run/docker.sock is often a symlink).
  const seen = new Set<string>();
  return list.filter((s) => {
    if (!existsSync(s.path)) return false;
    let real = s.path;
    try {
      real = realpathSync(s.path);
    } catch {
      // keep the path as is
    }
    if (seen.has(real)) return false;
    seen.add(real);
    return true;
  });
}

function socketGet(socketPath: string, urlPath: string, timeoutMs = 2500): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: urlPath, method: 'GET', timeout: timeoutMs, headers: { Host: 'docker' } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if ((res.statusCode ?? 500) >= 400) return reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 200)}`));
        try {
          resolve(JSON.parse(text));
        } catch (err) {
          reject(err as Error);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function viaSocket(socketPath: string): Promise<ContainerInspect[]> {
  const list = (await socketGet(socketPath, '/containers/json')) as { Id: string }[];
  return Promise.all(list.map((c) => socketGet(socketPath, `/containers/${c.Id}/json`) as Promise<ContainerInspect>));
}

function run(cmd: string, args: string[], timeoutMs = 4000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

async function viaCli(cli: string): Promise<ContainerInspect[]> {
  const ids = (await run(cli, ['ps', '-q', '--no-trunc'])).split(/\s+/).filter(Boolean);
  if (ids.length === 0) return [];
  return JSON.parse(await run(cli, ['inspect', ...ids])) as ContainerInspect[];
}

// ---------------------------------------------------------------------------
// Probing
// ---------------------------------------------------------------------------

function tcpOpen(host: string, port: number, timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

function probeUri(host: string, port: number, cred?: DockerCredentials): string {
  const auth = cred ? `${encodeURIComponent(cred.username)}:${encodeURIComponent(cred.password)}@` : '';
  const authSource = cred ? `&authSource=${encodeURIComponent(cred.authSource)}` : '';
  return `mongodb://${auth}${host}:${port}/?directConnection=true${authSource}`;
}

async function withClient<T>(uri: string, fn: (c: MongoClient) => Promise<T>): Promise<T> {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 1500, connectTimeoutMS: 1500, socketTimeoutMS: 3000, appName: 'litemongo-scan' });
  try {
    await client.connect();
    return await fn(client);
  } finally {
    await client.close().catch(() => undefined);
  }
}

/** hello (no login), then a login + ping with each credential set. */
async function probe(c: ScanCandidate): Promise<void> {
  if (c.port === null) return;
  try {
    const hello = await withClient(probeUri(c.host, c.port), async (client) => {
      const admin = client.db('admin');
      const h = (await admin.command({ hello: 1 })) as { setName?: string };
      let version: string | undefined;
      let noAuth = false;
      try {
        const b = (await admin.command({ buildInfo: 1 })) as { version?: string };
        version = b.version;
        await admin.admin().listDatabases({ nameOnly: true });
        noAuth = true;
      } catch {
        // requires login
      }
      return { setName: h.setName, version, noAuth };
    });
    c.probe = {
      reachable: true,
      ...(hello.version ? { version: hello.version } : {}),
      ...(hello.setName ? { setName: hello.setName } : {}),
      noAuth: hello.noAuth,
    };
    if (hello.setName && !c.replicaSet) c.replicaSet = hello.setName;
  } catch (err) {
    c.probe = { reachable: false, error: redactUri((err as Error).message) };
    return;
  }
  await Promise.all(
    c.credentials.map(async (cred) => {
      try {
        await withClient(probeUri(c.host, c.port as number, cred), (client) => client.db('admin').command({ ping: 1 }));
        cred.ok = true;
      } catch {
        cred.ok = false;
      }
    }),
  );
  // Working credentials first.
  c.credentials.sort((a, b) => Number(b.ok === true) - Number(a.ok === true));
}

// ---------------------------------------------------------------------------
// Scan
// ---------------------------------------------------------------------------

export async function scanLocal(): Promise<ScanResult> {
  const started = performance.now();
  const methods: ScanMethod[] = [];
  const containers = new Map<string, { inspect: ContainerInspect; runtime: string }>();

  const sockets = socketCandidates();
  if (sockets.length === 0) methods.push({ name: 'Docker socket', ok: false, detail: 'No Docker / Podman / Colima / OrbStack socket found' });
  await Promise.all(
    sockets.map(async (s) => {
      try {
        const found = await viaSocket(s.path);
        for (const inspect of found) if (!containers.has(inspect.Id)) containers.set(inspect.Id, { inspect, runtime: s.runtime });
        methods.push({ name: `${s.runtime} socket`, ok: true, detail: `${s.path}: ${found.length} running container(s)` });
      } catch (err) {
        methods.push({ name: `${s.runtime} socket`, ok: false, detail: `${s.path}: ${(err as Error).message}` });
      }
    }),
  );

  // CLI fallback: custom `docker context`, remote engines, sockets we do not know.
  if (containers.size === 0) {
    for (const cli of ['docker', 'podman']) {
      try {
        const found = await viaCli(cli);
        for (const inspect of found) if (!containers.has(inspect.Id)) containers.set(inspect.Id, { inspect, runtime: `${cli} CLI` });
        methods.push({ name: `${cli} CLI`, ok: true, detail: `${found.length} running container(s)` });
      } catch (err) {
        const e = err as NodeJS.ErrnoException;
        methods.push({ name: `${cli} CLI`, ok: false, detail: e.code === 'ENOENT' ? 'not installed' : (e.message.split('\n')[0] ?? 'failed') });
      }
    }
  }

  const candidates = candidatesFromContainers([...containers.values()]);

  // Port probe on localhost: mongod outside Docker, port-forwards, unknown runtimes.
  const claimed = new Set(candidates.filter((c) => c.port !== null).map((c) => c.port as number));
  const ports = [...new Set([...COMMON_PORTS, ...claimed])].sort((a, b) => a - b);
  const open = (await Promise.all(ports.map(async (p) => ((await tcpOpen('127.0.0.1', p)) ? p : null)))).filter((p): p is number => p !== null);
  const extra = open.filter((p) => !claimed.has(p));
  methods.push({
    name: 'Port scan (localhost)',
    ok: open.length > 0,
    detail: `${ports.length} ports checked, open: ${open.length > 0 ? open.join(', ') : 'none'}`,
  });
  for (const port of extra) {
    candidates.push({
      key: `port:${port}`,
      source: 'port',
      host: 'localhost',
      port,
      internalPort: port,
      credentials: [],
      notes: ['Found by port scan; not matched to a container, so no credentials were read.'],
      probe: { reachable: false },
    });
  }

  await Promise.all(candidates.map((c) => probe(c)));
  // Port-scan hits that turn out not to be MongoDB are dropped.
  const result = candidates.filter((c) => c.source === 'docker' || c.probe.reachable);
  result.sort((a, b) => Number(b.probe.reachable) - Number(a.probe.reachable) || (a.port ?? 1e9) - (b.port ?? 1e9));
  return { methods, candidates: result, ms: Math.round(performance.now() - started) };
}

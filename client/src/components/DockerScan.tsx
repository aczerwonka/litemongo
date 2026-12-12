import { useMutation, useQuery } from '@tanstack/react-query';
import { api, type ScanCandidate } from '../lib/api';
import { Button, ErrorBox } from './ui';
import { HelpTip } from './Help';

export interface ScanPick {
  name: string;
  host: string;
  port: string;
  username: string;
  password: string;
  authSource: string;
  database: string;
  /** Replica set seen in Docker: members advertise container hostnames, so talk to this one host only. */
  directConnection: boolean;
}

function pickFrom(c: ScanCandidate, cred: ScanCandidate['credentials'][number] | null): ScanPick {
  const label = c.container ? (c.container.composeService && c.container.composeProject ? `${c.container.composeProject}/${c.container.composeService}` : c.container.name) : `localhost:${c.port}`;
  return {
    name: `Docker ${label}`,
    host: c.host,
    port: String(c.port ?? c.internalPort),
    username: cred?.username ?? '',
    password: cred?.password ?? '',
    authSource: cred ? cred.authSource : '',
    database: cred?.database ?? c.database ?? '',
    directConnection: true,
  };
}

/** "Scan local Docker" button + results; only shown where the server can scan (localhost). */
export function DockerScan({ onPick }: { onPick: (pick: ScanPick) => void }) {
  const available = useQuery({ queryKey: ['docker-available'], queryFn: api.dockerAvailable, staleTime: Infinity, retry: 1 });
  const scan = useMutation({ mutationFn: api.dockerScan });
  if (!available.data?.available) return null;

  return (
    <div className="flex flex-col gap-2 rounded border border-sky-900/70 bg-sky-950/20 p-2">
      <div className="flex items-center gap-2 text-sm">
        <Button className="shrink-0 whitespace-nowrap" onClick={() => scan.mutate()} disabled={scan.isPending} title="Find MongoDB containers and ports on this machine and read their credentials">
          {scan.isPending ? 'Scanning…' : scan.data ? '↻ Scan again' : '🐳 Scan local Docker'}
        </Button>
        <HelpTip id="docker-scan" />
        <span className="text-xs text-zinc-500">
          {scan.data
            ? `${scan.data.candidates.length} MongoDB found in ${scan.data.ms} ms`
            : 'Docker / Podman / Colima / OrbStack sockets, docker CLI, env credentials, common ports'}
        </span>
      </div>
      <ErrorBox error={scan.error} />
      {scan.data && (
        <>
          {scan.data.candidates.length === 0 && <div className="text-xs text-zinc-500">No MongoDB found.</div>}
          <ul className="flex max-h-72 flex-col gap-1.5 overflow-auto">
            {scan.data.candidates.map((c) => (
              <Candidate key={c.key} c={c} onPick={onPick} />
            ))}
          </ul>
          <details className="text-xs text-zinc-500">
            <summary className="cursor-pointer">How it searched</summary>
            <ul className="mt-1 flex flex-col gap-0.5 font-mono">
              {scan.data.methods.map((m, i) => (
                <li key={i}>
                  {m.ok ? '✓' : '✗'} {m.name}: {m.detail}
                </li>
              ))}
            </ul>
          </details>
        </>
      )}
    </div>
  );
}

function Candidate({ c, onPick }: { c: ScanCandidate; onPick: (pick: ScanPick) => void }) {
  const usable = c.port !== null && c.probe.reachable;
  const working = c.credentials.filter((x) => x.ok);
  return (
    <li className="rounded border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className={`h-2 w-2 rounded-full ${usable ? 'bg-emerald-500' : 'bg-zinc-600'}`} />
        <span className="font-semibold text-zinc-100">{c.container?.name ?? 'MongoDB (port scan)'}</span>
        {c.container && <span className="font-mono text-zinc-500">{c.container.image}</span>}
        <span className="font-mono text-zinc-300">{c.port !== null ? `${c.host}:${c.port}` : `:${c.internalPort} (not published)`}</span>
        {c.probe.version && <span className="text-zinc-400">v{c.probe.version}</span>}
        {(c.replicaSet ?? c.probe.setName) && <span className="text-zinc-400">rs {c.replicaSet ?? c.probe.setName}</span>}
        {c.container?.composeProject && <span className="text-zinc-500">compose {c.container.composeProject}</span>}
        {c.container && c.container.runtime && <span className="text-zinc-600">{c.container.runtime}</span>}
      </div>
      <div className="mt-1 flex flex-col gap-1">
        {c.credentials.map((cred, i) => (
          <div key={i} className="flex items-center gap-2">
            <span className={cred.ok ? 'text-emerald-400' : cred.ok === false ? 'text-red-400' : 'text-zinc-500'}>
              {cred.ok ? '✓ login ok' : cred.ok === false ? '✗ login failed' : '· not tested'}
            </span>
            <span className="font-mono text-zinc-300">
              {cred.username}@{cred.authSource}
            </span>
            <span className="truncate text-zinc-500" title={cred.source}>
              {cred.source}
            </span>
            <Button className="ml-auto !py-0 text-xs" variant={cred.ok ? 'primary' : 'default'} disabled={c.port === null} onClick={() => onPick(pickFrom(c, cred))}>
              Use
            </Button>
          </div>
        ))}
        {(c.credentials.length === 0 || (working.length === 0 && c.probe.noAuth)) && (
          <div className="flex items-center gap-2">
            <span className={c.probe.noAuth ? 'text-emerald-400' : 'text-zinc-500'}>
              {c.probe.noAuth ? '✓ no auth required' : c.probe.reachable ? 'login required, no credentials found' : ''}
            </span>
            <Button className="ml-auto !py-0 text-xs" variant={c.probe.noAuth ? 'primary' : 'default'} disabled={c.port === null} onClick={() => onPick(pickFrom(c, null))}>
              Use{c.probe.noAuth ? '' : ' (fill rest manually)'}
            </Button>
          </div>
        )}
        {c.probe.error && <div className="text-red-400">{c.probe.error}</div>}
        {c.notes.map((n, i) => (
          <div key={i} className="text-amber-400/80">
            {n}
          </div>
        ))}
      </div>
    </li>
  );
}

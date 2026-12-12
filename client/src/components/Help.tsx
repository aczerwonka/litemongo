import { Fragment, useMemo, useState, type ReactNode } from 'react';
import { HELP, HELP_ENTRIES, HELP_GROUPS, hasVideo, helpImage, helpText, helpVideo, type HelpId, type HelpSection } from '../lib/help';
import { useUiStore } from '../store/useUiStore';
import { Dropdown, inputClass } from './ui';

/** Text with `backticks` rendered as inline code. */
function Rich({ text }: { text: string }) {
  const parts = text.split('`');
  return (
    <>
      {parts.map((p, i) =>
        i % 2 ? (
          <code key={i} className="rounded bg-zinc-800 px-1 py-px font-mono text-[0.92em] text-emerald-200">
            {p}
          </code>
        ) : (
          <Fragment key={i}>{p}</Fragment>
        ),
      )}
    </>
  );
}

/**
 * Screen recording of a feature (looping, muted, like a GIF) when it has one,
 * else its screenshot; hidden when neither has been generated yet.
 */
function HelpShot({ id, className = '' }: { id: HelpId; className?: string }) {
  const [missing, setMissing] = useState(false);
  const [noVideo, setNoVideo] = useState(!hasVideo(id));
  if (!noVideo) {
    return (
      <video
        src={helpVideo(id)}
        poster={helpImage(id)}
        aria-label={`Screen recording: ${HELP[id].title}`}
        autoPlay
        loop
        muted
        playsInline
        title="Click to pause / play"
        onClick={(e) => (e.currentTarget.paused ? void e.currentTarget.play() : e.currentTarget.pause())}
        preload="auto"
        onError={() => setNoVideo(true)}
        className={`cursor-pointer rounded border border-zinc-700 bg-zinc-950 ${className}`}
      />
    );
  }
  if (missing) return null;
  return (
    <img
      src={helpImage(id)}
      alt={`Screenshot: ${HELP[id].title}`}
      loading="lazy"
      onError={() => setMissing(true)}
      className={`rounded border border-zinc-700 ${className}`}
    />
  );
}

/** Title, summary, screenshot and quick how-to of one feature (the `?` popup). */
export function HelpCard({ id }: { id: HelpId }) {
  const e = HELP[id];
  return (
    <div className="flex flex-col gap-3 p-1 text-left">
      <div>
        <div className="text-base font-semibold text-zinc-50">{e.title}</div>
        <p className="mt-0.5 text-sm text-zinc-300">{e.summary}</p>
      </div>
      <HelpShot key={id} id={id} className="w-full" />
      <ul className="flex list-disc flex-col gap-1.5 pl-5 text-sm leading-relaxed text-zinc-200">
        {e.points.map((p) => (
          <li key={p}>
            <Rich text={p} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function Section({ s }: { s: HelpSection }) {
  return (
    <section className="flex flex-col gap-2">
      <h4 className="text-sm font-semibold text-zinc-100">{s.title}</h4>
      {s.text && (
        <p className="text-sm leading-relaxed text-zinc-300">
          <Rich text={s.text} />
        </p>
      )}
      {s.points && (
        <ul className="flex list-disc flex-col gap-1 pl-5 text-sm leading-relaxed text-zinc-300">
          {s.points.map((p) => (
            <li key={p}>
              <Rich text={p} />
            </li>
          ))}
        </ul>
      )}
      {s.examples && (
        <table className="w-full border-collapse text-sm">
          <tbody>
            {s.examples.map((x) => (
              <tr key={x.code} className="border-t border-zinc-800 align-top first:border-t-0">
                <td className="w-[45%] py-1.5 pr-3">
                  <code className="block font-mono text-[12.5px] whitespace-pre-wrap text-emerald-200">{x.code}</code>
                </td>
                <td className="py-1.5 text-zinc-300">
                  <Rich text={x.result} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

/** Full page of one topic in the Help dialog: text with examples on the left, the recording / screenshot on the right. */
export function HelpPage({ id, onTopic }: { id: HelpId; onTopic: (topic: string) => void }) {
  const e = HELP[id];
  return (
    <article className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
      <div className="flex min-w-0 flex-col gap-5">
        <header>
          <div className="text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">{e.group}</div>
          <h3 className="text-xl font-semibold text-zinc-50">{e.title}</h3>
          <p className="mt-1 text-[15px] text-zinc-300">{e.summary}</p>
        </header>
        <section className="flex flex-col gap-2 rounded-md border border-zinc-800 bg-zinc-950/50 p-3">
          <h4 className="text-xs font-semibold tracking-wide text-zinc-500 uppercase">In short</h4>
          <ul className="flex list-disc flex-col gap-1 pl-5 text-sm leading-relaxed text-zinc-200">
            {e.points.map((p) => (
              <li key={p}>
                <Rich text={p} />
              </li>
            ))}
          </ul>
        </section>
        {/* On narrow windows the media sits between the summary and the details. */}
        <div className="xl:hidden">
          <HelpShot key={id} id={id} className="w-full" />
        </div>
        {e.sections?.map((s) => <Section key={s.title} s={s} />)}
        {e.related && e.related.length > 0 && (
          <footer className="flex flex-wrap items-center gap-1.5 border-t border-zinc-800 pt-3 text-sm">
            <span className="text-zinc-500">See also</span>
            {e.related.map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => onTopic(r)}
                className="rounded border border-zinc-700 px-2 py-0.5 text-zinc-300 hover:border-emerald-600 hover:text-emerald-200"
              >
                {HELP[r].title}
              </button>
            ))}
          </footer>
        )}
      </div>
      <div className="hidden xl:block">
        <div className="sticky top-0">
          <HelpShot key={id} id={id} className="w-full" />
          {hasVideo(id) && <p className="mt-1 text-xs text-zinc-500">The recording plays in a loop — click it to pause.</p>}
        </div>
      </div>
    </article>
  );
}

/** `?` next to a feature: its help card in a popup, with a way into the full Help dialog. */
export function HelpTip({ id, className = '' }: { id: HelpId; className?: string }) {
  const setHelpOpen = useUiStore((s) => s.setHelpOpen);
  return (
    <span className={`inline-flex font-sans font-normal ${className}`} onClick={(e) => e.stopPropagation()}>
      <Dropdown
        heading="Help"
        label={<span aria-label={`Help: ${HELP[id].title}`}>?</span>}
        title={`Help: ${HELP[id].title}`}
        caret={false}
        className="h-5 w-5 justify-center rounded-full border-zinc-500 p-0 text-xs leading-none font-semibold text-zinc-300 hover:border-emerald-500 hover:text-emerald-200"
        width={820}
        panelClassName="text-sm"
      >
        {(close) => (
          <div className="flex flex-col gap-2">
            <HelpCard id={id} />
            <button
              type="button"
              className="self-end rounded border border-zinc-700 px-2.5 py-1 text-sm text-zinc-200 hover:border-emerald-600 hover:text-emerald-200"
              onClick={() => {
                close();
                setHelpOpen(true, id);
              }}
            >
              {HELP[id].sections ? 'Details and examples →' : 'All help →'}
            </button>
          </div>
        )}
      </Dropdown>
    </span>
  );
}

/** Help dialog navigation: a search box, every feature by group, then the keyboard shortcuts. */
export function HelpNav({ topic, onTopic }: { topic: string; onTopic: (topic: string) => void }) {
  const [query, setQuery] = useState('');
  const matches = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return new Set(HELP_ENTRIES.filter((e) => words.every((w) => helpText(e.id).includes(w))).map((e) => e.id));
  }, [query]);
  const item = (id: string, label: ReactNode) => (
    <button
      key={id}
      type="button"
      aria-current={topic === id}
      onClick={() => onTopic(id)}
      className={`rounded px-2 py-1 text-left text-sm ${topic === id ? 'bg-zinc-800 text-zinc-50' : 'text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-100'}`}
    >
      {label}
    </button>
  );
  return (
    <nav className="flex w-64 shrink-0 flex-col gap-2 overflow-hidden" aria-label="Help topics">
      <input
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            const q = query.trim().toLowerCase();
            const hits = HELP_ENTRIES.filter((x) => matches.has(x.id));
            // A title match wins over a match somewhere in the text.
            const first = hits.find((x) => x.title.toLowerCase().includes(q)) ?? hits[0];
            if (first) onTopic(first.id);
          }
        }}
        placeholder="Search help… (e.g. unfold, codes)"
        aria-label="Search help"
        className={`${inputClass} w-full`}
      />
      <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-auto pr-2">
        {HELP_GROUPS.map((g) => {
          const list = HELP_ENTRIES.filter((e) => e.group === g && matches.has(e.id));
          if (!list.length) return null;
          return (
            <div key={g} className="mb-2 flex flex-col gap-0.5">
              <div className="px-2 pb-0.5 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">{g}</div>
              {list.map((e) => item(e.id, e.title))}
            </div>
          );
        })}
        {matches.size === 0 && <p className="px-2 text-sm text-zinc-500">Nothing found.</p>}
        <div className="flex flex-col gap-0.5 border-t border-zinc-800 pt-2">{item('shortcuts', 'Keyboard shortcuts')}</div>
      </div>
    </nav>
  );
}

export const isHelpId = (topic: string): topic is HelpId => topic in HELP;

import React, { useEffect, useRef, useState } from 'react';
import { MEMORY_STANDINGS, RECALL_LIMIT, type MemoryCard, type MemoryStanding, type ProjectBrief, type RecallRow } from '../../memory-standing';
import { interpolate, useI18n } from '../../i18n';
import { useLoaded } from '../hooks/useLoaded';
import { formatCount, formatDayLabel } from '../utils/formatters';
import { recallHash, sessionHash, type RecallRoute } from '../utils/memory-route';
import { curate, errorText, fetchBrief, fetchRecall, kindOf, memoriesAsMarkdown, STANDING_WORDS } from '../utils/recall';
import { copyText } from '../utils/clipboard';
import { KNOWN_OBSERVATION_TYPES } from '../utils/category';
import { CaretMark, ChevronRightIcon, PinIcon, SearchIcon } from './icons';
import { MemoryDossier, MemoryTitle, ReplacementQuestion, type MemoryLinks } from './MemoryDossier';
import { ProjectPicker } from './ProjectPicker';
import { KIND_LOOK, KindMark } from './RecordKind';

/** A pause this long after the last key is a finished word: one search for it, not one for each letter. */
const TYPING_PAUSE_MS = 250;
const FIRST_DECISIONS = 8;
/** The most the brief route answers. */
const ALL_DECISIONS = 200;
/** Projects offered while none is chosen; the picker has the rest. */
const OFFERED_PROJECTS = 8;

/** Arrow keys (and j and k) move between the memories of a list while one of them has the focus. */
function moveInList(event: React.KeyboardEvent<HTMLElement>): void {
  const step = event.key === 'ArrowDown' || event.key === 'j' ? 1 : event.key === 'ArrowUp' || event.key === 'k' ? -1 : 0;
  if (step === 0 || event.metaKey || event.ctrlKey || event.altKey) return;
  const links = [...event.currentTarget.querySelectorAll<HTMLElement>('a.recall-link')];
  const at = links.indexOf(document.activeElement as HTMLElement);
  if (at < 0) return;
  event.preventDefault();
  links[Math.min(links.length - 1, Math.max(0, at + step))].focus();
}

/** One memory in a list. A replaced one shows the correction under it, as a proofreader writes it. */
function CardLine({ memory, hrefOf, current, replacement, children }: { memory: MemoryCard; current: boolean; replacement?: MemoryCard | null; children?: React.ReactNode } & MemoryLinks) {
  const { t } = useI18n();
  const kind = kindOf(memory.type);
  return (
    <div className="recall-line" aria-current={current ? 'true' : undefined}>
      <KindMark kind={kind} />
      <div className="recall-line-body">
        <MemoryTitle memory={memory} hrefOf={hrefOf} className="recall-line-title" />
        {replacement && <p className="recall-now"><CaretMark /><span className="visually-hidden">{t('Replaced by')} </span><MemoryTitle memory={replacement} hrefOf={hrefOf} /></p>}
        {children}
        <p className="mem-row-meta">
          {memory.pinned && <span className="recall-pinned"><PinIcon size={14} />{t('Pinned')}</span>}
          <span>{kind === 'other' ? memory.type : KIND_LOOK[kind].words(t)}</span>
          <span className="mem-sep" aria-hidden="true">·</span><span>{formatDayLabel(memory.created_at_epoch)}</span>
        </p>
      </div>
    </div>
  );
}

function Loading({ label }: { label: string }) {
  return (
    <div aria-busy="true"><span className="visually-hidden" role="status">{label}</span>
      {[0, 1, 2, 3].map(row => (
        <div key={row} className="mem-skeleton-row" aria-hidden="true"><span className="mem-skeleton-mark" /><span className="mem-skeleton-body"><span className="mem-skeleton-line" /><span className="mem-skeleton-line mem-skeleton-line--short" /></span></div>
      ))}
    </div>
  );
}

function Failed({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const { t } = useI18n();
  return <div className="recall-failure" role="alert"><p>{errorText(error, t)}</p><button type="button" className="mem-btn" onClick={onRetry}>{t('Try again')}</button></div>;
}

/** What someone who has been away needs: where work stopped, what still holds, and what changed. */
function Brief({ brief, openId, hrefOf, onChanged, showAll, onShowAll }: { brief: ProjectBrief; openId: number | null; onChanged: () => void; showAll: boolean; onShowAll: () => void } & MemoryLinks) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  /** The pair answered last. Its question leaves the page, so the focus moves to this line, which can take it back. */
  const [answered, setAnswered] = useState<{ old: number; replaced: boolean } | null>(null);
  const said = useRef<HTMLDivElement>(null);
  useEffect(() => { if (answered) said.current?.focus(); }, [answered]);
  const undo = async (old: number) => {
    try { await curate([old], 'restore'); setAnswered(null); onChanged(); }
    catch (error) { setFailure(errorText(error, t)); }
  };
  const answer = async (old: number, by: number, action: 'replace' | 'not_replaced') => {
    setBusy(true);
    setFailure(null);
    try { await curate([old], action, by); setAnswered({ old, replaced: action === 'replace' }); onChanged(); }
    catch (error) { setFailure(errorText(error, t)); }
    finally { setBusy(false); }
  };
  if (brief.memories === 0) {
    return <div className="mem-panel mem-empty"><p className="mem-empty-title">{t('Nothing remembered here yet')}</p>
      <p className="mem-meta">{t('Memories appear after an agent session works in this project.')}</p></div>;
  }
  const session = brief.lastSession;
  const pinned = new Set(brief.pinned.map(memory => memory.id));
  const decisions = [...brief.pinned.filter(memory => memory.standing === 'holds'), ...brief.decisions.filter(memory => !pinned.has(memory.id))];
  return (
    <div className="recall-brief" onKeyDown={moveInList}>
      {session && (
        <section className="recall-block recall-block--left">
          <h2 className="mem-section-title">{t('Where you left off')}</h2>
          <p className="recall-left-title">
            <a className="recall-link" href={sessionHash({ platformSource: session.platform, contentSessionId: session.content_session_id })}>{session.title}<ChevronRightIcon size={18} /></a>
          </p>
          {session.completed && <p className="mem-record-text">{session.completed}</p>}
          {session.next_steps && <p className="mem-record-text"><strong>{t('Next:')}</strong> {session.next_steps}</p>}
          <p className="mem-meta">{formatDayLabel(session.created_at_epoch)}</p>
        </section>
      )}
      {(brief.toReview.length > 0 || answered) && (
        <section className="recall-block recall-block--review">
          <h2 className="mem-section-title">{t('Did these change?')}</h2>
          {answered && (
            <div className="recall-said" ref={said} tabIndex={-1} role="status">
              {answered.replaced ? t('Marked as replaced.') : t('Both still hold.')}
              {answered.replaced && <button type="button" className="mem-textbtn" onClick={() => { void undo(answered.old); }}>{t('Undo')}</button>}
            </div>
          )}
          {brief.toReview.length > 0 && <p className="mem-meta">{t('Later work says it replaced them. Until you answer, both count as true.')}</p>}
          {failure && <p className="recall-failure" role="alert">{failure}</p>}
          <ul className="recall-list">
            {brief.toReview.map(({ old, evidence }) => (
              <li key={old.id} className="recall-pair">
                <MemoryTitle memory={old} hrefOf={hrefOf} className="recall-line-title" />
                <ReplacementQuestion old={old} evidence={evidence} hrefOf={hrefOf} busy={busy} onAnswer={action => { void answer(old.id, evidence.memory.id, action); }} />
              </li>
            ))}
          </ul>
        </section>
      )}
      {decisions.length > 0 && (
        <section className="recall-block">
          <div className="mem-sectionline"><h2 className="mem-section-title">{t('What holds')}</h2><span className="mem-legend">{interpolate(brief.decisionCount === 1 ? t('{count} decision') : t('{count} decisions'), { count: formatCount(brief.decisionCount) })}</span></div>
          <ul className="recall-list">{decisions.map(memory => <li key={memory.id}><CardLine memory={memory} hrefOf={hrefOf} current={memory.id === openId} /></li>)}</ul>
          {!showAll && brief.decisionCount > brief.decisions.length && <button type="button" className="mem-textbtn" onClick={onShowAll}>{t('Show more decisions')}</button>}
        </section>
      )}
      {brief.gotchas.length > 0 && (
        <section className="recall-block">
          <h2 className="mem-section-title">{t('Watch out for')}</h2>
          <ul className="recall-list">{brief.gotchas.map(memory => <li key={memory.id}><CardLine memory={memory} hrefOf={hrefOf} current={memory.id === openId} /></li>)}</ul>
        </section>
      )}
      {brief.replaced.length > 0 && (
        <section className="recall-block">
          <h2 className="mem-section-title">{t('What changed')}</h2>
          <ul className="recall-list">{brief.replaced.map(({ old, by }) => <li key={old.id}><CardLine memory={old} replacement={by} hrefOf={hrefOf} current={old.id === openId} /></li>)}</ul>
        </section>
      )}
    </div>
  );
}

/** The marks that make sense for a whole selection. */
const BULK_ACTIONS = ['pin', 'retire', 'restore'] as const;
const BULK_WORDS: Record<(typeof BULK_ACTIONS)[number], (t: (english: string) => string) => string> = {
  pin: t => t('Pin'), retire: t => t('No longer true'), restore: t => t('Still holds'),
};

function Results({ rows, openId, hrefOf, onChanged }: { rows: RecallRow[]; openId: number | null; onChanged: () => void } & MemoryLinks) {
  const { t } = useI18n();
  const [chosen, setChosen] = useState<ReadonlySet<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ text: string; failed: boolean } | null>(null);
  // Only rows still listed count: a refresh can take a chosen one away.
  const ids = rows.filter(row => chosen.has(row.id)).map(row => row.id);
  const byId = new Map(rows.map(row => [row.id, row]));
  const run = async (work: () => Promise<string>) => {
    setBusy(true);
    setSaid(null);
    try { setSaid({ text: await work(), failed: false }); }
    catch (error) { setSaid({ text: errorText(error, t), failed: true }); }
    finally { setBusy(false); }
  };
  const mark = (action: (typeof BULK_ACTIONS)[number]) => run(async () => {
    await curate(ids, action);
    const text = interpolate(ids.length === 1 ? t('{count} memory marked') : t('{count} memories marked'), { count: formatCount(ids.length) });
    setChosen(new Set());
    onChanged();
    return text;
  });
  const copy = () => run(async () => {
    const failure = await copyText(await memoriesAsMarkdown(ids));
    if (failure) throw failure;
    return t('Copied');
  });
  return (
    <>
      <div className="recall-tally">
        <p className="mem-meta" role="status">{interpolate(rows.length === 1 ? t('{count} memory') : rows.length === RECALL_LIMIT ? t('The {count} best matches') : t('{count} memories, best match first'), { count: formatCount(rows.length) })}</p>
      </div>
      <ul className="recall-list" onKeyDown={moveInList}>
        {rows.map(row => (
          <li key={row.id} className="recall-result">
            <label className="recall-choose">
              <input type="checkbox" checked={chosen.has(row.id)} onChange={() => setChosen(previous => {
                const next = new Set(previous);
                if (!next.delete(row.id)) next.add(row.id);
                return next;
              })} />
              <span className="visually-hidden">{interpolate(t('Choose “{title}”'), { title: row.title })}</span>
            </label>
            <CardLine memory={row} hrefOf={hrefOf} current={row.id === openId}>
              {row.answersFor !== null && byId.get(row.answersFor) && <p className="recall-answers-for">{interpolate(t('Holds now, in place of #{id}'), { id: row.answersFor })}</p>}
              {row.excerpt && <p className="recall-excerpt">{row.excerpt}</p>}
            </CardLine>
          </li>
        ))}
      </ul>
      {(ids.length > 0 || said) && (
        <div className="recall-bulk" role="group" aria-label={t('Chosen memories')}>
          <p role="status" className={said?.failed ? 'recall-failure' : undefined}>{said?.text ?? interpolate(t('{count} chosen'), { count: formatCount(ids.length) })}</p>
          {ids.length > 0 && <>
            {BULK_ACTIONS.map(action => <button key={action} type="button" className="mem-textbtn" disabled={busy} onClick={() => { void mark(action); }}>{BULK_WORDS[action](t)}</button>)}
            <button type="button" className="mem-textbtn" disabled={busy} onClick={() => { void copy(); }}>{t('Copy as Markdown')}</button>
            <button type="button" className="mem-textbtn" onClick={() => { setChosen(new Set()); setSaid(null); }}>{t('Clear')}</button>
          </>}
        </div>
      )}
    </>
  );
}

/**
 * Recall: ask the whole memory a question, or open a project after time away. The answer stays in the list while one
 * memory is open beside it (over it on a small screen), so following a thread never loses the way back.
 */
export function RecallPage({ header, route, projects, version, onRoute, onDeleted }: {
  header: React.ReactNode;
  route: RecallRoute;
  projects: string[];
  /** Counts changes to saved memory; a new number reads the page again in place. */
  version: number;
  onRoute: (next: RecallRoute, how: 'open' | 'replace') => void;
  onDeleted: (id: number) => void;
}) {
  const { t } = useI18n();
  const [words, setWords] = useState(route.q);
  const [localVersion, setLocalVersion] = useState(0);
  const [allDecisionsOf, setAllDecisionsOf] = useState<string | null>(null);
  const showAll = allDecisionsOf === route.project;
  const listScroll = useRef<HTMLElement>(null);
  const current = version + localVersion;
  const changed = () => setLocalVersion(previous => previous + 1);
  const latest = useRef({ route, onRoute });
  latest.current = { route, onRoute };

  // An address opened from outside (a link, Back) sets the words; typing sets the address after a pause.
  useEffect(() => { setWords(route.q); }, [route.q]);
  useEffect(() => {
    if (words.trim() === latest.current.route.q) return;
    const timer = setTimeout(() => latest.current.onRoute({ ...latest.current.route, q: words.trim(), id: null }, 'replace'), TYPING_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [words]);

  const asked = route.q !== '';
  const results = useLoaded(asked ? JSON.stringify([route.q, route.project, route.type, route.standing]) : null, current,
    signal => fetchRecall({ q: route.q, project: route.project, type: route.type, standing: route.standing }, signal));
  const brief = useLoaded(!asked && route.project ? `brief-${route.project}-${showAll}` : null, current,
    signal => fetchBrief(route.project, showAll ? ALL_DECISIONS : FIRST_DECISIONS, signal));

  const hrefOf = (id: number) => recallHash({ ...route, id });
  const closeDossier = () => onRoute({ ...route, id: null }, 'open');
  // Closing gives the focus back to the memory's own link.
  const openedRef = useRef(route.id);
  useEffect(() => {
    const closed = openedRef.current;
    openedRef.current = route.id;
    if (closed !== null && route.id === null) listScroll.current?.querySelector<HTMLElement>(`a[href="${CSS.escape(recallHash({ ...route, id: closed }))}"]`)?.focus();
  }, [route]);

  const filtered = route.type !== '' || route.standing !== '';
  let list: React.ReactNode;
  if (asked) {
    if (results.error) list = <Failed error={results.error} onRetry={results.reload} />;
    else if (!results.data) list = <Loading label={t('Searching memory…')} />;
    else if (results.data.length === 0) {
      list = (
        <div className="mem-panel mem-empty">
          <p className="mem-empty-title">{t('No memory answers that')}</p>
          <p className="mem-meta">{t('Try the name of a file, a function or a tool, or fewer words.')}</p>
          <div className="mem-footeracts">
            {filtered && <button type="button" className="mem-btn" onClick={() => onRoute({ ...route, type: '', standing: '' }, 'replace')}>{t('Clear filters')}</button>}
            {route.project && <button type="button" className="mem-btn" onClick={() => onRoute({ ...route, project: '' }, 'replace')}>{t('Search all projects')}</button>}
          </div>
        </div>
      );
    } else list = <Results key={`${route.q}|${route.project}`} rows={results.data} openId={route.id} hrefOf={hrefOf} onChanged={changed} />;
  } else if (!route.project) {
    list = (
      <section className="recall-block">
        <h2 className="mem-section-title">{t('Pick up a project')}</h2>
        <p className="mem-meta">{t('See where work stopped, what still holds and what changed. Or ask a question across all projects.')}</p>
        <ul className="recall-list">
          {projects.slice(0, OFFERED_PROJECTS).map(project => (
            <li key={project} className="recall-project"><a className="recall-link recall-line-title" href={recallHash({ ...route, project })}>{project}<ChevronRightIcon size={18} /></a></li>
          ))}
        </ul>
      </section>
    );
  } else if (brief.error && !brief.data) list = <Failed error={brief.error} onRetry={brief.reload} />;
  else if (!brief.data) list = <Loading label={t('Reading the project…')} />;
  else list = <Brief brief={brief.data} openId={route.id} hrefOf={hrefOf} onChanged={changed} showAll={showAll} onShowAll={() => setAllDecisionsOf(route.project)} />;

  return (
    <main className={`mem-scroll recall${route.id === null ? '' : ' recall--open'}`} ref={listScroll}>
      <div className="mem-page recall-page">
        <div className="recall-top">
          {header}
          <form className="mem-toolbar" role="search" onSubmit={event => { event.preventDefault(); onRoute({ ...route, q: words.trim(), id: null }, 'replace'); }}>
            <label className="mem-search">
              <SearchIcon size={18} />
              <span className="visually-hidden">{t('Ask your memory')}</span>
              <input type="search" value={words} onChange={event => setWords(event.target.value)} maxLength={500}
                placeholder={t('Why did we…, a file, an error, a name')} />
            </label>
            <ProjectPicker projects={projects} value={route.project} onChange={project => onRoute({ ...route, project, id: null }, 'open')} />
            {asked && <>
              <select className="mem-select" aria-label={t('Kind')} value={route.type} onChange={event => onRoute({ ...route, type: event.target.value }, 'replace')}>
                <option value="">{t('Any kind')}</option>
                {[...KNOWN_OBSERVATION_TYPES].map(type => <option key={type} value={type}>{KIND_LOOK[kindOf(type)].words(t)}</option>)}
              </select>
              <select className="mem-select" aria-label={t('Whether it holds')} value={route.standing} onChange={event => onRoute({ ...route, standing: event.target.value as MemoryStanding | '' }, 'replace')}>
                <option value="">{t('True or not')}</option>
                {MEMORY_STANDINGS.map(standing => <option key={standing} value={standing}>{STANDING_WORDS[standing](t)}</option>)}
              </select>
            </>}
          </form>
        </div>
        <div className="recall-columns">
          <div className="recall-column">{list}</div>
          {route.id !== null && (
            <div key={route.id} className="recall-beside" onKeyDown={event => { if (event.key === 'Escape' && !event.defaultPrevented) closeDossier(); }}>
              <MemoryDossier id={route.id} version={current} hrefOf={hrefOf} onClose={closeDossier} onChanged={changed}
                onOpen={id => onRoute({ ...route, id }, 'open')} onDeleted={id => { closeDossier(); onDeleted(id); changed(); }} />
            </div>
          )}
        </div>
      </div>
    </main>
  );
}

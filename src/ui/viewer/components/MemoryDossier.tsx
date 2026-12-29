import React, { useEffect, useId, useRef, useState } from 'react';
import type { FileNeighbour, MemoryCard, MemoryDossier as Dossier, SuccessorEvidence } from '../../memory-standing';
import { interpolate, useI18n } from '../../i18n';
import { useFeedItemDelete } from '../hooks/useFeedItemDelete';
import { useLoaded } from '../hooks/useLoaded';
import { formatCount, formatDate, formatDayLabel } from '../utils/formatters';
import { sessionHash } from '../utils/memory-route';
import { CURATION_WORDS, correctMemory, curate, errorText, fetchDossier, kindOf, memoriesAsMarkdown } from '../utils/recall';
import { CopyButton } from './CopyButton';
import { DeleteConfirmation } from './DeleteButton';
import { CaretMark, ChevronLeftIcon, ChevronRightIcon, PinIcon, XIcon } from './icons';
import { MenuButton, MenuItem, MenuSeparator } from './MenuButton';
import { KIND_LOOK } from './RecordKind';

export interface MemoryLinks { hrefOf: (id: number) => string }

/** A memory's title as a link; struck through when it no longer holds, which its words say to a screen reader. */
export function MemoryTitle({ memory, hrefOf, className }: { memory: MemoryCard; className?: string } & MemoryLinks) {
  const { t } = useI18n();
  return (
    <a className={`recall-link ${className ?? ''}`} href={hrefOf(memory.id)}>
      {memory.standing === 'holds' ? memory.title : <><span className="visually-hidden">{t('No longer holds:')} </span><s className="recall-struck">{memory.title}</s></>}
    </a>
  );
}

/** One proposed replacement with the words that led to it, and the two answers a person can give. */
export function ReplacementQuestion({ old, evidence, hrefOf, onAnswer, busy }: {
  old: MemoryCard; evidence: SuccessorEvidence; busy: boolean; onAnswer: (action: 'replace' | 'not_replaced') => void;
} & MemoryLinks) {
  const { t } = useI18n();
  return (
    <div className="recall-question">
      <p className="recall-question-pair">
        <CaretMark />
        <MemoryTitle memory={evidence.memory} hrefOf={hrefOf} />
        <span className="mem-meta">{formatDayLabel(evidence.memory.created_at_epoch)}</span>
      </p>
      {/* The title is usually the sentence; it is not said twice. */}
      {evidence.sentence !== evidence.memory.title && <blockquote className="recall-quote">{evidence.sentence}</blockquote>}
      <p className="mem-meta">{interpolate(t('It names {terms} and works on {files}.'), { terms: evidence.terms.join(', '), files: evidence.sharedFiles.join(', ') })}</p>
      <div className="recall-answers">
        <button type="button" className="mem-btn" disabled={busy} onClick={() => onAnswer('replace')}
          aria-label={interpolate(t('Yes, it replaced “{title}”'), { title: old.title })}>{t('Yes, it replaced this')}</button>
        <button type="button" className="mem-textbtn" disabled={busy} onClick={() => onAnswer('not_replaced')}
          aria-label={interpolate(t('No, “{title}” still holds'), { title: old.title })}>{t('No, both hold')}</button>
      </div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return <section className="recall-section"><h3 className="mem-record-heading">{title}</h3>{children}</section>;
}

/** What came before on the same files, this memory, and what came after: the order a reader asks about a decision. */
function Thread({ dossier, hrefOf }: { dossier: Dossier } & MemoryLinks) {
  const { t } = useI18n();
  const near = new Map<number, FileNeighbour>();
  for (const item of [...dossier.earlier, ...dossier.later]) near.set(item.memory.id, item);
  for (const memory of [...dossier.replaces, ...(dossier.replacedBy ? [dossier.replacedBy] : [])]) {
    if (!near.has(memory.id)) near.set(memory.id, { memory, sharedFiles: [] });
  }
  const rows = [...near.values(), { memory: dossier.memory, sharedFiles: [] }]
    .sort((a, b) => a.memory.created_at_epoch - b.memory.created_at_epoch || a.memory.id - b.memory.id);
  if (rows.length === 1) return null;
  return (
    <Section title={t('Around it, on the same files')}>
      <ol className="recall-thread">
        {rows.map(({ memory, sharedFiles }) => (
          <li key={memory.id} className="recall-thread-row" aria-current={memory.id === dossier.memory.id ? 'true' : undefined}>
            <time className="recall-thread-when" dateTime={new Date(memory.created_at_epoch).toISOString()}>{formatDayLabel(memory.created_at_epoch)}</time>
            <span className="recall-thread-what">
              {memory.id === dossier.memory.id ? <strong>{t('This memory')}</strong> : <MemoryTitle memory={memory} hrefOf={hrefOf} />}
              {sharedFiles.length > 0 && <span className="recall-thread-files">{sharedFiles.join(', ')}</span>}
            </span>
          </li>
        ))}
      </ol>
    </Section>
  );
}

/** A correction is saved as a new version; the form says so, because the old text stays. */
function CorrectionForm({ dossier, onSaved, onCancel }: { dossier: Dossier; onSaved: (id: number) => void; onCancel: () => void }) {
  const { t } = useI18n();
  const { memory } = dossier;
  const [title, setTitle] = useState(memory.title);
  const [text, setText] = useState(memory.narrative ?? memory.subtitle ?? '');
  const [facts, setFacts] = useState(memory.facts.join('\n'));
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const first = useRef<HTMLInputElement>(null);
  const ids = { title: useId(), text: useId(), facts: useId() };
  useEffect(() => { first.current?.focus(); }, []);
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setFailure(null);
    try { onSaved((await correctMemory(memory.id, { title, text, facts: facts.split('\n').map(line => line.trim()).filter(Boolean) })).id); }
    catch (error) { setFailure(errorText(error, t)); setSaving(false); }
  };
  return (
    <form className="recall-form" onSubmit={save} onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); onCancel(); } }}>
      <p className="mem-meta">{t('Saves a new version that replaces this one. The old text stays, struck through, with its session.')}</p>
      <label htmlFor={ids.title}>{t('What is true')}</label>
      <input id={ids.title} ref={first} value={title} onChange={event => setTitle(event.target.value)} required maxLength={300} />
      <label htmlFor={ids.text}>{t('Why')}</label>
      <textarea id={ids.text} value={text} onChange={event => setText(event.target.value)} required rows={6} />
      <label htmlFor={ids.facts}>{t('Facts, one on each line')}</label>
      <textarea id={ids.facts} value={facts} onChange={event => setFacts(event.target.value)} rows={4} />
      {failure && <p className="recall-failure" role="alert">{failure}</p>}
      <div className="recall-answers">
        <button type="submit" className="mem-btn mem-btn--primary" aria-disabled={saving || undefined}>{saving ? t('Saving…') : t('Save the correction')}</button>
        <button type="button" className="mem-btn" onClick={onCancel}>{t('Cancel')}</button>
      </div>
    </form>
  );
}

/** Names the memory that took this one's place, by its number: for a replacement no text rule could find. */
function ReplacedByForm({ onSubmit, onCancel, busy }: { onSubmit: (id: number) => void; onCancel: () => void; busy: boolean }) {
  const { t } = useI18n();
  const [value, setValue] = useState('');
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  return (
    <form className="recall-form recall-form--line" onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); onCancel(); } }}
      onSubmit={event => { event.preventDefault(); const other = Number(value.replace('#', '')); if (Number.isInteger(other) && other > 0) onSubmit(other); }}>
      <label htmlFor={id}>{t('Number of the memory that replaced it')}</label>
      <input id={id} ref={input} value={value} onChange={event => setValue(event.target.value)} inputMode="numeric" pattern="#?[0-9]+" placeholder="#1234" required />
      <button type="submit" className="mem-btn" disabled={busy}>{t('Mark as replaced')}</button>
      <button type="button" className="mem-textbtn" onClick={onCancel}>{t('Cancel')}</button>
    </form>
  );
}

type DossierPanel = 'correct' | 'replaced-by' | null;

/** One memory in full: whether it holds, why it was made, what came before and after, and where it came from. */
export function MemoryDossier({ id, version, hrefOf, onClose, onOpen, onChanged, onDeleted }: {
  id: number;
  version: number;
  onClose: () => void;
  onOpen: (id: number) => void;
  /** Saved memory changed here, so the list beside this has to read again. */
  onChanged: () => void;
  onDeleted: (id: number) => void;
} & MemoryLinks) {
  const { t } = useI18n();
  const loaded = useLoaded(`dossier-${id}`, version, signal => fetchDossier(id, signal));
  const [panel, setPanel] = useState<DossierPanel>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const deletion = useFeedItemDelete('observation', id, () => onDeleted(id));
  const dossier = loaded.data;
  // Opening a memory moves the reader to it; a refresh of the same one leaves the focus where it is.
  const shown = dossier?.memory.id;
  useEffect(() => { setPanel(null); setFailure(null); if (shown) heading.current?.focus({ preventScroll: true }); }, [shown]);

  const act = async (action: Parameters<typeof curate>[1], otherId?: number) => {
    setBusy(true);
    setFailure(null);
    try { await curate([id], action, otherId); setPanel(null); onChanged(); }
    catch (error) { setFailure(errorText(error, t)); }
    finally { setBusy(false); }
  };

  const close = (
    <button type="button" className="mem-textbtn recall-close" onClick={onClose}>
      <span className="recall-close-back"><ChevronLeftIcon size={18} />{t('Back to the list')}</span>
      <span className="recall-close-x"><XIcon size={20} /><span className="visually-hidden">{t('Close this memory')}</span></span>
    </button>
  );
  if (!dossier) {
    return (
      <article className="recall-dossier" aria-busy={loaded.isLoading}>
        {close}
        {loaded.error
          ? <div role="alert" className="recall-failure"><p>{errorText(loaded.error, t)}</p><button type="button" className="mem-btn" onClick={loaded.reload}>{t('Try again')}</button></div>
          : <div className="recall-dossier-skeleton"><span className="visually-hidden" role="status">{t('Loading the memory…')}</span>
              {[1, 2, 3, 4].map(line => <span key={line} className={`mem-skeleton-line${line === 1 ? ' mem-skeleton-line--short' : ''}`} />)}</div>}
      </article>
    );
  }
  const { memory, origin } = dossier;
  const kind = kindOf(memory.type);
  const files = [...new Set([...memory.files_modified, ...memory.files_read])];
  return (
    <article className="recall-dossier" aria-labelledby="recall-dossier-title">
      {close}
      <p className="recall-dossier-line mem-meta">
        <span className="recall-kind" data-tone={KIND_LOOK[kind].tone}>{kind === 'other' ? memory.type : KIND_LOOK[kind].words(t)}</span>
        <span>{memory.project}</span>
        <time dateTime={new Date(memory.created_at_epoch).toISOString()} title={formatDate(memory.created_at_epoch)}>{formatDayLabel(memory.created_at_epoch)}</time>
        <span className="mem-code">#{memory.id}</span>
        {memory.pinned && <span className="recall-pinned"><PinIcon size={14} />{t('Pinned')}</span>}
      </p>
      <h2 className="recall-dossier-title" id="recall-dossier-title" ref={heading} tabIndex={-1}>
        {memory.standing === 'holds' ? memory.title : <s className="recall-struck">{memory.title}</s>}
      </h2>

      {memory.standing === 'replaced' && (
        <div className="recall-standing recall-standing--replaced">
          <p>{dossier.replacedBy ? t('Replaced. What holds now:') : t('Replaced by a memory that was deleted since.')}</p>
          {dossier.replacedBy && <p className="recall-now"><CaretMark /><MemoryTitle memory={dossier.replacedBy} hrefOf={hrefOf} /></p>}
        </div>
      )}
      {memory.standing === 'retired' && <div className="recall-standing"><p>{t('Marked as no longer true. New sessions do not start with it.')}</p></div>}
      {dossier.possibleSuccessors.map(evidence => (
        <div key={evidence.memory.id} className="recall-standing recall-standing--doubt">
          <p>{t('Later work may have replaced this:')}</p>
          <ReplacementQuestion old={memory} evidence={evidence} hrefOf={hrefOf} busy={busy} onAnswer={action => { void act(action, evidence.memory.id); }} />
        </div>
      ))}

      <div className="mem-record-actions recall-acts">
        <button type="button" className="mem-textbtn" disabled={busy} aria-pressed={memory.pinned} onClick={() => { void act(memory.pinned ? 'unpin' : 'pin'); }}>
          <PinIcon size={18} />{memory.pinned ? t('Unpin') : t('Pin')}
        </button>
        <button type="button" className="mem-textbtn" disabled={busy} aria-expanded={panel === 'correct'} onClick={() => setPanel(panel === 'correct' ? null : 'correct')}>{t('Correct…')}</button>
        {memory.standing === 'holds'
          ? <button type="button" className="mem-textbtn" disabled={busy} onClick={() => { void act('retire'); }}>{t('No longer true')}</button>
          : <button type="button" className="mem-textbtn" disabled={busy} onClick={() => { void act('restore'); }}>{t('It still holds')}</button>}
        <MenuButton label={t('More actions')} align="start" triggerClassName="mem-textbtn mem-record-menu" icon={<span>{t('More')}</span>}>
          {closeMenu => (
            <>
              <MenuItem onSelect={() => { closeMenu(false); setPanel('replaced-by'); }}>{t('Replaced by another memory…')}</MenuItem>
              <MenuSeparator />
              <MenuItem danger onSelect={() => { closeMenu(false); deletion.ask(); }}>{t('Delete for good…')}</MenuItem>
            </>
          )}
        </MenuButton>
      </div>
      <DeleteConfirmation itemType="observation" deletion={deletion} returnFocus={() => heading.current?.focus()} />
      {failure && <p className="recall-failure" role="alert">{failure}</p>}
      {panel === 'correct' && <CorrectionForm key={memory.id} dossier={dossier} onCancel={() => setPanel(null)} onSaved={next => { onChanged(); onOpen(next); }} />}
      {panel === 'replaced-by' && <ReplacedByForm busy={busy} onCancel={() => setPanel(null)} onSubmit={other => { void act('replace', other); }} />}

      {memory.subtitle && <p className="recall-lead">{memory.subtitle}</p>}
      {memory.narrative && <Section title={t('Why')}><p className="mem-record-text">{memory.narrative}</p></Section>}
      {memory.facts.length > 0 && <Section title={t('Facts')}><ul className="mem-record-facts">{memory.facts.map((fact, index) => <li key={index}>{fact}</li>)}</ul></Section>}
      {files.length > 0 && (
        <Section title={t('Files')}>
          <ul className="recall-files">
            {files.map(file => <li key={file}>{file}{memory.files_modified.includes(file) ? null : <span className="mem-meta"> {t('(read only)')}</span>}</li>)}
          </ul>
        </Section>
      )}
      <Thread dossier={dossier} hrefOf={hrefOf} />

      <Section title={t('Where it came from')}>
        <p className="mem-record-text">
          {origin.content_session_id
            ? <a className="recall-link" href={sessionHash({ platformSource: origin.platform, contentSessionId: origin.content_session_id })}>{origin.session_title ?? t('Open the session')}<ChevronRightIcon size={16} /></a>
            : t('Its session is not recorded.')}
        </p>
        {origin.prompt && <blockquote className="recall-quote recall-prompt"><span className="mem-meta">{t('The prompt it answered')}</span>{origin.prompt}</blockquote>}
        <p className="mem-meta">
          {[origin.platform, origin.model && interpolate(t('written by {model}'), { model: origin.model }), origin.folder,
            origin.tool_calls > 0 && interpolate(origin.tool_calls === 1 ? t('from {count} tool call') : t('from {count} tool calls'), { count: formatCount(origin.tool_calls) }),
            memory.occurrences > 1 && interpolate(t('observed {count} times'), { count: formatCount(memory.occurrences) })].filter(Boolean).join(' · ')}
        </p>
      </Section>
      {dossier.history.length > 0 && (
        <Section title={t('What you changed')}>
          <ul className="recall-history">
            {dossier.history.map((entry, index) => (
              <li key={index}>
                <time className="mem-meta" dateTime={new Date(entry.at_epoch).toISOString()} title={formatDate(entry.at_epoch)}>{formatDayLabel(entry.at_epoch)}</time>
                <span>{CURATION_WORDS[entry.action](t)}{entry.other && <> <MemoryTitle memory={entry.other} hrefOf={hrefOf} /></>}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}
      <CopyMemory id={id} />
    </article>
  );
}

/** Copy as Markdown: the text is read when the memory opens, because the clipboard only takes it inside the press. */
export function CopyMemory({ id }: { id: number }) {
  const { t } = useI18n();
  const text = useLoaded(`markdown-${id}`, 0, () => memoriesAsMarkdown([id]));
  return text.data ? <CopyButton className="mem-textbtn" label={t('Copy as Markdown')} text={() => text.data ?? ''} /> : null;
}

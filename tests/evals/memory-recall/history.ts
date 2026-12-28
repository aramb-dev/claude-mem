// SPDX-License-Identifier: Apache-2.0

/**
 * A six-month development history of two similar repositories, written the way the observer writes one: decisions,
 * their reasons, the bugs they caused and the later work that replaced some of them, inside a large amount of ordinary
 * work. The recall evaluation asks questions of it, the recall tests build small databases from it, and
 * scripts/seed-demo-memory.ts loads it into a throwaway data directory to look at the viewer.
 *
 * Every row is invented. Days count back from `now`, so the history never ages.
 */
import type { SessionStore } from '../../../src/services/sqlite/SessionStore.js';

const DAY_MS = 86_400_000;

export interface HistoryMemory {
  /** Stable name the questions use for the expected answer. */
  key: string;
  project: string;
  daysAgo: number;
  type: string;
  title: string;
  subtitle: string;
  narrative: string;
  facts: string[];
  concepts: string[];
  filesRead?: string[];
  filesModified?: string[];
  /** The key of the memory this one replaced, in truth. The database is not told; detection is measured against it. */
  replaces?: string;
}

const API = 'ledger-api';
const WEB = 'ledger-web';

export const STORY: HistoryMemory[] = [
  {
    key: 'sessions-redis', project: API, daysAgo: 172, type: 'decision',
    title: 'Session storage uses Redis with a 24 hour TTL',
    subtitle: 'Chosen over Postgres rows because session reads dominated the primary',
    narrative: 'Session lookups were 61% of queries on the primary database. Redis was chosen for session storage because a lost session only costs a login, while the read load was slowing ledger writes. JWTs were rejected because support needs to revoke a session at once.',
    facts: ['SessionStore reads and writes Redis keys named sess:<id>', 'SESSION_TTL_SECONDS defaults to 86400', 'JWT sessions were rejected: revocation must be immediate'],
    concepts: ['why-it-exists', 'trade-off'], filesModified: ['src/auth/session-store.ts', 'src/config/redis.ts'], filesRead: ['src/auth/login.ts'],
  },
  {
    key: 'sessions-evicted', project: API, daysAgo: 96, type: 'discovery',
    title: 'Redis evicts live sessions when the cache fills during month-end exports',
    subtitle: 'allkeys-lru drops sess keys together with export fragments',
    narrative: 'Customers were signed out in the last two days of each month. The shared Redis instance runs allkeys-lru, and export fragments push it past maxmemory, so live session keys are evicted.',
    facts: ['maxmemory-policy is allkeys-lru on the shared instance', 'Export fragments reach 3.1 GB at month end'],
    concepts: ['problem-solution', 'gotcha'], filesRead: ['src/auth/session-store.ts', 'src/config/redis.ts', 'src/exports/fragment-cache.ts'],
  },
  {
    key: 'sessions-postgres', project: API, daysAgo: 41, type: 'decision',
    title: 'Session storage moved from Redis to a Postgres sessions table',
    subtitle: 'Replaces the Redis session store after evictions signed customers out',
    narrative: 'Sessions now live in the auth.sessions table with a covering index, read through a 30 second in-process cache. This replaces Redis for sessions. Redis keeps the export fragments only. Read load is no longer a concern since the replica took reporting.',
    facts: ['SessionStore reads auth.sessions through SessionCache', 'SESSION_TTL_SECONDS still defaults to 86400', 'Redis no longer holds any sess: key'],
    concepts: ['why-it-exists', 'what-changed', 'trade-off'], filesModified: ['src/auth/session-store.ts', 'src/auth/session-cache.ts', 'migrations/0048_sessions.sql'], filesRead: ['src/config/redis.ts'],
    replaces: 'sessions-redis',
  },
  {
    key: 'money-integers', project: API, daysAgo: 168, type: 'decision',
    title: 'Money is stored as integer minor units, never as floats or NUMERIC',
    subtitle: 'amount_minor BIGINT plus an ISO currency code on every row',
    narrative: 'Rounding differences between JavaScript and Postgres broke two reconciliations. Every amount is a BIGINT of minor units with a currency column. Conversion to a decimal string happens at the API edge only.',
    facts: ['Money columns end in _minor and are BIGINT', 'formatMoney in src/money/format.ts is the only decimal conversion', 'JPY and KRW have zero minor digits'],
    concepts: ['why-it-exists', 'pattern'], filesModified: ['src/money/amount.ts', 'src/money/format.ts', 'migrations/0009_amount_minor.sql'],
  },
  {
    key: 'idempotency', project: API, daysAgo: 150, type: 'decision',
    title: 'POST /transfers requires an Idempotency-Key header',
    subtitle: 'Keys are kept 7 days and compared with a hash of the request body',
    narrative: 'A retry by a mobile client booked the same transfer twice. The endpoint now refuses a request without an Idempotency-Key. A repeated key with the same body returns the first response; with another body it returns 409.',
    facts: ['idempotency_keys rows expire after 7 days', 'The same key with a different body returns 409 idempotency_mismatch'],
    concepts: ['why-it-exists', 'problem-solution'], filesModified: ['src/transfers/create.ts', 'src/http/idempotency.ts', 'migrations/0014_idempotency_keys.sql'],
  },
  {
    key: 'queue-bull', project: API, daysAgo: 140, type: 'decision',
    title: 'Background jobs run on BullMQ',
    subtitle: 'Picked over a Postgres queue for delayed jobs and rate limits',
    narrative: 'Statement emails need delays and a per-tenant rate limit. BullMQ has both. The cost is a second system to keep running.',
    facts: ['Workers start from src/jobs/worker.ts', 'Queue names are prefixed with the deployment name'],
    concepts: ['trade-off', 'why-it-exists'], filesModified: ['src/jobs/worker.ts', 'src/jobs/queue.ts'],
  },
  {
    key: 'queue-lost', project: API, daysAgo: 74, type: 'bugfix',
    title: 'Statement jobs were lost when a transfer transaction rolled back',
    subtitle: 'The job was enqueued before the transaction committed',
    narrative: 'enqueueStatement ran inside the transaction callback, so a rollback left a job for a transfer that never existed, and a crash between commit and enqueue lost one. Moved the enqueue behind an outbox table read after commit.',
    facts: ['job_outbox rows are written in the same transaction as the transfer', 'drainOutbox runs every 2 seconds'],
    concepts: ['problem-solution', 'gotcha'], filesModified: ['src/jobs/queue.ts', 'src/jobs/outbox.ts', 'src/transfers/create.ts'],
  },
  {
    key: 'queue-pg', project: API, daysAgo: 33, type: 'refactor',
    title: 'BullMQ removed; background jobs run from the Postgres outbox with SKIP LOCKED',
    subtitle: 'The outbox already held every job, so Redis was a second copy',
    narrative: 'Once job_outbox existed, BullMQ only repeated what the table held. Workers now claim rows with SELECT ... FOR UPDATE SKIP LOCKED. Delays use run_after and the per-tenant limit is a window query. BullMQ and ioredis are no longer dependencies.',
    facts: ['claimJobs in src/jobs/worker.ts selects FOR UPDATE SKIP LOCKED', 'bullmq and ioredis were removed from package.json'],
    concepts: ['what-changed', 'trade-off'], filesModified: ['src/jobs/worker.ts', 'src/jobs/queue.ts', 'src/jobs/outbox.ts', 'package.json'],
    replaces: 'queue-bull',
  },
  {
    key: 'errors-problem-json', project: API, daysAgo: 131, type: 'decision',
    title: 'API errors follow RFC 9457 problem+json with a stable code field',
    subtitle: 'Clients match on code, never on the message',
    narrative: 'The web client matched on English error text and broke on every wording change. Errors now carry type, title, status, detail and a stable snake_case code. New codes are added to docs/errors.md in the same change.',
    facts: ['ProblemError in src/http/problem.ts builds every error response', 'docs/errors.md lists every code'],
    concepts: ['pattern', 'why-it-exists'], filesModified: ['src/http/problem.ts', 'docs/errors.md'],
  },
  {
    key: 'timezone-gotcha', project: API, daysAgo: 118, type: 'bugfix',
    title: 'Daily statements skipped transfers between 22:00 and midnight',
    subtitle: 'The day boundary used the server zone instead of the tenant zone',
    narrative: 'statementWindow truncated created_at with date_trunc in UTC, so tenants west of Greenwich lost their last hours. The window is now computed in tenants.time_zone. Any new report must take the tenant zone.',
    facts: ['statementWindow takes an IANA time zone', 'tenants.time_zone is NOT NULL'],
    concepts: ['gotcha', 'problem-solution'], filesModified: ['src/statements/window.ts'], filesRead: ['src/statements/render.ts'],
  },
  {
    key: 'orm-rejected', project: API, daysAgo: 160, type: 'decision',
    title: 'No ORM: queries are SQL files typed by pgtyped',
    subtitle: 'Prisma was tried for a week and dropped',
    narrative: 'Prisma could not express the balance window query and its generated client added 11 MB to the cold start. Queries stay in .sql files next to the module that uses them, and pgtyped generates the types.',
    facts: ['npm run types regenerates *.queries.ts', 'Prisma was removed after a one week trial'],
    concepts: ['trade-off', 'why-it-exists'], filesModified: ['src/db/client.ts', 'pgtyped.config.json'],
  },
  {
    key: 'webhook-retry', project: API, daysAgo: 88, type: 'feature',
    title: 'Webhook deliveries retry eight times with exponential backoff and jitter',
    subtitle: 'After the last attempt the endpoint is disabled and its owner is emailed',
    narrative: 'Deliveries used to retry three times in one minute, which failed for any real outage. The schedule now spans 21 hours. Signatures cover the timestamp to stop replays.',
    facts: ['WEBHOOK_MAX_ATTEMPTS is 8', 'Signature header is Ledger-Signature: t=,v1='],
    concepts: ['what-changed', 'how-it-works'], filesModified: ['src/webhooks/deliver.ts', 'src/webhooks/sign.ts'],
  },
  {
    key: 'balance-lock', project: API, daysAgo: 109, type: 'discovery',
    title: 'Two concurrent transfers can overdraw an account under READ COMMITTED',
    subtitle: 'The balance check and the insert are separate statements',
    narrative: 'A load test with 50 parallel transfers overdrew an account by 14%. Both transactions read the same balance. Raising the isolation level alone made 9% of transfers fail with serialization errors.',
    facts: ['Reproduced with scripts/overdraw.ts', 'SERIALIZABLE failed 9% of transfers with 40001'],
    concepts: ['gotcha', 'how-it-works'], filesRead: ['src/transfers/create.ts', 'src/accounts/balance.ts'],
  },
  {
    key: 'balance-fix', project: API, daysAgo: 107, type: 'bugfix',
    title: 'Transfers lock the source account row before checking its balance',
    subtitle: 'SELECT ... FOR UPDATE in account id order prevents deadlocks',
    narrative: 'lockAccounts takes both rows with FOR UPDATE ordered by id, then checks the balance. The parallel test no longer overdraws and p99 rose from 18 ms to 23 ms.',
    facts: ['lockAccounts sorts ids before locking', 'p99 transfer latency is 23 ms'],
    concepts: ['problem-solution', 'pattern'], filesModified: ['src/transfers/create.ts', 'src/accounts/lock.ts'],
  },
  {
    key: 'rate-limit', project: API, daysAgo: 58, type: 'feature',
    title: 'Rate limiting is per API key with a sliding window',
    subtitle: '600 requests a minute, burst 50, counted in process',
    narrative: 'The gateway limit was per IP and punished customers behind one NAT. Counts are kept per instance and shared by gossip every second, which allows a small overshoot.',
    facts: ['RATE_LIMIT_PER_MINUTE defaults to 600', 'Responses carry RateLimit-Remaining'],
    concepts: ['what-changed', 'trade-off'], filesModified: ['src/http/rate-limit.ts'],
  },
  {
    key: 'node-test', project: API, daysAgo: 126, type: 'change',
    title: 'Tests run on node:test instead of Jest',
    subtitle: 'The suite went from 74 to 19 seconds',
    narrative: 'Jest transformed every ESM file. node:test runs them as they are. Database tests use one template database per worker, named ledger_test_<n>.',
    facts: ['npm test runs node --test', 'createTestDatabase copies the ledger_template database'],
    concepts: ['what-changed', 'pattern'], filesModified: ['package.json', 'test/helpers/database.ts'],
  },
  {
    key: 'export-csv-inject', project: API, daysAgo: 64, type: 'security_note',
    title: 'CSV exports escape cells that start with =, +, - or @',
    subtitle: 'A payee name could run as a formula in a spreadsheet',
    narrative: 'Payee names are user input and reached exports unescaped. csvCell prefixes a quote. Negative amounts are numbers and are left alone.',
    facts: ['csvCell in src/exports/csv.ts escapes formula prefixes'],
    concepts: ['gotcha', 'problem-solution'], filesModified: ['src/exports/csv.ts'],
  },
  {
    key: 'deploy-order', project: API, daysAgo: 52, type: 'discovery',
    title: 'Migrations run before the new version starts, so they must be backward compatible',
    subtitle: 'A dropped column took the old pods down for four minutes',
    narrative: 'The release job applies migrations while the old pods still serve traffic. Dropping transfers.memo broke them. Column removals now take two releases: stop reading, then drop.',
    facts: ['release.yml runs migrate before rollout', 'Column removal takes two releases'],
    concepts: ['gotcha', 'how-it-works'], filesRead: ['.github/workflows/release.yml', 'migrations/0041_drop_memo.sql'],
  },
  {
    key: 'fx-open', project: API, daysAgo: 12, type: 'discovery',
    title: 'FX rates can be up to 26 hours old over a weekend',
    subtitle: 'The provider publishes nothing from Friday 22:00 to Sunday 22:00',
    narrative: 'convert uses the newest stored rate with no age limit. Nobody has decided whether to refuse a stale rate or to show its age. This is still open.',
    facts: ['fx_rates has no maximum age check', 'The provider is closed on weekends'],
    concepts: ['gotcha', 'how-it-works'], filesRead: ['src/fx/convert.ts', 'src/fx/provider.ts'],
  },
  {
    key: 'logs-pino', project: API, daysAgo: 121, type: 'change',
    title: 'Logs are JSON lines from pino with account numbers redacted',
    subtitle: 'redactPaths covers iban, account_number and authorization',
    narrative: 'Support found full IBANs in the log search. The logger redacts them at the source. New sensitive fields go in redactPaths.',
    facts: ['redactPaths lives in src/log/logger.ts'],
    concepts: ['what-changed', 'pattern'], filesModified: ['src/log/logger.ts'],
  },
  {
    key: 'pagination-cursor', project: API, daysAgo: 137, type: 'decision',
    title: 'List endpoints use opaque cursors instead of page numbers',
    subtitle: 'Offsets skipped rows while new transfers arrived',
    narrative: 'The cursor encodes created_at and id. Offsets were rejected: rows shifted between pages and deep pages took seconds.',
    facts: ['encodeCursor in src/http/cursor.ts', 'limit is at most 200'],
    concepts: ['why-it-exists', 'pattern'], filesModified: ['src/http/cursor.ts', 'src/transfers/list.ts'],
  },
  // The web client: same words, other answers.
  {
    key: 'web-sessions', project: WEB, daysAgo: 155, type: 'decision',
    title: 'The web client keeps its session in an HttpOnly cookie',
    subtitle: 'localStorage tokens were readable by any injected script',
    narrative: 'The session id moved from localStorage to a Secure, HttpOnly, SameSite=Lax cookie. The API sets it at sign-in.',
    facts: ['Cookie name is __Host-ledger', 'No token is stored in localStorage'],
    concepts: ['why-it-exists', 'trade-off'], filesModified: ['src/api/client.ts', 'src/auth/session.ts'],
  },
  {
    key: 'web-money', project: WEB, daysAgo: 147, type: 'decision',
    title: 'Amounts render through one Money component',
    subtitle: 'Intl.NumberFormat with tabular figures and the account currency',
    narrative: 'Eleven places formatted amounts by hand and three showed JPY with decimals. Money takes minor units and a currency.',
    facts: ['Money in src/ui/money.tsx takes amountMinor'],
    concepts: ['pattern', 'why-it-exists'], filesModified: ['src/ui/money.tsx'],
  },
  {
    key: 'web-state-redux', project: WEB, daysAgo: 144, type: 'decision',
    title: 'Client state lives in Redux Toolkit',
    subtitle: 'Shared transfer drafts needed one store',
    narrative: 'Drafts are edited in three screens. Redux Toolkit was chosen because the team knew it.',
    facts: ['Slices live in src/store'], concepts: ['why-it-exists', 'trade-off'], filesModified: ['src/store/index.ts', 'src/store/drafts.ts'],
  },
  {
    key: 'web-state-query', project: WEB, daysAgo: 28, type: 'decision',
    title: 'TanStack Query replaces Redux Toolkit for server data',
    subtitle: 'Nine of eleven slices were copies of API responses',
    narrative: 'Most of the store cached responses by hand and went stale. TanStack Query owns server data now, and the drafts moved to a small context. Redux was removed.',
    facts: ['queryKeys live in src/api/keys.ts', '@reduxjs/toolkit was removed'],
    concepts: ['what-changed', 'why-it-exists'], filesModified: ['src/store/index.ts', 'src/store/drafts.ts', 'src/api/keys.ts'], replaces: 'web-state-redux',
  },
  {
    key: 'web-table-virtual', project: WEB, daysAgo: 70, type: 'feature',
    title: 'The transfer table renders only visible rows',
    subtitle: '20,000 rows went from 4.1 s to 90 ms',
    narrative: 'The table froze for tenants with long histories. Rows are windowed; find-in-page is replaced by the table search.',
    facts: ['TransferTable uses a fixed 40 px row height'], concepts: ['what-changed', 'trade-off'], filesModified: ['src/transfers/transfer-table.tsx'],
  },
  {
    key: 'web-a11y-focus', project: WEB, daysAgo: 45, type: 'bugfix',
    title: 'Closing the transfer dialog returns focus to the button that opened it',
    subtitle: 'Screen reader users were sent to the top of the page',
    narrative: 'The dialog removed itself before restoring focus. It now stores the opener and focuses it after close.',
    facts: ['useReturnFocus in src/ui/dialog.tsx'], concepts: ['problem-solution', 'pattern'], filesModified: ['src/ui/dialog.tsx'],
  },
];

export interface RecallQuestion {
  /** What a developer or an agent types. */
  question: string;
  project?: string;
  /** Memories that answer it, best first. */
  expected: string[];
  kind: 'identifier' | 'question' | 'file' | 'paraphrase';
}

/** Written before any ranking change was made, and not edited to fit one. */
export const QUESTIONS: RecallQuestion[] = [
  { question: 'why did we choose redis for sessions', project: API, expected: ['sessions-redis', 'sessions-postgres'], kind: 'question' },
  { question: 'where are sessions stored now', project: API, expected: ['sessions-postgres'], kind: 'question' },
  { question: 'SESSION_TTL_SECONDS', project: API, expected: ['sessions-redis', 'sessions-postgres'], kind: 'identifier' },
  { question: 'why are users being logged out at the end of the month', project: API, expected: ['sessions-evicted'], kind: 'paraphrase' },
  { question: 'how do we store money amounts', project: API, expected: ['money-integers'], kind: 'question' },
  { question: 'duplicate transfer when the client retries', project: API, expected: ['idempotency'], kind: 'paraphrase' },
  { question: 'idempotency_mismatch', project: API, expected: ['idempotency'], kind: 'identifier' },
  { question: 'what runs our background jobs', project: API, expected: ['queue-pg', 'queue-bull'], kind: 'question' },
  { question: 'is bullmq still used', project: API, expected: ['queue-pg'], kind: 'question' },
  { question: 'why did we not use an ORM like prisma', project: API, expected: ['orm-rejected'], kind: 'question' },
  { question: 'FOR UPDATE SKIP LOCKED', project: API, expected: ['queue-pg'], kind: 'identifier' },
  { question: 'account overdrawn by parallel requests', project: API, expected: ['balance-lock', 'balance-fix'], kind: 'paraphrase' },
  { question: 'lockAccounts', project: API, expected: ['balance-fix'], kind: 'identifier' },
  { question: 'src/statements/window.ts', project: API, expected: ['timezone-gotcha'], kind: 'file' },
  { question: 'statements missing transfers late in the evening', project: API, expected: ['timezone-gotcha'], kind: 'paraphrase' },
  { question: 'how should I format API errors', project: API, expected: ['errors-problem-json'], kind: 'question' },
  { question: 'src/http/cursor.ts', project: API, expected: ['pagination-cursor'], kind: 'file' },
  { question: 'why cursor pagination instead of offset', project: API, expected: ['pagination-cursor'], kind: 'question' },
  { question: 'can I drop a column in a migration', project: API, expected: ['deploy-order'], kind: 'question' },
  { question: 'WEBHOOK_MAX_ATTEMPTS', project: API, expected: ['webhook-retry'], kind: 'identifier' },
  { question: 'spreadsheet formula injection in exports', project: API, expected: ['export-csv-inject'], kind: 'paraphrase' },
  { question: 'what is still undecided about exchange rates', project: API, expected: ['fx-open'], kind: 'question' },
  { question: 'src/log/logger.ts', project: API, expected: ['logs-pino'], kind: 'file' },
  { question: 'which test runner do we use', project: API, expected: ['node-test'], kind: 'question' },
  { question: 'where is the session kept in the browser', project: WEB, expected: ['web-sessions'], kind: 'question' },
  { question: 'do we still use redux', project: WEB, expected: ['web-state-query', 'web-state-redux'], kind: 'question' },
  { question: 'queryKeys', project: WEB, expected: ['web-state-query'], kind: 'identifier' },
  { question: 'how do I show an amount in the UI', project: WEB, expected: ['web-money'], kind: 'question' },
  { question: 'src/ui/dialog.tsx', project: WEB, expected: ['web-a11y-focus'], kind: 'file' },
  { question: 'long tables are slow', project: WEB, expected: ['web-table-virtual'], kind: 'paraphrase' },
];

/** Ordinary work, in the same vocabulary as the story, so a match on a common word is never enough. */
const AREAS = [
  { word: 'transfers', files: ['src/transfers/create.ts', 'src/transfers/list.ts', 'src/transfers/cancel.ts'] },
  { word: 'statements', files: ['src/statements/render.ts', 'src/statements/email.ts'] },
  { word: 'sessions', files: ['src/auth/login.ts', 'src/auth/logout.ts'] },
  { word: 'webhooks', files: ['src/webhooks/deliver.ts', 'src/webhooks/list.ts'] },
  { word: 'exports', files: ['src/exports/job.ts', 'src/exports/fragment-cache.ts'] },
  { word: 'accounts', files: ['src/accounts/balance.ts', 'src/accounts/open.ts'] },
  { word: 'reports', files: ['src/reports/monthly.ts', 'src/reports/query.ts'] },
  { word: 'admin screens', files: ['src/admin/users.ts', 'src/admin/audit.ts'] },
];
const WORK = [
  { type: 'change', concept: 'what-changed', title: 'Updated the {area} copy for {n} customers', body: 'Reworded the empty text and the help link used by {area}. No behaviour changed.' },
  { type: 'feature', concept: 'what-changed', title: 'Added a filter by status to {area} (part {n})', body: 'The list for {area} takes a status parameter now. The default shows every status.' },
  { type: 'refactor', concept: 'what-changed', title: 'Split the {area} module into smaller functions, step {n}', body: 'Moved validation out of the handler for {area}. Behaviour is unchanged and the tests still pass.' },
  { type: 'bugfix', concept: 'problem-solution', title: 'Fixed a wrong count in {area} after request {n}', body: 'The count for {area} included cancelled rows. The query leaves them out now.' },
  { type: 'discovery', concept: 'how-it-works', title: 'Traced how {area} load their data in run {n}', body: 'The handler for {area} calls the store once and maps the rows. Nothing is cached.' },
  { type: 'discovery', concept: 'how-it-works', title: 'Confirmed the {area} tests pass on branch {n}', body: 'Ran the suite for {area}. All of it passed after the fixture was refreshed.' },
];

export function buildFiller(count: number): HistoryMemory[] {
  return Array.from({ length: count }, (_, index) => {
    const area = AREAS[(index * 5 + Math.floor(index / 7)) % AREAS.length];
    const work = WORK[(index * 7 + Math.floor(index / 11)) % WORK.length];
    const fill = (text: string) => text.replaceAll('{area}', area.word).replaceAll('{n}', String(index + 1));
    return {
      key: `filler-${index}`,
      project: index % 4 === 3 ? WEB : API,
      daysAgo: 0.2 + (index / count) * 178,
      type: work.type,
      title: fill(work.title),
      subtitle: '',
      narrative: fill(work.body),
      facts: [`Touched ${area.files[index % area.files.length]}`],
      concepts: [work.concept],
      filesModified: [area.files[index % area.files.length]],
    };
  });
}

export interface SeededHistory {
  idByKey: Map<string, number>;
  keyById: Map<number, string>;
}

/** Load the history, oldest first, one session per project and day. */
export function seedHistory(store: SessionStore, options: { filler?: number; now?: number } = {}): SeededHistory {
  const now = options.now ?? Date.now();
  const rows = [...STORY, ...buildFiller(options.filler ?? 600)].sort((a, b) => b.daysAgo - a.daysAgo);
  const idByKey = new Map<string, number>();
  const sessions = new Map<string, string>();
  store.db.transaction(() => {
    for (const row of rows) {
      const day = Math.floor(row.daysAgo);
      const sessionKey = `${row.project}-day-${day}`;
      let memorySession = sessions.get(sessionKey);
      const epoch = Math.round(now - row.daysAgo * DAY_MS);
      if (!memorySession) {
        const prompt = `Work on ${row.project}: ${row.title}`;
        const dbId = store.createSDKSession(sessionKey, row.project, prompt, undefined, 'claude');
        memorySession = `memory-${sessionKey}`;
        store.updateMemorySessionId(dbId, memorySession);
        store.saveUserPrompt(sessionKey, 1, prompt, dbId);
        store.db.prepare('UPDATE sdk_sessions SET started_at_epoch = ?, started_at = ? WHERE id = ?').run(epoch, new Date(epoch).toISOString(), dbId);
        store.db.prepare('UPDATE user_prompts SET created_at_epoch = ?, created_at = ? WHERE session_db_id = ?').run(epoch, new Date(epoch).toISOString(), dbId);
        sessions.set(sessionKey, memorySession);
      }
      const { observationIds } = store.storeObservations(memorySession, row.project, [{
        type: row.type, title: row.title, subtitle: row.subtitle, narrative: row.narrative, facts: row.facts,
        concepts: row.concepts, files_read: row.filesRead ?? [], files_modified: row.filesModified ?? [],
      }], row.key.startsWith('filler') ? null : {
        request: row.title, investigated: row.subtitle, learned: row.narrative, completed: row.facts.join('. '), next_steps: '', notes: null,
      }, 1, 1200, epoch, undefined, { skipTitleDedup: true });
      idByKey.set(row.key, observationIds[0]);
    }
  })();
  return { idByKey, keyById: new Map([...idByKey].map(([key, id]) => [id, key])) };
}

import type { Pool } from 'pg'

import type { Clock, ContentRepository } from '../content/ports'
import { PostgresContentRepository } from '../database/postgres-content-repository'
import { PostgresOperationRunStore } from '../database/postgres-operation-runs'
import { PostgresOutboxStore } from '../database/postgres-outbox-store'
import { PostgresSearchQuery } from '../database/postgres-search-query'
import { consoleEmailHealthProbe } from '../email/console'
import {
  backupFinding,
  OperationRunError,
  restoreDrillFinding,
  runAgeMs,
  unreadableRun,
  type LatestOperationRun,
  type LatestOperationRuns,
  type OperationRun,
  type OperationRunStore,
  type RecoveryFinding,
} from '../operations/operation-runs'
import { InMemoryOutboxStore } from '../outbox/in-memory-outbox-store'
import type { OutboxStore } from '../outbox/ports'
import { OwnerConfigurationError, resolveOwnerTimeZone } from '../owner/config'
import { getOwnerRuntime, type OwnerRuntime } from '../owner/runtime'
import {
  HealthCheckConfigurationError,
  type HealthObservation,
  type HealthProbe,
  type HealthProbes,
} from './health'
import {
  jobQueueFinding,
  jobRecordSource,
  ownerTimeFormatter,
  projectJobView,
  projectRecoveryView,
  type JobRecords,
  type JobRecordSource,
  type OwnerJobView,
  type OwnerRecoveryView,
} from './jobs'
import type { Logger } from './logger'

/** The search a probe runs: one result of an ordinary word, which every search path can serve. */
const probeSearch = { limit: 1, offset: 0, query: 'health' }

/**
 * The article the database probe reads. `articles` is the table every reader page reads: the
 * front page, a section, an author and a topic list it, and a story page looks its story up in it
 * by slug. A role that can read the publication version but not articles therefore cannot load
 * any reader page. The probe looks one article up by primary key, which the primary key's index
 * serves, so the read stays cheap however many articles there are and returns at most one row. It
 * selects every column, as the reader's reads do, so it needs the same privileges. Whether an
 * article has this id does not matter. The PostgreSQL read writes the id into its SQL, so it stays
 * a constant without quotes.
 */
const probeArticleId = 'health-probe'

/**
 * How long PostgreSQL lets each read of the database probe run, waiting for a lock included,
 * before it cancels the read. It is above the health check's slow mark (`defaultHealthSlowMs`),
 * so a database that answers late reads as slow, not down, and under its limit
 * (`defaultHealthTimeoutMs`), so a read stalled behind a lock ends, and frees its connection,
 * before the check stops waiting. No `lock_timeout` is set: this limit already ends a lock wait,
 * and a shorter one would only report a lock held for 1 to 1.5 seconds as down instead of slow.
 */
export const databaseProbeStatementTimeoutMs = 1_500

/**
 * How long PostgreSQL lets each statement of the job-queue probe's reads run, waiting for a lock
 * included, before it cancels the statement. It is the database probe's limit, for the same
 * reasons: above the health check's slow mark, so a read that answers late reads as slow, and
 * under its limit, so a read stalled behind a lock ends, and frees its connection, before the check
 * stops waiting. It limits each statement, not the read as a whole: the check's own limit, at which
 * it aborts the read, does that.
 */
export const jobQueueProbeStatementTimeoutMs = databaseProbeStatementTimeoutMs

/**
 * The database probe's reads on PostgreSQL. They are the reads a reader page makes, with the same
 * columns, so they need the same privileges: the publication version, which also proves the
 * content migrations ran, then one article by primary key. The statements go in one
 * simple-protocol message, so they share one implicit transaction: SET LOCAL limits these reads
 * alone, the connection keeps its own setting, and the reads cost one round trip. Such a message
 * takes no parameters, so the article's id, a constant, is written in.
 */
const databaseProbeReads = `SET LOCAL statement_timeout = '${databaseProbeStatementTimeoutMs}ms';
SELECT version FROM content_publication_state WHERE id = 1;
SELECT * FROM articles WHERE id = '${probeArticleId}'`

/** As `PostgresContentRepository.readPublicationVersion` says when the version row is missing. */
const missingPublicationVersion =
  'The publication version is missing. Apply the content migrations.'

/** PostgreSQL's query_canceled, which ends a statement that ran past its statement_timeout. */
function statementTimedOut(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === '57014'
}

/** Why the database probe gave up: named as the reason of an `AbortSignal.timeout` signal is. */
function databaseReadTimedOut(): DOMException {
  return new DOMException('The database did not answer its health probe in time.', 'TimeoutError')
}

/**
 * Settles as `work` does, unless `signal` aborts first: it then rejects with the abort reason at
 * once, and whatever `work` still delivers is dropped.
 */
function unlessAborted<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}

/**
 * Checks pg's answer to `databaseProbeReads`, one result per statement: the publication version
 * must be a whole number of at least 0, as `readPublicationVersion` requires. The article read only
 * has to run; whether it finds the article does not matter.
 */
function checkProbeAnswer(answer: unknown): void {
  if (!Array.isArray(answer) || answer.length !== 3) {
    throw new Error('The database probe had an unexpected answer.')
  }
  const [, versionRead] = answer as readonly {
    readonly rows?: readonly { readonly version?: unknown }[]
  }[]
  const version = Number(versionRead?.rows?.[0]?.version)
  if (!Number.isSafeInteger(version) || version < 0) throw new Error(missingPublicationVersion)
}

/**
 * Reads PostgreSQL as a reader page does (`databaseProbeReads`), on one pooled connection, while
 * `signal` has not aborted. A read that PostgreSQL ended at `databaseProbeStatementTimeoutMs`
 * rejects with a `TimeoutError`. When `signal` aborts first, the read rejects at once and closes
 * its connection, whose statement may still be running; a connection that comes only after that
 * goes back to the pool unused. Either way the probe holds no connection once the health check
 * stops waiting.
 */
async function readAsReaderPages(pool: Pool, signal: AbortSignal): Promise<void> {
  const connection = await pool.connect()
  if (signal.aborted) {
    connection.release()
    signal.throwIfAborted()
  }
  let answer: unknown
  try {
    answer = await unlessAborted(signal, connection.query(databaseProbeReads))
  } catch (error) {
    // A read that failed or was cut off may still be running: close its connection.
    connection.release(true)
    throw statementTimedOut(error) ? databaseReadTimedOut() : error
  }
  connection.release()
  checkProbeAnswer(answer)
}

/** The outbox store over a content store: PostgreSQL's, or the in-memory one in owner test mode. */
export function outboxStoreFor(repository: ContentRepository): OutboxStore {
  return repository instanceof PostgresContentRepository
    ? new PostgresOutboxStore(repository)
    : new InMemoryOutboxStore(repository)
}

/** Where the owner job view reads its jobs in this runtime. */
export function jobRecordsFor(runtime: Pick<OwnerRuntime, 'repository'>): JobRecordSource {
  return jobRecordSource(runtime.repository, outboxStoreFor(runtime.repository))
}

/** Why the job-queue probe gave up a read of its own: the probe ended before that read did. */
function jobQueueProbeEnded(): DOMException {
  return new DOMException('The job-queue probe ended before this read did.', 'AbortError')
}

/**
 * The job-queue probe's records, read as the owner job view reads them (`jobRecordsFor`): the
 * same tables, by the same code, so the check and the view never disagree. On PostgreSQL each
 * transaction of the read is limited (`withTransactionLimits`). PostgreSQL cancels a statement
 * that runs past `jobQueueProbeStatementTimeoutMs`, one stalled behind a lock on `articles`
 * included, and the read then rejects with a `TimeoutError`. When `signal` aborts first, the read
 * rejects at once. Its two transactions, the content and the dead letters, run at once, and the
 * read rejects with the first that fails. However the read ends, the probe then gives up the
 * transaction still waiting for a connection or still running, so none is left holding one after
 * the probe settles. A transaction that fails or is given up closes its connection, and a
 * connection that comes only after that goes back to the pool unused. The owner job view reads
 * with no such limit.
 */
async function jobQueueRecords(
  repository: ContentRepository,
  signal: AbortSignal,
): Promise<JobRecords> {
  if (!(repository instanceof PostgresContentRepository)) {
    return jobRecordsFor({ repository }).read()
  }
  // The health check aborts `signal` only when it stops waiting, not when the probe fails first.
  const ended = new AbortController()
  const limited = repository.withTransactionLimits({
    signal: AbortSignal.any([signal, ended.signal]),
    statementTimeoutMs: jobQueueProbeStatementTimeoutMs,
  })
  try {
    return await jobRecordsFor({ repository: limited }).read()
  } finally {
    ended.abort(jobQueueProbeEnded())
  }
}

/**
 * Where the backup and restore-drill runs of this runtime are read: the application database.
 * The in-memory runtime of owner test mode has none, so it has no runs to report.
 */
export function operationRunsFor(
  runtime: Partial<Pick<OwnerRuntime, 'pool'>>,
): OperationRunStore | null {
  return runtime.pool ? new PostgresOperationRunStore(runtime.pool) : null
}

/**
 * The latest runs as the owner job view shows them. When they cannot be read at all, the failure
 * is logged and both show as unreadable, as the health check reports them unavailable; the rest
 * of the view does not depend on them.
 */
async function recoveryRunsFor(
  runs: OperationRunStore,
  logger: Logger | undefined,
): Promise<LatestOperationRuns> {
  try {
    return await runs.latest()
  } catch (error) {
    logger?.error('owner.jobs.recovery.failed', { error })
    return { backup: unreadableRun, restoreDrill: unreadableRun }
  }
}

/**
 * The owner job view of a runtime as it is at `now`, its times in the owner's time zone: the one
 * in the publication settings, or the configured default. It includes the latest backup and
 * restore drill, or null for a runtime without a database; `logger` records why those could not
 * be read.
 */
export async function ownerJobViewFor(
  runtime: Pick<OwnerRuntime, 'repository' | 'workspace'> & Partial<Pick<OwnerRuntime, 'pool'>>,
  { logger, now = new Date() }: { readonly logger?: Logger; readonly now?: Date } = {},
): Promise<{
  readonly recovery: OwnerRecoveryView | null
  readonly timeZone: string
  readonly view: OwnerJobView
}> {
  const runs = operationRunsFor(runtime)
  const [records, settings, latest] = await Promise.all([
    jobRecordsFor(runtime).read(),
    runtime.workspace.publicationSettings(),
    runs ? recoveryRunsFor(runs, logger) : null,
  ])
  const timeZone = settings?.ownerTimeZone ?? resolveOwnerTimeZone()
  const options = { formatTime: ownerTimeFormatter(timeZone), now }
  return {
    recovery: latest ? projectRecoveryView(latest, options) : null,
    timeZone,
    view: projectJobView(records, options),
  }
}

/**
 * One read of the latest runs, shared by the probes that call it: the backup and restore-drill
 * checks of one health request issue one read, not two. The read is aborted once every probe that
 * waits for it was, so it is given up as soon as no check can use it.
 */
function sharedLatestRuns(
  runs: OperationRunStore,
): (signal: AbortSignal) => Promise<LatestOperationRuns> {
  const controller = new AbortController()
  let read: Promise<LatestOperationRuns> | undefined
  let waiting = 0
  return (signal) => {
    read ??= runs.latest(controller.signal)
    waiting += 1
    const leave = () => {
      waiting -= 1
      if (waiting === 0) controller.abort(signal.reason)
    }
    if (signal.aborted) leave()
    else signal.addEventListener('abort', leave, { once: true })
    return read
  }
}

/**
 * A probe of one kind's latest run: what is wrong with it, and its age (`runAgeMs`: since a backup
 * started, or since a drill finished). A latest run that cannot be read back says nothing about
 * the run, so its check is unavailable.
 */
function recoveryProbe(
  latest: (signal: AbortSignal) => Promise<LatestOperationRuns>,
  clock: Clock | undefined,
  latestOf: (latest: LatestOperationRuns) => LatestOperationRun,
  findingOf: (run: OperationRun | null, now: Date) => RecoveryFinding | null,
): HealthProbe {
  return {
    run: async (signal): Promise<HealthObservation> => {
      const run = latestOf(await latest(signal))
      if (run === unreadableRun) throw new OperationRunError()
      const now = clock?.now() ?? new Date()
      const ageMs = runAgeMs(run, now)
      return { finding: findingOf(run, now), ...(ageMs === null ? {} : { ageMs }) }
    },
  }
}

/**
 * The health probes of a runtime, built for one health request. The database is read as a reader
 * page reads it: the publication version, which also proves the content migrations ran, then one
 * article (`probeArticleId`). On PostgreSQL both reads go in one message that PostgreSQL ends
 * within the check's limit, on a connection the probe gives up when the check stops waiting
 * (`readAsReaderPages`); the in-memory runtime of owner test mode reads its store, the article in
 * a content transaction. When either read fails, readers cannot load content, so the database
 * check is down, and the site with it. Search runs the PostgreSQL search; the in-memory runtime of
 * owner test mode has none, so it is not configured there. The job queue is read as the owner job
 * view reads it, articles included; on PostgreSQL that read is limited as the database probe's is,
 * so a lock on a table it reads cannot keep its connections (`jobQueueRecords`). When the read
 * fails or is cut off, only the job queue check is down: whether the site is down is the database
 * check's to say. Email is a development console simulation; its probe never sends and never
 * reports that a production email transport is up. The backup and the restore drill are read from
 * `runs`, by default the runs the operator commands recorded in the database, in one bounded read
 * the two probes share, so the in-memory runtime has neither configured.
 */
export function healthProbesFor(
  runtime: Pick<OwnerRuntime, 'pool' | 'repository'>,
  clock?: Clock,
  runs: OperationRunStore | null = operationRunsFor(runtime),
): HealthProbes {
  const latest = runs ? sharedLatestRuns(runs) : null
  const { pool } = runtime
  return {
    backup: latest ? recoveryProbe(latest, clock, ({ backup }) => backup, backupFinding) : null,
    database: pool
      ? { run: (signal) => readAsReaderPages(pool, signal) }
      : {
          run: async () => {
            await runtime.repository.readPublicationVersion()
            await runtime.repository.transaction((transaction) =>
              transaction.getArticle(probeArticleId),
            )
          },
        },
    email: consoleEmailHealthProbe,
    jobQueue: {
      run: async (signal) => {
        const now = clock?.now() ?? new Date()
        const records = await jobQueueRecords(runtime.repository, signal)
        return jobQueueFinding(projectJobView(records, { formatTime: String, now }), now)
      },
    },
    restoreDrill: latest
      ? recoveryProbe(latest, clock, ({ restoreDrill }) => restoreDrill, restoreDrillFinding)
      : null,
    search: pool
      ? {
          run: async () => {
            await new PostgresSearchQuery(pool).search(probeSearch)
          },
        }
      : null,
  }
}

function isConfigurationError(error: unknown): boolean {
  return (
    error instanceof OwnerConfigurationError ||
    (typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'owner_configuration')
  )
}

/**
 * The health probes of the runtime the application selected. When that runtime cannot be created,
 * every check that needs it is down: misconfigured when its configuration is missing or wrong, and
 * unavailable, with the error logged, otherwise.
 */
export function resolveHealthProbes(clock?: Clock): HealthProbes {
  let runtime: OwnerRuntime
  try {
    runtime = getOwnerRuntime()
  } catch (error) {
    const reason = isConfigurationError(error)
      ? new HealthCheckConfigurationError({ cause: error })
      : error
    const unusable: HealthProbe = { run: () => Promise.reject(reason) }
    return {
      backup: unusable,
      database: unusable,
      email: null,
      jobQueue: unusable,
      restoreDrill: unusable,
      search: unusable,
    }
  }
  return healthProbesFor(runtime, clock)
}

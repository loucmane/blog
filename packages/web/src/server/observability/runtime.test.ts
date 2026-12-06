import { EventEmitter } from 'node:events'

import { Pool, type ClientBase } from 'pg'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { selectedRuntime } = vi.hoisted(() => ({ selectedRuntime: vi.fn() }))
vi.mock('../owner/runtime', () => ({ getOwnerRuntime: selectedRuntime }))

import { InMemoryContentRepository } from '../content/in-memory-repository'
import { PostgresContentRepository } from '../database/postgres-content-repository'
import { latestRunsTimeoutMs, PostgresOperationRunStore } from '../database/postgres-operation-runs'
import { PostgresOutboxStore } from '../database/postgres-outbox-store'
import type { OperationRunStore } from '../operations/operation-runs'
import { InMemoryOutboxStore } from '../outbox/in-memory-outbox-store'
import { OwnerConfigurationError, resolveOwnerTimeZone } from '../owner/config'
import {
  checkHealth,
  defaultHealthSlowMs,
  defaultHealthTimeoutMs,
  type HealthProbes,
} from './health'
import { createLogger } from './logger'
import {
  databaseProbeStatementTimeoutMs,
  healthProbesFor,
  jobQueueProbeStatementTimeoutMs,
  jobRecordsFor,
  operationRunsFor,
  outboxStoreFor,
  ownerJobViewFor,
  resolveHealthProbes,
} from './runtime'

const now = new Date('2026-11-03T12:00:00.000Z')
const minute = 60_000
const hour = 60 * minute

/**
 * The database probe's reads, as it sends them to PostgreSQL: one message, limited by its own
 * statement timeout, that reads the publication version and one article by primary key.
 */
const probeReads = [
  `SET LOCAL statement_timeout = '${databaseProbeStatementTimeoutMs}ms';`,
  'SELECT version FROM content_publication_state WHERE id = 1;',
  "SELECT * FROM articles WHERE id = 'health-probe'",
].join('\n')

/** pg's answer to `probeReads`, one result per statement: the version, and no such article. */
const probeAnswer = [
  { command: 'SET', rowCount: null, rows: [] },
  { command: 'SELECT', rowCount: 1, rows: [{ version: '4' }] },
  { command: 'SELECT', rowCount: 0, rows: [] },
]

/** PostgreSQL's refusal of a table the role holds no privilege on. */
function permissionDenied(table: string) {
  return Object.assign(new Error(`permission denied for table ${table}`), { code: '42501' })
}

/** PostgreSQL's cancel of a statement that ran past its statement_timeout. */
function statementCanceled() {
  return Object.assign(new Error('canceling statement due to statement timeout'), {
    code: '57014',
  })
}

function silentLogger() {
  const records: Record<string, unknown>[] = []
  const logger = createLogger({
    correlationId: 'runtime-test-0001',
    sink: (line) => records.push(JSON.parse(line)),
  })
  return { logger, records }
}

/**
 * Stored rows of operation_runs that finished `ageMs` before `at`, a minute after they started: a
 * drill is that old, and a backup, aged from its start, a minute older.
 */
function runRows(at: Date, ageMs: number, drill: Partial<Record<string, unknown>> = {}) {
  const finished = new Date(at.valueOf() - ageMs)
  const started = new Date(finished.valueOf() - minute)
  return [
    {
      failure_reason: null,
      finished_at: finished,
      kind: 'backup',
      outcome: 'succeeded',
      rpo_ms: null,
      rto_ms: null,
      started_at: started,
    },
    {
      failure_reason: null,
      finished_at: finished,
      kind: 'restore-drill',
      outcome: 'succeeded',
      rpo_ms: String(2 * hour),
      rto_ms: '600000',
      started_at: started,
      ...drill,
    },
  ]
}

/**
 * A pool answering the probes' reads: the publication version and no article, an empty search,
 * empty tables and the given backup and restore-drill runs, by default a fresh one of each. The
 * runs come as pg answers the store's two-statement read, unless `readRuns` answers instead. Each
 * connection records the statements sent on it and how it went back: `release()` gives it back to
 * the pool and `release(true)` closes it. A statement still running on a closed connection then
 * fails, as pg fails it. `query` answers the pool's statements and each connection's; on a
 * connection it is also given the statement timeout that the open transaction set with SET LOCAL,
 * which ends with the transaction.
 */
function answeringPool(
  runs: readonly Record<string, unknown>[] = runRows(new Date(), 60_000),
  readRuns: () => Promise<unknown> = async () => [
    { command: 'SET', rowCount: null, rows: [] },
    { command: 'SELECT', rowCount: runs.length, rows: runs },
  ],
) {
  const query = vi.fn(
    async (
      text: string,
      _values?: readonly unknown[],
      _transactionLimitMs?: number,
    ): Promise<unknown> => {
      if (text.includes('content_publication_state')) return probeAnswer
      if (text.includes('article_search_documents')) {
        return { rowCount: 1, rows: [{ article_id: null, total: 0 }] }
      }
      if (text.includes('FROM operation_runs')) return readRuns()
      return { rowCount: 0, rows: [] }
    },
  )
  const release = vi.fn()
  const connections: ReturnType<typeof openConnection>[] = []
  function openConnection() {
    const statements: string[] = []
    let transactionLimitMs: number | undefined
    let close = (_reason: Error) => {}
    const closed = new Promise<never>((_resolve, reject) => {
      close = reject
    })
    closed.catch(() => undefined)
    return {
      query: (text: string, values?: readonly unknown[]) => {
        statements.push(text)
        const limit = /^SET LOCAL statement_timeout = '(\d+)ms'$/.exec(text)
        if (limit) transactionLimitMs = Number(limit[1])
        const answered = query(text, values, transactionLimitMs)
        if (text === 'COMMIT' || text === 'ROLLBACK') transactionLimitMs = undefined
        return Promise.race([answered, closed])
      },
      release: vi.fn((...destroy: [destroy?: boolean]) => {
        release(...destroy)
        if (destroy[0]) close(new Error('Connection terminated'))
      }),
      statements,
    }
  }
  const connect = vi.fn(async () => {
    const connection = openConnection()
    connections.push(connection)
    return connection
  })
  const pool = { connect, options: {}, query } as unknown as Pool
  const runReads = () => query.mock.calls.filter(([text]) => text.includes('FROM operation_runs'))
  /** The connections the database probe took: the reads of the publication version ran on them. */
  const probeConnections = () =>
    connections.filter(({ statements }) =>
      statements.some((text) => text.includes('content_publication_state')),
    )
  /** The connections the job queue's reads took: its content read, then its dead letters. */
  const jobConnections = () =>
    connections.filter(({ statements }) =>
      statements.some((text) => /\bFROM outbox_events\b/.test(text)),
    )
  return {
    connect,
    connections,
    jobConnections,
    pool,
    probeConnections,
    query,
    release,
    runReads,
  }
}

/**
 * A client for a real pg `Pool` (its `Client` option): it connects at once and answers every
 * statement with no rows, so what a test sees is the pool's own queue.
 */
class InstantClient extends EventEmitter {
  // What pg-pool reads to decide that a released client can be used again.
  readonly _ending = false
  readonly _queryable = true

  connect(callback: (error?: Error) => void): void {
    queueMicrotask(() => callback())
  }

  async query(): Promise<unknown> {
    return { rowCount: 0, rows: [] }
  }

  end(callback?: () => void): void {
    queueMicrotask(() => callback?.())
  }

  ref(): void {}

  unref(): void {}
}

/** The job-queue probe alone, so that every connection taken from `pool` is one of its reads. */
function jobQueueAlone(pool: Pool): HealthProbes {
  return {
    backup: null,
    database: null,
    email: null,
    jobQueue: healthProbesFor({ pool, repository: new PostgresContentRepository(pool) }).jobQueue,
    restoreDrill: null,
    search: null,
  }
}

/** The limit each transaction of the job-queue probe sets for itself. */
const jobQueueLimit = `SET LOCAL statement_timeout = '${jobQueueProbeStatementTimeoutMs}ms'`

/** The dead-letter read, the job-queue probe's second transaction; no other read names the status. */
const deadLetterRead = /status = 'dead_letter'/

/** What the owner job view reads on PostgreSQL: one content transaction, then the dead letters. */
const jobViewReads = [
  [
    'BEGIN',
    'SET CONSTRAINTS ALL DEFERRED',
    'SELECT * FROM articles ORDER BY id',
    'SELECT * FROM outbox_events ORDER BY created_at, id',
    'SELECT * FROM publishing_jobs ORDER BY created_at, id',
    'COMMIT',
  ],
  [
    'BEGIN',
    'SET CONSTRAINTS ALL DEFERRED',
    expect.stringMatching(/FROM outbox_events\s+WHERE status = 'dead_letter'/),
    'COMMIT',
  ],
]

afterEach(() => {
  vi.useRealTimers()
})

async function seedPending(repository: InMemoryContentRepository, createdAt: string) {
  await repository.transaction((transaction) =>
    transaction.saveOutboxEvent({
      aggregateId: 'article-lantern',
      attempts: 0,
      createdAt,
      id: `outbox-${createdAt}`,
      lastError: null,
      payload: {},
      status: 'pending',
      type: 'search.upsert',
      updatedAt: createdAt,
    }),
  )
}

describe('observability runtime', () => {
  it('reads the outbox through the store that belongs to the runtime’s content store', () => {
    expect(outboxStoreFor(new PostgresContentRepository(answeringPool().pool))).toBeInstanceOf(
      PostgresOutboxStore,
    )
    expect(outboxStoreFor(new InMemoryContentRepository())).toBeInstanceOf(InMemoryOutboxStore)
  })

  it('reads the job view’s records from the runtime’s content store', async () => {
    const repository = new InMemoryContentRepository()
    await seedPending(repository, '2026-11-03T11:59:00.000Z')

    const records = await jobRecordsFor({ repository }).read()

    expect(records).toMatchObject({
      articles: [],
      deadLetters: [],
      outboxEvents: [{ id: 'outbox-2026-11-03T11:59:00.000Z', status: 'pending' }],
      publicationJobs: [],
    })
  })

  it('shows the job view in the owner’s time zone, from the settings or the configured default', async () => {
    const repository = new InMemoryContentRepository()
    await seedPending(repository, '2026-11-03T09:00:00.000Z')
    const withSettings = {
      repository,
      workspace: { publicationSettings: async () => ({ ownerTimeZone: 'UTC' }) },
    }
    const withoutSettings = { repository, workspace: { publicationSettings: async () => null } }

    const configured = await ownerJobViewFor(withSettings as never, { now })
    const fallback = await ownerJobViewFor(withoutSettings as never, { now })

    expect(configured.timeZone).toBe('UTC')
    expect(configured.view.jobs['waiting-to-send'][0]?.summary).toBe('Queued at 3 Nov 2026, 09:00.')
    expect(fallback.timeZone).toBe(resolveOwnerTimeZone())
    expect(fallback.view.counts['waiting-to-send']).toBe(1)
    // Without a database there is no backup or restore drill to show.
    expect(configured.recovery).toBeNull()
  })

  it('shows the last backup and restore drill from PostgreSQL in the owner’s time zone', async () => {
    const { pool } = answeringPool(runRows(now, 2 * hour))
    const runtime = {
      pool,
      repository: new InMemoryContentRepository(),
      workspace: { publicationSettings: async () => ({ ownerTimeZone: 'UTC' }) },
    }

    const { recovery } = await ownerJobViewFor(runtime as never, { now })

    expect(operationRunsFor(runtime)).toBeInstanceOf(PostgresOperationRunStore)
    expect(operationRunsFor({ pool: null })).toBeNull()
    expect(recovery?.backup).toMatchObject({
      ageMs: 2 * hour + minute,
      finding: null,
      summary: 'The last backup started at 3 Nov 2026, 09:59 and worked.',
    })
    expect(recovery?.restoreDrill).toMatchObject({
      ageMs: 2 * hour,
      finding: null,
      summary: 'The last restore drill finished at 3 Nov 2026, 10:00 and worked.',
      title: 'Restore drill',
    })
  })

  it('checks the database and job queue of owner test mode with console email and no search', async () => {
    const repository = new InMemoryContentRepository()
    const { logger } = silentLogger()
    const clock = { now: () => now }

    const fresh = await checkHealth(healthProbesFor({ pool: null, repository }, clock), { logger })
    await seedPending(repository, '2026-11-03T11:40:00.000Z')
    const stalled = await checkHealth(healthProbesFor({ pool: null, repository }, clock), {
      logger,
    })

    expect(fresh.status).toBe('ok')
    expect(fresh.checks).toEqual({
      backup: { status: 'not_configured' },
      database: { durationMs: expect.any(Number), status: 'up' },
      email: { durationMs: expect.any(Number), status: 'configured_for_development' },
      jobQueue: { durationMs: expect.any(Number), status: 'up' },
      restoreDrill: { status: 'not_configured' },
      search: { status: 'not_configured' },
    })
    expect(stalled.status).toBe('degraded')
    expect(stalled.checks.jobQueue).toMatchObject({ reason: 'backlog', status: 'degraded' })
  })

  it('checks PostgreSQL with its publication version, one article, one small search and the job queue', async () => {
    const { pool, probeConnections, query, runReads } = answeringPool()
    const { logger, records } = silentLogger()

    const report = await checkHealth(
      healthProbesFor({ pool, repository: new PostgresContentRepository(pool) }),
      { logger },
    )

    // The backup and restore-drill checks share one read of the runs.
    expect(runReads()).toHaveLength(1)
    expect(records).toEqual([])
    expect(report.status).toBe('ok')
    expect(report.checks).toMatchObject({
      backup: { ageMs: expect.any(Number), status: 'up' },
      database: { status: 'up' },
      email: { status: 'configured_for_development' },
      jobQueue: { status: 'up' },
      restoreDrill: { ageMs: expect.any(Number), status: 'up' },
      search: { status: 'up' },
    })
    const searches = query.mock.calls.filter(([text]) => text.includes('websearch_to_tsquery'))
    expect(searches.map(([, values]) => values)).toEqual([
      ['health', 1, 0],
      ['health', 1, 0],
    ])
    // The version, then one article by primary key: at most one row, whatever the size of the
    // table. Both go in one message on one connection, which then goes back to the pool.
    expect(probeConnections()).toEqual([expect.objectContaining({ statements: [probeReads] })])
    expect(probeConnections()[0]?.release).toHaveBeenCalledExactlyOnceWith()
  })

  it('reports the database down when its role reads the publication version but not articles', async () => {
    const { pool, probeConnections, query } = answeringPool()
    const answer = query.getMockImplementation()!
    // PostgreSQL refuses the probe's message, whose article read the role may not make.
    query.mockImplementation(async (text, values) => {
      if (/\bFROM articles\b/.test(text)) throw permissionDenied('articles')
      return answer(text, values)
    })
    const { logger, records } = silentLogger()

    const report = await checkHealth(
      healthProbesFor({ pool, repository: new PostgresContentRepository(pool) }),
      { elapsed: () => 0, logger },
    )

    expect(probeConnections()).toEqual([expect.objectContaining({ statements: [probeReads] })])
    // The failed read's connection is closed, not handed to the next caller.
    expect(probeConnections()[0]?.release).toHaveBeenCalledExactlyOnceWith(true)
    expect(report.status).toBe('down')
    expect(report.checks).toEqual({
      backup: { ageMs: expect.any(Number), durationMs: 0, status: 'up' },
      database: { durationMs: 0, reason: 'unavailable', status: 'down' },
      email: { durationMs: 0, status: 'configured_for_development' },
      // The job queue reads articles too and keeps its own verdict: the database's takes the site
      // down.
      jobQueue: { durationMs: 0, reason: 'unavailable', status: 'down' },
      restoreDrill: { ageMs: expect.any(Number), durationMs: 0, status: 'up' },
      search: { durationMs: 0, status: 'up' },
    })
    expect([...records].sort((a, b) => String(a.check).localeCompare(String(b.check)))).toEqual([
      expect.objectContaining({
        check: 'database',
        error: expect.objectContaining({
          code: '42501',
          message: 'permission denied for table articles',
        }),
        message: 'health.check.failed',
      }),
      expect.objectContaining({ check: 'jobQueue', message: 'health.check.failed' }),
    ])
  })

  it('has PostgreSQL end a database read stalled behind a lock before the health limit, closing its connection', async () => {
    vi.useFakeTimers()
    // A read that answers late is slow; one that stalls is ended before the check stops waiting.
    expect(defaultHealthSlowMs).toBeLessThan(databaseProbeStatementTimeoutMs)
    expect(databaseProbeStatementTimeoutMs).toBeLessThan(defaultHealthTimeoutMs)
    const { logger, records } = silentLogger()
    const { pool, probeConnections, query } = answeringPool()
    const answer = query.getMockImplementation()!
    let lockHeldMs = Number.POSITIVE_INFINITY
    // As PostgreSQL does, the probe's reads wait for a lock another session holds for `lockHeldMs`,
    // and are cancelled (57014) once they have run as long as their own statement_timeout allows.
    // Without one they wait for good.
    query.mockImplementation((text, values) => {
      if (!text.includes('content_publication_state')) return answer(text, values)
      const limitMs = Number(/statement_timeout = '(\d+)ms'/.exec(text)?.[1] ?? Infinity)
      return new Promise((resolve, reject) => {
        if (lockHeldMs < limitMs) setTimeout(() => resolve(answer(text, values)), lockHeldMs)
        else if (limitMs < Infinity) setTimeout(() => reject(statementCanceled()), limitMs)
      })
    })
    const check = () =>
      checkHealth(healthProbesFor({ pool, repository: new PostgresContentRepository(pool) }), {
        elapsed: () => Date.now(),
        logger,
      })

    const stalled = check()
    await vi.advanceTimersByTimeAsync(databaseProbeStatementTimeoutMs - 1)
    expect(probeConnections()[0]?.release).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    // PostgreSQL ended the read half a second before the health limit, and the probe closed its
    // connection then, so repeated checks cannot use the pool up.
    expect(probeConnections()[0]?.release).toHaveBeenCalledExactlyOnceWith(true)
    const report = await stalled

    expect(report.status).toBe('down')
    expect(report.checks).toMatchObject({
      database: { durationMs: databaseProbeStatementTimeoutMs, reason: 'timeout', status: 'down' },
      jobQueue: { status: 'up' },
      search: { status: 'up' },
    })
    expect(records).toEqual([
      expect.objectContaining({
        check: 'database',
        level: 'warn',
        message: 'health.check.timeout',
      }),
    ])

    // A lock let go within the limit only makes the database slow, and the site degraded.
    lockHeldMs = 1_200
    const slowed = check()
    await vi.advanceTimersByTimeAsync(lockHeldMs)
    const slow = await slowed

    expect(probeConnections()[1]?.release).toHaveBeenCalledExactlyOnceWith()
    expect(slow.status).toBe('degraded')
    expect(slow.checks.database).toEqual({ durationMs: 1_200, reason: 'slow', status: 'degraded' })
  })

  it('closes the connection of a database read still running when the health check stops waiting', async () => {
    vi.useFakeTimers()
    const { logger, records } = silentLogger()
    const { pool, probeConnections, query } = answeringPool()
    const answer = query.getMockImplementation()!
    // A read that never answers, as when PostgreSQL's cancel cannot reach the site: it runs until
    // its connection is closed, and pg then fails it.
    query.mockImplementation((text, values) =>
      text.includes('content_publication_state')
        ? new Promise(() => undefined)
        : answer(text, values),
    )

    const checking = checkHealth(
      healthProbesFor({ pool, repository: new PostgresContentRepository(pool) }),
      { elapsed: () => Date.now(), logger },
    )
    await vi.advanceTimersByTimeAsync(defaultHealthTimeoutMs - 1)
    expect(probeConnections()[0]?.release).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    const report = await checking

    expect(probeConnections()[0]?.release).toHaveBeenCalledExactlyOnceWith(true)
    expect(report.status).toBe('down')
    expect(report.checks).toMatchObject({
      database: { durationMs: defaultHealthTimeoutMs, reason: 'timeout', status: 'down' },
      jobQueue: { status: 'up' },
      search: { status: 'up' },
    })
    expect(records).toEqual([
      expect.objectContaining({ check: 'database', message: 'health.check.timeout' }),
    ])
  })

  it('gives back unused a connection that comes only after the database check stopped waiting', async () => {
    const { connect, connections, pool } = answeringPool()
    const opening = connect.getMockImplementation()!
    let open = () => {}
    connect.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          open = () => resolve(opening())
        }),
    )
    const stop = new AbortController()

    const reading = healthProbesFor({
      pool,
      repository: new PostgresContentRepository(pool),
    }).database!.run(stop.signal)
    stop.abort()
    open()

    await expect(reading).rejects.toBe(stop.signal.reason)
    expect(connections).toEqual([expect.objectContaining({ statements: [] })])
    expect(connections[0]?.release).toHaveBeenCalledExactlyOnceWith()
  })

  it('reports the database down when its reads find no publication version or answer unexpectedly', async () => {
    const { logger, records } = silentLogger()
    const check = async (probeAnswered: unknown) => {
      const { pool, probeConnections, query } = answeringPool()
      const answer = query.getMockImplementation()!
      query.mockImplementation(async (text, values) =>
        text.includes('content_publication_state') ? probeAnswered : answer(text, values),
      )
      const report = await checkHealth(
        healthProbesFor({ pool, repository: new PostgresContentRepository(pool) }),
        { elapsed: () => 0, logger },
      )
      // The reads themselves worked, so their connection goes back to the pool.
      expect(probeConnections()[0]?.release).toHaveBeenCalledExactlyOnceWith()
      return report
    }

    const [setting, , articleRead] = probeAnswer
    const missing = await check([
      setting,
      { command: 'SELECT', rowCount: 0, rows: [] },
      articleRead,
    ])
    const unexpected = await check(probeAnswer[1])

    for (const report of [missing, unexpected]) {
      expect(report.status).toBe('down')
      expect(report.checks.database).toEqual({
        durationMs: 0,
        reason: 'unavailable',
        status: 'down',
      })
    }
    expect(records).toEqual([
      expect.objectContaining({
        check: 'database',
        error: expect.objectContaining({
          message: 'The publication version is missing. Apply the content migrations.',
        }),
      }),
      expect.objectContaining({
        check: 'database',
        error: expect.objectContaining({ message: 'The database probe had an unexpected answer.' }),
      }),
    ])
  })

  it('reads the job queue as the owner job view does, every statement in a transaction PostgreSQL limits', async () => {
    const probed = answeringPool()
    const viewed = answeringPool()

    const finding = await healthProbesFor({
      pool: probed.pool,
      repository: new PostgresContentRepository(probed.pool),
    }).jobQueue!.run(new AbortController().signal)
    await jobRecordsFor({ repository: new PostgresContentRepository(viewed.pool) }).read()

    expect(finding).toBeNull()
    // The owner job view reads as it did, with no limit.
    expect(viewed.connections.map(({ statements }) => statements)).toEqual(jobViewReads)
    // The probe sends the same statements, so it reads the same tables and the same columns. Each
    // of its transactions limits itself first, and it sends nothing outside them.
    expect(probed.connections.map(({ statements }) => statements)).toEqual(
      viewed.connections.map(({ statements: [begin, ...rest] }) => [begin, jobQueueLimit, ...rest]),
    )
    expect(probed.query).toHaveBeenCalledTimes(
      probed.connections.flatMap(({ statements }) => statements).length,
    )
    // Every read worked, so every connection went back to the pool.
    for (const { release } of [...probed.connections, ...viewed.connections]) {
      expect(release).toHaveBeenCalledExactlyOnceWith()
    }
  })

  it('has PostgreSQL end a job-queue read stalled behind a lock on articles before the health limit, closing its connection', async () => {
    vi.useFakeTimers()
    // A read that answers late is slow; one that stalls is ended before the check stops waiting.
    expect(defaultHealthSlowMs).toBeLessThan(jobQueueProbeStatementTimeoutMs)
    expect(jobQueueProbeStatementTimeoutMs).toBeLessThan(defaultHealthTimeoutMs)
    const { logger, records } = silentLogger()
    const { connections, jobConnections, pool, query } = answeringPool()
    const answer = query.getMockImplementation()!
    let lockHeldMs = Number.POSITIVE_INFINITY
    // Another session holds `articles`. As PostgreSQL does, every read of it waits for the lock for
    // `lockHeldMs`, and is cancelled (57014) once it has waited as long as its statement timeout
    // allows: the one its own message sets, or else its transaction's. Without one it waits for
    // good.
    query.mockImplementation((text, values, transactionLimitMs) => {
      if (!/\bFROM articles\b/.test(text)) return answer(text, values)
      const limitMs = Number(
        /statement_timeout = '(\d+)ms'/.exec(text)?.[1] ?? transactionLimitMs ?? Infinity,
      )
      return new Promise((resolve, reject) => {
        if (lockHeldMs < limitMs) setTimeout(() => resolve(answer(text, values)), lockHeldMs)
        else if (limitMs < Infinity) setTimeout(() => reject(statementCanceled()), limitMs)
      })
    })
    const check = () =>
      checkHealth(healthProbesFor({ pool, repository: new PostgresContentRepository(pool) }), {
        elapsed: () => Date.now(),
        logger,
      })

    const stalled = check()
    await vi.advanceTimersByTimeAsync(jobQueueProbeStatementTimeoutMs - 1)
    const [contentRead, deadLetters] = jobConnections()
    expect(contentRead?.statements.slice(0, 2)).toEqual(['BEGIN', jobQueueLimit])
    expect(contentRead?.release).not.toHaveBeenCalled()
    // The dead letters do not read articles: that read worked, and its connection went back.
    expect(deadLetters?.release).toHaveBeenCalledExactlyOnceWith()
    await vi.advanceTimersByTimeAsync(1)
    // PostgreSQL ended the read half a second before the health limit, and the probe closed its
    // connection then, so repeated checks cannot use the pool up.
    expect(contentRead?.release).toHaveBeenCalledExactlyOnceWith(true)
    const report = await stalled

    // Nothing is left checked out: each connection went back or was closed, once.
    for (const { release } of connections) expect(release).toHaveBeenCalledOnce()
    expect(report.status).toBe('down')
    expect(report.checks).toMatchObject({
      database: { durationMs: databaseProbeStatementTimeoutMs, reason: 'timeout', status: 'down' },
      jobQueue: { durationMs: jobQueueProbeStatementTimeoutMs, reason: 'timeout', status: 'down' },
      search: { status: 'up' },
    })
    expect(
      records
        .map(({ check, level, message }) => [check, level, message])
        .sort(([left], [right]) => String(left).localeCompare(String(right))),
    ).toEqual([
      ['database', 'warn', 'health.check.timeout'],
      ['jobQueue', 'warn', 'health.check.timeout'],
    ])

    // A lock let go within the limit only makes the job queue slow.
    lockHeldMs = 1_200
    const slowed = check()
    await vi.advanceTimersByTimeAsync(lockHeldMs)
    const slow = await slowed

    expect(jobConnections()).toHaveLength(4)
    for (const { release } of jobConnections().slice(2)) {
      expect(release).toHaveBeenCalledExactlyOnceWith()
    }
    expect(slow.checks.jobQueue).toEqual({ durationMs: 1_200, reason: 'slow', status: 'degraded' })
  })

  it('closes the connection of a job-queue read still running when the health check stops waiting, leaving the site’s verdict to the database', async () => {
    vi.useFakeTimers()
    const { logger, records } = silentLogger()
    const { jobConnections, pool, query } = answeringPool()
    const answer = query.getMockImplementation()!
    // A read only the job queue makes that never answers, as when PostgreSQL's cancel cannot reach
    // the site: it runs until its connection is closed, and pg then fails it.
    query.mockImplementation((text, values) =>
      text.startsWith('SELECT * FROM publishing_jobs')
        ? new Promise(() => undefined)
        : answer(text, values),
    )

    const checking = checkHealth(
      healthProbesFor({ pool, repository: new PostgresContentRepository(pool) }),
      { elapsed: () => Date.now(), logger },
    )
    await vi.advanceTimersByTimeAsync(defaultHealthTimeoutMs - 1)
    const [contentRead] = jobConnections()
    expect(contentRead?.release).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    const report = await checking

    expect(contentRead?.release).toHaveBeenCalledExactlyOnceWith(true)
    // Only the job queue is down. Whether the site is down is the database check's to say.
    expect(report.status).toBe('degraded')
    expect(report.checks).toMatchObject({
      database: { status: 'up' },
      jobQueue: { durationMs: defaultHealthTimeoutMs, reason: 'timeout', status: 'down' },
      search: { status: 'up' },
    })
    expect(records).toEqual([
      expect.objectContaining({ check: 'jobQueue', message: 'health.check.timeout' }),
    ])
  })

  it('stops waiting for the job queue’s connection when its check stops, and gives back unused the one that comes later', async () => {
    const { connect, connections, pool } = answeringPool()
    const opening = connect.getMockImplementation()!
    const opened: (() => void)[] = []
    connect.mockImplementation(
      () =>
        new Promise((resolve) => {
          opened.push(() => resolve(opening()))
        }),
    )
    const stop = new AbortController()

    const reading = healthProbesFor({
      pool,
      repository: new PostgresContentRepository(pool),
    }).jobQueue!.run(stop.signal)
    stop.abort()

    // The pool has granted nothing, and the probe does not wait for it.
    await expect(reading).rejects.toBe(stop.signal.reason)
    // Its content read and its dead letters waited on one request between them.
    expect(opened).toHaveLength(1)
    for (const open of opened) open()
    // The connection that request brings goes back to the pool without a statement.
    await vi.waitFor(() => expect(connections[0]?.release).toHaveBeenCalledExactlyOnceWith())
    expect(connections).toEqual([expect.objectContaining({ statements: [] })])
  })

  it('gives up the job queue’s other read when one is refused, closing its connection stuck in BEGIN before the probe settles', async () => {
    vi.useFakeTimers()
    const { logger, records } = silentLogger()
    const { connections, pool, query } = answeringPool()
    const answer = query.getMockImplementation()!
    let begun = 0
    query.mockImplementation((text, values) => {
      // The content read, which takes the first connection, is stuck in its BEGIN, before it sets
      // its limit: PostgreSQL would never end it.
      if (text === 'BEGIN' && (begun += 1) === 1) return new Promise(() => undefined)
      // The dead letters are refused at once.
      if (deadLetterRead.test(text)) return Promise.reject(permissionDenied('outbox_events'))
      return answer(text, values)
    })

    const report = await checkHealth(jobQueueAlone(pool), { elapsed: () => Date.now(), logger })

    // No time passed: the probe settled on the refusal, and by then neither read held its
    // connection.
    const [contentRead, deadLetters] = connections
    expect(contentRead?.statements).toEqual(['BEGIN'])
    expect(contentRead?.release).toHaveBeenCalledExactlyOnceWith(true)
    expect(deadLetters?.statements.at(-1)).toMatch(deadLetterRead)
    expect(deadLetters?.release).toHaveBeenCalledExactlyOnceWith(true)
    expect(report.checks.jobQueue).toEqual({ durationMs: 0, reason: 'unavailable', status: 'down' })
    expect(records).toEqual([
      expect.objectContaining({
        check: 'jobQueue',
        error: expect.objectContaining({ code: '42501' }),
        message: 'health.check.failed',
      }),
    ])
    // Nothing else is released later: each connection went exactly once.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(connections).toHaveLength(2)
    for (const { release } of connections) expect(release).toHaveBeenCalledOnce()
  })

  it('gives up the job queue’s other read when PostgreSQL ends one at its limit, closing a stalled connection before the health limit', async () => {
    vi.useFakeTimers()
    const { logger, records } = silentLogger()
    const { connections, pool, query } = answeringPool()
    const answer = query.getMockImplementation()!
    query.mockImplementation((text, values, transactionLimitMs) => {
      // The dead letters' connection stalls, as when PostgreSQL's cancel cannot reach the site.
      if (deadLetterRead.test(text)) return new Promise(() => undefined)
      if (!/\bFROM articles\b/.test(text)) return answer(text, values)
      // Another session holds `articles` for good: PostgreSQL cancels the read at its limit.
      return new Promise((_resolve, reject) => {
        setTimeout(() => reject(statementCanceled()), transactionLimitMs)
      })
    })

    const checking = checkHealth(jobQueueAlone(pool), { elapsed: () => Date.now(), logger })
    await vi.advanceTimersByTimeAsync(jobQueueProbeStatementTimeoutMs - 1)
    for (const { release } of connections) expect(release).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    const report = await checking

    // PostgreSQL ended the content read at 1,500 ms. The probe settled then, and had closed the
    // dead letters' connection by that time instead of leaving it checked out.
    const [contentRead, deadLetters] = connections
    expect(contentRead?.statements).toContain('SELECT * FROM articles ORDER BY id')
    expect(contentRead?.release).toHaveBeenCalledExactlyOnceWith(true)
    expect(deadLetters?.statements.at(-1)).toMatch(deadLetterRead)
    expect(deadLetters?.release).toHaveBeenCalledExactlyOnceWith(true)
    expect(report.checks.jobQueue).toEqual({
      durationMs: jobQueueProbeStatementTimeoutMs,
      reason: 'timeout',
      status: 'down',
    })
    expect(records).toEqual([
      expect.objectContaining({ check: 'jobQueue', message: 'health.check.timeout' }),
    ])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(connections).toHaveLength(2)
    for (const { release } of connections) expect(release).toHaveBeenCalledOnce()
  })

  it('leaves one connection request at most on a saturated pool, however many job-queue checks time out, and gives it back unused when the pool frees', async () => {
    vi.useFakeTimers()
    // The application's pool sets no time limit on a connection request: one that pg-pool queued
    // stays queued until the pool frees.
    const pool = new Pool({ Client: InstantClient as unknown as new () => ClientBase, max: 1 })
    const holder = await pool.connect()
    const { logger } = silentLogger()
    const check = () => checkHealth(jobQueueAlone(pool), { elapsed: () => Date.now(), logger })

    for (let round = 0; round < 5; round += 1) {
      const checking = check()
      await vi.advanceTimersByTimeAsync(defaultHealthTimeoutMs)
      expect((await checking).checks.jobQueue).toEqual({
        durationMs: defaultHealthTimeoutMs,
        reason: 'timeout',
        status: 'down',
      })
      // pg-pool keeps the request it queued; the checks that gave up added no other.
      expect(pool.waitingCount).toBe(1)
    }
    vi.useRealTimers()

    holder.release()
    // No read waits for that request any more, so its connection goes back unused.
    await vi.waitFor(() => expect([pool.waitingCount, pool.idleCount]).toEqual([0, 1]))
    expect((await check()).checks.jobQueue).toMatchObject({ status: 'up' })
    expect([pool.waitingCount, pool.idleCount, pool.totalCount]).toEqual([0, 1, 1])
    await pool.end()
  })

  it('reports a stale, failed, off-target or never-run backup and drill as degraded, never down', async () => {
    const { logger, records } = silentLogger()
    const clock = { now: () => now }
    const check = async (runs: readonly Record<string, unknown>[]) => {
      const { pool } = answeringPool(runs)
      return checkHealth(
        healthProbesFor({ pool, repository: new PostgresContentRepository(pool) }, clock),
        { elapsed: () => 0, logger },
      )
    }

    const never = await check([])
    const stale = await check(runRows(now, 40 * 24 * hour))
    const [backupRow, drillRow] = runRows(now, hour)
    const failed = await check([
      { ...backupRow, failure_reason: 'missing_object', outcome: 'failed' },
      { ...drillRow, failure_reason: 'rpo_exceeded', outcome: 'failed' },
    ])
    const lost = await check([{ ...drillRow, failure_reason: 'export_invalid', outcome: 'failed' }])
    // Finished within the recovery point target, but started, and took its snapshot, before it.
    const straddling = await check([
      {
        ...backupRow,
        finished_at: new Date(now.valueOf() - (23 * hour + 50 * minute)),
        started_at: new Date(now.valueOf() - (24 * hour + 10 * minute)),
      },
      drillRow!,
    ])

    expect(records).toEqual([])
    for (const report of [never, stale, failed, lost, straddling]) {
      expect(report.status).toBe('degraded')
      expect(report.checks.database.status).toBe('up')
    }
    expect(straddling.checks).toMatchObject({
      backup: { ageMs: 24 * hour + 10 * minute, reason: 'stale', status: 'degraded' },
      restoreDrill: { ageMs: hour, status: 'up' },
    })
    expect(never.checks).toMatchObject({
      backup: { reason: 'never_run', status: 'degraded' },
      restoreDrill: { reason: 'never_run', status: 'degraded' },
    })
    expect(never.checks.backup).not.toHaveProperty('ageMs')
    // A backup is aged from when it started, a drill from when it finished.
    expect(stale.checks).toMatchObject({
      backup: { ageMs: 40 * 24 * hour + minute, reason: 'stale', status: 'degraded' },
      restoreDrill: { ageMs: 40 * 24 * hour, reason: 'stale', status: 'degraded' },
    })
    expect(failed.checks).toMatchObject({
      backup: { ageMs: hour + minute, reason: 'last_run_failed', status: 'degraded' },
      restoreDrill: { ageMs: hour, reason: 'targets_missed', status: 'degraded' },
    })
    expect(lost.checks).toMatchObject({
      backup: { reason: 'never_run', status: 'degraded' },
      restoreDrill: { reason: 'last_run_failed', status: 'degraded' },
    })
    // The public report carries only status, reason, the probe's duration and the run's age.
    for (const report of [never, stale, failed, lost]) {
      for (const result of [report.checks.backup, report.checks.restoreDrill]) {
        expect(
          Object.keys(result).every((key) =>
            ['ageMs', 'durationMs', 'reason', 'status'].includes(key),
          ),
        ).toBe(true)
      }
    }
    expect(JSON.stringify(failed)).not.toMatch(/missing_object|rpo_exceeded|started|finished/)
  })

  it('times both recovery checks out on one stalled read, and gives that read up once both have', async () => {
    vi.useFakeTimers()
    const { logger, records } = silentLogger()
    const { pool } = answeringPool()
    const signals: AbortSignal[] = []
    const stalled: OperationRunStore = {
      latest: vi.fn((signal?: AbortSignal) => {
        if (signal) signals.push(signal)
        return new Promise<never>(() => undefined)
      }),
      record: vi.fn(),
    }

    const checking = checkHealth(
      healthProbesFor(
        { pool, repository: new PostgresContentRepository(pool) },
        undefined,
        stalled,
      ),
      { elapsed: () => Date.now(), logger },
    )
    await vi.advanceTimersByTimeAsync(defaultHealthTimeoutMs - 1)
    expect(signals.map(({ aborted }) => aborted)).toEqual([false])
    await vi.advanceTimersByTimeAsync(1)
    const report = await checking

    expect(stalled.latest).toHaveBeenCalledOnce()
    expect(signals.map(({ aborted }) => aborted)).toEqual([true])
    expect(report.checks).toMatchObject({
      backup: { durationMs: defaultHealthTimeoutMs, reason: 'timeout', status: 'down' },
      database: { status: 'up' },
      restoreDrill: { durationMs: defaultHealthTimeoutMs, reason: 'timeout', status: 'down' },
    })
    expect(report.status).toBe('degraded')
    expect(records.map(({ check, message }) => [check, message])).toEqual([
      ['backup', 'health.check.timeout'],
      ['restoreDrill', 'health.check.timeout'],
    ])
  })

  it('gives up the runs read of a stalled database before the health limit, closing its connection', async () => {
    vi.useFakeTimers()
    const { logger, records } = silentLogger()
    const { pool, release, runReads } = answeringPool([], () => new Promise(() => undefined))

    const checking = checkHealth(
      healthProbesFor({ pool, repository: new PostgresContentRepository(pool) }),
      { elapsed: () => Date.now(), logger },
    )
    await vi.advanceTimersByTimeAsync(latestRunsTimeoutMs)
    const report = await checking

    expect(runReads()).toHaveLength(1)
    expect(release).toHaveBeenCalledWith(true)
    expect(report.checks).toMatchObject({
      backup: { durationMs: latestRunsTimeoutMs, reason: 'timeout', status: 'down' },
      database: { status: 'up' },
      restoreDrill: { durationMs: latestRunsTimeoutMs, reason: 'timeout', status: 'down' },
    })
    expect(records).toEqual([
      expect.objectContaining({ check: 'backup', level: 'warn', message: 'health.check.timeout' }),
      expect.objectContaining({ check: 'restoreDrill', message: 'health.check.timeout' }),
    ])
  })

  it('reports a latest run that cannot be read back as unavailable, for its own check only', async () => {
    const { logger, records } = silentLogger()
    const [backupRow, drillRow] = runRows(now, hour)
    const later = ['a', 'code', 'from', 'a', 'later', 'release'].join('_')
    const { pool } = answeringPool([
      backupRow!,
      { ...drillRow, failure_reason: later, outcome: 'failed' },
    ])

    const report = await checkHealth(
      healthProbesFor(
        { pool, repository: new PostgresContentRepository(pool) },
        { now: () => now },
      ),
      { elapsed: () => 0, logger },
    )

    expect(report.status).toBe('degraded')
    expect(report.checks.backup).toEqual({ ageMs: hour + minute, durationMs: 0, status: 'up' })
    expect(report.checks.restoreDrill).toEqual({
      durationMs: 0,
      reason: 'unavailable',
      status: 'down',
    })
    expect(records).toEqual([
      expect.objectContaining({
        check: 'restoreDrill',
        error: expect.objectContaining({ name: 'OperationRunError' }),
        message: 'health.check.failed',
      }),
    ])
    expect(JSON.stringify([report, records])).not.toContain(later)
  })

  it('still shows the job view when its backup and drill cannot be read, saying so', async () => {
    const { logger, records } = silentLogger()
    const [backupRow, drillRow] = runRows(now, hour)
    const runtime = (pool: Pool) => ({
      pool,
      repository: new InMemoryContentRepository(),
      workspace: { publicationSettings: async () => ({ ownerTimeZone: 'UTC' }) },
    })
    const missing = answeringPool([], async () => {
      throw Object.assign(new Error('relation "operation_runs" does not exist'), { code: '42P01' })
    })
    const unreadable = answeringPool([{ ...backupRow, outcome: 'paused' }, drillRow!])

    const failed = await ownerJobViewFor(runtime(missing.pool) as never, { logger, now })
    const partly = await ownerJobViewFor(runtime(unreadable.pool) as never, { now })

    expect(failed.view.counts['needs-attention']).toBe(0)
    expect(failed.recovery?.backup).toMatchObject({
      finding: 'unavailable',
      lastRun: null,
      summary: 'The site could not read its record of the last backup.',
    })
    expect(failed.recovery?.restoreDrill).toMatchObject({
      finding: 'unavailable',
      lastRun: null,
      summary: 'The site could not read its record of the last restore drill.',
    })
    expect(records).toEqual([
      expect.objectContaining({ level: 'error', message: 'owner.jobs.recovery.failed' }),
    ])
    expect(partly.recovery?.backup).toMatchObject({ finding: 'unavailable', lastRun: null })
    expect(partly.recovery?.restoreDrill).toMatchObject({ finding: null, title: 'Restore drill' })
  })

  it('checks the runtime the application selected', async () => {
    const repository = new InMemoryContentRepository()
    selectedRuntime.mockReturnValueOnce({ pool: null, repository })

    const probes = resolveHealthProbes()

    expect(probes.search).toBeNull()
    expect(probes.email).toMatchObject({ mode: 'development', run: expect.any(Function) })
    expect((await checkHealth(probes, silentLogger())).status).toBe('ok')
  })

  it('reports every check that needs the runtime as misconfigured when its configuration is wrong', async () => {
    selectedRuntime.mockImplementationOnce(() => {
      throw new OwnerConfigurationError('The owner workspace requires PostgreSQL.')
    })
    const { logger, records } = silentLogger()

    const report = await checkHealth(resolveHealthProbes(), { logger })

    expect(report.status).toBe('down')
    expect(report.checks).toMatchObject({
      backup: { reason: 'misconfigured', status: 'down' },
      database: { reason: 'misconfigured', status: 'down' },
      email: { status: 'not_configured' },
      jobQueue: { reason: 'misconfigured', status: 'down' },
      restoreDrill: { reason: 'misconfigured', status: 'down' },
      search: { reason: 'misconfigured', status: 'down' },
    })
    expect(records[0]).toMatchObject({
      check: 'database',
      error: {
        cause: expect.objectContaining({ message: 'The owner workspace requires PostgreSQL.' }),
        name: 'HealthCheckConfigurationError',
      },
    })
  })

  it('knows a configuration error by its code, as one from another copy of the module carries', async () => {
    selectedRuntime.mockImplementationOnce(() => {
      throw Object.assign(new Error('Media storage requires both bucket and region.'), {
        code: 'owner_configuration',
      })
    })

    const report = await checkHealth(resolveHealthProbes(), silentLogger())

    expect(report.checks.database).toMatchObject({ reason: 'misconfigured', status: 'down' })
  })

  it('reports those checks as unavailable when the runtime fails for another reason', async () => {
    selectedRuntime.mockImplementationOnce(() => {
      throw new Error('the pool could not be created')
    })

    const report = await checkHealth(resolveHealthProbes(), silentLogger())

    expect(report.checks.database).toMatchObject({ reason: 'unavailable', status: 'down' })
    expect(report.checks.search).toMatchObject({ reason: 'unavailable', status: 'down' })
  })
})

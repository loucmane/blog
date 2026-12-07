import { randomUUID } from 'node:crypto'
import { Duplex } from 'node:stream'

import { Client, type ClientConfig, Pool, type PoolClient } from 'pg'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  checkHealth,
  defaultHealthTimeoutMs,
  type HealthCheckName,
  type HealthCheckResult,
} from '../observability/health'
import { createLogger } from '../observability/logger'
import {
  databaseProbeStatementTimeoutMs,
  healthProbesFor,
  jobQueueProbeStatementTimeoutMs,
} from '../observability/runtime'
import { applyContentMigrations, readContentMigrations } from './migrations'
import { PostgresContentRepository } from './postgres-content-repository'

const databaseUrl = process.env.TASK42_DATABASE_URL
if (!databaseUrl) throw new Error('TASK42_DATABASE_URL is required for health probe integration')

/** The checks these cases probe. Every other check is not configured. */
type ProbedCheck = 'database' | 'jobQueue'

/** A health check's results, and each line it logged, parsed. */
interface Checked {
  readonly checks: Readonly<Record<HealthCheckName, HealthCheckResult>>
  readonly logged: readonly Record<string, unknown>[]
}

/** PostgreSQL's statement timer and the check's clock are separate clocks: allow this much early. */
const earlyMs = 50
/**
 * How often, and for how long, to look for a probe's read waiting for the lock. On a connection
 * already open, the read gets there a few milliseconds after the check starts, and waits about
 * 1.5 s.
 */
const reaching = { interval: 20, timeout: 1_000 }
/** How long PostgreSQL may take to end a read it cancelled, and to drop that read's session. */
const settling = { interval: 100, timeout: 5_000 }
/**
 * How long each cleanup step may run before it is reported and the next one runs. Ending a pool
 * waits for every client it handed out, so a client never given back would hang it.
 */
const cleanupStepMs = 10_000
/**
 * The limits of the cleanup session (`dropSchema`). PostgreSQL ends each of its statements within
 * `statementMs`, and each wait for a lock within `lockMs` (55P03), before `cleanupStepMs` would
 * stop waiting for it. pg gives up a connection attempt after `connectMs`.
 */
const cleanupLimits = { connectMs: 5_000, lockMs: 2_000, statementMs: 5_000 }
/** How often, and for how long, the cleanup looks for the app sessions it ended to be gone. */
const sessionsGone = { interval: 100, timeout: 5_000 }
/**
 * The limits of the test's own sessions (`FixturePool`), whose statements take milliseconds.
 * PostgreSQL ends each statement within `statementMs`, and each wait for a lock within `lockMs`
 * (55P03), the shorter. pg gives up opening a connection, or waiting for the pool's one
 * connection, after `connectMs`. All are under `cleanupStepMs`, so a statement of theirs that
 * stalls ends before the cleanup would stop waiting for it.
 */
const fixtureLimits = { connectMs: 5_000, lockMs: 3_000, statementMs: 5_000 }

/** The clients a pool has checked out and idle, and the requests waiting for one. */
function poolState(pool: Pool) {
  return {
    checkedOut: pool.totalCount - pool.idleCount,
    idle: pool.idleCount,
    waiting: pool.waitingCount,
  }
}

/**
 * A check of a read that PostgreSQL ended at the read's statement limit, and not one the check
 * stopped waiting for. Both are down with `timeout`, but they log differently. The check's own
 * timer logs its limit (`timeoutMs`) and no error. A probe that ends first logs its own error, a
 * `TimeoutError`, which these probes raise only for PostgreSQL's 57014 (`readAsReaderPages`,
 * `withTransactionLimits`). The check took at least the read's statement limit, and less than its
 * own.
 */
function expectEndedByPostgres(
  checked: Checked,
  name: ProbedCheck,
  limitMs: number,
  label: string,
): void {
  const result = checked.checks[name]
  expect(result, label).toMatchObject({ reason: 'timeout', status: 'down' })
  const lines = checked.logged.filter((line) => line.check === name)
  expect(lines, label).toEqual([
    expect.objectContaining({
      error: expect.objectContaining({ name: 'TimeoutError' }),
      message: 'health.check.timeout',
    }),
  ])
  expect(lines[0], label).not.toHaveProperty('timeoutMs')
  expect(result.durationMs, label).toBeGreaterThanOrEqual(limitMs - earlyMs)
  expect(result.durationMs, label).toBeLessThan(defaultHealthTimeoutMs)
}

/**
 * Runs one cleanup step, and fails it when it is still running after `stepMs`, so the steps after
 * it still run. Failing it only stops the wait, so a step also bounds its own work (`dropSchema`,
 * `closeFixturePool`). A step given up may still fail later; that failure is not unhandled.
 */
async function cleanupStep(
  label: string,
  step: () => Promise<unknown>,
  stepMs: number,
): Promise<void> {
  const running = Promise.resolve().then(step)
  running.catch(() => undefined)
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Cleanup: ${label} did not finish within ${stepMs} ms.`)),
      stepMs,
    )
  })
  try {
    await Promise.race([running, late])
  } finally {
    clearTimeout(timer)
  }
}

/** A cleanup: its steps, each run with `cleanupStep`, and the failures they reported. */
class Cleanup {
  /** Each failure, in order. */
  readonly failures: unknown[] = []

  /**
   * Each step may run for `stepMs`. A case passes less to make the cleanup give up on a step that
   * PostgreSQL would still end, as it would on a database that no longer answers.
   */
  constructor(readonly stepMs = cleanupStepMs) {}

  /** Runs `step`, and keeps its failure. True when it finished in time. */
  async attempt(label: string, step: () => Promise<unknown>): Promise<boolean> {
    try {
      await cleanupStep(label, step, this.stepMs)
      return true
    } catch (error) {
      this.failures.push(error)
      return false
    }
  }
}

/** The application_name of the session that drops `schema`. */
function cleanupSessionName(schema: string): string {
  return `${schema}_cleanup`
}

/**
 * Drops `schema` on a session of its own, once no app session of it is connected: a client never
 * given back keeps its session, which may hold the schema's tables, so the drop would wait for it.
 *
 * - The app sessions still connected are ended, and the drop runs once a look at pg_stat_activity
 *   finds none. `pg_terminate_backend` only sends the signal, so its result is not the check. A
 *   session still connected after `sessionsGone.timeout` fails that step, by pid.
 * - PostgreSQL bounds each statement of the session (`cleanupLimits`), so even with a session
 *   still there, the drop fails at the lock limit (55P03) rather than wait for it.
 * - The session is a client of its own, not a pool's, so no pool waits for it. pg's `end()`
 *   closes its socket at once when a statement still runs, and when even that does not finish,
 *   the socket is destroyed. No connection of it stays open once this returns.
 */
async function dropSchema(schema: string, cleanup: Cleanup): Promise<void> {
  const session = new Client({
    application_name: cleanupSessionName(schema),
    connectionString: databaseUrl,
    connectionTimeoutMillis: cleanupLimits.connectMs,
    lock_timeout: cleanupLimits.lockMs,
    statement_timeout: cleanupLimits.statementMs,
  })
  // An error no statement reports, such as the server ending the session, is a failure too.
  session.on('error', (error) => {
    cleanup.failures.push(error)
  })
  // A session that could not open runs no statement: it would only wait for a connection.
  if (await cleanup.attempt('opening the cleanup session', () => session.connect())) {
    await cleanup.attempt('ending the app sessions still connected', () =>
      session.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
         WHERE application_name = $1 AND datname = current_database() AND pid <> pg_backend_pid()`,
        [schema],
      ),
    )
    await cleanup.attempt('waiting for the app sessions to go', () =>
      vi.waitFor(async () => {
        const { rows } = await session.query<{ pid: number }>(
          `SELECT pid FROM pg_stat_activity
           WHERE application_name = $1 AND datname = current_database() AND pid <> pg_backend_pid()`,
          [schema],
        )
        if (rows.length > 0) {
          const pids = rows.map(({ pid }) => pid).join(', ')
          throw new Error(
            `Cleanup: the app sessions ${pids} were still connected ${sessionsGone.timeout} ms after pg_terminate_backend.`,
          )
        }
      }, sessionsGone),
    )
    await cleanup.attempt('dropping the schema', () =>
      session.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`),
    )
  }
  if (!(await cleanup.attempt('ending the cleanup session', () => session.end()))) {
    session.connection.stream.destroy()
  }
}

/**
 * pg's Client, for a fixture pool to make its connections with (pg-pool 3.14.0, `index.js:95` and
 * `:241`). `open` holds the client from the moment the pool makes it, before its startup, until
 * its socket closes. When the startup fails, the socket is destroyed: pg and pg-pool clear their
 * connection timers and drop the client, but leave its socket open until the server closes it
 * (pg 8.22.0, `lib/client.js:395-406`; pg-pool, `index.js:266-284`).
 */
function trackedClient(open: Set<Client>) {
  return class TrackedClient extends Client {
    constructor(config?: string | ClientConfig) {
      super(config)
      open.add(this)
      this.once('end', () => open.delete(this))
    }

    // pg-pool connects each client with a callback (`index.js:266`). The promise form, which it
    // does not use, is left as pg has it.
    override connect(): Promise<Client>
    override connect(callback: (error: Error | null) => void): void
    override connect(callback?: (error: Error | null) => void): Promise<Client> | void {
      if (!callback) return super.connect()
      super.connect((error: Error | null) => {
        if (error) this.connection.stream.destroy()
        callback(error)
      })
    }
  }
}

/**
 * A pool of one connection for the test's own statements, not the app's: creating schemas,
 * holding locks, and reading pg_locks and pg_stat_activity. PostgreSQL bounds each statement
 * (`fixtureLimits`). The pool keeps each connection it makes, from before its startup, until that
 * connection closes (`trackedClient`), so `closeFixturePool` can wait for every one to close, and
 * destroy any that does not. Ending the pool fails each request still waiting for its connection.
 */
class FixturePool extends Pool {
  /** The connections the pool made that have not closed yet. */
  readonly open: Set<Client>

  /**
   * `role` names the pool in cleanup failures. Its sessions carry `applicationName`. It connects
   * to the test's database, or to `connection`, for a case that runs without PostgreSQL.
   */
  constructor(
    readonly role: string,
    readonly applicationName: string,
    connection: ClientConfig = { connectionString: databaseUrl },
  ) {
    const open = new Set<Client>()
    super({
      ...connection,
      application_name: applicationName,
      Client: trackedClient(open),
      connectionTimeoutMillis: fixtureLimits.connectMs,
      lock_timeout: fixtureLimits.lockMs,
      max: 1,
      statement_timeout: fixtureLimits.statementMs,
    })
    this.open = open
  }

  /**
   * Ends the pool, and fails each request still waiting for its connection, a statement's or a
   * checkout's. Once a pool is ending, pg-pool hands its connection to none of them, and fails
   * each only when `connectMs` has passed since it asked (pg-pool 3.14.0, `index.js:133-145` and
   * `:211-231`), which may be after the teardown has returned.
   */
  override end(): Promise<void>
  override end(callback: () => void): void
  override end(callback?: () => void): Promise<void> | void {
    const ended = callback ? super.end(callback) : super.end()
    // pg-pool's queue of those requests (`index.js:105`), which its types leave out.
    const queued = this as unknown as { _pendingQueue: { callback: (error: Error) => void }[] }
    for (const request of queued._pendingQueue.splice(0)) {
      request.callback(
        new Error(`The ${this.role} pool ended while this request waited for its connection.`),
      )
    }
    return ended
  }

  /** Resolves once every connection the pool made has closed. */
  async closed(): Promise<void> {
    await Promise.all(
      [...this.open].map((client) => new Promise((resolve) => client.once('end', resolve))),
    )
  }
}

/**
 * Closes a fixture pool. It ends the pool, which fails each request still waiting for the pool's
 * connection (`FixturePool.end`), then waits for each connection the pool made to close: pg's
 * `end()` returns once no client is handed out, before the idle connections have closed.
 * PostgreSQL closes a connection only once its session has exited, so that session is then gone
 * from pg_stat_activity. A statement of the pool that stalls ends at the fixture's limits, within
 * the step. If the step still does not finish, as on a database that no longer answers, every
 * connection still open is destroyed, which fails the statements running on it. Either way, no
 * connection of the pool is open, and no statement or checkout of it is pending, once this
 * returns.
 */
async function closeFixturePool(fixture: FixturePool, cleanup: Cleanup): Promise<void> {
  const label = `the ${fixture.role} pool`
  const finished = await cleanup.attempt(`closing ${label}`, async () => {
    // A case may have closed it already, and a pool ends only once.
    if (!fixture.ending) await fixture.end()
    await fixture.closed()
  })
  if (finished) return
  for (const client of fixture.open) client.connection.stream.destroy()
  await cleanup.attempt(`closing ${label} once its connections were destroyed`, () =>
    fixture.closed(),
  )
}

describe('the database and job-queue health probes on PostgreSQL, with articles locked', () => {
  let admin: FixturePool
  let observer: FixturePool
  let pool: Pool
  let pools: Pool[]
  /** The pools for the test's own statements, each closed after the test. */
  let fixtures: FixturePool[]
  let schema: string
  /** The clients a case checked out itself and has not given back. */
  let ownCheckouts: Set<PoolClient>

  /**
   * An application pool on this test's schema, or on `onSchema`, ended after the test. Its
   * sessions carry the schema's name as their application_name, so pg_stat_activity tells them
   * from the test's own.
   */
  function appPool(max: number, onSchema = schema): Pool {
    const created = new Pool({
      application_name: onSchema,
      connectionString: databaseUrl,
      max,
      options: `-c search_path=${onSchema}`,
    })
    // Closing a client returns before its session is gone, so `dropSchema` may end that session
    // first. Its pool then reports it (57P01), as expected.
    created.on('error', (error: Error & { code?: string }) => {
      if (error.code !== '57P01') throw error
    })
    pools.push(created)
    return created
  }

  /**
   * A pool for the test's own statements, closed after the test. Its sessions carry the schema's
   * name and `role` as their application_name, so pg_stat_activity tells them apart.
   */
  function fixturePool(role: string): FixturePool {
    const created = new FixturePool(role, `${schema}_${role}`)
    fixtures.push(created)
    return created
  }

  /** A client of `from` for the case itself. Unless the case gives it back, afterEach closes it. */
  async function checkOut(from: Pool): Promise<PoolClient> {
    const client = await from.connect()
    ownCheckouts.add(client)
    return client
  }

  /**
   * Gives back a client the case checked out, or closes it with `destroy`. One that afterEach has
   * already closed, after the case failed or ran out of time, is left alone.
   */
  function giveBack(client: PoolClient, destroy = false): void {
    if (ownCheckouts.delete(client)) client.release(destroy)
  }

  /**
   * Ends whatever a failed expectation left open on a held client, then gives it back. A client
   * that cannot roll back is closed instead, so it never goes back to its pool mid-transaction.
   */
  async function rollBackAndRelease(client: PoolClient): Promise<void> {
    try {
      await client.query('ROLLBACK')
    } catch (error) {
      giveBack(client, true)
      throw error
    }
    giveBack(client)
  }

  /**
   * Opens connections on `on` until `count` are idle, so the reads of the next check start at once
   * rather than after opening a connection: a read's time is then its statement limit and a few
   * round trips.
   */
  async function openIdleConnections(on: Pool, count: number): Promise<void> {
    const clients = await Promise.all(Array.from({ length: count }, () => checkOut(on)))
    for (const client of clients) giveBack(client)
  }

  beforeEach(async () => {
    schema = `health_probes_${randomUUID().replaceAll('-', '')}`
    pools = []
    fixtures = []
    ownCheckouts = new Set()
    admin = fixturePool('admin')
    // Reads pg_locks and pg_stat_activity outside any transaction, so each read sees the sessions
    // as they are now: inside a transaction, pg_stat_activity keeps giving its first answer.
    observer = fixturePool('observer')
    pool = appPool(4)
    await admin.query(`CREATE SCHEMA "${schema}"`)
    await applyContentMigrations(pool, await readContentMigrations())
  }, 60_000)

  afterEach(async () => {
    // Every step runs, each within `cleanupStepMs`, even when an earlier one failed or hung, so one
    // failure does not skip the rest. The first failure is reported after the last step.
    const cleanup = new Cleanup()
    // A case that failed or ran out of time may still hold a client of its own, the lock holder
    // included: close it, so no pool waits for it and its lock goes with it.
    for (const client of ownCheckouts) client.release(true)
    ownCheckouts.clear()
    await Promise.all(
      pools.map((each, index) =>
        cleanup.attempt(
          `ending app pool ${index + 1}, which waits for each client it handed out`,
          () => each.end(),
        ),
      ),
    )
    // On a session of its own, not the admin pool's, so the admin pool keeps no client for it.
    await dropSchema(schema, cleanup)
    // The admin and observer pools, and any a case made: none of their connections stays open.
    await Promise.all(fixtures.map((fixture) => closeFixturePool(fixture, cleanup)))
    if (cleanup.failures.length > 0) throw cleanup.failures[0]
  }, 60_000)

  /**
   * The health check of `probed` alone, with the probes `healthProbesFor` builds on `on`, and the
   * lines it logged. Every other check is not configured, so each connection `on` hands out goes
   * to a probed read.
   */
  async function check(on: Pool, probed: readonly ProbedCheck[]): Promise<Checked> {
    const logged: Record<string, unknown>[] = []
    const logger = createLogger({
      correlationId: 'health-probes-integration',
      sink: (line) => logged.push(JSON.parse(line)),
    })
    const probes = healthProbesFor(
      { pool: on, repository: new PostgresContentRepository(on) },
      undefined,
      null,
    )
    const report = await checkHealth(
      {
        backup: null,
        database: probed.includes('database') ? probes.database : null,
        email: null,
        jobQueue: probed.includes('jobQueue') ? probes.jobQueue : null,
        restoreDrill: null,
        search: null,
      },
      { logger },
    )
    return { checks: report.checks, logged }
  }

  /**
   * Runs `work` while another session holds `articles` in ACCESS EXCLUSIVE mode, as a stalled
   * migration could. That session is rolled back and given back afterwards, whatever `work` did.
   */
  async function whileArticlesLocked(work: () => Promise<void>): Promise<void> {
    const holder = await checkOut(admin)
    try {
      await holder.query('BEGIN')
      await holder.query(`LOCK TABLE "${schema}".articles IN ACCESS EXCLUSIVE MODE`)
      await work()
    } finally {
      await rollBackAndRelease(holder)
    }
  }

  /**
   * The sessions named `applicationName`, the application's unless given, that wait for a lock on
   * this schema's `articles`.
   */
  async function waitingForArticles(applicationName = schema): Promise<number> {
    const { rows } = await observer.query(
      `SELECT count(*)::int AS waiting FROM pg_locks l
       JOIN pg_stat_activity a ON a.pid = l.pid
       WHERE l.relation = to_regclass($1) AND NOT l.granted AND a.application_name = $2`,
      [`"${schema}".articles`, applicationName],
    )
    return rows[0].waiting
  }

  /** The sessions of `fixture` that pg_stat_activity still lists. */
  async function sessionsOf(fixture: FixturePool): Promise<unknown[]> {
    const { rows } = await observer.query(
      'SELECT pid FROM pg_stat_activity WHERE application_name = $1',
      [fixture.applicationName],
    )
    return rows
  }

  /** The application sessions that run a statement or hold a transaction open. */
  async function busyAppSessions(): Promise<number> {
    const { rows } = await observer.query(
      `SELECT count(*)::int AS busy FROM pg_stat_activity
       WHERE application_name = $1 AND (state = 'active' OR state LIKE 'idle in transaction%')`,
      [schema],
    )
    return rows[0].busy
  }

  /**
   * Waits until PostgreSQL has ended every read the probes gave up: no application session waits
   * for a lock on `articles`, runs a statement or holds a transaction open.
   */
  async function readsEnded(): Promise<void> {
    await vi.waitFor(async () => {
      expect(await waitingForArticles()).toBe(0)
      expect(await busyAppSessions()).toBe(0)
    }, settling)
  }

  /**
   * Starts a statement on `fixture` that waits for the lock on `articles`, and returns once it
   * waits there. `outcome` is what the statement ended with: its error, or 'answered'.
   */
  async function stallOnArticles(fixture: FixturePool): Promise<{ outcome: Promise<unknown> }> {
    // Opened first, so the statement reaches the lock at once.
    await fixture.query('SELECT 1')
    expect(fixture.open.size).toBe(1)
    const outcome = fixture.query(`SELECT count(*) FROM "${schema}".articles`).then(
      () => 'answered',
      (error: unknown) => error,
    )
    await vi.waitFor(
      async () => expect(await waitingForArticles(fixture.applicationName)).toBe(1),
      reaching,
    )
    return { outcome }
  }

  it('ends a database probe stalled behind the lock at its own statement limit, within the check, and leaves no connection, lock wait or transaction behind', async () => {
    await whileArticlesLocked(async () => {
      await openIdleConnections(pool, 1)
      const checking = check(pool, ['database'])
      // The probe's read reaches the lock and waits there.
      await vi.waitFor(async () => expect(await waitingForArticles()).toBe(1), reaching)
      expectEndedByPostgres(await checking, 'database', databaseProbeStatementTimeoutMs, 'database')
      // At once, with the lock still held: PostgreSQL took the read off the lock before it told
      // the probe. Had the check stopped waiting first, the read would still wait here.
      expect(await waitingForArticles(), 'reads waiting for the lock').toBe(0)
      // The probe gave its connection up, and PostgreSQL ended its read.
      await vi.waitFor(() => expect(poolState(pool)).toMatchObject({ checkedOut: 0, waiting: 0 }))
      await readsEnded()
    })
    expect((await check(pool, ['database'])).checks.database).toMatchObject({ status: 'up' })

    // The probe's statement limit ends with its read: the session keeps its own setting.
    const single = appPool(1)
    const session = async () => ({
      pid: (await single.query('SELECT pg_backend_pid() AS pid')).rows[0].pid,
      statementTimeout: (await single.query('SHOW statement_timeout')).rows[0].statement_timeout,
    })
    const before = await session()
    expect(before.statementTimeout).not.toBe(`${databaseProbeStatementTimeoutMs}ms`)
    expect((await check(single, ['database'])).checks.database).toMatchObject({ status: 'up' })
    expect(await session()).toEqual(before)
  }, 60_000)

  it('ends both probes stalled behind the lock at their own statement limits, within the check, three rounds in a row, and leaves the pool clean', async () => {
    await whileArticlesLocked(async () => {
      for (const round of [1, 2, 3]) {
        // One for each read: the database probe's, and the job-queue probe's content and dead
        // letters.
        await openIdleConnections(pool, 3)
        const checking = check(pool, ['database', 'jobQueue'])
        // The database read and the job queue's content read reach the lock and wait there.
        await vi.waitFor(async () => expect(await waitingForArticles()).toBe(2), reaching)
        const checked = await checking
        expectEndedByPostgres(
          checked,
          'database',
          databaseProbeStatementTimeoutMs,
          `database, round ${round}`,
        )
        expectEndedByPostgres(
          checked,
          'jobQueue',
          jobQueueProbeStatementTimeoutMs,
          `job queue, round ${round}`,
        )
        expect(await waitingForArticles(), `reads waiting for the lock, round ${round}`).toBe(0)
        // No round leaves a connection, a lock wait or a transaction to the next.
        await vi.waitFor(() => expect(poolState(pool)).toMatchObject({ checkedOut: 0, waiting: 0 }))
        await readsEnded()
      }
    })
    expect((await check(pool, ['database', 'jobQueue'])).checks).toMatchObject({
      database: { status: 'up' },
      jobQueue: { status: 'up' },
    })
  }, 60_000)

  it('gives up the job-queue content read stalled behind the lock as soon as the dead-letter read fails', async () => {
    // The dead-letter read names this column, so it now fails at once (42703). The content read
    // does not name it.
    await admin.query(
      `ALTER TABLE "${schema}".outbox_events RENAME COLUMN dead_lettered_at TO dead_lettered_at_moved`,
    )
    // Two open connections, one held here as a gate. The content read asks first and takes the
    // idle one. The dead-letter read waits for the gate, so it can fail only once the content read
    // waits for the lock.
    const pair = appPool(2)
    await openIdleConnections(pair, 2)
    const gate = await checkOut(pair)
    await whileArticlesLocked(async () => {
      const checking = check(pair, ['jobQueue'])
      await vi.waitFor(async () => {
        expect(await waitingForArticles()).toBe(1)
        expect(pair.waitingCount).toBe(1)
      }, reaching)
      giveBack(gate)
      const { checks, logged } = await checking
      // The dead-letter read's failure ended the probe, before the content read's statement limit.
      expect(checks.jobQueue).toMatchObject({ reason: 'unavailable', status: 'down' })
      expect(logged).toEqual([
        expect.objectContaining({
          check: 'jobQueue',
          error: expect.objectContaining({ code: '42703' }),
          message: 'health.check.failed',
        }),
      ])
      expect(checks.jobQueue.durationMs).toBeLessThan(jobQueueProbeStatementTimeoutMs)
      // Checked at once, not waited for: the probe closes the stalled read's connection before it
      // settles, where the read's own statement limit would close it only later.
      expect(poolState(pair)).toMatchObject({ checkedOut: 0, waiting: 0 })
      // PostgreSQL still ends that read, whose connection was closed while it waited for the lock.
      await readsEnded()
    })
  }, 60_000)

  it('keeps one pending checkout for repeated job-queue probes on a pool with nothing to hand out', async () => {
    const single = appPool(1)
    const held = await checkOut(single)
    try {
      for (const round of [1, 2, 3, 4, 5]) {
        const { jobQueue } = (await check(single, ['jobQueue'])).checks
        expect(jobQueue, `round ${round}`).toMatchObject({ reason: 'timeout', status: 'down' })
        // pg-pool cannot withdraw a request: the probes share one and never add another.
        expect(single.waitingCount, `round ${round}`).toBeLessThanOrEqual(1)
      }
    } finally {
      await rollBackAndRelease(held)
    }
    // The pending request takes the freed client and, with no read waiting for it, gives it back.
    await vi.waitFor(() =>
      expect(poolState(single)).toEqual({ checkedOut: 0, idle: 1, waiting: 0 }),
    )
    expect((await check(single, ['jobQueue'])).checks.jobQueue).toMatchObject({ status: 'up' })
    await vi.waitFor(() =>
      expect(poolState(single)).toEqual({ checkedOut: 0, idle: 1, waiting: 0 }),
    )
  }, 60_000)

  describe('teardown', () => {
    it('ends the app session of a client never given back, gives up a drop another session blocks at the lock limit, and leaves no session behind', async () => {
      // A second schema with one table, which this case drops with `dropSchema` itself.
      const other = `health_probes_${randomUUID().replaceAll('-', '')}`
      await admin.query(`CREATE SCHEMA "${other}" CREATE TABLE held (id int)`)
      const dropped = new Cleanup()
      try {
        // A client of an app pool on that schema, never given back, holds the table in a
        // transaction, as code under test could leave one. Ending its session makes it report
        // 57P01.
        const leaked = await checkOut(appPool(1, other))
        const leakedErrors: Error[] = []
        leaked.on('error', (error) => {
          leakedErrors.push(error)
        })
        // So does a session that is not an app session, as one the cleanup could not end would.
        const blocker = await checkOut(admin)
        for (const client of [leaked, blocker]) {
          await client.query('BEGIN')
          await client.query(`LOCK TABLE "${other}".held IN ACCESS SHARE MODE`)
        }
        const cleanup = new Cleanup()
        const started = performance.now()
        await dropSchema(other, cleanup)
        const tookMs = performance.now() - started
        // The app session was gone before the drop, which PostgreSQL then gave up at the lock
        // limit, well before the cleanup would stop waiting for it.
        expect(cleanup.failures).toEqual([expect.objectContaining({ code: '55P03' })])
        expect(leakedErrors).toContainEqual(expect.objectContaining({ code: '57P01' }))
        expect(tookMs).toBeGreaterThanOrEqual(cleanupLimits.lockMs - earlyMs)
        expect(tookMs).toBeLessThan(cleanupStepMs)
        // Neither the app session nor the cleanup session is still connected.
        const { rows } = await observer.query(
          'SELECT pid, application_name FROM pg_stat_activity WHERE application_name = ANY($1)',
          [[other, cleanupSessionName(other)]],
        )
        expect(rows).toEqual([])
      } finally {
        // Closing the case's clients ends their transactions and locks, so the schema drops.
        for (const client of [...ownCheckouts]) giveBack(client, true)
        await dropSchema(other, dropped)
      }
      expect(dropped.failures).toEqual([])
    }, 60_000)

    it('closes a fixture pool whose statement waits for a lock once PostgreSQL ends the statement at the fixture lock limit, and leaves no session of it behind', async () => {
      const stalled = fixturePool('stalled')
      await whileArticlesLocked(async () => {
        const { outcome } = await stallOnArticles(stalled)
        const cleanup = new Cleanup()
        await closeFixturePool(stalled, cleanup)
        // PostgreSQL ended the statement at the lock limit, with the lock still held, and the
        // connection then closed, well before the cleanup would stop waiting for it.
        expect(cleanup.failures).toEqual([])
        expect(await outcome).toMatchObject({ code: '55P03' })
        expect(stalled.open.size).toBe(0)
        // A connection closes only once its session has exited: none is left, checked at once.
        expect(await sessionsOf(stalled)).toEqual([])
      })
    }, 60_000)

    it('destroys the connection of a fixture pool the cleanup stops waiting for, which fails the statement on it, and PostgreSQL then ends the session at the fixture lock limit', async () => {
      const stalled = fixturePool('stalled')
      const givingUpMs = 1_000
      await whileArticlesLocked(async () => {
        const { outcome } = await stallOnArticles(stalled)
        // A cleanup that stops waiting long before the lock limit, as it would on a database that
        // no longer answers.
        const cleanup = new Cleanup(givingUpMs)
        await closeFixturePool(stalled, cleanup)
        expect(cleanup.failures).toEqual([
          expect.objectContaining({
            message: `Cleanup: closing the stalled pool did not finish within ${givingUpMs} ms.`,
          }),
        ])
        // The connection is closed, and the statement failed with it.
        expect(stalled.open.size).toBe(0)
        expect(await outcome).toMatchObject({ message: 'Connection terminated unexpectedly' })
        // PostgreSQL does not notice a closed connection while its session waits for a lock. The
        // fixture's limit ends that wait, with the lock still held, and the session with it.
        await vi.waitFor(async () => expect(await sessionsOf(stalled)).toEqual([]), {
          interval: 100,
          timeout: fixtureLimits.statementMs,
        })
      })
    }, 60_000)
  })
})

/**
 * PostgreSQL's answer to a startup when it has no connection to spare (53300). PostgreSQL then
 * closes the socket. A peer that does not leaves it open.
 */
const startupRefused = (() => {
  const fields = Buffer.from('SFATAL\0VFATAL\0C53300\0Msorry, too many clients already\0\0')
  const header = Buffer.alloc(5)
  header.write('E')
  header.writeInt32BE(4 + fields.length, 1)
  return Buffer.concat([header, fields])
})()

/**
 * An in-memory socket for a fixture pool's `stream`. Its server answers the startup with
 * `startupRefused`, then never closes it. It has what pg's Connection uses of a socket before the
 * startup (pg 8.22.0, `lib/connection.js:39-64`).
 */
function refusingSocket(): Duplex {
  const socket = new Duplex({
    read() {},
    write(_chunk, _encoding, done) {
      // pg writes only its startup message, which a socket answers on a later turn.
      setImmediate(() => socket.push(startupRefused))
      done()
    },
  })
  return Object.assign(socket, {
    connect: () => process.nextTick(() => socket.emit('connect')),
    setNoDelay: () => socket,
  })
}

/**
 * A plain connection for a fixture pool: each socket is a `refusingSocket`, kept in `sockets`. It
 * has no TLS and none of the test database's settings: with `sslmode` in `TASK42_DATABASE_URL`,
 * pg would ask the socket for TLS first, and take its answer for a failed negotiation (pg 8.22.0,
 * `lib/connection.js:78-89`).
 */
function refusingServer(sockets: Duplex[]): ClientConfig {
  return {
    database: 'refused',
    host: 'localhost',
    port: 5432,
    ssl: false,
    stream: () => {
      const socket = refusingSocket()
      sockets.push(socket)
      return socket
    },
    user: 'refused',
  }
}

describe('a fixture pool whose server refuses its startup and keeps the socket open', () => {
  it('counts the connection from before its startup, destroys its socket once the startup fails, and closes with nothing left open', async () => {
    const sockets: Duplex[] = []
    const refused = new FixturePool('refused', 'refused', refusingServer(sockets))
    const outcome = refused.query('SELECT 1').then(
      () => 'answered',
      (error: unknown) => error,
    )
    // The pool made the connection at once, and its startup has not finished.
    expect(refused.open.size).toBe(1)
    expect(await outcome).toMatchObject({ code: '53300' })
    const cleanup = new Cleanup()
    await closeFixturePool(refused, cleanup)
    // Nothing reported and nothing left open: the socket was destroyed, not left to the peer.
    expect(cleanup.failures).toEqual([])
    expect(refused.open.size).toBe(0)
    expect(sockets.map((socket) => socket.destroyed)).toEqual([true])
  }, 60_000)

  it('fails a statement still waiting for the one connection once the pool ends, so the close returns with both statements settled', async () => {
    const sockets: Duplex[] = []
    const refused = new FixturePool('refused', 'refused', refusingServer(sockets))
    let settled = 0
    // Two at once: the first takes the pool's one connection, and the second waits for it.
    const outcomes = ['SELECT 1', 'SELECT 2'].map((text) =>
      refused
        .query(text)
        .then(
          () => 'answered',
          (error: unknown) => error,
        )
        .finally(() => {
          settled += 1
        }),
    )
    expect(refused.waitingCount).toBe(1)
    const cleanup = new Cleanup()
    await closeFixturePool(refused, cleanup)
    // Checked at once: neither statement is pending, and no request waits for a connection.
    expect(settled).toBe(2)
    expect(refused.waitingCount).toBe(0)
    expect(cleanup.failures).toEqual([])
    expect(refused.open.size).toBe(0)
    expect(await Promise.all(outcomes)).toEqual([
      expect.objectContaining({ code: '53300' }),
      expect.objectContaining({
        message: 'The refused pool ended while this request waited for its connection.',
      }),
    ])
    expect(sockets.map((socket) => socket.destroyed)).toEqual([true])
  }, 60_000)
})

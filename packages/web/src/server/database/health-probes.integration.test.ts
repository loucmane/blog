import { randomUUID } from 'node:crypto'

import { Pool, type PoolClient } from 'pg'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  checkHealth,
  defaultHealthTimeoutMs,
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

/**
 * How late a probe stalled behind the lock may answer: the health check's limit, with room for a
 * loaded host.
 */
const boundMs = defaultHealthTimeoutMs + 500
/** PostgreSQL's statement timer and the check's clock are separate clocks: allow this much early. */
const earlyMs = 50
/** How long PostgreSQL may take to end a read it cancelled, and to drop that read's session. */
const settling = { interval: 100, timeout: 5_000 }

const logger = createLogger({ correlationId: 'health-probes-integration', sink: () => {} })

/**
 * Ends whatever a failed expectation left open on a held client, then gives it back. A client that
 * cannot roll back is closed instead, so it never goes back to its pool mid-transaction.
 */
async function rollBackAndRelease(client: PoolClient): Promise<void> {
  try {
    await client.query('ROLLBACK')
  } catch (error) {
    client.release(true)
    throw error
  }
  client.release()
}

/**
 * A check that gave up a read stalled behind the lock: down with `timeout`, no sooner than the
 * read's statement limit, and within the health check's limit.
 */
function expectTimedOut(result: HealthCheckResult, limitMs: number, label: string): void {
  expect(result, label).toMatchObject({ reason: 'timeout', status: 'down' })
  expect(result.durationMs, label).toBeGreaterThanOrEqual(limitMs - earlyMs)
  expect(result.durationMs, label).toBeLessThan(boundMs)
}

/** The clients a pool has checked out and idle, and the requests waiting for one. */
function poolState(pool: Pool) {
  return {
    checkedOut: pool.totalCount - pool.idleCount,
    idle: pool.idleCount,
    waiting: pool.waitingCount,
  }
}

describe('the database and job-queue health probes on PostgreSQL, with articles locked', () => {
  let admin: Pool
  let observer: Pool
  let pool: Pool
  let pools: Pool[]
  let schema: string

  /**
   * An application pool on this test's schema, ended after the test. Its sessions carry the
   * schema's name as their application_name, so pg_stat_activity tells them from the test's own.
   */
  function appPool(max: number): Pool {
    const created = new Pool({
      application_name: schema,
      connectionString: databaseUrl,
      max,
      options: `-c search_path=${schema}`,
    })
    pools.push(created)
    return created
  }

  beforeEach(async () => {
    schema = `health_probes_${randomUUID().replaceAll('-', '')}`
    pools = []
    admin = new Pool({ connectionString: databaseUrl, max: 1 })
    // Reads pg_locks and pg_stat_activity outside any transaction, so each read sees the sessions
    // as they are now: inside a transaction, pg_stat_activity keeps giving its first answer.
    observer = new Pool({ connectionString: databaseUrl, max: 1 })
    pool = appPool(4)
    await admin.query(`CREATE SCHEMA "${schema}"`)
    await applyContentMigrations(pool, await readContentMigrations())
  }, 60_000)

  afterEach(async () => {
    // Each step runs even when an earlier one failed, so every pool ends and the schema is
    // dropped. The first failure is reported after the last step.
    const failures: unknown[] = []
    const attempt = async (step: () => Promise<unknown>) => {
      try {
        await step()
      } catch (error) {
        failures.push(error)
      }
    }
    for (const each of pools) await attempt(() => each.end())
    await attempt(() => admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`))
    await attempt(() => admin.end())
    await attempt(() => observer.end())
    if (failures.length > 0) throw failures[0]
  }, 60_000)

  /**
   * The health check of `probed` alone, with the probes `healthProbesFor` builds on `on`. Every
   * other check is not configured, so each connection `on` hands out goes to a probed read.
   */
  async function check(on: Pool, probed: readonly ProbedCheck[]) {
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
    return report.checks
  }

  /**
   * Runs `work` while another session holds `articles` in ACCESS EXCLUSIVE mode, as a stalled
   * migration could. That session is rolled back and given back afterwards, whatever `work` did.
   */
  async function whileArticlesLocked(work: () => Promise<void>): Promise<void> {
    const holder = await admin.connect()
    try {
      await holder.query('BEGIN')
      await holder.query(`LOCK TABLE "${schema}".articles IN ACCESS EXCLUSIVE MODE`)
      await work()
    } finally {
      await rollBackAndRelease(holder)
    }
  }

  /** The locks on `articles` that a session waits for. */
  async function ungrantedArticleLocks(): Promise<number> {
    const { rows } = await observer.query(
      `SELECT count(*)::int AS waiting FROM pg_locks l
       JOIN pg_class c ON c.oid = l.relation
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = 'articles' AND NOT l.granted`,
      [schema],
    )
    return rows[0].waiting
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
   * Waits until PostgreSQL has ended every read the probes gave up: no session waits for a lock on
   * `articles`, and no application session runs a statement or holds a transaction open.
   */
  async function readsEnded(): Promise<void> {
    await vi.waitFor(async () => {
      expect(await ungrantedArticleLocks()).toBe(0)
      expect(await busyAppSessions()).toBe(0)
    }, settling)
  }

  it('ends a database probe stalled behind the lock within the check, and leaves no connection, lock wait or transaction behind', async () => {
    await whileArticlesLocked(async () => {
      const { database } = await check(pool, ['database'])
      expectTimedOut(database, databaseProbeStatementTimeoutMs, 'database')
      // With the lock still held: the probe gave its connection up, and PostgreSQL ended its read.
      await vi.waitFor(() => expect(poolState(pool)).toMatchObject({ checkedOut: 0, waiting: 0 }))
      await readsEnded()
    })
    expect((await check(pool, ['database'])).database).toMatchObject({ status: 'up' })

    // The probe's statement limit ends with its read: the session keeps its own setting.
    const single = appPool(1)
    const session = async () => ({
      pid: (await single.query('SELECT pg_backend_pid() AS pid')).rows[0].pid,
      statementTimeout: (await single.query('SHOW statement_timeout')).rows[0].statement_timeout,
    })
    const before = await session()
    expect(before.statementTimeout).not.toBe(`${databaseProbeStatementTimeoutMs}ms`)
    expect((await check(single, ['database'])).database).toMatchObject({ status: 'up' })
    expect(await session()).toEqual(before)
  }, 60_000)

  it('ends both probes stalled behind the lock within the check three rounds in a row, and leaves the pool clean', async () => {
    await whileArticlesLocked(async () => {
      for (const round of [1, 2, 3]) {
        const checks = await check(pool, ['database', 'jobQueue'])
        expectTimedOut(checks.database, databaseProbeStatementTimeoutMs, `database, round ${round}`)
        expectTimedOut(
          checks.jobQueue,
          jobQueueProbeStatementTimeoutMs,
          `job queue, round ${round}`,
        )
        // No round leaves a connection, a lock wait or a transaction to the next.
        await vi.waitFor(() => expect(poolState(pool)).toMatchObject({ checkedOut: 0, waiting: 0 }))
        await readsEnded()
      }
    })
    expect(await check(pool, ['database', 'jobQueue'])).toMatchObject({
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
    await whileArticlesLocked(async () => {
      const { jobQueue } = await check(pool, ['jobQueue'])
      expect(jobQueue).toMatchObject({ reason: 'unavailable', status: 'down' })
      expect(jobQueue.durationMs).toBeLessThan(jobQueueProbeStatementTimeoutMs)
      // Checked at once, not waited for: the probe closes the stalled read's connection before it
      // settles, where the read's own statement limit would close it only later.
      expect(poolState(pool)).toMatchObject({ checkedOut: 0, waiting: 0 })
      // PostgreSQL still ends that read, whose connection was closed while it waited for the lock.
      await readsEnded()
    })
  }, 60_000)

  it('keeps one pending checkout for repeated job-queue probes on a pool with nothing to hand out', async () => {
    const single = appPool(1)
    const held = await single.connect()
    try {
      for (const round of [1, 2, 3, 4, 5]) {
        const { jobQueue } = await check(single, ['jobQueue'])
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
    expect((await check(single, ['jobQueue'])).jobQueue).toMatchObject({ status: 'up' })
    await vi.waitFor(() =>
      expect(poolState(single)).toEqual({ checkedOut: 0, idle: 1, waiting: 0 }),
    )
  }, 60_000)
})

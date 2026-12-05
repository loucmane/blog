import { afterEach, describe, expect, it, vi } from 'vitest'

import { InMemoryContentRepository } from '../content/in-memory-repository'
import {
  clockSkewAllowanceMs,
  InMemoryOperationRunStore,
  type OperationRun,
} from '../operations/operation-runs'
import {
  checkHealth,
  defaultHealthSlowMs,
  defaultHealthTimeoutMs,
  HealthCheckConfigurationError,
  type HealthProbe,
  type HealthProbes,
} from './health'
import { createLogger } from './logger'
import { healthProbesFor } from './runtime'

const up: HealthProbe = { run: async () => undefined }

function capturingLogger() {
  const records: Record<string, unknown>[] = []
  const logger = createLogger({
    correlationId: 'health-request-01',
    sink: (line) => records.push(JSON.parse(line)),
  })
  return { logger, records }
}

/** A probe that answers after `ms` of fake time, and records whether it was aborted. */
function answeringAfter(ms: number, finding: 'backlog' | null = null) {
  const signals: AbortSignal[] = []
  const probe: HealthProbe = {
    run: (signal) => {
      signals.push(signal)
      return new Promise((resolve) => setTimeout(() => resolve(finding), ms))
    },
  }
  return { probe, signals }
}

function probes(overrides: Partial<HealthProbes> = {}): HealthProbes {
  return {
    backup: null,
    database: up,
    email: null,
    jobQueue: up,
    restoreDrill: null,
    search: up,
    ...overrides,
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('health checks', () => {
  it('identifies a development adapter without sending or claiming production readiness', async () => {
    const run = vi.fn(async () => undefined)
    const report = await checkHealth(probes({ email: { mode: 'development', run } }), {
      elapsed: () => 0,
      logger: capturingLogger().logger,
    })
    expect(report.checks.email).toEqual({ durationMs: 0, status: 'configured_for_development' })
    expect(report.status).toBe('ok')
    expect(run).toHaveBeenCalledOnce()
    const broken = await checkHealth(
      probes({
        email: {
          mode: 'development',
          run: async () => {
            throw new Error('unavailable')
          },
        },
      }),
      capturingLogger(),
    )
    expect(broken.checks.email).toMatchObject({ status: 'down', reason: 'unavailable' })
  })
  it('reports every subsystem, and is ok when every configured one answers in time', async () => {
    const { logger, records } = capturingLogger()

    const report = await checkHealth(probes(), {
      clock: { now: () => new Date('2026-11-03T09:00:00.000Z') },
      elapsed: () => 0,
      logger,
    })

    expect(report).toEqual({
      checkedAt: '2026-11-03T09:00:00.000Z',
      checks: {
        backup: { status: 'not_configured' },
        database: { durationMs: 0, status: 'up' },
        email: { status: 'not_configured' },
        jobQueue: { durationMs: 0, status: 'up' },
        restoreDrill: { status: 'not_configured' },
        search: { durationMs: 0, status: 'up' },
      },
      status: 'ok',
    })
    expect(records).toEqual([])
    expect([defaultHealthSlowMs, defaultHealthTimeoutMs]).toEqual([1_000, 2_000])
  })

  it('is down when the database is down or missing, and only degraded when another subsystem is', async () => {
    const { logger } = capturingLogger()
    const down: HealthProbe = { run: () => Promise.reject(new Error('refused')) }

    const databaseDown = await checkHealth(probes({ database: down }), { logger })
    const noDatabase = await checkHealth(probes({ database: null }), { logger })
    const searchDown = await checkHealth(probes({ search: down }), { logger })
    const queueDown = await checkHealth(probes({ jobQueue: down, search: null }), { logger })

    expect(databaseDown.status).toBe('down')
    expect(databaseDown.checks.database).toMatchObject({ reason: 'unavailable', status: 'down' })
    expect(noDatabase.status).toBe('down')
    expect(noDatabase.checks.database).toEqual({ status: 'not_configured' })
    expect(searchDown.status).toBe('degraded')
    expect(searchDown.checks.search).toMatchObject({ reason: 'unavailable', status: 'down' })
    expect(queueDown.status).toBe('degraded')
    expect(queueDown.checks.search).toEqual({ status: 'not_configured' })
  })

  it('tells a slow subsystem (degraded) from one that does not answer (down), each under its own limit', async () => {
    vi.useFakeTimers()
    const { logger, records } = capturingLogger()
    const slowSearch = answeringAfter(1_500)
    const silentQueue = answeringAfter(60_000)
    const quickDatabase = answeringAfter(10)

    const checking = checkHealth(
      probes({
        database: quickDatabase.probe,
        jobQueue: { ...silentQueue.probe, timeoutMs: 3_000 },
        search: { ...slowSearch.probe, slowMs: 1_000, timeoutMs: 2_000 },
      }),
      { elapsed: () => Date.now(), logger },
    )
    await vi.advanceTimersByTimeAsync(3_000)
    const report = await checking

    expect(report.checks).toEqual({
      backup: { status: 'not_configured' },
      database: { durationMs: 10, status: 'up' },
      email: { status: 'not_configured' },
      jobQueue: { durationMs: 3_000, reason: 'timeout', status: 'down' },
      restoreDrill: { status: 'not_configured' },
      search: { durationMs: 1_500, reason: 'slow', status: 'degraded' },
    })
    expect(report.status).toBe('degraded')
    // The queue probe was abandoned at its limit and told so; the others ran to the end.
    expect(silentQueue.signals[0]?.aborted).toBe(true)
    expect(slowSearch.signals[0]?.aborted).toBe(false)
    expect(records).toEqual([
      expect.objectContaining({
        check: 'jobQueue',
        correlationId: 'health-request-01',
        level: 'warn',
        message: 'health.check.timeout',
        timeoutMs: 3_000,
      }),
    ])
    // Its late answer changes nothing and is not left unhandled.
    await vi.advanceTimersByTimeAsync(60_000)
  })

  it('reports a probe that gave up at a deadline of its own as timed out, not as failed', async () => {
    const { logger, records } = capturingLogger()
    const gaveUp: HealthProbe = {
      run: () => Promise.reject(new DOMException('The read was not done in time.', 'TimeoutError')),
    }
    const aborted: HealthProbe = {
      run: () => Promise.reject(new DOMException('The read was aborted.', 'AbortError')),
    }

    const report = await checkHealth(probes({ backup: gaveUp, restoreDrill: aborted }), {
      elapsed: () => 0,
      logger,
    })

    expect(report.checks.backup).toEqual({ durationMs: 0, reason: 'timeout', status: 'down' })
    expect(report.checks.restoreDrill).toEqual({
      durationMs: 0,
      reason: 'unavailable',
      status: 'down',
    })
    expect(report.status).toBe('degraded')
    expect(records).toEqual([
      expect.objectContaining({ check: 'backup', level: 'warn', message: 'health.check.timeout' }),
      expect.objectContaining({
        check: 'restoreDrill',
        level: 'error',
        message: 'health.check.failed',
      }),
    ])
  })

  it('reports what a working probe found wrong as degraded', async () => {
    const { logger } = capturingLogger()

    const report = await checkHealth(probes({ jobQueue: { run: async () => 'needs_attention' } }), {
      elapsed: () => 0,
      logger,
    })

    expect(report.checks.jobQueue).toEqual({
      durationMs: 0,
      reason: 'needs_attention',
      status: 'degraded',
    })
    expect(report.status).toBe('degraded')
  })

  it('reports the age a probe observed, whole and never negative, beside its status and reason', async () => {
    const { logger } = capturingLogger()

    const report = await checkHealth(
      probes({
        backup: { run: async () => ({ ageMs: 3_600_000.4, finding: null }) },
        jobQueue: { run: async () => ({ finding: 'backlog' }) },
        restoreDrill: { run: async () => ({ ageMs: 40 * 86_400_000, finding: 'stale' }) },
      }),
      { elapsed: () => 0, logger },
    )
    const clamped = await checkHealth(
      probes({
        backup: { run: async () => ({ ageMs: -5, finding: null }) },
        restoreDrill: { run: async () => ({ ageMs: Number.NaN, finding: 'never_run' }) },
      }),
      { elapsed: () => 0, logger },
    )

    expect(report.checks).toMatchObject({
      backup: { ageMs: 3_600_000, durationMs: 0, status: 'up' },
      jobQueue: { durationMs: 0, reason: 'backlog', status: 'degraded' },
      restoreDrill: { ageMs: 3_456_000_000, durationMs: 0, reason: 'stale', status: 'degraded' },
    })
    expect(report.checks.jobQueue).not.toHaveProperty('ageMs')
    expect(clamped.checks.backup).toEqual({ ageMs: 0, durationMs: 0, status: 'up' })
    expect(clamped.checks.restoreDrill).toEqual({
      durationMs: 0,
      reason: 'never_run',
      status: 'degraded',
    })
  })

  it('never lets a missing, failed, future-dated or unreadable backup or drill take the site down', async () => {
    const { logger } = capturingLogger()

    for (const backup of [
      { run: async () => 'last_run_failed' as const },
      { run: async () => ({ finding: 'never_run' as const }) },
      { run: async () => ({ finding: 'clock_ahead' as const }) },
      { run: () => Promise.reject(new Error('relation "operation_runs" does not exist')) },
    ]) {
      const report = await checkHealth(
        probes({ backup, restoreDrill: { run: async () => 'targets_missed' as const } }),
        { elapsed: () => 0, logger },
      )
      expect(report.status).toBe('degraded')
      expect(report.checks.database.status).toBe('up')
      expect(report.checks.restoreDrill).toEqual({
        durationMs: 0,
        reason: 'targets_missed',
        status: 'degraded',
      })
    }
  })

  it('is down when its store gives the publication version but no content, as no reader page loads', async () => {
    const { logger, records } = capturingLogger()
    const repository = new InMemoryContentRepository()
    const report = () =>
      checkHealth(healthProbesFor({ pool: null, repository }), { elapsed: () => 0, logger })

    expect(await report()).toMatchObject({ checks: { database: { status: 'up' } }, status: 'ok' })
    vi.spyOn(repository, 'transaction').mockRejectedValue(
      Object.assign(new Error('permission denied for table articles'), { code: '42501' }),
    )
    const refused = await report()

    expect(await repository.readPublicationVersion()).toBe(0)
    expect(refused.status).toBe('down')
    expect(refused.checks).toMatchObject({
      database: { reason: 'unavailable', status: 'down' },
      // The job queue reads articles too. It keeps its own verdict; the database's takes the site
      // down.
      jobQueue: { reason: 'unavailable', status: 'down' },
    })
    expect(records.map(({ check }) => check).sort()).toEqual(['database', 'jobQueue'])
  })

  it('is only degraded when every check but the database fails at once', async () => {
    const { logger } = capturingLogger()
    const refused: HealthProbe = {
      run: () => Promise.reject(Object.assign(new Error('permission denied'), { code: '42501' })),
    }

    const report = await checkHealth(
      probes({
        backup: { run: async () => ({ finding: 'clock_ahead' as const }) },
        email: { ...refused, mode: 'development' },
        jobQueue: refused,
        restoreDrill: { run: async () => 'targets_missed' as const },
        search: refused,
      }),
      { elapsed: () => 0, logger },
    )

    expect(report.status).toBe('degraded')
    expect(report.checks).toEqual({
      backup: { durationMs: 0, reason: 'clock_ahead', status: 'degraded' },
      database: { durationMs: 0, status: 'up' },
      email: { durationMs: 0, reason: 'unavailable', status: 'down' },
      jobQueue: { durationMs: 0, reason: 'unavailable', status: 'down' },
      restoreDrill: { durationMs: 0, reason: 'targets_missed', status: 'degraded' },
      search: { durationMs: 0, reason: 'unavailable', status: 'down' },
    })
  })

  it('reports a backup and drill that failed after future-dated successes, and never reports a future-dated run as up', async () => {
    const { logger, records } = capturingLogger()
    const now = new Date('2026-12-05T12:00:00.000Z')
    const hour = 3_600_000
    const at = (fromNowMs: number) => new Date(now.valueOf() + fromNowMs).toISOString()
    const run = (overrides: Partial<OperationRun> & Pick<OperationRun, 'kind'>): OperationRun => ({
      failureReason: null,
      finishedAt: at(-hour),
      outcome: 'succeeded',
      rpoMs: overrides.kind === 'backup' ? null : 2 * hour,
      rtoMs: overrides.kind === 'backup' ? null : 600_000,
      startedAt: at(-2 * hour),
      ...overrides,
    })
    const runs = new InMemoryOperationRunStore()
    const report = async () => {
      const probes = healthProbesFor(
        { pool: null, repository: new InMemoryContentRepository() },
        { now: () => now },
        runs,
      )
      const { checks, status } = await checkHealth(probes, { elapsed: () => 0, logger })
      return { backup: checks.backup, restoreDrill: checks.restoreDrill, status }
    }

    // While its clock read 2027-01-01, the backup host recorded a backup and a drill that worked.
    const ahead = Date.parse('2027-01-01T00:00:00.000Z') - now.valueOf()
    for (const kind of ['backup', 'restore-drill'] as const) {
      await runs.record(run({ finishedAt: at(ahead + hour), kind, startedAt: at(ahead) }))
    }
    // Their age cannot be known, so neither check is up or reports an age.
    expect(await report()).toEqual({
      backup: { durationMs: 0, reason: 'clock_ahead', status: 'degraded' },
      restoreDrill: { durationMs: 0, reason: 'clock_ahead', status: 'degraded' },
      status: 'degraded',
    })

    // After the clock is corrected, the backup and the drill fail, recorded after those runs.
    await runs.record(
      run({ failureReason: 'checksum_mismatch', kind: 'backup', outcome: 'failed' }),
    )
    await runs.record(
      run({ failureReason: 'export_invalid', kind: 'restore-drill', outcome: 'failed' }),
    )
    expect(await report()).toEqual({
      backup: { ageMs: 2 * hour, durationMs: 0, reason: 'last_run_failed', status: 'degraded' },
      restoreDrill: { ageMs: hour, durationMs: 0, reason: 'last_run_failed', status: 'degraded' },
      status: 'degraded',
    })

    // Runs that finished ahead by no more than the allowance count as just recorded.
    const skew = clockSkewAllowanceMs
    await runs.record(run({ finishedAt: at(skew), kind: 'backup', startedAt: at(skew - 60_000) }))
    await runs.record(
      run({ finishedAt: at(skew), kind: 'restore-drill', startedAt: at(skew - hour) }),
    )
    expect(await report()).toEqual({
      backup: { ageMs: 0, durationMs: 0, status: 'up' },
      restoreDrill: { ageMs: 0, durationMs: 0, status: 'up' },
      status: 'ok',
    })
    expect(records).toEqual([])
  })

  it('logs a failing probe, redacted, under the correlation id, and keeps its error out of the report', async () => {
    const { logger, records } = capturingLogger()
    const failure = Object.assign(
      new Error(
        'connect ECONNREFUSED 10.20.30.40:5432 for postgres://magazine:hunter2@db.internal.example:5432/magazine',
      ),
      { hostname: 'db.internal.example' },
    )

    const report = await checkHealth(
      probes({
        database: { run: () => Promise.reject(failure) },
        search: { run: () => Promise.reject(new HealthCheckConfigurationError()) },
      }),
      { logger },
    )

    const serialized = JSON.stringify(report)
    expect(serialized).not.toMatch(/ECONNREFUSED|10\.20\.30\.40|db\.internal|hunter2|postgres/)
    expect(report.checks.database).toMatchObject({ reason: 'unavailable', status: 'down' })
    expect(report.checks.search).toMatchObject({ reason: 'misconfigured', status: 'down' })
    expect(records).toEqual([
      expect.objectContaining({
        check: 'database',
        correlationId: 'health-request-01',
        error: expect.objectContaining({
          message: expect.stringContaining('postgres://[redacted secret]@db.internal.example'),
        }),
        level: 'error',
        message: 'health.check.failed',
      }),
      expect.objectContaining({ check: 'search', message: 'health.check.failed' }),
    ])
    expect(JSON.stringify(records)).not.toContain('hunter2')
  })

  it('runs a probe that throws before returning a promise like one that rejects', async () => {
    const { logger } = capturingLogger()
    const throwing: HealthProbe = {
      run: () => {
        throw new Error('not a promise')
      },
    }

    const report = await checkHealth(probes({ search: throwing }), { logger })

    expect(report.checks.search).toMatchObject({ reason: 'unavailable', status: 'down' })
  })
})

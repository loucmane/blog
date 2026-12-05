import type { Pool } from 'pg'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { selectedRuntime } = vi.hoisted(() => ({ selectedRuntime: vi.fn() }))
vi.mock('@/server/owner/runtime', () => ({ getOwnerRuntime: selectedRuntime }))

import { InMemoryContentRepository } from '@/server/content/in-memory-repository'
import { PostgresContentRepository } from '@/server/database/postgres-content-repository'
import { OwnerConfigurationError } from '@/server/owner/config'

import { GET } from './route'

// What a failing driver puts in its errors: the connection string, the password, the host.
const connectionString = 'postgres://magazine:hunter2@db.internal.example:5432/magazine'
const leaked = /hunter2|db\.internal|10\.20\.30\.40|postgres:|ECONNREFUSED|magazine:/

function healthRequest(headers: HeadersInit = {}) {
  return new Request('http://127.0.0.1:3000/api/health', { headers })
}

function driverError() {
  return Object.assign(
    new Error(`connect ECONNREFUSED 10.20.30.40:5432 while opening ${connectionString}`),
    { address: '10.20.30.40', hostname: 'db.internal.example', port: 5432 },
  )
}

/** PostgreSQL's refusal of a table the role holds no privilege on. */
function permissionDenied() {
  return Object.assign(new Error('permission denied for table articles'), { code: '42501' })
}

/**
 * A PostgreSQL runtime whose pool refuses every statement that `refused` accepts with the error
 * `refusal` makes. It answers the database probe's read of the publication version and one article,
 * and the backup and restore-drill read with `runs`, as pg answers those messages: one result per
 * statement.
 */
function postgresRuntime(
  refused: (text: string) => boolean,
  runs: readonly Record<string, unknown>[] = [],
  refusal: () => Error = driverError,
) {
  const query = vi.fn(async (text: string) => {
    if (refused(text)) throw refusal()
    if (text.includes('content_publication_state')) {
      return [
        { command: 'SET', rowCount: null, rows: [] },
        { command: 'SELECT', rowCount: 1, rows: [{ version: '1' }] },
        { command: 'SELECT', rowCount: 0, rows: [] },
      ]
    }
    if (text.includes('article_search_documents')) {
      return { rowCount: 1, rows: [{ article_id: null, total: 0 }] }
    }
    if (text.includes('FROM operation_runs')) {
      return [
        { command: 'SET', rowCount: null, rows: [] },
        { command: 'SELECT', rowCount: runs.length, rows: runs },
      ]
    }
    return { rowCount: 0, rows: [] }
  })
  const pool = {
    connect: vi.fn(async () => ({ query, release: vi.fn() })),
    options: { connectionString },
    query,
  } as unknown as Pool
  return { pool, repository: new PostgresContentRepository(pool) }
}

function consoleLines() {
  const lines: Record<string, unknown>[] = []
  for (const method of ['error', 'warn', 'log'] as const) {
    vi.spyOn(console, method).mockImplementation((line: unknown) => {
      lines.push(JSON.parse(String(line)))
    })
  }
  return lines
}

afterEach(() => {
  vi.useRealTimers()
})

describe('GET /api/health', () => {
  it('reports every subsystem, uncached, under the caller’s correlation id', async () => {
    selectedRuntime.mockReturnValue({ pool: null, repository: new InMemoryContentRepository() })

    const response = await GET(healthRequest({ 'x-correlation-id': 'uptime-monitor-0001' }))

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('x-correlation-id')).toBe('uptime-monitor-0001')
    expect(await response.json()).toEqual({
      checkedAt: expect.any(String),
      checks: {
        // The in-memory runtime has no database, so no backup or restore drill.
        backup: { status: 'not_configured' },
        database: { durationMs: expect.any(Number), status: 'up' },
        email: { durationMs: expect.any(Number), status: 'configured_for_development' },
        jobQueue: { durationMs: expect.any(Number), status: 'up' },
        restoreDrill: { status: 'not_configured' },
        search: { status: 'not_configured' },
      },
      correlationId: 'uptime-monitor-0001',
      status: 'ok',
    })
  })

  it('answers 200 and degraded for a missing, stale or failed backup or drill, with only its status, reason and age', async () => {
    consoleLines()
    const finished = new Date(Date.now() - 30 * 60 * 60 * 1_000)
    const stale = {
      failure_reason: null,
      finished_at: finished,
      kind: 'backup',
      outcome: 'succeeded',
      rpo_ms: null,
      rto_ms: null,
      started_at: new Date(finished.valueOf() - 60_000),
    }
    const failedDrill = {
      ...stale,
      failure_reason: 'checksum_mismatch',
      kind: 'restore-drill',
      outcome: 'failed',
      rpo_ms: '3600017',
      rto_ms: '120013',
    }

    selectedRuntime.mockReturnValue(postgresRuntime(() => false))
    const never = await GET(healthRequest())
    selectedRuntime.mockReturnValue(postgresRuntime(() => false, [stale, failedDrill]))
    const recorded = await GET(healthRequest())

    expect(never.status).toBe(200)
    expect(await never.json()).toMatchObject({
      checks: {
        backup: { reason: 'never_run', status: 'degraded' },
        database: { status: 'up' },
        restoreDrill: { reason: 'never_run', status: 'degraded' },
      },
      status: 'degraded',
    })
    expect(recorded.status).toBe(200)
    const body = await recorded.text()
    const report = JSON.parse(body)
    expect(report).toMatchObject({
      checks: {
        backup: { ageMs: expect.any(Number), reason: 'stale', status: 'degraded' },
        restoreDrill: { ageMs: expect.any(Number), reason: 'last_run_failed', status: 'degraded' },
      },
      status: 'degraded',
    })
    expect(report.checks.backup.ageMs).toBeGreaterThanOrEqual(30 * 60 * 60 * 1_000)
    for (const check of [report.checks.backup, report.checks.restoreDrill]) {
      expect(Object.keys(check).sort()).toEqual(['ageMs', 'durationMs', 'reason', 'status'])
    }
    // No stored failure code, time, measurement, path, key or host reaches the public body.
    expect(body).not.toMatch(/checksum_mismatch|3600017|120013|finished|started|backup-|\//)
  })

  it('answers 503 when the database is down and names no secret, connection string or host', async () => {
    const lines = consoleLines()
    selectedRuntime.mockReturnValue(postgresRuntime(() => true))

    const response = await GET(healthRequest())

    const body = await response.text()
    expect(response.status).toBe(503)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(body).not.toMatch(leaked)
    const report = JSON.parse(body)
    expect(report).toMatchObject({
      checks: {
        backup: { reason: 'unavailable', status: 'down' },
        database: { reason: 'unavailable', status: 'down' },
        email: { status: 'configured_for_development' },
        jobQueue: { reason: 'unavailable', status: 'down' },
        restoreDrill: { reason: 'unavailable', status: 'down' },
        search: { reason: 'unavailable', status: 'down' },
      },
      status: 'down',
    })
    // Each failure is logged under the request's correlation id, with its secrets redacted.
    const failures = lines.filter(({ message }) => message === 'health.check.failed')
    expect(failures.map(({ check }) => check).sort()).toEqual([
      'backup',
      'database',
      'jobQueue',
      'restoreDrill',
      'search',
    ])
    for (const failure of failures) {
      expect(failure.correlationId).toBe(report.correlationId)
      expect(JSON.stringify(failure)).not.toContain('hunter2')
    }
  })

  it('answers 503 when the site’s role reads the publication version but not articles, so no reader page loads', async () => {
    const lines = consoleLines()
    selectedRuntime.mockReturnValue(
      postgresRuntime((text) => /\bFROM articles\b/.test(text), [], permissionDenied),
    )

    const response = await GET(healthRequest())

    // The image's health check takes only a successful answer as healthy.
    expect(response.ok).toBe(false)
    expect(response.status).toBe(503)
    const body = await response.text()
    expect(body).not.toMatch(/permission|42501|articles/)
    expect(JSON.parse(body)).toMatchObject({
      checks: {
        database: { reason: 'unavailable', status: 'down' },
        jobQueue: { reason: 'unavailable', status: 'down' },
        search: { status: 'up' },
      },
      status: 'down',
    })
    expect(lines).toContainEqual(
      expect.objectContaining({
        check: 'database',
        error: expect.objectContaining({ code: '42501' }),
        message: 'health.check.failed',
      }),
    )
  })

  it('answers 200 and degraded for a backup and drill dated ahead of the site’s clock', async () => {
    consoleLines()
    const finished = new Date(Date.now() + 365 * 24 * 60 * 60 * 1_000)
    const ahead = {
      failure_reason: null,
      finished_at: finished,
      outcome: 'succeeded',
      started_at: new Date(finished.valueOf() - 60_000),
    }
    selectedRuntime.mockReturnValue(
      postgresRuntime(
        () => false,
        [
          { ...ahead, kind: 'backup', rpo_ms: null, rto_ms: null },
          { ...ahead, kind: 'restore-drill', rpo_ms: '7200000', rto_ms: '600000' },
        ],
      ),
    )

    const response = await GET(healthRequest())

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      checks: {
        backup: { reason: 'clock_ahead', status: 'degraded' },
        database: { status: 'up' },
        restoreDrill: { reason: 'clock_ahead', status: 'degraded' },
      },
      status: 'degraded',
    })
  })

  it('answers 200 and degraded when the database works and search does not', async () => {
    consoleLines()
    selectedRuntime.mockReturnValue(
      postgresRuntime((text) => text.includes('websearch_to_tsquery')),
    )

    const response = await GET(healthRequest())

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      checks: {
        database: { status: 'up' },
        jobQueue: { status: 'up' },
        search: { reason: 'unavailable', status: 'down' },
      },
      status: 'degraded',
    })
  })

  it('answers 503 within the database’s time limit when the database does not answer', async () => {
    vi.useFakeTimers()
    const lines = consoleLines()
    const silent = new InMemoryContentRepository()
    vi.spyOn(silent, 'readPublicationVersion').mockReturnValue(new Promise(() => undefined))
    selectedRuntime.mockReturnValue({ pool: null, repository: silent })

    const answering = GET(healthRequest())
    await vi.advanceTimersByTimeAsync(2_000)
    const response = await answering

    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({
      checks: { database: { reason: 'timeout', status: 'down' }, jobQueue: { status: 'up' } },
      status: 'down',
    })
    expect(lines).toContainEqual(
      expect.objectContaining({ check: 'database', message: 'health.check.timeout' }),
    )
  })

  it('answers 503 when the site has no database configured', async () => {
    consoleLines()
    selectedRuntime.mockImplementation(() => {
      throw new OwnerConfigurationError('The owner workspace requires PostgreSQL.')
    })

    const response = await GET(healthRequest())

    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({
      checks: { database: { reason: 'misconfigured', status: 'down' } },
      status: 'down',
    })
  })
})

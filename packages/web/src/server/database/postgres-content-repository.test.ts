import { EventEmitter } from 'node:events'

import type { Client, Pool } from 'pg'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { PostgresContentRepository } from './postgres-content-repository'

const createdAt = '2026-10-19T08:00:00.000Z'

/** The statement a transaction that lists the articles sends, and the limit a limited one sets. */
const listArticles = 'SELECT * FROM articles ORDER BY id'
const limit = "SET LOCAL statement_timeout = '1500ms'"

/** A pool whose one connection records each query and answers author reads with `authors`. */
function recordingPool(authors: readonly object[]) {
  const query = vi.fn(async (text: string, _values?: readonly unknown[]) => {
    const rows = text.startsWith('SELECT * FROM authors') ? authors : []
    return { rowCount: rows.length, rows }
  })
  const release = vi.fn()
  const pool = { connect: vi.fn(async () => ({ query, release })) } as unknown as Pool
  return { query, release, repository: new PostgresContentRepository(pool) }
}

/** PostgreSQL's cancel of a statement that ran past its statement_timeout. */
function statementCanceled() {
  return Object.assign(new Error('canceling statement due to statement timeout'), {
    code: '57014',
  })
}

/** PostgreSQL's refusal of a table the role holds no privilege on. */
function permissionDenied() {
  return Object.assign(new Error('permission denied for table articles'), { code: '42501' })
}

/**
 * A pool that opens a connection per request, each a PostgreSQL session. While another session
 * holds `articles` (for `lock.heldMs`, or for good when that is infinite), a statement that reads
 * it waits. PostgreSQL cancels it (57014) once it has waited as long as the statement_timeout its
 * transaction set allows; without one it waits for good. `refuse` gives the error a statement fails
 * with, if any; every other statement answers at once with no rows. Each connection records its
 * statements and how it went back: `release()` returns it to the pool, and `release(true)` closes
 * it, failing a statement still running on it, as pg does. Either way the pool first emits
 * `release`, whose listeners run before `release()` returns, as pg-pool's do.
 */
function sessionPool(
  lock: { readonly heldMs: number } = { heldMs: 0 },
  refuse: (text: string) => Error | null = () => null,
) {
  const events = new EventEmitter()
  function openSession() {
    const statements: string[] = []
    // The statement timeout of the open transaction, which SET LOCAL sets until its end.
    let limitMs = Number.POSITIVE_INFINITY
    let close = (_reason: Error) => {}
    const closed = new Promise<never>((_resolve, reject) => {
      close = reject
    })
    closed.catch(() => undefined)
    const answer = (text: string, waitMs: number) =>
      new Promise((resolve, reject) => {
        const refusal = refuse(text)
        const answered = { rowCount: 0, rows: [] }
        if (refusal) reject(refusal)
        else if (lock.heldMs === 0 || !/\bFROM articles\b/.test(text)) resolve(answered)
        else if (lock.heldMs < waitMs) setTimeout(() => resolve(answered), lock.heldMs)
        else if (waitMs < Number.POSITIVE_INFINITY) {
          setTimeout(() => reject(statementCanceled()), waitMs)
        }
      })
    return {
      query: (text: string) => {
        statements.push(text)
        const set = /^SET LOCAL statement_timeout = '(\d+)ms'$/.exec(text)
        if (set) limitMs = Number(set[1])
        const answered = answer(text, limitMs)
        if (text === 'COMMIT' || text === 'ROLLBACK') limitMs = Number.POSITIVE_INFINITY
        return Promise.race([answered, closed])
      },
      release: vi.fn((...destroy: [destroy?: boolean]) => {
        events.emit('release')
        if (destroy[0]) close(new Error('Connection terminated'))
      }),
      statements,
    }
  }
  const sessions: ReturnType<typeof openSession>[] = []
  const connect = vi.fn(async () => {
    const session = openSession()
    sessions.push(session)
    return session
  })
  const pool = Object.assign(events, { connect, options: {} }) as unknown as Pool
  return { connect, pool, repository: new PostgresContentRepository(pool), sessions }
}

/** A standalone client for exclusive work: it takes its advisory lock and answers no rows. */
function exclusiveClient(): Client {
  return Object.assign(new EventEmitter(), {
    connect: vi.fn(async () => {}),
    connection: { stream: { destroy: vi.fn() } },
    end: vi.fn(async () => {}),
    query: vi.fn(async (text: string) => ({
      rowCount: 1,
      rows: text.includes('pg_try_advisory_lock') ? [{ acquired: true }] : [],
    })),
  }) as unknown as Client
}

afterEach(() => {
  vi.useRealTimers()
})

describe('PostgreSQL content repository', () => {
  it('finds an author by slug with one query on the unique slug index', async () => {
    const { query, release, repository } = recordingPool([
      {
        bio: 'Alpha writes about rooms.',
        created_at: new Date(createdAt),
        display_name: 'Alpha',
        id: 'author-alpha',
        slug: 'alpha',
        updated_at: new Date(createdAt),
      },
    ])

    const author = await repository.transaction((transaction) =>
      transaction.getAuthorBySlug('alpha'),
    )

    expect(author).toEqual({
      bio: 'Alpha writes about rooms.',
      createdAt,
      displayName: 'Alpha',
      id: 'author-alpha',
      slug: 'alpha',
      updatedAt: createdAt,
    })
    expect(query.mock.calls.filter(([text]) => text.includes('authors'))).toEqual([
      ['SELECT * FROM authors WHERE slug = $1', ['alpha']],
    ])
    expect(query.mock.calls.at(-1)).toEqual(['COMMIT'])
    expect(release).toHaveBeenCalledOnce()
  })

  it('finds no author for an unknown slug', async () => {
    const { repository } = recordingPool([])

    expect(
      await repository.transaction((transaction) => transaction.getAuthorBySlug('unknown')),
    ).toBeNull()
  })
})

describe('PostgreSQL content transactions with limits', () => {
  it('limits each transaction of a limited copy with a timeout that ends with it, and leaves the repository’s own unlimited', async () => {
    const { repository, sessions } = sessionPool()
    const limited = repository.withTransactionLimits({
      signal: new AbortController().signal,
      statementTimeoutMs: 1_500,
    })
    const deadLetters = "SELECT * FROM outbox_events WHERE status = 'dead_letter'"

    await limited.transaction((transaction) => transaction.listArticles())
    // The outbox store reads through the connection of a content transaction: it is limited too.
    await limited.transactionOnConnection((_content, connection) => connection.query(deadLetters))
    await repository.transaction((transaction) => transaction.listArticles())

    expect(sessions.map(({ statements }) => statements)).toEqual([
      ['BEGIN', limit, 'SET CONSTRAINTS ALL DEFERRED', listArticles, 'COMMIT'],
      ['BEGIN', limit, 'SET CONSTRAINTS ALL DEFERRED', deadLetters, 'COMMIT'],
      ['BEGIN', 'SET CONSTRAINTS ALL DEFERRED', listArticles, 'COMMIT'],
    ])
    // Each read worked, so its connection went back to the pool.
    for (const { release } of sessions) expect(release).toHaveBeenCalledExactlyOnceWith()
  })

  it('has PostgreSQL cancel a limited read stalled behind a lock at its limit, and closes its connection', async () => {
    vi.useFakeTimers()
    const { repository, sessions } = sessionPool({ heldMs: Number.POSITIVE_INFINITY })
    const limited = repository.withTransactionLimits({
      signal: new AbortController().signal,
      statementTimeoutMs: 1_500,
    })

    const reading = limited.transaction((transaction) => transaction.listArticles())
    reading.catch(() => undefined)
    void repository.transaction((transaction) => transaction.listArticles())
    await vi.advanceTimersByTimeAsync(1_499)
    expect(sessions[0]?.release).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)

    await expect(reading).rejects.toMatchObject({
      message: 'PostgreSQL cancelled a statement that ran past its time limit.',
      name: 'TimeoutError',
    })
    // Closing the connection ends the transaction, so no ROLLBACK is sent after a statement that
    // may still be running.
    expect(sessions[0]?.statements).toEqual([
      'BEGIN',
      limit,
      'SET CONSTRAINTS ALL DEFERRED',
      listArticles,
    ])
    expect(sessions[0]?.release).toHaveBeenCalledExactlyOnceWith(true)
    // The repository's own transaction has no limit, as before: it still waits on its connection.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sessions[1]?.statements).toEqual(['BEGIN', 'SET CONSTRAINTS ALL DEFERRED', listArticles])
    expect(sessions[1]?.release).not.toHaveBeenCalled()
  })

  it('gives a limited transaction up at once when its signal aborts, and closes its connection', async () => {
    vi.useFakeTimers()
    const { repository, sessions } = sessionPool({ heldMs: Number.POSITIVE_INFINITY })
    const stop = new AbortController()
    const limited = repository.withTransactionLimits({
      signal: stop.signal,
      statementTimeoutMs: 1_500,
    })

    const reading = limited.transaction((transaction) => transaction.listArticles())
    reading.catch(() => undefined)
    await vi.advanceTimersByTimeAsync(100)
    expect(sessions[0]?.statements).toContain(listArticles)
    stop.abort(new DOMException('The caller stopped waiting.', 'TimeoutError'))

    // No time passes: the transaction rejects as soon as the signal aborts.
    await expect(reading).rejects.toBe(stop.signal.reason)
    expect(sessions[0]?.release).toHaveBeenCalledExactlyOnceWith(true)
  })

  it('stops waiting for its connection as soon as its signal aborts, hands back unused the one that comes later, and asks for none once it has', async () => {
    const { connect, repository, sessions } = sessionPool()
    const opening = connect.getMockImplementation()!
    let open = () => {}
    connect.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          open = () => resolve(opening())
        }),
    )
    const stop = new AbortController()
    const limited = repository.withTransactionLimits({
      signal: stop.signal,
      statementTimeoutMs: 1_500,
    })

    const reading = limited.transaction((transaction) => transaction.listArticles())
    stop.abort()

    // The pool has granted nothing, and the transaction does not wait for it.
    await expect(reading).rejects.toBe(stop.signal.reason)
    expect(connect).toHaveBeenCalledOnce()
    expect(sessions).toEqual([])
    open()
    // The connection the pool grants later goes back to it without a statement.
    await vi.waitFor(() => expect(sessions[0]?.release).toHaveBeenCalledExactlyOnceWith())
    expect(sessions).toEqual([expect.objectContaining({ statements: [] })])
    await expect(limited.transaction((transaction) => transaction.listArticles())).rejects.toBe(
      stop.signal.reason,
    )
    expect(connect).toHaveBeenCalledOnce()
  })

  it('leaves one connection request on a pool that has none to hand out, however many limited transactions give up', async () => {
    const { connect, repository, sessions } = sessionPool()
    const opening = connect.getMockImplementation()!
    const grants: (() => void)[] = []
    // The pool hands out a connection only when the test grants a request.
    connect.mockImplementation(
      () =>
        new Promise((resolve) => {
          grants.push(() => resolve(opening()))
        }),
    )
    // Each health check reads through a limited copy of its own, on the one pool.
    const read = (signal: AbortSignal) =>
      repository
        .withTransactionLimits({ signal, statementTimeoutMs: 1_500 })
        .transaction((transaction) => transaction.listArticles())

    for (let check = 0; check < 5; check += 1) {
      const stop = new AbortController()
      const reading = read(stop.signal)
      stop.abort(new DOMException('The check stopped waiting.', 'TimeoutError'))
      await expect(reading).rejects.toBe(stop.signal.reason)
    }
    // pg-pool cannot withdraw the request it queued; the transactions that gave up added no other.
    expect(grants).toHaveLength(1)

    // A transaction still waiting when the pool frees takes the connection that request brings.
    const waiting = read(new AbortController().signal)
    expect(grants).toHaveLength(1)
    grants[0]!()
    await expect(waiting).resolves.toEqual([])
    expect(sessions.map(({ statements }) => statements)).toEqual([
      ['BEGIN', limit, 'SET CONSTRAINTS ALL DEFERRED', listArticles, 'COMMIT'],
    ])
    expect(sessions[0]?.release).toHaveBeenCalledExactlyOnceWith()
  })

  it('keeps one connection request when a pool release listener starts a limited transaction as an unused connection goes back', async () => {
    const { connect, pool, repository, sessions } = sessionPool()
    const opening = connect.getMockImplementation()!
    const grants: (() => void)[] = []
    let ungranted = 0
    const atOnce: number[] = []
    // The pool hands out a connection only when the test grants a request.
    connect.mockImplementation(
      () =>
        new Promise((resolve) => {
          atOnce.push((ungranted += 1))
          grants.push(() => {
            ungranted -= 1
            resolve(opening())
          })
        }),
    )
    const read = (signal: AbortSignal) =>
      repository
        .withTransactionLimits({ signal, statementTimeoutMs: 1_500 })
        .transaction((transaction) => transaction.listArticles())

    // A check gives up while its request is still queued.
    const stop = new AbortController()
    const first = read(stop.signal)
    stop.abort(new DOMException('The check stopped waiting.', 'TimeoutError'))
    await expect(first).rejects.toBe(stop.signal.reason)

    // The connection that request brings goes back unused, and a `release` listener starts another
    // limited transaction before `release()` returns.
    let second: Promise<unknown> | undefined
    pool.once('release', () => {
      second = read(new AbortController().signal)
    })
    grants[0]!()
    await vi.waitFor(() => expect(sessions[0]?.release).toHaveBeenCalledExactlyOnceWith())

    // That transaction asked for its own connection, and the one handed back asked for no other.
    expect(atOnce).toEqual([1, 1])
    grants[1]!()
    await expect(second).resolves.toEqual([])
    expect(connect).toHaveBeenCalledTimes(2)
    expect(ungranted).toBe(0)
    expect(sessions.map(({ statements }) => statements)).toEqual([
      [],
      ['BEGIN', limit, 'SET CONSTRAINTS ALL DEFERRED', listArticles, 'COMMIT'],
    ])
    for (const { release } of sessions) expect(release).toHaveBeenCalledExactlyOnceWith()
  })

  it('asks a free pool for one connection at a time, and fails each limited transaction waiting on a request that fails', async () => {
    const { connect, repository, sessions } = sessionPool()
    const opening = connect.getMockImplementation()!
    let asking = 0
    const atOnce: number[] = []
    connect.mockImplementation(async () => {
      atOnce.push((asking += 1))
      await Promise.resolve()
      asking -= 1
      return opening()
    })
    const limited = repository.withTransactionLimits({
      signal: new AbortController().signal,
      statementTimeoutMs: 1_500,
    })
    const read = () => limited.transaction((transaction) => transaction.listArticles())

    await expect(Promise.all([read(), read(), read()])).resolves.toEqual([[], [], []])
    expect(atOnce).toEqual([1, 1, 1])
    for (const { release } of sessions) expect(release).toHaveBeenCalledExactlyOnceWith()

    const refused = Object.assign(new Error('sorry, too many clients already'), { code: '53300' })
    connect.mockRejectedValueOnce(refused)
    await expect(Promise.allSettled([read(), read()])).resolves.toEqual([
      { reason: refused, status: 'rejected' },
      { reason: refused, status: 'rejected' },
    ])
    expect(connect).toHaveBeenCalledTimes(4)
    // The next transaction asks again.
    await expect(read()).resolves.toEqual([])
    expect(connect).toHaveBeenCalledTimes(5)
  })

  it('hands back unused, without a statement, a connection that comes just as its transaction gives up', async () => {
    const { connect, repository, sessions } = sessionPool()
    const opening = connect.getMockImplementation()!
    const caller = new AbortController()
    connect
      .mockImplementationOnce(opening)
      // Asked for at once for the next waiting transaction, after the first got its connection and
      // before it could use it: the first one's caller gives up meanwhile.
      .mockImplementationOnce(async () => {
        caller.abort(new Error('the check gave up'))
        return opening()
      })
    const limited = (signal: AbortSignal) =>
      repository.withTransactionLimits({ signal, statementTimeoutMs: 1_500 })

    const first = limited(caller.signal).transaction((transaction) => transaction.listArticles())
    const second = limited(new AbortController().signal).transaction((transaction) =>
      transaction.listArticles(),
    )

    await expect(first).rejects.toThrow('the check gave up')
    await expect(second).resolves.toEqual([])
    expect(sessions.map(({ statements }) => statements)).toEqual([
      [],
      ['BEGIN', limit, 'SET CONSTRAINTS ALL DEFERRED', listArticles, 'COMMIT'],
    ])
    for (const { release } of sessions) expect(release).toHaveBeenCalledExactlyOnceWith()
  })

  it('closes the connection of a limited transaction that fails, with its error, where the repository’s own rolls back', async () => {
    const denied = permissionDenied()
    const { repository, sessions } = sessionPool(undefined, (text) =>
      /\bFROM articles\b/.test(text) ? denied : null,
    )
    const limited = repository.withTransactionLimits({
      signal: new AbortController().signal,
      statementTimeoutMs: 1_500,
    })

    await expect(limited.transaction((transaction) => transaction.listArticles())).rejects.toBe(
      denied,
    )
    await expect(repository.transaction((transaction) => transaction.listArticles())).rejects.toBe(
      denied,
    )

    expect(sessions.map(({ statements }) => statements)).toEqual([
      ['BEGIN', limit, 'SET CONSTRAINTS ALL DEFERRED', listArticles],
      ['BEGIN', 'SET CONSTRAINTS ALL DEFERRED', listArticles, 'ROLLBACK'],
    ])
    expect(sessions[0]?.release).toHaveBeenCalledExactlyOnceWith(true)
    expect(sessions[1]?.release).toHaveBeenCalledExactlyOnceWith()
  })

  it('refuses a limit PostgreSQL would not keep, and limits for work under an exclusive lock', async () => {
    const { pool } = sessionPool()
    const repository = new PostgresContentRepository(pool, exclusiveClient)
    const signal = new AbortController().signal

    // A statement_timeout of 0 turns the limit off.
    for (const statementTimeoutMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => repository.withTransactionLimits({ signal, statementTimeoutMs })).toThrow(
        RangeError,
      )
    }
    // Exclusive work runs on its lock's own session, whose limits are its own.
    await expect(
      repository.tryExclusive('fixture-lock', async (locked) =>
        (locked as PostgresContentRepository).withTransactionLimits({
          signal,
          statementTimeoutMs: 1_500,
        }),
      ),
    ).rejects.toThrow('Exclusive repository work cannot take other limits.')
  })
})

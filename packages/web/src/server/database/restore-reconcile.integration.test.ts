import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { Client, Pool } from 'pg'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { CURRENT_CONTENT_DOCUMENT_VERSION } from '../content/document'
import { ContentService } from '../content/service'
import { createLogger } from '../observability/logger'
import { quotedIdentifier } from '../operations/restore-drill-postgres'
import { subscriptionConsent } from '../subscriptions/consent'
import { OwnerSubscriberOperations } from '../subscriptions/owner-operations'
import type { SubscriptionStore, SubscriptionTransaction } from '../subscriptions/ports'
import { SubscriptionService } from '../subscriptions/service'
import { applyContentMigrations, readContentMigrations } from './migrations'
import { PostgresContentRepository } from './postgres-content-repository'
import { PostgresSubscriptionStore } from './postgres-subscriptions'

function requiredEnvironment(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error('Restore reconciliation integration services are required.')
  return value
}

const databaseUrl = requiredEnvironment('TASK42_DATABASE_URL')
const composeFile = requiredEnvironment('TASK42_COMPOSE_FILE')
const repositoryRoot = fileURLToPath(new URL('../../../../../', import.meta.url))
const runbooks = path.join(repositoryRoot, 'docs/deployment/runbooks')
const inventoryScript = path.join(runbooks, 'restore-inventory.sh')
const reconcileScript = path.join(runbooks, 'restore-reconcile.sh')

// The application's clock in this fixture. The backup's snapshot is taken at `snapshotAt`. The
// erasure is stamped a second before it, and commits after it.
const before = '2026-11-20T09:00:00.000Z'
const stampedBefore = '2026-11-20T09:59:59.000Z'
const snapshotAt = '2026-11-20T10:00:00.000Z'
const after = '2026-11-20T10:30:00.000Z'
const subscriberTables = [
  'subscribers',
  'subscriber_consents',
  'subscription_events',
  'subscription_tokens',
] as const

const address = (name: string) => [name, 'example.test'].join('@')
const readers = {
  unsubscribes: address('reader-unsubscribes'),
  erased: address('reader-erased'),
  exported: address('reader-exported'),
  arrives: address('reader-arrives'),
}
/** Text as plan.sql carries a row: hexadecimal UTF-8, as a bind parameter. */
const hexadecimal = (text: string) => Buffer.from(text, 'utf8').toString('hex')
const planReady = (rows: number) =>
  `Plan ready. Rows to apply: ${String(rows)}; rows left for the owner: 0`

/**
 * psql for the runbook scripts: the Compose server's own PostgreSQL 18 client, through `docker
 * compose exec`, so the host needs no client. The service magazine-old names the frozen source and
 * magazine-new the restored copy. A --file that names a file of this machine is read through
 * standard input, as the container cannot see it.
 */
const dockerPsql = [
  'psql() {',
  '  local database argument input=""',
  '  local -a forwarded=()',
  '  case "$1" in',
  '    --dbname=service=magazine-old) database=$RECONCILE_SOURCE_DATABASE ;;',
  '    --dbname=service=magazine-new) database=$RECONCILE_RESTORED_DATABASE ;;',
  '    *) return 2 ;;',
  '  esac',
  '  shift',
  '  for argument in "$@"; do',
  '    case "$argument" in',
  '      --file=-) forwarded+=("$argument") ;;',
  '      --file=*) input=${argument#--file=}; forwarded+=(--file=-) ;;',
  '      *) forwarded+=("$argument") ;;',
  '    esac',
  '  done',
  '  if [ -n "$input" ]; then',
  '    docker compose --file "$RECONCILE_COMPOSE_FILE" exec -T postgres \\',
  '      psql --username=task42 --dbname="$database" "${forwarded[@]}" < "$input"',
  '  else',
  '    docker compose --file "$RECONCILE_COMPOSE_FILE" exec -T postgres \\',
  '      psql --username=task42 --dbname="$database" "${forwarded[@]}"',
  '  fi',
  '}',
  'export -f psql',
].join('\n')

interface ShellRun {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

function createTestPool(connectionString: string): Pool {
  const pool = new Pool({ connectionString })
  // DROP DATABASE … WITH (FORCE) in afterEach ends this pool's idle connections (57P01).
  pool.on('error', (error: Error & { code?: string }) => {
    if (error.code !== '57P01') throw error
  })
  return pool
}

/** Runs `docker compose` on the fixture, with `input` on standard input, and returns its output. */
function compose(args: readonly string[], input?: Buffer): Buffer {
  const result = spawnSync('docker', ['compose', '--file', composeFile, ...args], {
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024,
    timeout: 60_000,
  })
  if (result.error || result.status !== 0) {
    throw new Error(`docker compose ${args.slice(0, 3).join(' ')} failed`)
  }
  return result.stdout
}

/** The command of "Restore lost rows" step 8 that applies the plan, its continuations joined. */
async function documentedApply(): Promise<string> {
  const runbook = await readFile(path.join(runbooks, 'migration-rollback.md'), 'utf8')
  const lines = runbook.split('\n').map((line) => line.trim())
  const first = lines.findIndex((line) =>
    line.startsWith('psql --dbname=service=magazine-new --no-psqlrc --variable=ON_ERROR_STOP=1'),
  )
  if (first < 0) throw new Error('migration-rollback.md documents no apply command')
  const parts: string[] = []
  for (const line of lines.slice(first)) {
    parts.push(line.replace(/\s*\\$/, ''))
    if (!line.endsWith('\\')) break
  }
  return parts.join(' ')
}

/** Every row of the subscriber tables, as JSON, in key order. */
async function subscriberRows(pool: Pool): Promise<Record<string, string[]>> {
  const rows: Record<string, string[]> = {}
  for (const table of subscriberTables) {
    const key = table === 'subscription_tokens' ? 'token_hash' : 'id'
    const result = await pool.query<{ row: string }>(
      `SELECT to_jsonb(t)::text AS row FROM ${table} AS t ORDER BY ${key}`,
    )
    rows[table] = result.rows.map(({ row }) => row)
  }
  return rows
}

/** Every file of a run directory, by name. */
async function runFiles(directory: string | undefined): Promise<Record<string, string>> {
  const files: Record<string, string> = {}
  if (directory === undefined || !existsSync(directory)) return files
  for (const name of await readdir(directory)) {
    files[name] = await readFile(path.join(directory, name), 'utf8')
  }
  return files
}

const runDirectory = (run: ShellRun) => /^Run directory: (.+)$/m.exec(run.stdout)?.[1]

describe('restore reconciliation on PostgreSQL 18', () => {
  let admin: Pool
  let source: Pool
  let restored: Pool
  let names: { source: string; restored: string }
  let directory: string

  beforeEach(async () => {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 20)
    names = {
      source: `restore_reconcile_source_${suffix}`,
      restored: `restore_reconcile_restored_${suffix}`,
    }
    admin = createTestPool(databaseUrl)
    for (const name of Object.values(names)) {
      await admin.query(`CREATE DATABASE ${quotedIdentifier(name)} TEMPLATE template0`)
    }
    const url = (name: string) => {
      const target = new URL(databaseUrl)
      target.pathname = `/${name}`
      return target.href
    }
    source = createTestPool(url(names.source))
    restored = createTestPool(url(names.restored))
    await applyContentMigrations(source, await readContentMigrations())
    directory = await mkdtemp(path.join(tmpdir(), 'restore-reconcile-'))
  }, 60_000)

  afterEach(async () => {
    await source.end()
    await restored.end()
    for (const name of Object.values(names)) {
      await admin.query(`DROP DATABASE IF EXISTS ${quotedIdentifier(name)} WITH (FORCE)`)
    }
    await admin.end()
    await rm(directory, { recursive: true, force: true })
  }, 60_000)

  /**
   * Runs `command` in bash with the docker psql, the fixture's databases and `args` as $1…. The
   * service magazine-new names `restoredDatabase`, the restored copy unless a test points it at
   * another database.
   */
  function shell(
    command: string,
    args: readonly string[],
    restoredDatabase = names.restored,
  ): Promise<ShellRun> {
    const child = spawn('bash', ['-c', `${dockerPsql}\n${command}`, 'restore-reconcile', ...args], {
      env: {
        ...process.env,
        RECONCILE_COMPOSE_FILE: composeFile,
        RECONCILE_SOURCE_DATABASE: names.source,
        RECONCILE_RESTORED_DATABASE: restoredDatabase,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk
    })
    return new Promise((resolve, reject) => {
      child.on('error', reject)
      child.on('close', (status) => {
        resolve({ status, stdout, stderr })
      })
    })
  }

  const inventory = () =>
    shell('bash "$1" "$2"', [inventoryScript, path.join(directory, 'inventory')])
  const reconcile = (inventoryRun: string) =>
    shell('bash "$1" "$2" "$3"', [reconcileScript, inventoryRun, path.join(directory, 'reconcile')])
  const reopenCheck = (inventoryRun: string) =>
    shell('bash "$1" --reopen-check "$2" "$3"', [
      reconcileScript,
      inventoryRun,
      path.join(directory, 'reconcile'),
    ])

  /** Dumps database `from` now, and restores the dump into the empty database `to`. */
  function copyDatabase(from: string, to: string): void {
    const dump = compose([
      'exec',
      '-T',
      'postgres',
      'pg_dump',
      '--username=task42',
      `--dbname=${from}`,
      '--format=custom',
      '--no-owner',
      '--no-privileges',
    ])
    compose(
      [
        'exec',
        '-T',
        'postgres',
        'pg_restore',
        '--username=task42',
        `--dbname=${to}`,
        '--no-owner',
        '--no-privileges',
        '--exit-on-error',
        '--single-transaction',
      ],
      dump,
    )
  }

  /** The backup's snapshot: the frozen source, dumped now, restored into the restored copy. */
  function snapshot(): void {
    copyDatabase(names.source, names.restored)
  }

  function services(pool: Pool, at: string, store?: SubscriptionStore) {
    const repository = new PostgresContentRepository(pool)
    const subscriptionStore = store ?? new PostgresSubscriptionStore(repository)
    const clock = { now: () => new Date(at) }
    return {
      repository,
      subscriptions: new SubscriptionService(subscriptionStore, clock),
      owner: new OwnerSubscriberOperations(
        subscriptionStore,
        createLogger({ correlationId: 'restore-reconcile', sink: () => undefined }),
        clock,
      ),
    }
  }

  async function subscribe(at: string, email: string): Promise<string> {
    const { subscriptions } = services(source, at)
    await subscriptions.subscribe({
      email,
      consentTextVersion: subscriptionConsent.version,
      source: 'subscription-form',
    })
    const row = await source.query<{ id: string }>(
      'SELECT id FROM subscribers WHERE email_canonical = $1',
      [email],
    )
    return row.rows[0]?.id ?? ''
  }

  /** Subscribes and confirms `email`, then issues a newsletter's unsubscribe token. */
  async function confirmedReader(email: string) {
    const id = await subscribe(before, email)
    const { subscriptions } = services(source, before)
    const consent = await source.query<{ id: string }>(
      'SELECT id FROM subscriber_consents WHERE subscriber_id = $1',
      [id],
    )
    const confirm = await subscriptions.prepareConfirmation({
      subscriberId: id,
      consentId: consent.rows[0]?.id ?? '',
    })
    expect(await subscriptions.confirm({ token: confirm?.token })).toBe('confirmed')
    const unsubscribe = await subscriptions.issueUnsubscribeToken({ subscriberId: id })
    return { id, tokens: [confirm?.token ?? '', unsubscribe?.token ?? ''] }
  }

  /**
   * Applies a plan with the command of "Restore lost rows" step 8, to the restored copy, or to
   * `database` when its service names another one.
   */
  async function applyPlan(planRun: string, database = names.restored): Promise<ShellRun> {
    return shell(`plan_run=$1\n${await documentedApply()}`, [planRun], database)
  }

  /**
   * A reader who confirmed before the snapshot and unsubscribed after it, and the plan that carries
   * the unsubscribe: the subscriber, its consent, its token and the new event.
   */
  async function plannedUnsubscribe(): Promise<{ id: string; planRun: string }> {
    const reader = await confirmedReader(readers.unsubscribes)
    snapshot()
    expect(
      await services(source, after).subscriptions.unsubscribe({ token: reader.tokens[1] }),
    ).toBe('unsubscribed')
    const planned = await reconcile(runDirectory(await inventory()) ?? '')
    expect(planned.stdout.trimEnd().split('\n').at(-1)).toBe(planReady(4))
    return { id: reader.id, planRun: runDirectory(planned) ?? '' }
  }

  /** A connection string for one of the fixture's databases. */
  function databaseAt(name: string): string {
    const target = new URL(databaseUrl)
    target.pathname = `/${name}`
    return target.href
  }

  /** Waits until a session of the restored copy waits for a lock: `relation` or `transactionid`. */
  async function waitingFor(lock: 'relation' | 'transactionid'): Promise<void> {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const waiting = await admin.query(
        "SELECT pid FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock' AND wait_event = $2",
        [names.restored, lock],
      )
      if (waiting.rows.length > 0) return
      await delay(50)
    }
    throw new Error(`No session of the restored copy waited for a ${lock} lock`)
  }

  /** The Compose PostgreSQL server's log, once it shows every marker, for up to fifteen seconds. */
  async function serverLog(markers: readonly string[]): Promise<string> {
    for (let attempt = 0; attempt < 150; attempt += 1) {
      const log = compose(['logs', '--no-color', 'postgres']).toString('utf8')
      if (markers.every((marker) => log.includes(marker))) return log
      await delay(100)
    }
    throw new Error('The PostgreSQL server log does not show the expected errors')
  }

  it('carries the changes after the snapshot, an erasure that straddles it included, and verifies itself', async () => {
    const unsubscribes = await confirmedReader(readers.unsubscribes)
    const erased = await confirmedReader(readers.erased)
    const exported = await subscribe(before, readers.exported)

    // The erasure takes its time before the snapshot, and holds its transaction open across it.
    let entered!: () => void
    let release!: () => void
    const inside = new Promise<void>((resolve) => {
      entered = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const store = new PostgresSubscriptionStore(new PostgresContentRepository(source))
    const held: SubscriptionStore = {
      transaction: <T>(
        work: (transaction: SubscriptionTransaction) => Promise<T>,
        options?: { readonly snapshot?: boolean },
      ) =>
        store.transaction(async (transaction) => {
          const result = await work(transaction)
          entered()
          await gate
          return result
        }, options),
    }
    const erasing = services(source, stampedBefore, held).owner.eraseSubscriber(
      readers.erased,
      readers.erased,
    )
    await inside
    snapshot()
    release()
    expect(await erasing).toBe('erased')
    const erasure = await source.query<{ created_at: Date }>(
      "SELECT created_at FROM subscription_events WHERE subscriber_id = $1 AND type = 'erased'",
      [erased.id],
    )
    expect(erasure.rows[0]?.created_at.toISOString()).toBe(stampedBefore)
    expect(stampedBefore < snapshotAt).toBe(true)
    // The restored copy holds the snapshot: the erasure is not in it, and the address is.
    expect(
      (
        await restored.query<{ email_canonical: string | null }>(
          'SELECT email_canonical FROM subscribers WHERE id = $1',
          [erased.id],
        )
      ).rows,
    ).toEqual([{ email_canonical: readers.erased }])

    // After the snapshot: an unsubscribe, an export, a new subscriber and an edit of the owner's.
    const later = services(source, after)
    expect(await later.subscriptions.unsubscribe({ token: unsubscribes.tokens[1] })).toBe(
      'unsubscribed',
    )
    expect(await later.owner.exportSubscriber(readers.exported)).not.toBeNull()
    const arrives = await subscribe(after, readers.arrives)
    const arrivesConsent = await source.query<{ id: string }>(
      'SELECT id FROM subscriber_consents WHERE subscriber_id = $1',
      [arrives],
    )
    const arrivesToken = await later.subscriptions.prepareConfirmation({
      subscriberId: arrives,
      consentId: arrivesConsent.rows[0]?.id ?? '',
    })
    await new ContentService(later.repository, { now: () => new Date(after) }).createArticle({
      id: 'story-after-snapshot',
      title: 'Written after the snapshot',
      dek: '',
      slug: 'written-after-the-snapshot',
      idempotencyKey: 'create-story-after-snapshot',
      document: {
        articleId: 'story-after-snapshot',
        schemaVersion: CURRENT_CONTENT_DOCUMENT_VERSION,
        migrationProvenance: [],
        title: 'Written after the snapshot',
        document: {
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Later.' }] }],
        },
      },
    })

    const listed = await inventory()
    expect(listed.status).toBe(0)
    expect(listed.stdout.trimEnd().split('\n').at(-1)).toBe(
      'RECONCILE: subscriber records differ between the two sides; plan them with restore-reconcile.sh',
    )
    const planned = await reconcile(runDirectory(listed) ?? '')
    expect(planned.status).toBe(0)
    const plan = await runFiles(runDirectory(planned))
    const summary = (plan['summary.txt'] ?? '').trimEnd().split('\n')
    const ownerRows = (plan['expected-report.txt'] ?? '').trimEnd().split('\n').length - 1
    expect(summary.at(-1)).toBe(
      `Plan ready. Rows to apply: 15; rows left for the owner: ${String(ownerRows)}`,
    )
    expect(summary.filter((line) => line.startsWith('update: subscribers '))).toEqual(
      [unsubscribes.id, erased.id].map((id) => `update: subscribers ["${id}"]`).sort(),
    )
    expect(summary).toContain(`insert: subscribers ["${arrives}"]`)
    expect(summary.filter((line) => line.startsWith('delete: subscription_tokens '))).toHaveLength(
      2,
    )
    expect(ownerRows).toBeGreaterThan(0)
    expect(plan['expected-report.txt']).toMatch(/^only in the frozen source: articles \["story-/m)
    expect(plan['expected-report.txt']).not.toMatch(/: subscri/)

    const apply = await applyPlan(runDirectory(planned) ?? '')
    expect([apply.status, apply.stdout]).toEqual([0, 'Plan applied: 15 rows as planned\n'])

    // The restored copy now holds the frozen source's subscriber records, row for row.
    expect(await subscriberRows(restored)).toEqual(await subscriberRows(source))
    const erasedRow = await restored.query<{
      email_canonical: string | null
      status: string
    }>('SELECT email_canonical, status FROM subscribers WHERE id = $1', [erased.id])
    expect(erasedRow.rows).toEqual([{ email_canonical: null, status: 'unsubscribed' }])
    const erasedTokens = await restored.query(
      'SELECT token_hash FROM subscription_tokens WHERE subscriber_id = $1',
      [erased.id],
    )
    expect(erasedTokens.rows).toEqual([])
    const confirmation = await restored.query<{ status: string }>(
      "SELECT status FROM outbox_events WHERE type = 'email.subscription-confirm' AND aggregate_id = $1",
      [arrives],
    )
    expect(confirmation.rows).toEqual([{ status: 'pending' }])
    const exportedEvents = await restored.query(
      "SELECT id FROM subscription_events WHERE subscriber_id = $1 AND type = 'exported'",
      [exported],
    )
    expect(exportedEvents.rows).toHaveLength(1)
    // The owner's edit stays for the owner to enter again.
    expect(
      (await restored.query("SELECT id FROM articles WHERE id = 'story-after-snapshot'")).rows,
    ).toEqual([])

    // The inventory after the apply prints exactly the report that the plan expects.
    const verified = await inventory()
    const report = (await runFiles(runDirectory(verified)))['report.txt']
    expect(report).toBe(plan['expected-report.txt'])

    // A second apply fails its first check and changes nothing.
    const rows = await subscriberRows(restored)
    const again = await applyPlan(runDirectory(planned) ?? '')
    expect(again.status).toBe(3)
    expect(again.stderr).toContain('is not as planned before the apply')
    expect(await subscriberRows(restored)).toEqual(rows)

    // No address and no token is printed or kept outside plan.sql. plan.sql holds the addresses
    // of the rows it writes, and never the erased one.
    const tokens = [...unsubscribes.tokens, ...erased.tokens, arrivesToken?.token ?? '']
    expect(tokens.every((token) => token.length === 43)).toBe(true)
    const shown = [listed, planned, apply, verified, again]
      .flatMap((run) => [run.stdout, run.stderr])
      .concat(
        Object.entries(plan)
          .filter(([name]) => name !== 'plan.sql')
          .map(([, contents]) => contents),
        Object.values(await runFiles(runDirectory(listed))),
        report ?? '',
      )
      .join('\n')
    for (const secret of [...Object.values(readers), ...tokens]) {
      expect(shown).not.toContain(secret)
    }
    // plan.sql holds the rows it writes only as hexadecimal bind parameters: no statement text
    // holds an address. It never holds the erased address, and no token is stored anywhere.
    expect(plan['plan.sql']).toContain(hexadecimal(readers.arrives))
    expect(plan['plan.sql']).not.toContain(readers.arrives)
    expect(plan['plan.sql']).not.toContain(hexadecimal(readers.erased))
    for (const token of tokens) expect(plan['plan.sql']).not.toContain(token)
    // The working files that held the frozen source's rows are gone.
    for (const working of ['source.current', 'contents.sql', 'statements.sql']) {
      expect(Object.keys(plan)).not.toContain(working)
    }
  }, 180_000)

  it('stops when the frozen source records an erasure but shows the row from before it, and changes nothing', async () => {
    // A pending reader, without tokens, so that only the erasure decides.
    const id = await subscribe(before, readers.erased)
    snapshot()
    expect(
      await services(source, after).owner.eraseSubscriber(readers.erased, readers.erased),
    ).toBe('erased')
    // The damage: the frozen source shows the row from before the erasure again, as the restored
    // copy holds it, and keeps the erasure's event and the withdrawal of the consent.
    const earlier = await restored.query<{
      email_canonical: string | null
      status: string
      confirmed_at: Date | null
      unsubscribed_at: Date | null
      updated_at: Date
    }>(
      'SELECT email_canonical, status, confirmed_at, unsubscribed_at, updated_at FROM subscribers WHERE id = $1',
      [id],
    )
    const row = earlier.rows[0]
    await source.query(
      'UPDATE subscribers SET email_canonical = $2, status = $3, confirmed_at = $4, unsubscribed_at = $5, updated_at = $6 WHERE id = $1',
      [
        id,
        row?.email_canonical,
        row?.status,
        row?.confirmed_at,
        row?.unsubscribed_at,
        row?.updated_at,
      ],
    )
    const sourceRow = (await subscriberRows(source)).subscribers
    expect(sourceRow).toEqual((await subscriberRows(restored)).subscribers)
    const rows = await subscriberRows(restored)

    const listed = await inventory()
    expect(listed.stdout.trimEnd().split('\n').at(-1)).toBe(
      'RECONCILE: subscriber records differ between the two sides; plan them with restore-reconcile.sh',
    )
    const planned = await reconcile(runDirectory(listed) ?? '')
    expect(planned.status).toBe(0)
    const files = await runFiles(runDirectory(planned))
    expect(files['summary.txt']).toBe(
      [
        `stop: subscribers ["${id}"]: an erasure of this subscriber is in the history, but its row is not anonymized`,
        "STOP, keep both databases closed: the frozen source's rows contradict an erasure that its history records",
        '',
      ].join('\n'),
    )
    expect(Object.keys(files)).not.toContain('plan.sql')
    // The restored copy is unchanged: it records no erasure while it keeps the address.
    expect(await subscriberRows(restored)).toEqual(rows)
    expect(
      (
        await restored.query(
          "SELECT id FROM subscription_events WHERE subscriber_id = $1 AND type = 'erased'",
          [id],
        )
      ).rows,
    ).toEqual([])
    const shown = [listed, planned]
      .flatMap((run) => [run.stdout, run.stderr])
      .concat(Object.values(files), Object.values(await runFiles(runDirectory(listed))))
      .join('\n')
    expect(shown).not.toContain(readers.erased)
  }, 180_000)

  it('stops on an unsubscribe that the frozen source records without its effects, and changes nothing', async () => {
    const reader = await confirmedReader(readers.unsubscribes)
    snapshot()
    const restoredRows = await subscriberRows(restored)
    expect(
      await services(source, after).subscriptions.unsubscribe({ token: reader.tokens[1] }),
    ).toBe('unsubscribed')
    // The damage: the frozen source keeps the unsubscribe's event, but its reader is confirmed
    // again, with the open consent and the unused unsubscribe token that the restored copy holds.
    await source.query(
      "UPDATE subscribers SET status = 'confirmed', unsubscribed_at = NULL, updated_at = $2 WHERE id = $1",
      [reader.id, before],
    )
    await source.query(
      'UPDATE subscriber_consents SET withdrawn_at = NULL WHERE subscriber_id = $1',
      [reader.id],
    )
    await source.query(
      "UPDATE subscription_tokens SET consumed_at = NULL WHERE subscriber_id = $1 AND purpose = 'unsubscribe'",
      [reader.id],
    )
    const damaged = await subscriberRows(source)
    for (const table of ['subscribers', 'subscriber_consents', 'subscription_tokens'] as const) {
      expect(damaged[table]).toEqual(restoredRows[table])
    }
    expect(damaged.subscription_events).toHaveLength(
      (restoredRows.subscription_events ?? []).length + 1,
    )
    const consent = await source.query<{ id: string }>(
      'SELECT id FROM subscriber_consents WHERE subscriber_id = $1',
      [reader.id],
    )
    const token = await source.query<{ token_hash: string }>(
      "SELECT token_hash FROM subscription_tokens WHERE subscriber_id = $1 AND purpose = 'unsubscribe'",
      [reader.id],
    )
    const event = await source.query<{ id: string }>(
      "SELECT id FROM subscription_events WHERE subscriber_id = $1 AND type = 'unsubscribed'",
      [reader.id],
    )

    const listed = await inventory()
    expect(listed.stdout.trimEnd().split('\n').at(-1)).toBe(
      'RECONCILE: subscriber records differ between the two sides; plan them with restore-reconcile.sh',
    )
    const planned = await reconcile(runDirectory(listed) ?? '')
    expect(planned.status).toBe(0)
    const files = await runFiles(runDirectory(planned))
    // Replayed on the restored copy's state, the unsubscribe withdraws the consent, uses the token
    // and ends the subscription, and the frozen source shows none of it. Its token is unused there,
    // so the unsubscribe lacks the token that it used as well.
    expect(files['summary.txt']).toBe(
      [
        `stop: subscriber_consents ["${consent.rows[0]?.id ?? ''}"]: its new events withdraw this consent, but the frozen source holds it open`,
        `stop: subscribers ["${reader.id}"]: its status is not the one that its new events lead to`,
        `stop: subscription_events ["${event.rows[0]?.id ?? ''}"]: the frozen source holds no unsubscribe token that this unsubscribe used`,
        `stop: subscription_tokens ["${token.rows[0]?.token_hash ?? ''}"]: its new events use this token, but the frozen source holds it unused`,
        'STOP, keep both databases closed: a privacy record changed in a way the application never makes',
        '',
      ].join('\n'),
    )
    expect(Object.keys(files)).not.toContain('plan.sql')
    // The restored copy is unchanged: it records no unsubscribe that never took effect.
    expect(await subscriberRows(restored)).toEqual(restoredRows)
    const shown = [listed, planned]
      .flatMap((run) => [run.stdout, run.stderr])
      .concat(Object.values(files), Object.values(await runFiles(runDirectory(listed))))
      .join('\n')
    expect(shown).not.toContain(readers.unsubscribes)
    for (const secret of reader.tokens) expect(shown).not.toContain(secret)
  }, 180_000)

  it('never puts a reader back on the list on a confirmation without its token, and changes nothing', async () => {
    // Before the snapshot, a reader confirms, then unsubscribes.
    const reader = await confirmedReader(readers.unsubscribes)
    expect(
      await services(source, before).subscriptions.unsubscribe({ token: reader.tokens[1] }),
    ).toBe('unsubscribed')
    snapshot()
    const restoredRows = await subscriberRows(restored)
    // After it, the reader asks again, through the application. Then the damage: the frozen source
    // records a confirmation of the new consent, and the reader as confirmed, but no confirmation
    // token was ever issued for it, let alone used.
    const asked = await services(source, after).subscriptions.subscribe({
      email: readers.unsubscribes,
      consentTextVersion: subscriptionConsent.version,
      source: 'subscription-form',
    })
    expect(asked).toBe('confirmation-queued')
    const consent = await source.query<{ id: string }>(
      'SELECT id FROM subscriber_consents WHERE subscriber_id = $1 AND withdrawn_at IS NULL',
      [reader.id],
    )
    const forged = `subscription-event-${randomUUID()}`
    const confirmedAt = '2026-11-20T10:45:00.000Z'
    await source.query(
      "INSERT INTO subscription_events (id, subscriber_id, type, consent_id, created_at) VALUES ($1, $2, 'confirmed', $3, $4)",
      [forged, reader.id, consent.rows[0]?.id, confirmedAt],
    )
    await source.query(
      "UPDATE subscribers SET status = 'confirmed', confirmed_at = $2, updated_at = $2 WHERE id = $1",
      [reader.id, confirmedAt],
    )
    const tokens = await source.query(
      'SELECT token_hash FROM subscription_tokens WHERE subscriber_id = $1 AND consumed_at = $2',
      [reader.id, confirmedAt],
    )
    expect(tokens.rows).toEqual([])

    const listed = await inventory()
    expect(listed.stdout.trimEnd().split('\n').at(-1)).toBe(
      'RECONCILE: subscriber records differ between the two sides; plan them with restore-reconcile.sh',
    )
    const planned = await reconcile(runDirectory(listed) ?? '')
    expect(planned.status).toBe(0)
    const files = await runFiles(runDirectory(planned))
    // Everything else replays: the request makes the reader pending again with a new consent, and
    // the confirmation makes the reader confirmed, as the frozen source shows. Only the token that
    // the application needs for a confirmation is missing, and that stops the plan.
    expect(files['summary.txt']).toBe(
      [
        `stop: subscription_events ["${forged}"]: the frozen source holds no confirmation token of its consent that this confirmation used`,
        'STOP, keep both databases closed: a privacy record changed in a way the application never makes',
        '',
      ].join('\n'),
    )
    expect(Object.keys(files)).not.toContain('plan.sql')
    // The restored copy is unchanged: the reader is still unsubscribed there, off the list.
    expect(await subscriberRows(restored)).toEqual(restoredRows)
    const status = await restored.query<{ status: string }>(
      'SELECT status FROM subscribers WHERE id = $1',
      [reader.id],
    )
    expect(status.rows).toEqual([{ status: 'unsubscribed' }])
    const shown = [listed, planned]
      .flatMap((run) => [run.stdout, run.stderr])
      .concat(Object.values(files), Object.values(await runFiles(runDirectory(listed))))
      .join('\n')
    expect(shown).not.toContain(readers.unsubscribes)
    for (const secret of reader.tokens) expect(shown).not.toContain(secret)
  }, 180_000)

  it('never confirms a reader with a token dated before the request that granted its consent, and changes nothing', async () => {
    snapshot()
    // After the snapshot, a reader subscribes, is sent a confirmation token for the consent of that
    // request, and confirms with it, a few minutes apart: the plan carries it all.
    const issuedAt = '2026-11-20T10:35:00.000Z'
    const confirmedAt = '2026-11-20T10:40:00.000Z'
    const id = await subscribe(after, readers.arrives)
    const consent = await source.query<{ id: string }>(
      'SELECT id FROM subscriber_consents WHERE subscriber_id = $1',
      [id],
    )
    const issued = await services(source, issuedAt).subscriptions.prepareConfirmation({
      subscriberId: id,
      consentId: consent.rows[0]?.id ?? '',
    })
    expect(
      await services(source, confirmedAt).subscriptions.confirm({ token: issued?.token }),
    ).toBe('confirmed')
    const carried = await reconcile(runDirectory(await inventory()) ?? '')
    expect(carried.stdout.trimEnd().split('\n').at(-1)).toBe(planReady(6))

    // The damage: the token is dated before the request that granted its consent, after the
    // snapshot, with the expiry that the application would have given it then, and is still used
    // at the confirmation's time, after its date and before it expired. The application issues a
    // confirmation token only for a consent that is open then.
    await source.query(
      'UPDATE subscription_tokens SET created_at = $2, expires_at = expires_at - (created_at - $2::timestamptz) WHERE subscriber_id = $1',
      [id, '2026-11-20T10:20:00.000Z'],
    )
    const token = await source.query<{ token_hash: string }>(
      'SELECT token_hash FROM subscription_tokens WHERE subscriber_id = $1',
      [id],
    )
    const event = await source.query<{ id: string }>(
      "SELECT id FROM subscription_events WHERE subscriber_id = $1 AND type = 'confirmed'",
      [id],
    )
    const rows = await subscriberRows(restored)
    const listed = await inventory()
    expect(listed.stdout.trimEnd().split('\n').at(-1)).toBe(
      'RECONCILE: subscriber records differ between the two sides; plan them with restore-reconcile.sh',
    )
    const planned = await reconcile(runDirectory(listed) ?? '')
    expect(planned.status).toBe(0)
    const files = await runFiles(runDirectory(planned))
    expect(files['summary.txt']).toBe(
      [
        `stop: subscription_events ["${event.rows[0]?.id ?? ''}"]: the frozen source holds no confirmation token of its consent that this confirmation used`,
        `stop: subscription_tokens ["${token.rows[0]?.token_hash ?? ''}"]: the application cannot issue this token in the state of its subscriber at the time of its issue`,
        'STOP, keep both databases closed: a privacy record changed in a way the application never makes',
        '',
      ].join('\n'),
    )
    expect(Object.keys(files)).not.toContain('plan.sql')

    // Dated at its issue again, but expiring ten days after it, where the application gives a
    // confirmation token three days: the token stops, and authorizes no confirmation.
    await source.query(
      "UPDATE subscription_tokens SET created_at = $2, expires_at = $2::timestamptz + interval '240 hours' WHERE subscriber_id = $1",
      [id, issuedAt],
    )
    const moved = await reconcile(runDirectory(await inventory()) ?? '')
    expect(moved.status).toBe(0)
    const movedFiles = await runFiles(runDirectory(moved))
    expect(movedFiles['summary.txt']).toBe(
      [
        `stop: subscription_events ["${event.rows[0]?.id ?? ''}"]: the frozen source holds no confirmation token of its consent that this confirmation used`,
        `stop: subscription_tokens ["${token.rows[0]?.token_hash ?? ''}"]: the expiry of this token is not its issue time plus the lifetime that the application gives a token of its purpose`,
        'STOP, keep both databases closed: a privacy record changed in a way the application never makes',
        '',
      ].join('\n'),
    )
    expect(Object.keys(movedFiles)).not.toContain('plan.sql')
    // The restored copy is unchanged: the reader is not there, let alone on the list.
    expect(await subscriberRows(restored)).toEqual(rows)
    const shown = [carried, listed, planned, moved]
      .flatMap((run) => [run.stdout, run.stderr])
      .concat(
        Object.values(files),
        Object.values(movedFiles),
        Object.values(await runFiles(runDirectory(listed))),
      )
      .join('\n')
    expect(shown).not.toContain(readers.arrives)
    expect(shown).not.toContain(issued?.token ?? '')
  }, 180_000)

  it('stops at the inventory when both sides record an erasure that their rows contradict', async () => {
    const id = await subscribe(before, readers.erased)
    expect(
      await services(source, before).owner.eraseSubscriber(readers.erased, readers.erased),
    ).toBe('erased')
    // The damage, before the snapshot: the address is back, and the erasure stays in the history.
    // So both sides hold the same erased event and the same surviving address, and no subscriber
    // record differs between them.
    await source.query('UPDATE subscribers SET email_canonical = $2 WHERE id = $1', [
      id,
      readers.erased,
    ])
    snapshot()
    const rows = await subscriberRows(restored)
    expect(await subscriberRows(source)).toEqual(rows)

    const listed = await inventory()
    expect(listed.status).toBe(0)
    const inventoried = await runFiles(runDirectory(listed))
    expect(inventoried['report.txt']).toBe(
      [
        `erasure contradicted in the frozen source: subscribers ["${id}"]`,
        `erasure contradicted in the restored copy: subscribers ["${id}"]`,
        "STOP, keep both databases closed: a database's rows contradict an erasure that its history records",
        '',
      ].join('\n'),
    )
    const planned = await reconcile(runDirectory(listed) ?? '')
    expect(planned).toEqual({
      status: 1,
      stdout: '',
      stderr:
        'restore-reconcile: the inventory verdict is not RECONCILE, so there is nothing to plan\n',
    })
    expect(await subscriberRows(restored)).toEqual(rows)
    const shown = [listed.stdout, listed.stderr, ...Object.values(inventoried)].join('\n')
    expect(shown).not.toContain(readers.erased)
  }, 180_000)

  it('names only consents of their own subscriber in the rows that it inserts, or fails and changes nothing', async () => {
    const pending = await subscribe(before, readers.arrives)
    const other = await confirmedReader(readers.unsubscribes)
    snapshot()
    // After the snapshot, the pending reader confirms: the plan inserts the confirmation, which
    // names the reader's consent, and the token that it used.
    const consent = await source.query<{ id: string }>(
      'SELECT id FROM subscriber_consents WHERE subscriber_id = $1',
      [pending],
    )
    const consentId = consent.rows[0]?.id ?? ''
    const later = services(source, after).subscriptions
    const issued = await later.prepareConfirmation({ subscriberId: pending, consentId })
    expect(await later.confirm({ token: issued?.token })).toBe('confirmed')
    const planned = await reconcile(runDirectory(await inventory()) ?? '')
    expect(planned.stdout.trimEnd().split('\n').at(-1)).toBe(planReady(3))
    // Then, in the restored copy, that consent comes to name the other reader.
    await restored.query('UPDATE subscriber_consents SET subscriber_id = $2 WHERE id = $1', [
      consentId,
      other.id,
    ])
    const rows = await subscriberRows(restored)
    const failed = await applyPlan(runDirectory(planned) ?? '')
    expect(failed.status).toBe(3)
    expect(failed.stderr).toContain(
      'restore-reconcile: a row that the plan inserts names a subscriber, or a consent of its subscriber, that the restored copy would lack',
    )
    expect(await subscriberRows(restored)).toEqual(rows)
  }, 180_000)

  it('stops before it loads a row when the restored copy logs statements, and keeps the rows out of the server log', async () => {
    const synthetic = address(`synthetic-${randomUUID()}`)
    const marker = `marker-${randomUUID()}`
    snapshot()
    const arrives = await subscribe(after, synthetic)
    const consent = await source.query<{ id: string }>(
      'SELECT id FROM subscriber_consents WHERE subscriber_id = $1',
      [arrives],
    )
    const issued = await services(source, after).subscriptions.prepareConfirmation({
      subscriberId: arrives,
      consentId: consent.rows[0]?.id ?? '',
    })
    expect(issued?.token).toHaveLength(43)
    const planned = await reconcile(runDirectory(await inventory()) ?? '')
    expect(planned.stdout.trimEnd().split('\n').at(-1)).toBe(planReady(5))

    // Every new session of the restored copy logs its statements, with their parameters. The
    // control shows it: a session's bound marker reaches the server log.
    await admin.query(
      `ALTER DATABASE ${quotedIdentifier(names.restored)} SET log_statement = 'all'`,
    )
    const control = new Client({ connectionString: databaseAt(names.restored) })
    await control.connect()
    try {
      const shown = await control.query<{ log_statement: string }>('SHOW log_statement')
      expect(shown.rows[0]?.log_statement).toBe('all')
      await control.query('SELECT $1::text AS marker', [marker])
    } finally {
      await control.end()
    }

    const rows = await subscriberRows(restored)
    const stopped = await applyPlan(runDirectory(planned) ?? '')
    const message =
      'restore-reconcile: the restored copy would log the rows of the plan (log_parameter_max_length, log_statement); turn that logging off and apply the plan again'
    expect(stopped.status).toBe(3)
    expect(stopped.stderr).toContain(message)
    expect(`${stopped.stdout}${stopped.stderr}`).not.toContain(synthetic)
    expect(await subscriberRows(restored)).toEqual(rows)
    const log = await serverLog([marker, message])
    for (const secret of [synthetic, hexadecimal(synthetic), issued?.token ?? '']) {
      expect(log).not.toContain(secret)
    }

    // With that logging off again, the same plan applies.
    await admin.query(`ALTER DATABASE ${quotedIdentifier(names.restored)} RESET log_statement`)
    const applied = await applyPlan(runDirectory(planned) ?? '')
    expect([applied.status, applied.stdout]).toEqual([0, 'Plan applied: 5 rows as planned\n'])
  }, 180_000)

  it('loads nothing into another database that a plan is pointed at, and leaves no row in its log', async () => {
    const synthetic = address(`synthetic-${randomUUID()}`)
    const marker = `marker-${randomUUID()}`
    snapshot()
    const arrives = await subscribe(after, synthetic)
    const consent = await source.query<{ id: string }>(
      'SELECT id FROM subscriber_consents WHERE subscriber_id = $1',
      [arrives],
    )
    const issued = await services(source, after).subscriptions.prepareConfirmation({
      subscriberId: arrives,
      consentId: consent.rows[0]?.id ?? '',
    })
    expect(issued?.token).toHaveLength(43)
    const planned = await reconcile(runDirectory(await inventory()) ?? '')
    expect(planned.stdout.trimEnd().split('\n').at(-1)).toBe(planReady(5))

    // Another database with the same tables and rows as the restored copy, but not the one that
    // the inventory read. It logs every statement with its parameters, so anything that the plan
    // sent it would reach the server log: the control's bound marker shows that it does.
    const other = `restore_reconcile_other_${randomUUID().replaceAll('-', '').slice(0, 20)}`
    await admin.query(`CREATE DATABASE ${quotedIdentifier(other)} TEMPLATE template0`)
    const otherPool = createTestPool(databaseAt(other))
    try {
      copyDatabase(names.restored, other)
      await admin.query(`ALTER DATABASE ${quotedIdentifier(other)} SET log_statement = 'all'`)
      const control = new Client({ connectionString: databaseAt(other) })
      await control.connect()
      try {
        const shown = await control.query<{ log_statement: string }>('SHOW log_statement')
        expect(shown.rows[0]?.log_statement).toBe('all')
        await control.query('SELECT $1::text AS marker', [marker])
      } finally {
        await control.end()
      }
      const otherRows = await subscriberRows(otherPool)
      const restoredRows = await subscriberRows(restored)

      // The plan checks its target first, before its logging check and before any row: it stops
      // on the identity, and the other database receives nothing that the plan carries.
      const stopped = await applyPlan(runDirectory(planned) ?? '', other)
      const message =
        'restore-reconcile: this plan applies only to the restored copy that the inventory read'
      expect(stopped.status).toBe(3)
      expect(stopped.stderr).toContain(message)
      expect(stopped.stderr).not.toContain('would log the rows of the plan')
      expect(`${stopped.stdout}${stopped.stderr}`).not.toContain(synthetic)
      expect(await subscriberRows(otherPool)).toEqual(otherRows)
      expect(await subscriberRows(restored)).toEqual(restoredRows)
      const log = await serverLog([marker, message])
      for (const secret of [synthetic, hexadecimal(synthetic), issued?.token ?? '']) {
        expect(log).not.toContain(secret)
      }
    } finally {
      await otherPool.end()
      await admin.query(`DROP DATABASE IF EXISTS ${quotedIdentifier(other)} WITH (FORCE)`)
    }

    // Pointed at the restored copy, the same plan applies.
    const applied = await applyPlan(runDirectory(planned) ?? '')
    expect([applied.status, applied.stdout]).toEqual([0, 'Plan applied: 5 rows as planned\n'])
  }, 180_000)

  it('keeps addresses and tokens out of the PostgreSQL server log when an apply fails', async () => {
    const synthetic = address(`synthetic-${randomUUID()}`)
    const control = address(`control-${randomUUID()}`)
    snapshot()
    // After the snapshot a reader subscribes with a synthetic address and is sent a token.
    const arrives = await subscribe(after, synthetic)
    const consent = await source.query<{ id: string }>(
      'SELECT id FROM subscriber_consents WHERE subscriber_id = $1',
      [arrives],
    )
    const issued = await services(source, after).subscriptions.prepareConfirmation({
      subscriberId: arrives,
      consentId: consent.rows[0]?.id ?? '',
    })
    expect(issued?.token).toHaveLength(43)
    const planned = await reconcile(runDirectory(await inventory()) ?? '')
    expect(planned.stdout.trimEnd().split('\n').at(-1)).toBe(planReady(5))
    // Then another subscriber with the same address appears in the restored copy. The plan's insert
    // would fail on the unique address, and that error's detail would name it, so a check must
    // stop the apply first.
    await restored.query(
      "INSERT INTO subscribers (id, email_canonical, status, created_at, updated_at) VALUES ('subscriber-synthetic', $1, 'pending', now(), now())",
      [synthetic],
    )
    const rows = await subscriberRows(restored)
    const failed = await applyPlan(runDirectory(planned) ?? '')
    const message = 'restore-reconcile: after the plan, two subscribers would hold the same address'
    expect(failed.status).toBe(3)
    expect(failed.stderr).toContain(message)
    expect(`${failed.stdout}${failed.stderr}`).not.toContain(synthetic)
    expect(await subscriberRows(restored)).toEqual(rows)

    // The control: the same constraint error outside the plan names its address in the log, so the
    // log does record error details, and the check below can see an address.
    const duplicate = (id: string) =>
      restored.query(
        "INSERT INTO subscribers (id, email_canonical, status, created_at, updated_at) VALUES ($1, $2, 'pending', now(), now())",
        [id, control],
      )
    await duplicate('subscriber-control-1')
    await expect(duplicate('subscriber-control-2')).rejects.toThrow(/duplicate key/)

    const log = await serverLog([message, control])
    for (const secret of [synthetic, hexadecimal(synthetic), issued?.token ?? '']) {
      expect(log).not.toContain(secret)
    }
  }, 180_000)

  it('fails and changes nothing when another session changed a planned row after the plan, though the apply waited for it', async () => {
    const { id, planRun } = await plannedUnsubscribe()
    const rows = await subscriberRows(restored)
    const writer = await restored.connect()
    try {
      // The second session changes a planned row and keeps its transaction open. The apply waits
      // for it at its lock, and checks the rows only once it has committed.
      await writer.query('BEGIN')
      await writer.query(
        "UPDATE subscribers SET updated_at = updated_at + interval '1 second' WHERE id = $1",
        [id],
      )
      const applying = applyPlan(planRun)
      await waitingFor('relation')
      await writer.query('COMMIT')
      const applied = await applying
      expect(applied.status).toBe(3)
      expect(applied.stderr).toContain(`subscribers ["${id}"] is not as planned before the apply`)
    } finally {
      writer.release(true)
    }
    // Only the second session's change is there: without it, the restored copy is as it was.
    await restored.query(
      "UPDATE subscribers SET updated_at = updated_at - interval '1 second' WHERE id = $1",
      [id],
    )
    expect(await subscriberRows(restored)).toEqual(rows)
  }, 180_000)

  it('makes a session that writes during the apply wait until the apply ends, so no change falls between its checks and its statements', async () => {
    const { id, planRun } = await plannedUnsubscribe()
    const holder = await restored.connect()
    const writer = await restored.connect()
    try {
      // The holder locks a planned row. The apply still locks the tables and checks its rows, and
      // then waits at its first statement, which changes that row: between its checks and its
      // statements.
      await holder.query('BEGIN')
      await holder.query('SELECT id FROM subscribers WHERE id = $1 FOR UPDATE', [id])
      const applying = applyPlan(planRun)
      await waitingFor('transactionid')
      // A writer that changes the row now waits for the apply's table lock, not for the row.
      const writing = writer.query(
        "UPDATE subscribers SET updated_at = updated_at + interval '1 hour' WHERE id = $1",
        [id],
      )
      await waitingFor('relation')
      await holder.query('COMMIT')
      const applied = await applying
      expect([applied.status, applied.stdout]).toEqual([0, 'Plan applied: 4 rows as planned\n'])
      expect((await writing).rowCount).toBe(1)
    } finally {
      holder.release(true)
      writer.release(true)
    }
    // The writer's change came after the plan's, on the frozen source's row: without it, the
    // restored copy holds the frozen source's subscriber records.
    await restored.query(
      "UPDATE subscribers SET updated_at = updated_at - interval '1 hour' WHERE id = $1",
      [id],
    )
    expect(await subscriberRows(restored)).toEqual(await subscriberRows(source))
  }, 180_000)

  it('fails and changes nothing when a row that the plan only read changed after the plan, such as an erasure', async () => {
    const id = await subscribe(before, readers.exported)
    snapshot()
    expect(await services(source, after).owner.exportSubscriber(readers.exported)).not.toBeNull()
    const planned = await reconcile(runDirectory(await inventory()) ?? '')
    // The plan inserts the export's event, and nothing else: the reader's row, consent and request
    // are the same on both sides, and the replay read them all.
    expect(planned.stdout.trimEnd().split('\n').at(-1)).toBe(planReady(1))
    // Then the reader is erased in the restored copy. The plan's one row is still as planned, but
    // the state that its replay started from is gone.
    expect(
      await services(restored, after).owner.eraseSubscriber(readers.exported, readers.exported),
    ).toBe('erased')
    const rows = await subscriberRows(restored)
    const failed = await applyPlan(runDirectory(planned) ?? '')
    expect(failed.status).toBe(3)
    expect(failed.stderr).toContain(
      `restore-reconcile: the rows of subscribers ["${id}"] changed after the plan read them`,
    )
    expect(`${failed.stdout}${failed.stderr}`).not.toContain(readers.exported)
    expect(await subscriberRows(restored)).toEqual(rows)
  }, 180_000)

  it('fails and changes nothing when a consent of a planned reader appears while the apply waits, whatever the default isolation level', async () => {
    const { id, planRun } = await plannedUnsubscribe()
    // Every new session of the restored copy now starts at REPEATABLE READ, so a snapshot taken
    // before the lock would miss what a writer commits while the apply waits for it.
    await admin.query(
      `ALTER DATABASE ${quotedIdentifier(names.restored)} SET default_transaction_isolation = 'repeatable read'`,
    )
    const control = new Client({ connectionString: databaseAt(names.restored) })
    await control.connect()
    try {
      const shown = await control.query<{ default_transaction_isolation: string }>(
        'SHOW default_transaction_isolation',
      )
      expect(shown.rows[0]?.default_transaction_isolation).toBe('repeatable read')
    } finally {
      await control.end()
    }
    const rows = await subscriberRows(restored)
    const writer = await restored.connect()
    try {
      // A second session adds a consent of the planned reader, a row that the plan never read, and
      // keeps its transaction open. The apply waits for it at its lock, and checks the rows only
      // once it has committed.
      await writer.query('BEGIN')
      await writer.query(
        "INSERT INTO subscriber_consents (id, subscriber_id, consent_text_version, source, granted_at) VALUES ('consent-added-after-the-plan', $1, $2, 'subscription-form', $3)",
        [id, subscriptionConsent.version, after],
      )
      const applying = applyPlan(planRun)
      await waitingFor('relation')
      await writer.query('COMMIT')
      const applied = await applying
      expect(applied.status).toBe(3)
      expect(applied.stderr).toContain(
        `restore-reconcile: the rows of subscribers ["${id}"] changed after the plan read them`,
      )
    } finally {
      writer.release(true)
    }
    // Only the second session's consent is there: without it, the restored copy is as it was.
    await restored.query(
      "DELETE FROM subscriber_consents WHERE id = 'consent-added-after-the-plan'",
    )
    expect(await subscriberRows(restored)).toEqual(rows)
  }, 180_000)

  it('keeps both databases closed when the frozen source changed after the inventory, whichever of its privacy records changed', async () => {
    // One reader is erased before the snapshot, so both sides hold that erasure and the plan
    // carries nothing of theirs. Another is erased after it, and the plan carries that erasure.
    const earlier = await subscribe(before, readers.exported)
    expect(
      await services(source, before).owner.eraseSubscriber(readers.exported, readers.exported),
    ).toBe('erased')
    const id = await subscribe(before, readers.erased)
    snapshot()
    expect(
      await services(source, after).owner.eraseSubscriber(readers.erased, readers.erased),
    ).toBe('erased')
    const listed = await inventory()
    expect(listed.stdout.trimEnd().split('\n').at(-1)).toBe(
      'RECONCILE: subscriber records differ between the two sides; plan them with restore-reconcile.sh',
    )
    const rows = await subscriberRows(restored)

    // The review's case: after the inventory, the frozen source has the erased address back, and
    // keeps the erasure's event. The replay cleared the erased row that the inventory read.
    await source.query('UPDATE subscribers SET email_canonical = $2 WHERE id = $1', [
      id,
      readers.erased,
    ])
    const regained = await reconcile(runDirectory(listed) ?? '')
    expect(regained.status).toBe(0)
    const regainedFiles = await runFiles(runDirectory(regained))
    expect(regainedFiles['summary.txt']).toBe(
      [
        `stop: subscribers ["${id}"]: not as the inventory read it in the frozen source`,
        'STOP, keep both databases closed: the frozen source changed after the inventory',
        '',
      ].join('\n'),
    )
    expect(Object.keys(regainedFiles)).not.toContain('plan.sql')
    expect(await subscriberRows(restored)).toEqual(rows)

    // Then that row is as the inventory read it again, and the reader erased before the snapshot
    // has the address back instead: a row that the plan does not carry. The restored copy changed
    // too, in a row that the plan carries, which alone would let the frozen source reopen.
    await source.query('UPDATE subscribers SET email_canonical = NULL WHERE id = $1', [id])
    await source.query('UPDATE subscribers SET email_canonical = $2 WHERE id = $1', [
      earlier,
      readers.exported,
    ])
    await restored.query(
      "UPDATE subscribers SET updated_at = updated_at + interval '1 second' WHERE id = $1",
      [id],
    )
    const unplanned = await reconcile(runDirectory(listed) ?? '')
    expect(unplanned.status).toBe(0)
    const unplannedFiles = await runFiles(runDirectory(unplanned))
    expect(unplannedFiles['summary.txt']).toBe(
      [
        ...[
          `stop: subscribers ["${earlier}"]: not as the inventory read it in the frozen source`,
          `stop: subscribers ["${id}"]: not as the inventory read it in the restored copy`,
        ].sort(),
        'STOP, keep both databases closed: the restored copy changed after the inventory; the frozen source changed after the inventory',
        '',
      ].join('\n'),
    )
    expect(Object.keys(unplannedFiles)).not.toContain('plan.sql')
    // Without the restored copy's own change, it is as it was.
    await restored.query(
      "UPDATE subscribers SET updated_at = updated_at - interval '1 second' WHERE id = $1",
      [id],
    )
    expect(await subscriberRows(restored)).toEqual(rows)
    const shown = [listed, regained, unplanned]
      .flatMap((run) => [run.stdout, run.stderr])
      .concat(Object.values(regainedFiles), Object.values(unplannedFiles))
      .join('\n')
    for (const secret of [readers.erased, readers.exported]) {
      expect(shown).not.toContain(secret)
      expect(shown).not.toContain(hexadecimal(secret))
    }
  }, 180_000)

  it('keeps both databases closed when the frozen source changes while the plan reads the restored copy, and lets it reopen only on a check that passes', async () => {
    const passedSummary =
      'Reopen check passed: the frozen source holds the privacy records that the replay cleared\n'
    const reader = await confirmedReader(readers.unsubscribes)
    snapshot()
    expect(
      await services(source, after).subscriptions.unsubscribe({ token: reader.tokens[1] }),
    ).toBe('unsubscribed')
    // A new reader asks to subscribe after the snapshot too. The request queues a confirmation
    // email, which the plan selects by the inventory's facts and carries with the reader's consent.
    const arrives = await subscribe(after, readers.arrives)
    const listed = await inventory()
    expect(listed.stdout.trimEnd().split('\n').at(-1)).toBe(
      'RECONCILE: subscriber records differ between the two sides; plan them with restore-reconcile.sh',
    )
    const inventoryRun = runDirectory(listed) ?? ''
    const consent = await source.query<{ id: string; withdrawn_at: Date }>(
      'SELECT id, withdrawn_at FROM subscriber_consents WHERE subscriber_id = $1',
      [reader.id],
    )
    const consentId = consent.rows[0]?.id ?? ''
    // After the inventory, the restored copy changes in a row that the plan carries, which alone
    // would let the frozen source reopen.
    await restored.query(
      "UPDATE subscribers SET updated_at = updated_at + interval '1 second' WHERE id = $1",
      [reader.id],
    )
    const rows = await subscriberRows(restored)

    // A session holds the restored copy's subscribers, so the plan's read of the restored copy
    // waits. Meanwhile a writer that the lockout missed opens the reader's withdrawn consent again
    // on the frozen source. The plan reads the frozen source after the restored copy, so it sees
    // that change, and both databases stay closed. Read first, as before fix round 5, the frozen
    // source would have shown the consent as the inventory read it, and the plan would have let
    // it reopen.
    const holder = new Client({ connectionString: databaseAt(names.restored) })
    await holder.connect()
    let raced: ShellRun
    try {
      await holder.query('BEGIN')
      await holder.query('LOCK TABLE subscribers IN ACCESS EXCLUSIVE MODE')
      const planning = reconcile(inventoryRun)
      await waitingFor('relation')
      await source.query('UPDATE subscriber_consents SET withdrawn_at = NULL WHERE id = $1', [
        consentId,
      ])
      await holder.query('COMMIT')
      raced = await planning
    } finally {
      await holder.end()
    }
    expect(raced.status).toBe(0)
    const racedFiles = await runFiles(runDirectory(raced))
    expect(racedFiles['summary.txt']).toBe(
      [
        `stop: subscriber_consents ["${consentId}"]: not as the inventory read it in the frozen source`,
        `stop: subscribers ["${reader.id}"]: not as the inventory read it in the restored copy`,
        'STOP, keep both databases closed: the restored copy changed after the inventory; the frozen source changed after the inventory',
        '',
      ].join('\n'),
    )
    expect(Object.keys(racedFiles)).not.toContain('plan.sql')

    // Right before a reopen, the reopen check reads the frozen source alone, and stops on the
    // same change.
    const refused = await reopenCheck(inventoryRun)
    expect(refused.status).toBe(0)
    const refusedFiles = await runFiles(runDirectory(refused))
    expect(refusedFiles['summary.txt']).toBe(
      [
        `stop: subscriber_consents ["${consentId}"]: not as the inventory read it in the frozen source`,
        'STOP, keep both databases closed: the frozen source changed after the inventory',
        '',
      ].join('\n'),
    )

    // Once the consent is as the inventory read it again, the plan stops on the restored copy
    // alone, and the reopen check passes: the frozen source holds the privacy records that the
    // replay cleared. It reads nothing of the restored copy, which still differs from the
    // inventory, and changes nothing.
    await source.query('UPDATE subscriber_consents SET withdrawn_at = $2 WHERE id = $1', [
      consentId,
      consent.rows[0]?.withdrawn_at,
    ])
    const replanned = await reconcile(inventoryRun)
    expect((await runFiles(runDirectory(replanned)))['summary.txt']).toBe(
      [
        `stop: subscribers ["${reader.id}"]: not as the inventory read it in the restored copy`,
        'STOP, the frozen source may reopen: the restored copy changed after the inventory',
        '',
      ].join('\n'),
    )
    const passed = await reopenCheck(inventoryRun)
    expect(passed.status).toBe(0)
    const passedFiles = await runFiles(runDirectory(passed))
    expect(passedFiles['summary.txt']).toBe(passedSummary)
    expect(Object.keys(passedFiles)).not.toContain('plan.sql')
    expect(Object.keys(passedFiles)).not.toContain('restored.current')
    // The check watched the new reader's confirmation email, and read its fingerprint alone.
    const queued = await source.query<{
      id: string
      status: string
      attempts: number
      updated_at: Date
    }>(
      "SELECT id, status, attempts, updated_at FROM outbox_events WHERE type = 'email.subscription-confirm' AND aggregate_id = $1",
      [arrives],
    )
    const email = queued.rows[0]
    const emailId = email?.id ?? ''
    expect(email?.status).toBe('pending')
    expect(passedFiles.watched).toBe(`outbox_events\t["${emailId}"]\n`)
    expect(await subscriberRows(restored)).toEqual(rows)

    // After the plan, a writer that the lockout missed sends that email on the frozen source: its
    // delivery state changes, and the four subscriber tables stay as the inventory read them. A
    // plan on the same inventory keeps both databases closed on the email, and so does the reopen
    // check, which compares the email's fingerprint with the inventory's in its one read of the
    // frozen source. Before fix round 6 the check passed here.
    const emailChanged = `stop: outbox_events ["${emailId}"]: not as the inventory read it in the frozen source`
    const sourceClosed = [
      emailChanged,
      'STOP, keep both databases closed: the frozen source changed after the inventory',
      '',
    ].join('\n')
    const sourceRows = await subscriberRows(source)
    await source.query(
      "UPDATE outbox_events SET status = 'completed', attempts = 1, updated_at = $2 WHERE id = $1",
      [emailId, new Date(Date.parse(after) + 60_000)],
    )
    expect(await subscriberRows(source)).toEqual(sourceRows)
    const sentPlan = await reconcile(inventoryRun)
    const sentPlanFiles = await runFiles(runDirectory(sentPlan))
    expect(sentPlanFiles['summary.txt']).toBe(
      [
        ...[
          emailChanged,
          `stop: subscribers ["${reader.id}"]: not as the inventory read it in the restored copy`,
        ].sort(),
        'STOP, keep both databases closed: the restored copy changed after the inventory; the frozen source changed after the inventory',
        '',
      ].join('\n'),
    )
    expect(Object.keys(sentPlanFiles)).not.toContain('plan.sql')
    const sent = await reopenCheck(inventoryRun)
    expect(sent.status).toBe(0)
    const sentFiles = await runFiles(runDirectory(sent))
    expect(sentFiles['summary.txt']).toBe(sourceClosed)

    // With the email as the inventory read it again, the check passes. Deleted, the email stops
    // the check as well.
    await source.query(
      'UPDATE outbox_events SET status = $2, attempts = $3, updated_at = $4 WHERE id = $1',
      [emailId, email?.status, email?.attempts, email?.updated_at],
    )
    const restoredEmail = await reopenCheck(inventoryRun)
    const restoredEmailFiles = await runFiles(runDirectory(restoredEmail))
    expect(restoredEmailFiles['summary.txt']).toBe(passedSummary)
    await source.query('DELETE FROM outbox_events WHERE id = $1', [emailId])
    expect(await subscriberRows(source)).toEqual(sourceRows)
    const deleted = await reopenCheck(inventoryRun)
    expect(deleted.status).toBe(0)
    const deletedFiles = await runFiles(runDirectory(deleted))
    expect(deletedFiles['summary.txt']).toBe(sourceClosed)
    expect(await subscriberRows(restored)).toEqual(rows)

    const shown = [
      listed,
      raced,
      refused,
      replanned,
      passed,
      sentPlan,
      sent,
      restoredEmail,
      deleted,
    ]
      .flatMap((run) => [run.stdout, run.stderr])
      .concat(
        Object.values(racedFiles),
        Object.values(refusedFiles),
        Object.values(passedFiles),
        Object.values(sentPlanFiles),
        Object.values(sentFiles),
        Object.values(restoredEmailFiles),
        Object.values(deletedFiles),
        Object.values(await runFiles(runDirectory(listed))),
      )
      .join('\n')
    for (const secret of [readers.unsubscribes, readers.arrives]) {
      expect(shown).not.toContain(secret)
      expect(shown).not.toContain(hexadecimal(secret))
    }
    for (const secret of reader.tokens) expect(shown).not.toContain(secret)
  }, 180_000)

  it('stops at subscriber tables that a down file dropped, and plans nothing', async () => {
    const reader = await confirmedReader(readers.unsubscribes)
    snapshot()
    expect(
      await services(source, after).subscriptions.unsubscribe({ token: reader.tokens[1] }),
    ).toBe('unsubscribed')
    // The unsubscribe is gone with the tables: nothing outside them records it.
    await source.query(
      await readFile(
        path.join(repositoryRoot, 'packages/web/migrations/0008_subscribers_consent.down.sql'),
        'utf8',
      ),
    )
    const rows = await subscriberRows(restored)

    const listed = await inventory()
    expect(listed.status).toBe(0)
    const report = (await runFiles(runDirectory(listed)))['report.txt'] ?? ''
    expect(report).toContain('missing in the frozen source: subscribers\n')
    expect(report.trimEnd().split('\n').at(-1)).toBe(
      'STOP, keep both databases closed: a table is missing on one side; no recorded evidence proves its rows',
    )
    const planned = await reconcile(runDirectory(listed) ?? '')
    expect(planned).toEqual({
      status: 1,
      stdout: '',
      stderr:
        'restore-reconcile: the inventory verdict is not RECONCILE, so there is nothing to plan\n',
    })
    // The stop keeps both databases closed: a reopen check on that inventory never passes.
    const checked = await reopenCheck(runDirectory(listed) ?? '')
    expect(checked).toEqual({
      status: 1,
      stdout: '',
      stderr:
        'restore-reconcile: the inventory ended with neither RECONCILE nor completion, so it cleared nothing that a reopen could rest on\n',
    })
    expect(existsSync(path.join(directory, 'reconcile'))).toBe(false)
    expect(await subscriberRows(restored)).toEqual(rows)
  }, 180_000)
})

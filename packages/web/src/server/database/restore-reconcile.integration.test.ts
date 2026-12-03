import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Pool } from 'pg'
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

  /** Runs `command` in bash with the docker psql, the fixture's databases and `args` as $1…. */
  function shell(command: string, args: readonly string[]): Promise<ShellRun> {
    const child = spawn('bash', ['-c', `${dockerPsql}\n${command}`, 'restore-reconcile', ...args], {
      env: {
        ...process.env,
        RECONCILE_COMPOSE_FILE: composeFile,
        RECONCILE_SOURCE_DATABASE: names.source,
        RECONCILE_RESTORED_DATABASE: names.restored,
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

  /** The backup's snapshot: the frozen source, dumped now, restored into the restored copy. */
  function snapshot(): void {
    const dump = compose([
      'exec',
      '-T',
      'postgres',
      'pg_dump',
      '--username=task42',
      `--dbname=${names.source}`,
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
        `--dbname=${names.restored}`,
        '--no-owner',
        '--no-privileges',
        '--exit-on-error',
        '--single-transaction',
      ],
      dump,
    )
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

    const apply = await shell(`plan_run=$1\n${await documentedApply()}`, [
      runDirectory(planned) ?? '',
    ])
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
    const again = await shell(`plan_run=$1\n${await documentedApply()}`, [
      runDirectory(planned) ?? '',
    ])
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
    expect(plan['plan.sql']).toContain(readers.arrives)
    expect(plan['plan.sql']).not.toContain(readers.erased)
    for (const token of tokens) expect(plan['plan.sql']).not.toContain(token)
    // The working files that held the frozen source's rows are gone.
    expect(Object.keys(plan)).not.toContain('source.current')
    expect(Object.keys(plan)).not.toContain('statements.sql')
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
      'STOP: a table is missing on one side; no recorded evidence proves its rows',
    )
    const planned = await reconcile(runDirectory(listed) ?? '')
    expect(planned).toEqual({
      status: 1,
      stdout: '',
      stderr:
        'restore-reconcile: the inventory verdict is not RECONCILE, so there is nothing to plan\n',
    })
    expect(existsSync(path.join(directory, 'reconcile'))).toBe(false)
    expect(await subscriberRows(restored)).toEqual(rows)
  }, 180_000)
})

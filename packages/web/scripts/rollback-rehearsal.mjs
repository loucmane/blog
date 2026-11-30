// Local rollback rehearsal on the disposable Compose fixtures; see
// docs/deployment/runbooks/rollback-rehearsal.md. Synthetic data only.
import { spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { runLabSeed } from './lab-seed.mjs'
import { registerApplicationModules } from './subscribers.mjs'

const usage =
  'Usage: node packages/web/scripts/rollback-rehearsal.mjs CURRENT_IMAGE CURRENT_REVISION PREVIOUS_IMAGE PREVIOUS_REVISION PROJECT'
// Each run has a Compose project of its own, blog-rollback-rehearsal-<run id>, so that one run's
// fixtures and teardown never touch another run's.
const projectPattern = /^blog-rollback-rehearsal-[a-z0-9][a-z0-9-]{0,39}$/
const composeFile = fileURLToPath(new URL('../tests/content/docker-compose.yml', import.meta.url))
const compose = (project) => ['compose', '--file', composeFile, '--project-name', project]
const revisionPattern = /^[0-9a-f]{40}$/
const revisionLabel = 'org.opencontainers.image.revision'
const refusingMigration = '0010_subscriber_privacy_events'
const refusal = 'Cannot reverse subscriber privacy events while privacy history exists.'
const notEmpty = 'The rehearsal fixture database is not empty.'
const storyPath = '/stories/the-long-table-a-field-guide-to-the-north-house-kitchen'
const canonicalOrigin = 'https://rollback-rehearsal.example'
const bucket = 'magazine-rollback-rehearsal'
const databaseUser = 'task42'
const databaseName = 'magazine'
// The PostgreSQL fixture port that Compose publishes on this host's loopback.
const loopbackPostgres = '127.0.0.1:25442'
// Synthetic credentials from tests/content/docker-compose.yml.
const fixturePassword = ['task42', 'local', 'password'].join('-')
const fixtureCredentials = {
  accessKeyId: 'task42-access',
  secretAccessKey: ['task42', 'local', 'secret'].join('-'),
}
const storage = {
  MAGAZINE_MEDIA_BUCKET: bucket,
  MAGAZINE_MEDIA_REGION: 'us-east-1',
  MAGAZINE_MEDIA_ENDPOINT: 'http://s3-primary:7070',
  MAGAZINE_MEDIA_ACCESS_KEY_ID: fixtureCredentials.accessKeyId,
  MAGAZINE_MEDIA_SECRET_ACCESS_KEY: fixtureCredentials.secretAccessKey,
}
// The backup runs on the host, so it uses the fixture ports published on loopback.
const hostObjects = {
  ...fixtureCredentials,
  endpoint: 'http://127.0.0.1:27042',
  bucket,
  region: storage.MAGAZINE_MEDIA_REGION,
}

const prepareBucket = `
import { CreateBucketCommand, HeadBucketCommand, S3Client } from '@aws-sdk/client-s3'
import { setTimeout as delay } from 'node:timers/promises'
const env = process.env
const health = new URL('/health', env.MAGAZINE_MEDIA_ENDPOINT)
for (let attempt = 0; ; attempt += 1) {
  const response = await fetch(health, { signal: AbortSignal.timeout(750) }).catch(() => null)
  await response?.body?.cancel()
  if (response?.ok) break
  if (attempt === 19) throw new Error('S3 fixture did not become ready')
  await delay(250)
}
const client = new S3Client({
  credentials: {
    accessKeyId: env.MAGAZINE_MEDIA_ACCESS_KEY_ID,
    secretAccessKey: env.MAGAZINE_MEDIA_SECRET_ACCESS_KEY,
  },
  endpoint: env.MAGAZINE_MEDIA_ENDPOINT,
  forcePathStyle: true,
  region: env.MAGAZINE_MEDIA_REGION,
  maxAttempts: 1,
})
const input = { Bucket: env.MAGAZINE_MEDIA_BUCKET }
try {
  await client.send(new HeadBucketCommand(input))
} catch (error) {
  if (error.$metadata?.httpStatusCode !== 404) throw error
  await client.send(new CreateBucketCommand(input))
} finally {
  client.destroy()
}
`

/**
 * Claims the fixture database for one run, in one transaction under an advisory lock. It refuses
 * any object in a schema other than the system ones, any extension but plpgsql, a large object, an
 * event trigger or an earlier claim, and then records this run's claim as the database comment.
 */
function fixtureClaim(project, claim) {
  const userSchema = "n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'"
  return `SELECT pg_advisory_xact_lock(hashtext('${project}'));
DO $claim$
BEGIN
  IF EXISTS (SELECT FROM pg_namespace AS n WHERE n.nspname <> 'public' AND ${userSchema})
    OR EXISTS (SELECT FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace WHERE ${userSchema})
    OR EXISTS (SELECT FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace WHERE ${userSchema})
    OR EXISTS (SELECT FROM pg_type AS t JOIN pg_namespace AS n ON n.oid = t.typnamespace WHERE ${userSchema})
    OR EXISTS (SELECT FROM pg_extension WHERE extname <> 'plpgsql')
    OR EXISTS (SELECT FROM pg_largeobject_metadata)
    OR EXISTS (SELECT FROM pg_event_trigger)
    OR shobj_description((SELECT oid FROM pg_database WHERE datname = current_database()), 'pg_database') IS NOT NULL
  THEN
    RAISE EXCEPTION '${notEmpty}';
  END IF;
  EXECUTE format('COMMENT ON DATABASE %I IS %L', current_database(), '${claim}');
END
$claim$;
`
}

const rowCounts = `SELECT json_build_object(
  'articles', (SELECT count(*) FROM articles),
  'article_revisions', (SELECT count(*) FROM article_revisions),
  'media_assets', (SELECT count(*) FROM media_assets),
  'subscribers', (SELECT count(*) FROM subscribers),
  'subscriber_consents', (SELECT count(*) FROM subscriber_consents),
  'subscription_events', (SELECT count(*) FROM subscription_events),
  'content_schema_migrations', (SELECT count(*) FROM content_schema_migrations)
)`
const ledgerRows =
  "SELECT coalesce(json_agg(m ORDER BY m.id), '[]')::text FROM content_schema_migrations AS m"
const subscriberEmail = ['rehearsal-subscriber', 'example.test'].join('@')
const subscriberHistory = `INSERT INTO subscribers (id, email_canonical, status, created_at, updated_at, confirmed_at)
VALUES ('rehearsal-subscriber', '${subscriberEmail}', 'confirmed', now(), now(), now());
INSERT INTO subscriber_consents (id, subscriber_id, consent_text_version, source, granted_at)
VALUES ('rehearsal-consent', 'rehearsal-subscriber', 'v1', 'rehearsal', now());
INSERT INTO subscription_events (id, subscriber_id, type, consent_id, created_at)
VALUES ('rehearsal-confirmed', 'rehearsal-subscriber', 'confirmed', 'rehearsal-consent', now());
`
const privacyEvent = `INSERT INTO subscription_events (id, subscriber_id, type, consent_id, created_at)
VALUES ('rehearsal-exported', 'rehearsal-subscriber', 'exported', NULL, now());
`

export class RehearsalError extends Error {}

function dockerCommand(args, { environment = {}, input, timeout = 60_000, binary = false } = {}) {
  const result = spawnSync('docker', args, {
    env: { ...process.env, ...environment },
    input,
    maxBuffer: 300 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout,
    ...(binary ? {} : { encoding: 'utf8' }),
  })
  if (result.error?.code === 'ENOENT') throw new RehearsalError('Docker CLI is unavailable.')
  if (result.error) throw new RehearsalError('A Docker command did not finish.')
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

function databaseUrl(host) {
  const url = new URL(`postgresql://${databaseUser}@${host}/${databaseName}`)
  url.password = fixturePassword
  return url.href
}

/**
 * Runs pg_dump or pg_restore inside the PostgreSQL 18 service of the run's Compose project, so the
 * host needs neither.
 */
export function composePostgresTool(project, docker = dockerCommand) {
  return async (command, args, url) => {
    const database = url ? decodeURIComponent(new URL(url).pathname.slice(1)) : undefined
    const connection = database
      ? [`--username=${databaseUser}`, ...(command === 'pg_dump' ? [`--dbname=${database}`] : [])]
      : []
    const result = docker(
      [...compose(project), 'exec', '-T', 'postgres', command, ...connection, ...args],
      { binary: true, timeout: 300_000 },
    )
    if (result.status !== 0) throw new RehearsalError('A PostgreSQL tool failed in Compose.')
    return result.stdout
  }
}

/**
 * The fixture database as the backup reaches it, through the loopback port. Table fingerprints are
 * the restore drill's: each table's row count and the SHA-256 of its rows.
 */
async function loopbackDatabase(url) {
  const hooks = registerApplicationModules()
  try {
    const { captureTables, drillPool } =
      await import('../src/server/operations/restore-drill-postgres.ts')
    const pool = drillPool(url)
    return {
      async claim() {
        const { rows } = await pool.query(
          "SELECT shobj_description(oid, 'pg_database') AS claim FROM pg_database WHERE datname = current_database()",
        )
        return rows[0]?.claim ?? null
      },
      tables: () => captureTables(pool),
      close: () => pool.end(),
    }
  } finally {
    hooks.deregister()
  }
}

/** Creates and verifies a real encrypted backup set under an ephemeral key, then deletes it. */
async function encryptedBackup({ databaseUrl, objects, tools }) {
  const hooks = registerApplicationModules()
  let root
  try {
    root = await mkdtemp(path.join(tmpdir(), 'rollback-rehearsal-'))
    const { createBackup, verifyBackup } = await import('../src/server/operations/backup.ts')
    const key = randomBytes(32)
    const created = await createBackup(root, key, { databaseUrl, objects }, { tools })
    const verified = await verifyBackup(path.join(root, `backup-${created.id}`), key)
    return {
      name: `backup-${verified.id}`,
      snapshotAt: verified.snapshotAt,
      originals: verified.originals.length,
    }
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : 'operation_failed'
    throw new RehearsalError(`Backup failed (${code}).`)
  } finally {
    hooks.deregister()
    if (root) await rm(root, { recursive: true, force: true })
  }
}

function parseJson(source, description) {
  try {
    return JSON.parse(source)
  } catch {
    throw new RehearsalError(`${description} did not return valid JSON.`)
  }
}

function validRelease(release) {
  return (
    typeof release?.image === 'string' &&
    release.image.length > 0 &&
    !release.image.startsWith('-') &&
    revisionPattern.test(release.revision ?? '')
  )
}

function runArguments(name, network, environment) {
  return [
    'run',
    '--name',
    name,
    '--network',
    network,
    '--read-only',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,nodev,size=256m,mode=1777',
    ...Object.keys(environment).flatMap((key) => ['--env', key]),
  ]
}

/** The output of `scripts/migrate.mjs`: the pending IDs and, for an apply, the counts. */
function migrationReport(output, apply) {
  const header = /^Pending migrations \((\d+)\):$/m.exec(output)
  const pending = [...output.matchAll(/^ {2}(\d{4}_[a-z0-9_]+)$/gm)].map((match) => match[1])
  if (!header || Number(header[1]) !== pending.length) {
    throw new RehearsalError('The migration command did not list its pending migrations.')
  }
  if (!apply) return { pending }
  const counts = /^Applied: (\d+); already applied: (\d+)\.$/m.exec(output)
  if (!counts || !/^Migration apply complete\.$/m.test(output)) {
    throw new RehearsalError('The migration command did not report a completed apply.')
  }
  return { pending, applied: Number(counts[1]), skipped: Number(counts[2]) }
}

function expectPending(report, expected) {
  if (report.pending.join() !== expected.join()) {
    throw new RehearsalError(
      `The dry run lists ${report.pending.length} pending migrations; expected ${expected.length ? expected.join(', ') : 'none'}.`,
    )
  }
}

function expectRows(actual, expected) {
  const changed = Object.keys(expected).filter((table) => actual[table] !== expected[table])
  if (changed.length > 0) throw new RehearsalError(`Row counts changed: ${changed.join(', ')}.`)
}

/**
 * Fails on any table whose row count or row fingerprint differs, so an in-place update is caught
 * as well as a lost row. With allowEmpty, a table found on one side only passes if it is empty: a
 * down file may drop a table its migration created, but not the rows in it.
 */
function expectSameTables(before, after, { allowEmpty = false } = {}) {
  const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .sort()
    .filter((table) => {
      const [was, is] = [before[table], after[table]]
      if (was && is) return was.count !== is.count || was.sha256 !== is.sha256
      return !allowEmpty || (was ?? is).count !== 0
    })
  if (changed.length > 0) throw new RehearsalError(`Table contents changed: ${changed.join(', ')}.`)
}

/** A down file with its own BEGIN or COMMIT must not be wrapped in a second transaction. */
function downFileArguments(sql) {
  return /^\s*(?:BEGIN|COMMIT)\s*;/im.test(sql)
    ? ['--file=-']
    : ['--single-transaction', '--file=-']
}

async function request(fetcher, origin, path, { status = 200, timeout = 10_000 } = {}) {
  let response
  try {
    response = await fetcher(new URL(path, origin), {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeout),
    })
  } catch {
    throw new RehearsalError(`GET ${path} could not be reached.`)
  }
  if (response.status !== status) {
    await response.body?.cancel().catch(() => {})
    throw new RehearsalError(`GET ${path} returned HTTP ${response.status}; expected ${status}.`)
  }
  return response
}

async function expectDocument(fetcher, origin, path, type, ...markers) {
  const response = await request(fetcher, origin, path)
  const body = await response.text()
  if (
    !response.headers.get('content-type')?.startsWith(type) ||
    markers.some((marker) => !body.includes(marker))
  ) {
    throw new RehearsalError(`GET ${path} did not serve the expected ${type} content.`)
  }
  return body
}

async function waitForRelease(fetcher, origin, revision, readyForMs, pause) {
  const deadline = performance.now() + readyForMs
  for (;;) {
    try {
      const response = await request(fetcher, origin, '/api/health', { timeout: 3_000 })
      const health = parseJson(await response.text(), 'The health endpoint')
      if (
        ['ok', 'degraded'].includes(health?.status) &&
        ['up', 'degraded'].includes(health.checks?.database?.status)
      ) {
        break
      }
      if (performance.now() >= deadline) {
        throw new RehearsalError('The health endpoint did not report ready PostgreSQL.')
      }
    } catch (error) {
      if (performance.now() >= deadline) throw error
    }
    await pause(250)
  }
  const served = await expectDocument(fetcher, origin, '/build-revision.txt', 'text/plain')
  if (served !== `${revision}\n`) {
    throw new RehearsalError('The served revision differs from the image revision.')
  }
}

export async function runRollbackRehearsal({
  current,
  previous,
  project,
  docker = dockerCommand,
  database = loopbackDatabase,
  fetcher = fetch,
  seed = runLabSeed,
  backup = encryptedBackup,
  readyForMs = 60_000,
  pause = delay,
  log = console.log,
  now = () => new Date(),
}) {
  if (
    !validRelease(current) ||
    !validRelease(previous) ||
    current.revision === previous.revision ||
    typeof project !== 'string' ||
    !projectPattern.test(project)
  ) {
    throw new RehearsalError(usage)
  }
  const network = `${project}_default`
  const id = randomUUID()
  const claim = `${project} ${id}`
  const containers = []
  const startedAt = now().toISOString()
  let stage = 'Inspect the release images'
  let loopback
  let failure
  let evidence

  const container = (purpose) => {
    const name = `rollback-rehearsal-${purpose}-${id}`
    containers.push(name)
    return name
  }
  const runOneOff = (purpose, imageId, command, environment = {}, timeout = 120_000) => {
    const name = container(purpose)
    const result = docker([...runArguments(name, network, environment), imageId, ...command], {
      environment,
      timeout,
    })
    if (result.status !== 0) throw new RehearsalError(`The ${purpose} container failed.`)
    return result.stdout
  }
  const migrate = (purpose, imageId, apply) => {
    const environment = { DATABASE_URL: databaseUrl('postgres') }
    const command = ['node', 'scripts/migrate.mjs']
    if (apply) command.push('--apply', '--environment', 'production')
    return migrationReport(runOneOff(purpose, imageId, command, environment), apply)
  }
  const readDownFile = (imageId, migration) => {
    const sql = runOneOff(`read-${migration}`, imageId, ['cat', `migrations/${migration}.down.sql`])
    if (!sql.trim()) throw new RehearsalError(`${migration}.down.sql is empty.`)
    return sql
  }
  const psql = (options, input) =>
    docker(
      [
        ...compose(project),
        'exec',
        '-T',
        'postgres',
        'psql',
        '--no-psqlrc',
        '--variable=ON_ERROR_STOP=1',
        `--username=${databaseUser}`,
        `--dbname=${databaseName}`,
        ...options,
      ],
      input === undefined ? {} : { input },
    )
  const query = (sql, description) => {
    const result = psql(['--tuples-only', '--no-align', `--command=${sql}`])
    if (result.status !== 0) throw new RehearsalError(`${description} failed.`)
    return result.stdout.trim()
  }
  const execute = (sql, description) => {
    if (psql(['--single-transaction', '--file=-'], sql).status !== 0) {
      throw new RehearsalError(`${description} failed.`)
    }
  }
  const counts = () => {
    const rows = parseJson(query(rowCounts, 'Counting rows'), 'The row count query')
    if (!rows || Object.values(rows).some((value) => !Number.isSafeInteger(value))) {
      throw new RehearsalError('The row count query returned unexpected values.')
    }
    return rows
  }
  const ledger = () => query(ledgerRows, 'Reading the migration ledger')
  const tables = async () => {
    try {
      return await loopback.tables()
    } catch {
      throw new RehearsalError('Fingerprinting the fixture tables failed.')
    }
  }
  const inspectImage = ({ image, revision }) => {
    const result = docker(['image', 'inspect', '--format', '{{json .}}', image])
    if (result.status !== 0) throw new RehearsalError(`Build or load ${image} first.`)
    const metadata = parseJson(result.stdout, 'Image inspection')
    if (!/^sha256:[0-9a-f]{64}$/.test(metadata?.Id)) {
      throw new RehearsalError('Docker did not return an immutable image ID.')
    }
    if (metadata.Config?.Labels?.[revisionLabel] !== revision) {
      throw new RehearsalError(`${image} is not labelled with revision ${revision}.`)
    }
    return metadata.Id
  }
  const startRelease = (purpose, imageId, environment) => {
    const name = container(purpose)
    const started = docker(
      [
        ...runArguments(name, network, environment),
        '--detach',
        '--publish',
        '127.0.0.1::3000',
        imageId,
      ],
      { environment },
    )
    if (started.status !== 0) throw new RehearsalError(`The ${purpose} release did not start.`)
    const binding = docker(['port', name, '3000/tcp'])
    if (binding.status !== 0 || !/^127\.0\.0\.1:[1-9]\d{0,4}$/.test(binding.stdout.trim())) {
      throw new RehearsalError('Docker did not report a loopback-only HTTP port.')
    }
    return { name, origin: `http://${binding.stdout.trim()}` }
  }
  const remove = (name) => {
    const result = docker(['container', 'rm', '--force', name])
    return result.status === 0 || /No such container/.test(String(result.stderr))
  }

  try {
    const currentImage = inspectImage(current)
    const previousImage = inspectImage(previous)
    log('PASS both images carry their source revision labels')

    stage = 'Locate the disposable Compose services'
    const label = docker([
      'network',
      'inspect',
      '--format',
      '{{index .Labels "com.docker.compose.project"}}',
      network,
    ])
    if (label.status !== 0 || label.stdout.trim() !== project) {
      throw new RehearsalError(`Start the ${project} Compose services first.`)
    }

    stage = 'Claim the fixture database'
    const claimed = psql(['--single-transaction', '--file=-'], fixtureClaim(project, claim))
    if (claimed.status === 3 && String(claimed.stderr).includes(notEmpty)) {
      throw new RehearsalError(`Start from an empty database: remove ${project} with --volumes.`)
    }
    if (claimed.status !== 0) throw new RehearsalError('Claiming the fixture database failed.')
    // The backup and the fingerprints connect through the loopback port; prove it is this fixture.
    let reached
    try {
      loopback = await database(databaseUrl(loopbackPostgres))
      reached = await loopback.claim()
    } catch {
      reached = undefined
    }
    if (reached !== claim) {
      throw new RehearsalError(
        `${loopbackPostgres} does not reach the ${project} PostgreSQL service. Use the local Docker daemon and free the port.`,
      )
    }
    log('PASS claimed an empty fixture database, and the loopback port reaches it')

    stage = 'Apply every migration with the current image'
    const migrations = migrate('dry-run', currentImage, false).pending
    const latest = migrations.at(-1)
    if (!latest || !migrations.includes(refusingMigration)) {
      throw new RehearsalError(`The current image must list ${refusingMigration} as pending.`)
    }
    const applied = migrate('apply', currentImage, true)
    if (applied.applied !== migrations.length || applied.skipped !== 0) {
      throw new RehearsalError('The apply did not report every migration as newly applied.')
    }
    expectPending(migrate('verify-apply', currentImage, false), [])
    log(`PASS applied ${migrations.length} migrations; the dry run reports none pending`)

    stage = 'Start the current release and seed synthetic data'
    runOneOff(
      'bucket',
      currentImage,
      ['node', '--input-type=module', '--eval', prepareBucket],
      storage,
    )
    const environment = {
      DATABASE_URL: databaseUrl('postgres'),
      ...storage,
      BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
      MAGAZINE_DEPLOYMENT_ENVIRONMENT: 'preview',
      MAGAZINE_LAB_SEED_TOKEN: randomBytes(32).toString('hex'),
      MAGAZINE_OWNER_EMAIL: 'owner@rollback-rehearsal.example',
      MAGAZINE_RUNTIME_SITE_URL: canonicalOrigin,
    }
    const currentRelease = startRelease('current', currentImage, environment)
    await waitForRelease(fetcher, currentRelease.origin, current.revision, readyForMs, pause)
    await seed({
      environment: {
        MAGAZINE_DEPLOYMENT_ENVIRONMENT: environment.MAGAZINE_DEPLOYMENT_ENVIRONMENT,
        MAGAZINE_LAB_SEED_TOKEN: environment.MAGAZINE_LAB_SEED_TOKEN,
        MAGAZINE_LAB_SEED_URL: currentRelease.origin,
      },
      fetcher,
    }).catch(() => {
      throw new RehearsalError('The North House seed failed.')
    })
    await expectDocument(fetcher, currentRelease.origin, storyPath, 'text/html', 'North House')
    execute(subscriberHistory, 'Planting subscriber history')
    const before = counts()
    if (
      before.articles < 1 ||
      before.media_assets < 1 ||
      before.subscription_events !== 1 ||
      before.content_schema_migrations !== migrations.length
    ) {
      throw new RehearsalError('The seeded stories, originals or subscriber history are missing.')
    }
    log(
      `PASS current release serves seeded stories (${before.articles} articles, ${before.media_assets} originals, 1 subscriber)`,
    )

    stage = 'Take and verify an encrypted backup'
    const backupSet = await backup({
      databaseUrl: databaseUrl(loopbackPostgres),
      objects: hostObjects,
      tools: composePostgresTool(project, docker),
    })
    if (backupSet?.originals !== before.media_assets) {
      throw new RehearsalError('The verified backup does not hold every media original.')
    }
    log(`PASS ${backupSet.name} created and verified with ${backupSet.originals} originals`)

    stage = `Roll back ${latest} with its down file`
    const beforeRollback = await tables()
    const latestDown = readDownFile(currentImage, latest)
    const rollback = psql(downFileArguments(latestDown), latestDown)
    if (rollback.status !== 0) {
      throw new RehearsalError(`psql exited ${rollback.status} for ${latest}.down.sql.`)
    }
    expectPending(migrate('verify-down', currentImage, false), [latest])
    expectRows(counts(), { ...before, content_schema_migrations: migrations.length - 1 })
    const afterRollback = await tables()
    expectSameTables(beforeRollback, afterRollback, { allowEmpty: true })
    const kept = Object.keys(beforeRollback).filter((table) => Object.hasOwn(afterRollback, table))
    log(
      `PASS rolled back ${latest}; the dry run lists it as pending, and ${kept.length} tables keep their row counts and SHA-256 fingerprints`,
    )

    stage = `Re-apply ${latest}`
    const reapplied = migrate('reapply', currentImage, true)
    if (reapplied.applied !== 1 || reapplied.skipped !== migrations.length - 1) {
      throw new RehearsalError(`The apply did not restore exactly ${latest}.`)
    }
    expectPending(migrate('verify-reapply', currentImage, false), [])
    expectRows(counts(), before)
    expectSameTables(beforeRollback, await tables())
    log(
      `PASS re-applied ${latest}; the dry run reports none pending, and all ${Object.keys(beforeRollback).length} table fingerprints match those before the rollback`,
    )

    stage = `Show the ${refusingMigration} down refusing`
    execute(privacyEvent, 'Planting a privacy event')
    const beforeRefusal = await tables()
    const ledgerBeforeRefusal = ledger()
    const refusingDown =
      latest === refusingMigration ? latestDown : readDownFile(currentImage, refusingMigration)
    const refused = psql(downFileArguments(refusingDown), refusingDown)
    if (refused.status === 0) {
      throw new RehearsalError(`${refusingMigration}.down.sql ran although privacy history exists.`)
    }
    if (refused.status !== 3 || !String(refused.stderr).includes(refusal)) {
      throw new RehearsalError(`${refusingMigration}.down.sql failed without its refusal.`)
    }
    expectPending(migrate('verify-refusal', currentImage, false), [])
    expectRows(counts(), { ...before, subscription_events: before.subscription_events + 1 })
    expectSameTables(beforeRefusal, await tables())
    if (ledger() !== ledgerBeforeRefusal) {
      throw new RehearsalError('The refused down file changed the migration ledger.')
    }
    log(
      `PASS ${refusingMigration}.down.sql refused; the migration ledger and all ${Object.keys(beforeRefusal).length} table fingerprints are unchanged`,
    )

    stage = 'Redeploy the previous release'
    if (!remove(currentRelease.name)) throw new RehearsalError('The current release did not stop.')
    const previousRelease = startRelease('previous', previousImage, environment)
    await waitForRelease(fetcher, previousRelease.origin, previous.revision, readyForMs, pause)
    await expectDocument(fetcher, previousRelease.origin, storyPath, 'text/html', 'North House')
    await expectDocument(
      fetcher,
      previousRelease.origin,
      '/feed.xml',
      'application/rss+xml',
      storyPath,
    )
    await expectDocument(fetcher, previousRelease.origin, '/owner/sign-in', 'text/html', 'Sign in')
    log(
      'PASS previous release serves the seeded stories, feed and owner sign-in on the current schema',
    )

    evidence = {
      status: 'passed',
      project,
      startedAt,
      finishedAt: now().toISOString(),
      current: { revision: current.revision, image: currentImage },
      previous: { revision: previous.revision, image: previousImage },
      migrations: {
        applied: migrations.length,
        rolledBack: latest,
        reapplied: latest,
        refused: refusingMigration,
      },
      backup: backupSet,
      rows: before,
      fingerprintedTables: Object.keys(beforeRollback).length,
    }
  } catch (error) {
    const reason =
      error instanceof RehearsalError
        ? error.message
        : 'Unexpected error; check this step on the Docker host.'
    failure = `${stage}: ${reason}`
  } finally {
    try {
      await loopback?.close()
    } catch {
      // Only idle connections to the disposable fixture remain; the process exit drops them.
    }
    for (const name of containers.reverse()) {
      let removed
      try {
        removed = remove(name)
      } catch {
        removed = false
      }
      if (!removed) {
        failure = [failure, `Could not remove ${name}; remove it from the Docker host.`]
          .filter(Boolean)
          .join(' ')
      }
    }
  }
  if (failure) throw new RehearsalError(failure)
  log('PASS rollback rehearsal')
  log(JSON.stringify(evidence, null, 2))
  return evidence
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [currentImage, currentRevision, previousImage, previousRevision, project, ...extra] =
    process.argv.slice(2)
  try {
    await runRollbackRehearsal({
      current: extra.length === 0 ? { image: currentImage, revision: currentRevision } : undefined,
      previous: { image: previousImage, revision: previousRevision },
      project,
    })
  } catch (error) {
    const message = error instanceof RehearsalError ? error.message : 'Unexpected runner error.'
    console.error(`FAIL rollback rehearsal: ${message}`)
    process.exitCode = 1
  }
}

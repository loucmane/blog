import { describe, expect, it, vi } from 'vitest'

import { composePostgresTool, runRollbackRehearsal } from './rollback-rehearsal.mjs'

const current = { image: 'magazine:current', revision: 'a'.repeat(40) }
const previous = { image: 'magazine:previous', revision: 'b'.repeat(40) }
const currentId = `sha256:${'c'.repeat(64)}`
const previousId = `sha256:${'d'.repeat(64)}`
const project = 'blog-rollback-rehearsal-20261128120000-4242'
const story = '/stories/the-long-table-a-field-guide-to-the-north-house-kitchen'
const refusing = '0010_subscriber_privacy_events'
const later = '9999_synthetic_later'
const refusal = 'Cannot reverse subscriber privacy events while privacy history exists.'
const notEmpty = 'The rehearsal fixture database is not empty.'
const fixturePassword = ['task42', 'local', 'password'].join('-')
const loopbackUrl = `postgresql://task42:${fixturePassword}@127.0.0.1:25442/magazine`

function migrationOutput(pending, apply, skipped) {
  return [
    'Target: host="postgres" port="5432" database="magazine" (credentials redacted)',
    `Mode: ${apply ? 'apply; environment: production' : 'dry run; environment: unspecified'}`,
    `Pending migrations (${pending.length}):`,
    ...(pending.length ? pending.map((id) => `  ${id}`) : ['  (none)']),
    ...(apply
      ? [`Applied: ${pending.length}; already applied: ${skipped}.`, 'Migration apply complete.']
      : ['Dry run complete. No changes made.']),
  ].join('\n')
}

function ownDown(id) {
  return id === refusing
    ? `BEGIN;\nLOCK TABLE subscription_events IN ACCESS EXCLUSIVE MODE;\nDELETE FROM content_schema_migrations WHERE id = '${id}';\nCOMMIT;\n`
    : `DROP TABLE IF EXISTS synthetic_later;\nDELETE FROM content_schema_migrations WHERE id = '${id}';\n`
}

/**
 * A fake Docker host and fixture database. The catalog holds `objects` (schema-qualified names)
 * and an optional earlier claim; each table's fingerprint changes with its row count and with
 * every `UPDATE` of it, as a real row fingerprint would. `migrationTables` lists the tables a
 * migration owns while it is applied.
 */
function fixture({
  migrations = ['0009_distribution_telemetry', refusing],
  downs = {},
  objects = [],
  claimedBefore = null,
  migrationTables = {},
  reachesFixture = true,
  refuses = true,
  runProject = project,
} = {}) {
  const state = {
    claim: claimedBefore,
    objects,
    ledger: [],
    ledgerStamp: 0,
    privacy: false,
    contents: {},
    rows: {
      articles: 0,
      article_revisions: 0,
      media_assets: 0,
      subscribers: 0,
      subscriber_consents: 0,
      subscription_events: 0,
    },
  }
  const ports = new Map()
  const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' })
  const images = {
    [current.image]: {
      Id: currentId,
      Config: { Labels: { 'org.opencontainers.image.revision': current.revision } },
    },
    [previous.image]: {
      Id: previousId,
      Config: { Labels: { 'org.opencontainers.image.revision': previous.revision } },
    },
  }
  const runContainer = (args) => {
    const at = args.findIndex((arg) => arg === currentId || arg === previousId)
    const command = args.slice(at + 1)
    if (args.includes('--detach')) {
      ports.set(args[2], args[at] === currentId ? 49152 : 49153)
      return ok('container')
    }
    if (command[1] === 'scripts/migrate.mjs') {
      const pending = migrations.filter((id) => !state.ledger.includes(id))
      const apply = command.includes('--apply')
      const skipped = state.ledger.length
      if (apply) state.ledger.push(...pending)
      return ok(migrationOutput(pending, apply, skipped))
    }
    if (command[0] === 'cat') {
      const id = /^migrations\/(.+)\.down\.sql$/.exec(command[1])?.[1]
      return ok(downs[id] ?? ownDown(id))
    }
    return ok()
  }
  const runPsql = (args, input) => {
    const sql = args.find((arg) => arg.startsWith('--command='))?.slice('--command='.length)
    if (sql?.includes('json_build_object')) {
      return ok(
        `${JSON.stringify({ ...state.rows, content_schema_migrations: state.ledger.length })}\n`,
      )
    }
    if (sql?.includes('json_agg')) {
      return ok(`${JSON.stringify({ ledger: state.ledger, stamp: state.ledgerStamp })}\n`)
    }
    if (input?.includes('COMMENT ON DATABASE')) {
      if (state.objects.length > 0 || state.claim !== null || state.ledger.length > 0) {
        return { status: 3, stdout: '', stderr: `psql:<stdin>:16: ERROR:  ${notEmpty}\n` }
      }
      state.claim = /current_database\(\), '([^']+)'\);/.exec(input)?.[1] ?? null
      return ok()
    }
    if (input?.includes('INSERT INTO subscribers')) {
      state.rows.subscribers += 1
      state.rows.subscriber_consents += 1
      state.rows.subscription_events += 1
    } else if (input?.includes("'exported'")) {
      state.rows.subscription_events += 1
      state.privacy = true
    }
    if (input?.includes('DELETE FROM subscribers')) state.rows.subscribers -= 1
    // A statement that a down file committed before it refused stays committed.
    for (const [, table] of input?.matchAll(/^UPDATE (\w+)/gm) ?? []) {
      if (table === 'content_schema_migrations') state.ledgerStamp += 1
      else state.contents[table] = (state.contents[table] ?? 0) + 1
    }
    const id = /DELETE FROM content_schema_migrations WHERE id = '([^']+)'/.exec(input ?? '')?.[1]
    if (id) {
      if (refuses && id === refusing && state.privacy) {
        return { status: 3, stdout: '', stderr: `psql:<stdin>:6: ERROR:  ${refusal}\n` }
      }
      state.ledger = state.ledger.filter((entry) => entry !== id)
    }
    return ok()
  }
  const docker = vi.fn((args, options = {}) => {
    if (args[0] === 'image') {
      const metadata = images[args.at(-1)]
      return metadata ? ok(JSON.stringify(metadata)) : { status: 1, stdout: '', stderr: '' }
    }
    if (args[0] === 'network') return ok(`${args.at(-1).replace(/_default$/, '')}\n`)
    if (args[0] === 'port') return ok(`127.0.0.1:${ports.get(args[1])}\n`)
    if (args[0] === 'container') return ok()
    if (args[0] === 'run') return runContainer(args)
    if (args[0] === 'compose' && args.includes('psql')) return runPsql(args, options.input)
    throw new Error(`unexpected docker call: ${args.slice(0, 2).join(' ')}`)
  })
  const fingerprints = () => {
    const counts = { ...state.rows }
    for (const [migration, owned] of Object.entries(migrationTables)) {
      if (state.ledger.includes(migration)) Object.assign(counts, owned)
    }
    return Object.fromEntries(
      Object.entries(counts).map(([table, count]) => [
        table,
        { count, sha256: `${table}:${count}:${state.contents[table] ?? 0}` },
      ]),
    )
  }
  const loopback = {
    claim: vi.fn(async () => (reachesFixture ? state.claim : null)),
    tables: vi.fn(async () => fingerprints()),
    close: vi.fn(async () => {}),
  }
  const database = vi.fn(async () => loopback)
  const routes = new Map([
    ['/api/health', () => Response.json({ status: 'ok', checks: { database: { status: 'up' } } })],
    [
      '/build-revision.txt',
      (revision) =>
        new Response(`${revision}\n`, { headers: { 'content-type': 'text/plain; charset=utf-8' } }),
    ],
    [
      '/api/internal/lab-seed',
      () => {
        Object.assign(state.rows, { articles: 8, article_revisions: 8, media_assets: 9 })
        return Response.json({ stories: { created: 8 } })
      },
    ],
    [
      story,
      () =>
        new Response('<h1>The long table</h1><p>North House kitchen notes</p>', {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    ],
    [
      '/feed.xml',
      () =>
        new Response(`<rss><link>https://rollback-rehearsal.example${story}</link></rss>`, {
          headers: { 'content-type': 'application/rss+xml' },
        }),
    ],
    [
      '/owner/sign-in',
      () =>
        new Response('Sign in to write, preview, schedule, and publish', {
          headers: { 'content-type': 'text/html' },
        }),
    ],
  ])
  const fetcher = vi.fn(async (url) =>
    routes.get(url.pathname)(url.port === '49152' ? current.revision : previous.revision),
  )
  const backup = vi.fn(async () => ({
    name: 'backup-synthetic',
    snapshotAt: '2026-11-23T12:00:00.000Z',
    originals: state.rows.media_assets,
  }))
  return {
    state,
    routes,
    loopback,
    options: {
      current,
      previous,
      project: runProject,
      docker,
      database,
      fetcher,
      backup,
      readyForMs: 0,
      pause: async () => {},
      log: vi.fn(),
    },
  }
}

const calls = (docker) => docker.mock.calls.map(([args, options = {}]) => ({ args, options }))
const claimRuns = (docker) =>
  calls(docker).filter(({ options }) => options.input?.includes('COMMENT ON DATABASE'))
const downRuns = (docker) =>
  calls(docker).filter(({ options }) =>
    options.input?.includes('DELETE FROM content_schema_migrations'),
  )
const migrationRuns = (docker) =>
  calls(docker)
    .filter(({ args }) => args.includes('scripts/migrate.mjs'))
    .map(({ args }) => (args.includes('--apply') ? 'apply' : 'dry run'))

/** The Compose projects and networks that a run's Docker calls name, and its Compose commands. */
function composeTargets(docker) {
  const projects = new Set()
  const networks = new Set()
  const commands = new Set()
  for (const { args } of calls(docker)) {
    if (args[0] === 'compose') {
      projects.add(args[args.indexOf('--project-name') + 1])
      commands.add(args[args.indexOf('--project-name') + 2])
    }
    if (args[0] === 'run') networks.add(args[args.indexOf('--network') + 1])
    if (args[0] === 'network') networks.add(args.at(-1))
  }
  return { projects: [...projects], networks: [...networks], commands: [...commands] }
}

function expectEveryContainerRemoved(docker) {
  const created = calls(docker)
    .filter(({ args }) => args[0] === 'run')
    .map(({ args }) => args[2])
  const removed = calls(docker)
    .filter(({ args }) => args[0] === 'container')
    .map(({ args }) => args.slice(1))
  expect(created.length).toBeGreaterThan(0)
  for (const name of created) expect(removed).toContainEqual(['rm', '--force', name])
}

describe('local rollback rehearsal', () => {
  it('rolls back, re-applies, shows the refusal and redeploys the previous image', async () => {
    const { options, state, loopback } = fixture()
    const evidence = await runRollbackRehearsal(options)

    expect(evidence).toMatchObject({
      status: 'passed',
      project,
      current: { revision: current.revision, image: currentId },
      previous: { revision: previous.revision, image: previousId },
      migrations: { applied: 2, rolledBack: refusing, reapplied: refusing, refused: refusing },
      backup: { name: 'backup-synthetic', originals: 9 },
      rows: { articles: 8, media_assets: 9, subscribers: 1, subscription_events: 1 },
      fingerprintedTables: 6,
    })
    expect(migrationRuns(options.docker)).toEqual([
      'dry run',
      'apply',
      'dry run',
      'dry run',
      'apply',
      'dry run',
      'dry run',
    ])
    // The same down file runs twice: once applied, once refused. It owns its transaction.
    const downs = downRuns(options.docker)
    expect(downs).toHaveLength(2)
    for (const { args, options: run } of downs) {
      expect(args.slice(-1)).toEqual(['--file=-'])
      expect(args).not.toContain('--single-transaction')
      expect(run.input).toBe(ownDown(refusing))
    }
    expect(state.ledger).toEqual(['0009_distribution_telemetry', refusing])
    expect(state.rows.subscription_events).toBe(2)

    // The fixture is claimed in one transaction, and the loopback port reaches the claimed database.
    const [claimRun] = claimRuns(options.docker)
    expect(claimRun.args.slice(-2)).toEqual(['--single-transaction', '--file=-'])
    expect(state.claim).toMatch(new RegExp(`^${project} [0-9a-f-]{36}$`))
    expect(claimRun.options.input).toContain(`pg_advisory_xact_lock(hashtext('${project}'))`)

    // Every Compose command and container uses this run's project, and the script tears down no
    // Compose service: it only removes the containers that it started.
    expect(composeTargets(options.docker)).toEqual({
      projects: [project],
      networks: [`${project}_default`],
      commands: ['exec'],
    })
    expect(options.database).toHaveBeenCalledWith(loopbackUrl)
    expect(loopback.close).toHaveBeenCalledOnce()
    expect(options.log.mock.calls.flat()).toEqual(
      expect.arrayContaining([
        'PASS claimed an empty fixture database, and the loopback port reaches it',
        `PASS rolled back ${refusing}; the dry run lists it as pending, and 6 tables keep their row counts and SHA-256 fingerprints`,
        `PASS re-applied ${refusing}; the dry run reports none pending, and all 6 table fingerprints match those before the rollback`,
        `PASS ${refusing}.down.sql refused; the migration ledger and all 6 table fingerprints are unchanged`,
      ]),
    )

    // The previous image starts only after the current release is removed.
    const order = calls(options.docker).map(({ args }) => args)
    const currentStop = order.findIndex(
      (args) => args[0] === 'container' && args[3]?.includes('-current-'),
    )
    const previousStart = order.findIndex(
      (args) => args.includes('--detach') && args.includes(previousId),
    )
    expect(currentStop).toBeGreaterThan(-1)
    expect(previousStart).toBeGreaterThan(currentStop)
    expect(options.fetcher.mock.calls.at(-1)[0].href).toBe('http://127.0.0.1:49153/owner/sign-in')

    // The backup reads the published loopback ports through the Compose pg_dump.
    expect(options.backup).toHaveBeenCalledWith({
      databaseUrl: loopbackUrl,
      objects: expect.objectContaining({ endpoint: 'http://127.0.0.1:27042' }),
      tools: expect.any(Function),
    })
    expectEveryContainerRemoved(options.docker)
    expect(options.log).toHaveBeenCalledWith('PASS rollback rehearsal')
  })

  it('passes configuration through the environment, never argv or the log', async () => {
    const { options } = fixture()
    await runRollbackRehearsal(options)
    const argv = calls(options.docker).flatMap(({ args }) => args)
    const logged = options.log.mock.calls.flat().join('\n')
    const values = calls(options.docker).flatMap(({ options: run }) =>
      Object.values(run.environment ?? {}),
    )
    expect(values).toContain(`postgresql://task42:${fixturePassword}@postgres/magazine`)
    for (const value of values) {
      expect(argv).not.toContain(value)
      expect(logged).not.toContain(value)
    }
    expect(argv.join(' ')).not.toContain(fixturePassword)
    expect(logged).not.toContain(fixturePassword)
  })

  it('wraps a later down file without its own transaction and still shows the refusal', async () => {
    // The later migration owns an empty table; its down file may drop it.
    const { options } = fixture({
      migrations: ['0009_distribution_telemetry', refusing, later],
      migrationTables: { [later]: { synthetic_later: 0 } },
    })
    const evidence = await runRollbackRehearsal(options)

    expect(evidence.migrations).toEqual({
      applied: 3,
      rolledBack: later,
      reapplied: later,
      refused: refusing,
    })
    expect(evidence.fingerprintedTables).toBe(7)
    expect(options.log).toHaveBeenCalledWith(
      `PASS rolled back ${later}; the dry run lists it as pending, and 6 tables keep their row counts and SHA-256 fingerprints`,
    )
    const [rollback, refused] = downRuns(options.docker)
    expect(rollback.args.slice(-2)).toEqual(['--single-transaction', '--file=-'])
    expect(rollback.options.input).toBe(ownDown(later))
    expect(refused.args).not.toContain('--single-transaction')
    expect(refused.options.input).toBe(ownDown(refusing))
  })

  it('refuses invalid releases before contacting Docker', async () => {
    const { options } = fixture()
    for (const releases of [
      { current, previous: undefined },
      { current, previous: { ...previous, revision: current.revision } },
      { current: { ...current, image: '--privileged' }, previous },
      { current: { ...current, revision: 'a'.repeat(39) }, previous },
    ]) {
      await expect(runRollbackRehearsal({ ...options, ...releases })).rejects.toThrow(/^Usage:/)
    }
    expect(options.docker).not.toHaveBeenCalled()
    expect(options.database).not.toHaveBeenCalled()
  })

  it('refuses a missing or malformed Compose project before contacting Docker', async () => {
    const { options } = fixture()
    for (const name of [
      undefined,
      'blog-rollback-rehearsal',
      'blog-rollback-rehearsal-',
      'blog-rollback-rehearsal-Run1',
      "blog-rollback-rehearsal-1'; SELECT 1; --",
      `blog-rollback-rehearsal-${'1'.repeat(41)}`,
      'other-project-1',
    ]) {
      await expect(runRollbackRehearsal({ ...options, project: name })).rejects.toThrow(
        /^Usage: .+ PREVIOUS_REVISION PROJECT$/,
      )
    }
    expect(options.docker).not.toHaveBeenCalled()
    expect(options.database).not.toHaveBeenCalled()
  })

  it('keeps two runs to their own Compose projects', async () => {
    const first = fixture({ runProject: 'blog-rollback-rehearsal-20261128120000-1111' })
    const second = fixture({ runProject: 'blog-rollback-rehearsal-20261128120000-2222' })
    const [one, two] = await Promise.all([
      runRollbackRehearsal(first.options),
      runRollbackRehearsal(second.options),
    ])

    expect([one.project, two.project]).toEqual([first.options.project, second.options.project])
    for (const { options } of [first, second]) {
      expect(composeTargets(options.docker)).toEqual({
        projects: [options.project],
        networks: [`${options.project}_default`],
        commands: ['exec'],
      })
    }
  })

  it('refuses an image labelled with another revision', async () => {
    const { options } = fixture()
    await expect(
      runRollbackRehearsal({ ...options, previous: { ...previous, revision: 'e'.repeat(40) } }),
    ).rejects.toThrow(
      `Inspect the release images: ${previous.image} is not labelled with revision ${'e'.repeat(40)}.`,
    )
    expect(calls(options.docker).map(({ args }) => args[0])).toEqual(['image', 'image'])
  })

  it('refuses a fixture with objects in any schema, or one another run claimed', async () => {
    for (const setup of [
      { objects: ['archive.notes'] },
      { objects: ['public.leftover'] },
      { claimedBefore: `${project} 00000000-0000-4000-8000-000000000000` },
    ]) {
      const { options, state } = fixture(setup)
      await expect(runRollbackRehearsal(options)).rejects.toThrow(
        `Claim the fixture database: Start from an empty database: remove ${project} with --volumes.`,
      )
      expect(migrationRuns(options.docker)).toEqual([])
      expect(options.database).not.toHaveBeenCalled()
      expect(state.claim).toBe(setup.claimedBefore ?? null)
    }
    // The check runs in PostgreSQL across every schema but the system ones, not only public.
    const { options } = fixture()
    await runRollbackRehearsal(options)
    const [{ options: run }] = claimRuns(options.docker)
    for (const catalog of ['pg_namespace', 'pg_class', 'pg_proc', 'pg_type', 'pg_extension']) {
      expect(run.input).toContain(`FROM ${catalog}`)
    }
    expect(run.input).toContain("n.nspname !~ '^pg_'")
    expect(run.input).toContain('pg_advisory_xact_lock')
    expect(run.input).not.toMatch(/schemaname = 'public'/)
  })

  it('stops when the loopback port does not reach the claimed fixture', async () => {
    const message = `Claim the fixture database: 127.0.0.1:25442 does not reach the ${project} PostgreSQL service. Use the local Docker daemon and free the port.`
    const elsewhere = fixture({ reachesFixture: false })
    await expect(runRollbackRehearsal(elsewhere.options)).rejects.toThrow(message)
    expect(migrationRuns(elsewhere.options.docker)).toEqual([])
    expect(elsewhere.loopback.close).toHaveBeenCalledOnce()

    const unreachable = fixture()
    unreachable.options.database.mockRejectedValueOnce(new Error('connect ECONNREFUSED'))
    await expect(runRollbackRehearsal(unreachable.options)).rejects.toThrow(message)
    expect(migrationRuns(unreachable.options.docker)).toEqual([])
  })

  it('reports a privacy down file that runs despite privacy history and cleans up', async () => {
    const { options } = fixture({ refuses: false })
    await expect(runRollbackRehearsal(options)).rejects.toThrow(
      `Show the ${refusing} down refusing: ${refusing}.down.sql ran although privacy history exists.`,
    )
    expectEveryContainerRemoved(options.docker)
    expect(options.log).not.toHaveBeenCalledWith('PASS rollback rehearsal')
  })

  it('reports a down file that leaves its ledger row behind', async () => {
    const { options } = fixture({ downs: { [refusing]: 'BEGIN;\nSELECT 1;\nCOMMIT;\n' } })
    await expect(runRollbackRehearsal(options)).rejects.toThrow(
      `Roll back ${refusing} with its down file: The dry run lists 0 pending migrations; expected ${refusing}.`,
    )
  })

  it('reports rows that a rollback changed', async () => {
    const { options } = fixture({
      downs: {
        [refusing]: `BEGIN;\nDELETE FROM subscribers;\nDELETE FROM content_schema_migrations WHERE id = '${refusing}';\nCOMMIT;\n`,
      },
    })
    await expect(runRollbackRehearsal(options)).rejects.toThrow(
      `Roll back ${refusing} with its down file: Row counts changed: subscribers.`,
    )
  })

  it('reports an in-place change that keeps every row count', async () => {
    const { options, state, loopback } = fixture({
      downs: {
        [refusing]: `BEGIN;\nUPDATE articles SET title = 'changed';\nDELETE FROM content_schema_migrations WHERE id = '${refusing}';\nCOMMIT;\n`,
      },
    })
    await expect(runRollbackRehearsal(options)).rejects.toThrow(
      `Roll back ${refusing} with its down file: Table contents changed: articles.`,
    )
    expect(state.rows.articles).toBe(8)
    expect(loopback.close).toHaveBeenCalledOnce()
    expectEveryContainerRemoved(options.docker)
  })

  it('reports a down file that drops a table with rows in it', async () => {
    const { options } = fixture({
      migrations: ['0009_distribution_telemetry', refusing, later],
      migrationTables: { [later]: { synthetic_later: 2 } },
    })
    await expect(runRollbackRehearsal(options)).rejects.toThrow(
      `Roll back ${later} with its down file: Table contents changed: synthetic_later.`,
    )
  })

  it('reports a refused down file that still changed rows or the ledger', async () => {
    const committedFirst = (statement) =>
      `BEGIN;\n${statement};\nCOMMIT;\nBEGIN;\nDELETE FROM content_schema_migrations WHERE id = '${refusing}';\nCOMMIT;\n`
    for (const [statement, reason] of [
      ["UPDATE articles SET title = 'changed'", 'Table contents changed: articles.'],
      [
        'UPDATE content_schema_migrations SET applied_at = now()',
        'The refused down file changed the migration ledger.',
      ],
    ]) {
      const { options } = fixture({
        migrations: ['0009_distribution_telemetry', refusing, later],
        downs: { [refusing]: committedFirst(statement) },
      })
      await expect(runRollbackRehearsal(options)).rejects.toThrow(
        `Show the ${refusing} down refusing: ${reason}`,
      )
    }
  })

  it('requires the verified backup to hold every original', async () => {
    const { options } = fixture()
    options.backup.mockResolvedValueOnce({ name: 'backup-synthetic', snapshotAt: '', originals: 1 })
    await expect(runRollbackRehearsal(options)).rejects.toThrow(
      'Take and verify an encrypted backup: The verified backup does not hold every media original.',
    )
    expect(downRuns(options.docker)).toEqual([])
  })

  it('reports a previous release that serves another revision and removes every container', async () => {
    const { options, routes } = fixture()
    routes.set(
      '/build-revision.txt',
      (revision) =>
        new Response(`${revision === previous.revision ? 'f'.repeat(40) : revision}\n`, {
          headers: { 'content-type': 'text/plain' },
        }),
    )
    await expect(runRollbackRehearsal(options)).rejects.toThrow(
      'Redeploy the previous release: The served revision differs from the image revision.',
    )
    expectEveryContainerRemoved(options.docker)
  })
})

describe('Compose PostgreSQL tools for the rehearsal backup', () => {
  it('runs pg_dump in the Compose service with the database name and no password', async () => {
    const archive = Buffer.from('synthetic archive')
    const docker = vi.fn(() => ({ status: 0, stdout: archive, stderr: Buffer.alloc(0) }))
    const tool = composePostgresTool(project, docker)
    const url = new URL('postgresql://task42@127.0.0.1:25442/magazine')
    url.password = fixturePassword

    await expect(tool('pg_dump', ['--version'])).resolves.toBe(archive)
    await expect(tool('pg_dump', ['--format=custom'], url.href)).resolves.toBe(archive)
    const [versionArgs, dumpArgs] = docker.mock.calls.map(([args]) => args)
    expect(versionArgs.slice(-5)).toEqual(['exec', '-T', 'postgres', 'pg_dump', '--version'])
    expect(dumpArgs.slice(-4)).toEqual([
      'pg_dump',
      '--username=task42',
      '--dbname=magazine',
      '--format=custom',
    ])
    expect(dumpArgs).toContain(project)
    expect(dumpArgs.join(' ')).not.toContain(fixturePassword)
    expect(docker.mock.calls[1][1]).toMatchObject({ binary: true })

    docker.mockReturnValueOnce({ status: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) })
    await expect(tool('pg_dump', ['--version'])).rejects.toThrow(
      'A PostgreSQL tool failed in Compose.',
    )
  })
})

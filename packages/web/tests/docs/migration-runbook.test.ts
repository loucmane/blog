import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { readContentMigrations } from '../../src/server/database/migrations'

const webRoot = fileURLToPath(new URL('../..', import.meta.url))
const migrationDirectory = path.join(webRoot, 'migrations')
const runbookPath = path.join(webRoot, '../../docs/deployment/runbooks/migration-rollback.md')
const decisions = ['Roll back', 'Forward-repair', 'Restore'] as const

interface MigrationInventory {
  /** Forward migration IDs, read the way the migration command reads them. */
  readonly forward: readonly string[]
  /** Every file name in the migration directory. */
  readonly files: readonly string[]
  /** The rollback runbook's Markdown. */
  readonly document: string
}

/** Each way the runbook and the migration directory disagree; empty when they match. */
function runbookProblems({ forward, files, document }: MigrationInventory): string[] {
  const table = document.match(
    /<!-- migration-rollback:start -->([\s\S]*?)<!-- migration-rollback:end -->/,
  )?.[1]
  if (table === undefined) return ['The runbook must delimit its migration table']
  const rows = [...table.matchAll(/^\|\s*`([^`]+)`\s*\|(.+)\|\s*$/gm)].map((match) => ({
    migration: match[1] ?? '',
    cells: (match[2] ?? '').split('|').map((cell) => cell.trim()),
  }))
  const known = new Set(forward)
  const present = new Set(files)
  const problems: string[] = []
  for (const id of forward) {
    if (!present.has(`${id}.down.sql`)) problems.push(`${id} has no ${id}.down.sql`)
    const entries = rows.filter((row) => row.migration === id).length
    if (entries === 0) problems.push(`${id} has no runbook entry`)
    if (entries > 1) problems.push(`${id} has ${entries} runbook entries`)
  }
  for (const file of files) {
    const id = /^(\d{4}_[a-z0-9_]+)\.down\.sql$/.exec(file)?.[1]
    if (id !== undefined && !known.has(id)) problems.push(`${file} has no forward migration`)
  }
  for (const { migration, cells } of rows) {
    if (!known.has(migration)) {
      problems.push(`The runbook names ${migration}, which is not a migration`)
      continue
    }
    const [downFile = '', loses = '', decision = '', releases = ''] = cells
    if (cells.length !== 4 || ![downFile, loses, decision, releases].every(Boolean)) {
      problems.push(`${migration} needs its down file, what it loses, a decision and a window`)
    }
    if (!downFile.includes(`(../../../packages/web/migrations/${migration}.down.sql)`)) {
      problems.push(`${migration} must link its down file`)
    }
    if (!decisions.some((word) => decision.startsWith(word))) {
      problems.push(`${migration} must start its decision with one of: ${decisions.join(', ')}`)
    }
    if (
      !decision.includes(`(#${migration})`) ||
      !new RegExp(`^### ${migration}$`, 'm').test(document)
    ) {
      problems.push(`${migration} must link its own "### ${migration}" section`)
    }
  }
  const order = rows.map((row) => row.migration)
  if (order.join() !== [...order].sort().join()) {
    problems.push('Runbook entries must follow migration order')
  }
  return problems
}

function syntheticRunbook(ids: readonly string[]): string {
  return [
    '<!-- migration-rollback:start -->',
    '| Migration | Down file | Loses | Decision | Window |',
    '| --- | --- | --- | --- | --- |',
    ...ids.map(
      (id) =>
        `| \`${id}\` | [\`${id}.down.sql\`](../../../packages/web/migrations/${id}.down.sql) | Nothing | Roll back ([steps](#${id})) | Expand-only |`,
    ),
    '<!-- migration-rollback:end -->',
    ...ids.map((id) => `### ${id}`),
  ].join('\n')
}

function pairedFiles(ids: readonly string[]): string[] {
  return ids.flatMap((id) => [`${id}.sql`, `${id}.down.sql`])
}

describe('migration rollback runbook', () => {
  it('has an entry, a section and a down file for every forward migration', async () => {
    const forward = (await readContentMigrations(migrationDirectory)).map(({ id }) => id)
    // Guard against an empty or wrong scan root.
    expect(forward).toEqual(
      expect.arrayContaining(['0001_content_foundation', '0010_subscriber_privacy_events']),
    )
    expect(
      runbookProblems({
        forward,
        files: await readdir(migrationDirectory),
        document: await readFile(runbookPath, 'utf8'),
      }),
    ).toEqual([])
  })

  it('reports a new migration file that has no entry', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'migration-runbook-'))
    try {
      for (const file of await readdir(migrationDirectory)) {
        await copyFile(path.join(migrationDirectory, file), path.join(directory, file))
      }
      await writeFile(path.join(directory, '9999_synthetic_change.sql'), 'SELECT 1;\n')
      await writeFile(path.join(directory, '9999_synthetic_change.down.sql'), 'SELECT 1;\n')
      const forward = (await readContentMigrations(directory)).map(({ id }) => id)
      expect(
        runbookProblems({
          forward,
          files: await readdir(directory),
          document: await readFile(runbookPath, 'utf8'),
        }),
      ).toEqual(['9999_synthetic_change has no runbook entry'])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('reports a forward migration without a down file', () => {
    const ids = ['0001_first', '0002_second']
    expect(
      runbookProblems({
        forward: ids,
        files: ['0001_first.sql', '0001_first.down.sql', '0002_second.sql'],
        document: syntheticRunbook(ids),
      }),
    ).toEqual(['0002_second has no 0002_second.down.sql'])
  })

  it('reports an entry for a migration that does not exist and an orphaned down file', () => {
    expect(
      runbookProblems({
        forward: ['0001_first'],
        files: [...pairedFiles(['0001_first']), '0002_removed.down.sql'],
        document: syntheticRunbook(['0001_first', '0002_removed']),
      }),
    ).toEqual([
      '0002_removed.down.sql has no forward migration',
      'The runbook names 0002_removed, which is not a migration',
    ])
  })

  it('reports a missing table, incomplete entries, unknown decisions and order', () => {
    const files = pairedFiles(['0001_first', '0002_second'])
    expect(
      runbookProblems({
        forward: ['0001_first'],
        files: pairedFiles(['0001_first']),
        document: '| `0001_first` | down | loses | Roll back | window |',
      }),
    ).toEqual(['The runbook must delimit its migration table'])
    const document = [
      '<!-- migration-rollback:start -->',
      '| `0002_second` | [`0002_second.down.sql`](../../../packages/web/migrations/0002_second.down.sql) | Nothing | Roll back ([steps](#0002_second)) | Expand-only |',
      '| `0001_first` | [`0001_first.down.sql`](0001_first.down.sql) |  | Maybe ([steps](#0001_first)) | Expand-only |',
      '<!-- migration-rollback:end -->',
      '### 0002_second',
    ].join('\n')
    expect(runbookProblems({ forward: ['0001_first', '0002_second'], files, document })).toEqual([
      '0001_first needs its down file, what it loses, a decision and a window',
      '0001_first must link its down file',
      '0001_first must start its decision with one of: Roll back, Forward-repair, Restore',
      '0001_first must link its own "### 0001_first" section',
      'Runbook entries must follow migration order',
    ])
  })
})

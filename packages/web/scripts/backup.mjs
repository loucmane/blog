import { constants, existsSync, realpathSync } from 'node:fs'
import { access } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { readConfiguration, recordFinishedRun, recordRun } from './restore-drill.mjs'
import { registerApplicationModules } from './subscribers.mjs'

const usage =
  'Usage: backup:create --directory /absolute/root < source.json | backup:check --directory /absolute/root --source <host>:<port>/<database> --endpoint <origin> --bucket <name> --records-in <host>:<port>/<database> < source.json | backup:verify --directory /absolute/root/backup-ID | backup:prune --directory /absolute/root [--dry-run]. backup:create records its run in the application database that DATABASE_URL names. backup:check connects to nothing and records nothing: it checks the key file, the directory, the source and DATABASE_URL as backup:create would, compares their targets with the expected ones, and prints only whether they match and the names of the fields that differ.'

/** The flags of backup:check after its directory, in this order, and the target each names. */
const checkFlags = [
  ['--source', 'source'],
  ['--endpoint', 'endpoint'],
  ['--bucket', 'bucket'],
  ['--records-in', 'recordsIn'],
]

/** The expected targets of a backup:check command line, or undefined when it is malformed. */
function expectedTargets(args) {
  if (args.length !== 3 + 2 * checkFlags.length) return undefined
  const expected = {}
  for (const [index, [flag, field]] of checkFlags.entries()) {
    const value = args[3 + 2 * index + 1]
    if (args[3 + 2 * index] !== flag || !value) return undefined
    expected[field] = value
  }
  return expected
}

async function backupRunOf(startedAt, finishedAt, failureReason) {
  const { backupRun } = await import('../src/server/operations/operation-runs.ts')
  return backupRun(startedAt, finishedAt, failureReason)
}

async function createSet(root, key, configuration) {
  const { createBackup } = await import('../src/server/operations/backup.ts')
  return createBackup(root, key, configuration)
}

export async function runBackupCommand({
  args = process.argv.slice(2),
  environment = process.env,
  input = readConfiguration,
  // The backup itself; the integration stage supplies one that runs the Compose PostgreSQL tools.
  create = createSet,
  record = recordRun,
  now = () => new Date(),
  output = console.log,
  error = console.error,
} = {}) {
  const [operation, flag, directory, dryRun] = args
  const expected = operation === 'check' ? expectedTargets(args) : undefined
  if (
    (args.length === 1 && operation === '--help') ||
    (args.length === 2 &&
      ['create', 'check', 'verify', 'prune'].includes(operation) &&
      flag === '--help')
  ) {
    output(usage)
    return 0
  }
  if (
    !['create', 'check', 'verify', 'prune'].includes(operation) ||
    flag !== '--directory' ||
    !directory ||
    !path.isAbsolute(directory) ||
    (operation === 'check'
      ? expected === undefined
      : args.length !== 3 &&
        !(args.length === 4 && operation === 'prune' && dryRun === '--dry-run'))
  ) {
    error(usage)
    return 1
  }
  const startedAt = now()
  let exitCode = 1
  let failureReason = null
  try {
    const { BackupError, readBackupKey } = await import('../src/server/operations/backup-crypto.ts')
    try {
      const key = await readBackupKey(environment.MAGAZINE_BACKUP_KEY_FILE)
      const target = path.resolve(directory)
      const { backupTargetMismatches, pruneBackups, verifyBackup } =
        await import('../src/server/operations/backup.ts')
      if (operation === 'check') {
        // Whether the scheduled job would act on the expected targets, by the rules of the backup
        // and the run recorder. It connects to nothing, records no run and prints no value.
        const { requireBackupDirectory } = await import('../src/server/operations/backup-set.ts')
        await requireBackupDirectory(target)
        // A backup creates its set inside the directory, so this user must be able to write there.
        try {
          await access(target, constants.W_OK | constants.X_OK)
        } catch {
          throw new BackupError('invalid_configuration')
        }
        const mismatches = backupTargetMismatches(await input(), environment.DATABASE_URL, expected)
        if (mismatches.length > 0) {
          error(`Backup check found a different ${mismatches.join(', ')}.`)
          return 1
        }
        output(JSON.stringify({ status: 'matched' }))
        return 0
      }
      if (operation === 'prune') {
        const plan = await pruneBackups(target, key, dryRun === '--dry-run')
        output(JSON.stringify(plan))
        return plan.skipped.length ? 1 : 0
      }
      const manifest =
        operation === 'create'
          ? await create(target, key, await input())
          : await verifyBackup(target, key)
      output(
        JSON.stringify({
          status: operation === 'create' ? 'created' : 'verified',
          name: `backup-${manifest.id}`,
          snapshotAt: manifest.snapshotAt,
          originals: manifest.originals.length,
          unreferencedObjects: manifest.unreferencedObjects,
        }),
      )
      exitCode = 0
    } catch (failure) {
      failureReason = failure instanceof BackupError ? failure.code : 'operation_failed'
      error(`Backup ${operation} failed (${failureReason}).`)
    }
  } catch {
    failureReason = 'operation_failed'
    error(`Backup ${operation} failed (operation_failed).`)
  }
  // Only a backup changes what the health check reports; verify and prune record nothing.
  if (operation !== 'create') return exitCode
  return recordFinishedRun({
    build: () => backupRunOf(startedAt, now(), failureReason),
    environment,
    error,
    exitCode,
    notRecorded: (code) =>
      exitCode === 0
        ? `Backup created and kept, but its run was not recorded in the application database (${code}). Health reports the previous backup until a run is recorded.`
        : `The failed backup was not recorded in the application database either (${code}).`,
    record,
  })
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const hooks = registerApplicationModules()
  try {
    process.exitCode = await runBackupCommand()
  } finally {
    hooks.deregister()
  }
}

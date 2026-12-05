import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { readContentMigrations } from '../../src/server/database/migrations'
import { subscriptionTokenLifetimesMs } from '../../src/server/subscriptions/tokens'

const webRoot = fileURLToPath(new URL('../..', import.meta.url))
const repositoryRoot = path.join(webRoot, '../..')
const migrationDirectory = path.join(webRoot, 'migrations')
const runbookDirectory = path.join(repositoryRoot, 'docs/deployment/runbooks')
const runbookPath = path.join(runbookDirectory, 'migration-rollback.md')
const providerExitPath = path.join(runbookDirectory, 'provider-exit.md')
const deploymentPath = path.join(runbookDirectory, 'deployment.md')
const inventoryScript = path.join(runbookDirectory, 'restore-inventory.sh')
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

interface CodeBlock {
  /** The document's file name, for messages. */
  readonly file: string
  /** The 1-based line of the opening fence. */
  readonly line: number
  /** The fence's info string, such as `sh`. */
  readonly language: string
  /** The block's lines, without the indentation of the opening fence. */
  readonly lines: readonly string[]
}

/** The fenced code blocks of a Markdown document, including blocks indented under list items. */
function codeBlocks(file: string, markdown: string): CodeBlock[] {
  const lines = markdown.split('\n')
  const blocks: CodeBlock[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const opening = /^( *)(`{3,}|~{3,})\s*([^\s`]*)/.exec(lines[index] ?? '')
    if (!opening) continue
    const [, indent = '', fence = '', language = ''] = opening
    const closing = new RegExp(`^ *${fence.charAt(0)}{${fence.length},}\\s*$`)
    const content: string[] = []
    let end = index + 1
    for (; end < lines.length && !closing.test(lines[end] ?? ''); end += 1) {
      const text = lines[end] ?? ''
      content.push(text.startsWith(indent) ? text.slice(indent.length) : text.trimStart())
    }
    blocks.push({ file, line: index + 1, language, lines: content })
    index = end
  }
  return blocks
}

/**
 * Who reads a line of a shell block: the operator's shell, a shell that reads a heredoc as its
 * script (`bash <<'EOF'`, `sh <<'EOF'`, or a remote shell through `ssh <host> <<'EOF'`), or another
 * program that reads a heredoc as data, such as SQL for psql.
 */
type ShellReader = 'shell' | 'script' | 'data'

interface ShellLine {
  readonly line: number
  readonly text: string
  readonly reader: ShellReader
  /** The text with every quoted character blanked, so patterns see only shell syntax. */
  readonly bare: string
  /** The text with only single-quoted characters blanked: what the shell still expands. */
  readonly expanded: string
  /** A `!` outside single quotes that interactive bash and zsh take for a history expansion. */
  readonly historyExpansion: boolean
}

interface Heredoc {
  readonly delimiter: string
  readonly reader: ShellReader
}

/** A command that runs a shell, which then reads the heredoc it is given as its script. */
const runsShell = /(?:^|[\s;&|(])(?:bash|dash|ksh|sh|ssh|zsh)(?=\s|$)/

/**
 * Scans one line of shell, carrying the open quote, if any, over to the next line. `bare` and
 * `expanded` keep the line's length, so that an offset in them is an offset in the line.
 */
function scanShell(text: string, state: { quote: string }) {
  let bare = ''
  let expanded = ''
  let historyExpansion = false
  let opened: Heredoc | undefined
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index)
    const next = text.charAt(index + 1)
    if (state.quote === "'") {
      if (char === "'") state.quote = ''
      bare += ' '
      expanded += ' '
      continue
    }
    // Bash and zsh leave a `!` alone before whitespace, `=` or the end of the line.
    if (char === '!' && next !== '' && !/[\s=]/.test(next)) historyExpansion = true
    if (char === '\\') {
      bare += ' '.repeat(1 + next.length)
      expanded += `${char}${next}`
      index += 1
      continue
    }
    if (state.quote === '"') {
      if (char === '"') state.quote = ''
      bare += ' '
      expanded += char
      continue
    }
    if (char === "'" || char === '"') {
      state.quote = char
      bare += ' '
      expanded += char === '"' ? char : ' '
      continue
    }
    if (char === '#' && /^\s?$/.test(text.charAt(index - 1))) {
      bare += ' '.repeat(text.length - index)
      expanded += ' '.repeat(text.length - index)
      break
    }
    const start = /^<<-?\s*(['"]?)([A-Za-z_]\w*)\1/.exec(text.slice(index))
    if (start && text.charAt(index - 1) !== '<' && text.charAt(index + 2) !== '<') {
      opened = { delimiter: start[2] ?? '', reader: runsShell.test(bare) ? 'script' : 'data' }
      // A `<` stays in place of the heredoc, so that `bare` shows what feeds the command's input.
      bare += `<${' '.repeat(start[0].length - 1)}`
      expanded += ' '.repeat(start[0].length)
      index += start[0].length - 1
      continue
    }
    bare += char
    expanded += char
  }
  return { bare, expanded, historyExpansion, opened }
}

/**
 * Reads a shell block line by line. The operator's shell reads every line outside a heredoc. A
 * heredoc body is a script when the heredoc feeds a shell, and is data otherwise.
 */
function shellLines(block: CodeBlock): ShellLine[] {
  const result: ShellLine[] = []
  const outer = { quote: '' }
  // The open heredocs, innermost last, each with the quote state of the shell that reads it.
  const heredocs: Array<Heredoc & { readonly state: { quote: string } }> = []
  block.lines.forEach((text, offset) => {
    const line = block.line + offset + 1
    const heredoc = heredocs[heredocs.length - 1]
    if (heredoc && (text.trim() === heredoc.delimiter || heredoc.reader === 'data')) {
      if (text.trim() === heredoc.delimiter) heredocs.pop()
      result.push({ line, text, reader: 'data', bare: '', expanded: '', historyExpansion: false })
      return
    }
    const reader: ShellReader = heredoc ? 'script' : 'shell'
    const scanned = scanShell(text, heredoc?.state ?? outer)
    result.push({
      line,
      text,
      reader,
      bare: scanned.bare,
      expanded: scanned.expanded,
      // A shell reading a heredoc is not interactive, so it expands no history.
      historyExpansion: reader === 'shell' && scanned.historyExpansion,
    })
    if (scanned.opened) heredocs.push({ ...scanned.opened, state: { quote: '' } })
  })
  return result
}

/** Shell features that POSIX sh lacks; /bin/sh on Debian and Ubuntu is dash, which refuses them. */
const bashOnly: ReadonlyArray<
  readonly [keyof Pick<ShellLine, 'bare' | 'expanded'>, RegExp, string]
> = [
  ['bare', /\bpipefail\b/, 'pipefail'],
  ['bare', /\[\[/, '[['],
  ['bare', /(?:^|[\s;&|(])[A-Za-z_]\w*=\(/, 'an array'],
  ['bare', /\b(?:mapfile|readarray)\b|\b(?:declare|local|typeset)\s+-\w*[aA]/, 'an array'],
  ['expanded', /\$\{[A-Za-z_]\w*\[/, 'an array'],
  ['bare', /<<</, 'a here-string'],
  ['bare', /[<>]\(/, 'process substitution'],
]

/**
 * A `<placeholder>` that the shell reads, because no quote or comment hides it. The shell takes it
 * for a redirection, so the pasted command is a syntax error or reads and writes the wrong files.
 * A real redirection such as `< /dev/null` or `<"$file"` never starts with a letter or digit that
 * runs on to a closing `>`; a `<` after another `<` or a digit belongs to an operator.
 */
const placeholder = /(?<![<\d])<([A-Za-z0-9](?:[^<>]*[^<>\s])?)>/g

/** Parameters that zsh reserves: `path` is tied to PATH, and `status` is read-only. */
const zshReserved = ['argv', 'cdpath', 'fpath', 'manpath', 'path', 'pipestatus', 'status']
const zshReservedUse = new RegExp(
  `(?:^|[\\s;&|(])(?:for\\s+(${zshReserved.join('|')})\\s+in\\b|(${zshReserved.join('|')})=)`,
)

interface ShellCommand {
  readonly line: number
  readonly reader: ShellReader
  readonly text: string
  readonly bare: string
}

/** Joins the lines that a trailing backslash continues, for the shell and for heredoc scripts. */
function shellCommands(lines: readonly ShellLine[]): ShellCommand[] {
  const commands: ShellCommand[] = []
  let current: ShellCommand | undefined
  let reader: ShellReader | undefined
  for (const entry of lines) {
    if (current && entry.reader !== reader) {
      commands.push(current)
      current = undefined
    }
    reader = entry.reader
    if (entry.reader === 'data') continue
    current = current
      ? { ...current, text: `${current.text} ${entry.text}`, bare: `${current.bare} ${entry.bare}` }
      : { line: entry.line, reader: entry.reader, text: entry.text, bare: entry.bare }
    if (!entry.text.trimEnd().endsWith('\\')) {
      commands.push(current)
      current = undefined
    }
  }
  if (current) commands.push(current)
  return commands
}

/** A `<` that feeds standard input: a file, `/dev/null`, a heredoc or a here-string. */
const feedsInput = /(?:^|[^1-9<])<(?!\(|[A-Za-z][\w.-]*>)/

/** The assignments, and words such as `if`, `!` or `sudo`, that come before a command's name. */
const commandPrefix =
  /^\s*(?:(?:[A-Za-z_]\w*=\S*|!|if|then|elif|else|do|while|until|time|exec|command|sudo|env|nohup)\s+)*/

/**
 * What a simple command runs that reads standard input, if anything. Inside a heredoc that a shell
 * reads as its script, such a command reads the rest of the script instead. The shell then finds
 * nothing left to run and exits 0, so the steps after it never run, and nothing says so.
 */
function inputReader(command: string): string | undefined {
  if (/^docker\s+exec(?=\s|$)/.test(command)) return 'docker exec'
  if (/^(?:docker\s+compose|docker-compose)\s(?:.*\s)?exec(?=\s|$)/.test(command)) {
    return 'docker compose exec'
  }
  if (/^docker\s+run\s(?:.*\s)?(?:--interactive|-[A-Za-z]*i[A-Za-z]*)(?=[\s=]|$)/.test(command)) {
    return 'docker run -i'
  }
  const word = /^(?:ssh|read)(?=\s|$)/.exec(command)?.[0]
  if (word) return word
  // psql reads its statements from standard input, unless --command or --file names them.
  const fromInput = /\s(?:--file(?:=|\s+)|-[A-Za-z]*f\s*)-(?=\s|$)/.test(command)
  const named = /\s(?:--command|--file)(?=[=\s])|\s-[A-Za-z]*[cf]/.test(command)
  return /^psql(?=\s|$)/.test(command) && (fromInput || !named) ? 'psql' : undefined
}

interface SimpleCommand {
  /** Its offsets in `bare`, which are also its offsets in the text. */
  readonly start: number
  readonly end: number
  /** Whether a pipe feeds its standard input. */
  readonly piped: boolean
}

/** The simple commands of a shell command, split at lists, pipes, subshells, braces and `$(`. */
function simpleCommands(bare: string): SimpleCommand[] {
  const commands: SimpleCommand[] = []
  let start = 0
  let piped = false
  for (const separator of bare.matchAll(/\|\||&&|\|&|\$\(|[;&|(){}`]/g)) {
    if (bare.slice(start, separator.index).trim()) {
      commands.push({ start, end: separator.index, piped })
    }
    piped = separator[0] === '|' || separator[0] === '|&'
    start = separator.index + separator[0].length
  }
  if (bare.slice(start).trim()) commands.push({ start, end: bare.length, piped })
  return commands
}

/** The command substitutions inside double quotes, `"$(…)"`, which `bare` blanks with the quotes. */
function quotedSubstitutions(text: string): string[] {
  const bodies: string[] = []
  let quote = ''
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index)
    if (char === '\\' && quote !== "'") {
      index += 1
    } else if (quote === '"' && text.startsWith('$(', index) && text.charAt(index + 2) !== '(') {
      let depth = 0
      let end = index + 1
      do {
        if (text.charAt(end) === '(') depth += 1
        if (text.charAt(end) === ')') depth -= 1
        end += 1
      } while (depth > 0 && end < text.length)
      bodies.push(text.slice(index + 2, end - 1))
      index = end - 1
    } else if ((char === '"' || char === "'") && (quote === '' || quote === char)) {
      quote = quote === char ? '' : char
    }
  }
  return bodies
}

interface UnfedInput {
  /** The command that reads standard input, such as `docker compose exec`. */
  readonly reader: string
  /** The shell function that the script line calls, when the command runs inside it. */
  readonly through?: string
}

/**
 * The commands of one heredoc script command that read standard input which nothing feeds them:
 * directly, in a command substitution, or inside a function that the script defined.
 */
function unfedInputs(
  text: string,
  functions: ReadonlyMap<string, string>,
  depth = 0,
): UnfedInput[] {
  const { bare } = scanShell(text, { quote: '' })
  const found: UnfedInput[] = []
  for (const { start, end, piped } of simpleCommands(bare)) {
    const words = bare.slice(start, end)
    if (piped || feedsInput.test(words)) continue
    const command = words.replace(commandPrefix, '')
    const reader = inputReader(command)
    if (reader) found.push({ reader })
    const name = /^[A-Za-z_][\w-]*/.exec(command)?.[0] ?? ''
    const body = functions.get(name)
    if (body !== undefined && depth < 5) {
      const call = text.slice(end - command.length + name.length, end)
      const expansion = body.replace(/"\$[@*]"|\$[@*]/g, () => call)
      for (const inner of unfedInputs(expansion, functions, depth + 1)) {
        found.push({ reader: inner.reader, through: name })
      }
    }
  }
  for (const inner of quotedSubstitutions(text)) {
    found.push(...unfedInputs(inner, functions, depth + 1))
  }
  return found
}

/**
 * Each way a runbook's pasted shell blocks fail in the operator's shell; empty when none do.
 * The operator may paste into sh, bash or zsh, so a block must work in all three, or run its
 * bash-only lines under bash. A placeholder must sit inside quotes, in the shell and in heredoc
 * scripts alike. In a heredoc that a shell reads as its script, every command that reads standard
 * input must have it redirected or fed. A script that a shell runs from a literal repository path,
 * or a file that psql reads from one, must exist. `exists` says whether a repository-relative file
 * exists.
 */
function shellProblems(blocks: readonly CodeBlock[], exists: (file: string) => boolean): string[] {
  const problems: string[] = []
  for (const block of blocks.filter(({ language }) => ['sh', 'shell', 'bash'].includes(language))) {
    const lines = shellLines(block)
    for (const command of shellCommands(lines)) {
      const scripts = command.text.matchAll(/(?:^|[\s;&|(])(?:bash|sh)\s+([\w./-]+\.sh)(?=\s|$)/g)
      for (const [, file = ''] of scripts) {
        if (!file.startsWith('/') && !exists(file)) {
          problems.push(`${block.file}:${command.line} runs a script that does not exist: ${file}`)
        }
      }
    }
    for (const entry of lines.filter(({ reader }) => reader === 'shell')) {
      const where = `${block.file}:${entry.line}`
      const runsBash = /(?:^|[\s;&|(])bash\s/.test(entry.bare)
      if (block.language !== 'bash' && !runsBash) {
        const features = new Set(
          bashOnly
            .filter(([field, pattern]) => pattern.test(entry[field]))
            .map(([, , name]) => name),
        )
        for (const feature of features) problems.push(`${where} uses ${feature} outside bash`)
      }
      if (entry.historyExpansion) {
        problems.push(`${where} has a ! that interactive bash and zsh expand as history`)
      }
      const reserved = zshReservedUse.exec(entry.bare)
      if (reserved) {
        problems.push(`${where} names a variable ${reserved[1] ?? reserved[2]}, which zsh reserves`)
      }
    }
    for (const entry of lines.filter(({ reader }) => reader !== 'data')) {
      for (const [, name = ''] of entry.bare.matchAll(placeholder)) {
        problems.push(
          `${block.file}:${entry.line} has the placeholder <${name}> outside quotes, which the shell reads as a redirection`,
        )
      }
    }
    for (const command of shellCommands(lines)) {
      const psql = /(?:^|[\s;&|(])psql(?=\s|$)/.exec(command.bare)
      if (!psql) continue
      // Only psql's own arguments count: from the psql word to the next pipe or command list.
      const bare = command.bare.slice(psql.index).split(/[|;&]/, 1)[0] ?? ''
      const text = command.text.slice(psql.index, psql.index + bare.length)
      const where = `${block.file}:${command.line}`
      const runsScript = /--file[=\s]|(?:^|\s)-f\s|--single-transaction|(?:^|\s)-1(?:\s|$)/.test(
        bare,
      )
      if (runsScript && !/ON_ERROR_STOP=(?:1|on)\b/.test(bare)) {
        problems.push(`${where} runs psql on a script without ON_ERROR_STOP=1`)
      }
      for (const [, file = ''] of text.matchAll(/--file=([^\s'"$<>|;&]+)(?=\s|$)/g)) {
        if (!/^[/-]/.test(file) && !exists(file)) {
          problems.push(`${where} passes psql a missing file: ${file}`)
        }
      }
    }
    // Shell functions that the block's heredoc scripts define, by name, with their bodies.
    const functions = new Map<string, string>()
    let definition: { readonly name: string; readonly body: string[] } | undefined
    for (const command of shellCommands(lines).filter(({ reader }) => reader === 'script')) {
      const oneLine = /^\s*([A-Za-z_][\w-]*)\s*\(\s*\)\s*\{(.*)\}\s*$/.exec(command.text)
      const opening = /^\s*([A-Za-z_][\w-]*)\s*\(\s*\)\s*\{\s*$/.exec(command.text)
      if (definition) {
        if (command.text.trim() === '}') {
          functions.set(definition.name, definition.body.join('; '))
          definition = undefined
        } else {
          definition.body.push(command.text)
        }
      } else if (oneLine) {
        functions.set(oneLine[1] ?? '', (oneLine[2] ?? '').trim().replace(/;$/, ''))
      } else if (opening) {
        definition = { name: opening[1] ?? '', body: [] }
      } else {
        const unfed = unfedInputs(command.text, functions).map(
          ({ reader, through }) =>
            `${block.file}:${command.line} runs ${reader}${through ? ` through ${through}` : ''}, which takes the rest of the heredoc as its input`,
        )
        problems.push(...new Set(unfed))
      }
    }
  }
  return problems
}

async function runbookBlocks(): Promise<CodeBlock[]> {
  const files = (await readdir(runbookDirectory)).filter((file) => file.endsWith('.md')).sort()
  const documents = await Promise.all(
    files.map(async (file) =>
      codeBlocks(file, await readFile(path.join(runbookDirectory, file), 'utf8')),
    ),
  )
  return documents.flat()
}

interface Heading {
  /** The heading's 0-based line. */
  readonly index: number
  readonly level: number
  /** The heading's text, without its `#` marks. */
  readonly title: string
}

/** The headings of a Markdown document. A line inside a fenced code block is never a heading. */
function markdownHeadings(markdown: string): Heading[] {
  const code = new Set(
    codeBlocks('', markdown).flatMap(({ line, lines }) =>
      Array.from({ length: lines.length + 2 }, (_, offset) => line - 1 + offset),
    ),
  )
  return markdown.split('\n').flatMap((text, index) => {
    const match = /^(#{1,6}) +(.+?)\s*$/.exec(text)
    return match && !code.has(index)
      ? [{ index, level: match[1]?.length ?? 0, title: match[2] ?? '' }]
      : []
  })
}

/**
 * A Markdown section: its heading, whose text is `title`, and every line up to the next heading of
 * the same level or a higher one. Undefined when the document has no such heading.
 */
function markdownSection(markdown: string, title: string): string | undefined {
  const headings = markdownHeadings(markdown)
  const start = headings.find((heading) => heading.title === title)
  if (start === undefined) return undefined
  const end = headings.find(({ index, level }) => index > start.index && level <= start.level)
  return markdown.split('\n').slice(start.index, end?.index).join('\n')
}

/** The anchor that GitHub gives a heading with this text. */
function headingAnchor(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-')
}

/** The line that the provider-exit rehearsal gives each item of step 10 that it must not run. */
const rehearsalSkip = 'rehearsal: skip, live job untouched'

/**
 * Each way the provider-exit rehearsal could act on the live backup job; empty when none. Step 4
 * runs step 10 while the old provider stays live. An item of step 10 whose lead names the backup
 * acts on the scheduled backup job, so step 4 must name that item and skip it.
 */
function rehearsalProblems(exit: string): string[] {
  const rehearsal = markdownSection(exit, '4. Rehearse the move')
  const check = markdownSection(exit, '10. Start and check the new provider, closed to the public')
  if (rehearsal === undefined || check === undefined) {
    return ['The provider exit must keep its steps 4 and 10']
  }
  const items = [...check.matchAll(/^(\d+)\. \*\*([^*]+)\*\*/gm)]
    .filter(([, , lead = '']) => /\bbackup\b/i.test(lead))
    .map(([, item = '']) => item)
  if (items.length === 0) return ['Step 10 of the provider exit must keep its backup item']
  const lines = rehearsal.split('\n')
  return items
    .filter(
      (item) =>
        !lines.some((line) => line.includes(`**Item ${item}**`) && line.includes(rehearsalSkip)),
    )
    .map(
      (item) =>
        `Step 4 must skip step 10 item ${item}, which acts on the backup job: "${rehearsalSkip}"`,
    )
}

/**
 * The command of provider-exit step 4 that compares the live backup job's source file with the
 * expected targets: its script, the file and the three expected values as placeholders.
 */
function liveSourceCommand(
  exit: string,
): { script: string; file: string; expected: string[] } | undefined {
  const rehearsal = markdownSection(exit, '4. Rehearse the move') ?? ''
  const match = /^node --input-type=module -e '([^']+)' (\S+) '([^']+)' '([^']+)' '([^']+)'$/m.exec(
    rehearsal,
  )
  return match
    ? {
        script: match[1] ?? '',
        file: match[2] ?? '',
        expected: [match[3] ?? '', match[4] ?? '', match[5] ?? ''],
      }
    : undefined
}

/** The shell command that starts on a line beginning with `start`, its continuations joined. */
function continuedCommand(markdown: string, start: string): string | undefined {
  const lines = markdown.split('\n')
  const first = lines.findIndex((line) => line.trimStart().startsWith(start))
  if (first < 0) return undefined
  const parts: string[] = []
  for (const line of lines.slice(first)) {
    const trimmed = line.trim()
    parts.push(trimmed.replace(/\s*\\$/, ''))
    if (!trimmed.endsWith('\\')) break
  }
  return parts.join(' ')
}

/**
 * The command of provider-exit step 10 item 5 that checks the paused backup job's effective
 * configuration: `backup:check` with the job's staging directory, the expected targets and its
 * source file.
 */
function effectiveConfigurationCommand(exit: string): string | undefined {
  const check = markdownSection(exit, '10. Start and check the new provider, closed to the public')
  return continuedCommand(check ?? '', 'corepack pnpm --filter web backup:check ')
}

/** The deployment preflight's command that compares the backup source's database. */
function preflightSourceScript(deployment: string): string | undefined {
  return /^ {2}--eval "([^"]+)" \\$/m.exec(deployment)?.[1]
}

/**
 * Runs Node with `args`, and collects what it prints. Standard input is empty, or holds the file
 * `input`. NODE_OPTIONS and DATABASE_URL are cleared, so that only the command's own output
 * counts and only `env` gives it a database; an `env` value of undefined removes that variable.
 */
async function runNode(
  args: readonly string[],
  { input, env = {} }: { input?: string; env?: Record<string, string | undefined> } = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const environment: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: '' }
  Reflect.deleteProperty(environment, 'DATABASE_URL')
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) Reflect.deleteProperty(environment, name)
    else environment[name] = value
  }
  const contents = input === undefined ? '' : await readFile(input)
  const child = spawn(process.execPath, args, {
    env: environment,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  // A command that does not read its input may exit before the write finishes.
  child.stdin.on('error', () => undefined)
  child.stdin.end(contents)
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk
  })
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk
  })
  const status = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code) => {
      resolve(code)
    })
  })
  return { status, stdout, stderr }
}

/** The provider exit's step whose item 3 takes the first backup from the new targets. */
const firstBackupAnchor = headingAnchor('13. Accept and decommission')

/**
 * Each way the whole-database restore could resume the scheduled backup against a damaged target;
 * empty when none. The restore takes the provider exit's discipline by link: step 10 item 5 points
 * the paused job at both targets, and step 13 item 3 takes and verifies the first backup from them.
 * Each link from the restore into the provider exit must name a heading there, and the restore must
 * not copy the backup commands, which would fork them.
 */
function restoreBackupProblems(rollback: string, exit: string): string[] {
  const restore = markdownSection(rollback, 'Restore lost rows')
  if (restore === undefined) return ['The rollback runbook must keep its "Restore lost rows"']
  const anchors = new Set(markdownHeadings(exit).map(({ title }) => headingAnchor(title)))
  const linked = new Set(
    [...restore.matchAll(/\]\(provider-exit\.md#([^)\s]+)\)/g)].map(([, anchor = '']) => anchor),
  )
  const problems = [...linked]
    .filter((anchor) => !anchors.has(anchor))
    .map((anchor) => `The restore links provider-exit.md#${anchor}, which names no heading there`)
  if (!linked.has(firstBackupAnchor)) {
    problems.push(
      `The restore must link provider-exit.md#${firstBackupAnchor} for the first backup of the recovered pair`,
    )
  }
  const copied = codeBlocks('migration-rollback.md', restore).some(({ lines }) =>
    lines.some((line) => /\bbackup:(?:create|verify)\b/.test(line)),
  )
  if (copied) {
    problems.push("The restore must link the provider exit's backup commands, not copy them")
  }
  return problems
}

/** The subscriber tables, whose rows restore-inventory.sh also compares by content. */
const privacyTables = new Set([
  'subscribers',
  'subscriber_consents',
  'subscription_events',
  'subscription_tokens',
])

/**
 * The lines that restore-inventory.sh's SQL prints for one database, in its format. Each row of a
 * subscriber table also has a content line, with the SHA-256 of its contents: those that
 * `contents` gives for its key, or the key itself.
 */
function inventoryLines(
  database: string,
  tables: Readonly<Record<string, readonly string[]>>,
  erased: readonly string[] = [],
  contents: Readonly<Record<string, string>> = {},
): string[] {
  const fingerprint = (key: string) =>
    createHash('sha256')
      .update(contents[key] ?? key)
      .digest('hex')
  return [
    `database|${database}|16384|2026-11-27 13:00:00+00`,
    ...Object.entries(tables).flatMap(([table, keys]) => [
      `table|${table}`,
      ...keys.map((key) => `row|${table}|["${key}"]`),
      ...(privacyTables.has(table)
        ? keys.map((key) => `content|${table}|["${key}"]\t${fingerprint(key)}`)
        : []),
    ]),
    ...erased.map((key) => `erased|["${key}"]`),
    'end',
  ]
}

interface InventoryRun {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
  /** The run's own directory, which its first line names, or undefined when it named none. */
  readonly directory: string | undefined
  /** The report.txt in the run's directory, or undefined when the run left none. */
  readonly report: string | undefined
}

type InventoryServices = Readonly<
  Record<'magazine-old' | 'magazine-new', readonly string[] | undefined>
>

/**
 * A stand-in for psql: a shell function that prints the inventory in $STAND_IN for each libpq
 * service, and fails as psql does for a service without one. While $STAND_IN/hold exists, it holds
 * magazine-new's inventory back, for up to four seconds, and leaves $STAND_IN/held, so that a test
 * can run another inventory in between.
 */
const psqlStandIn = [
  'psql() {',
  '  cat > /dev/null',
  '  case "$1" in',
  '    --dbname=service=magazine-old) file="$STAND_IN/magazine-old" ;;',
  '    --dbname=service=magazine-new) file="$STAND_IN/magazine-new" ;;',
  '    *) return 2 ;;',
  '  esac',
  '  if [ "$1" = --dbname=service=magazine-new ] && [ -e "$STAND_IN/hold" ]; then',
  '    : > "$STAND_IN/held"',
  '    for _ in $(seq 200); do [ -e "$STAND_IN/hold" ] || break; sleep 0.02; done',
  '  fi',
  '  [ -f "$file" ] || return 2',
  '  cat "$file"',
  '}',
  'export -f psql',
  'exec bash "$0" "$1"',
].join('\n')

/** Writes the stand-in inventory of each libpq service into a new directory, `root/name`. */
async function standInServices(
  root: string,
  name: string,
  services: InventoryServices,
): Promise<string> {
  const directory = path.join(root, name)
  await mkdir(directory)
  for (const [service, lines] of Object.entries(services)) {
    if (lines) await writeFile(path.join(directory, service), `${lines.join('\n')}\n`)
  }
  return directory
}

/** Runs restore-inventory.sh on `output`, with the psql stand-in that reads `services`. */
async function startInventory(services: string, output: string): Promise<InventoryRun> {
  const child = spawn('bash', ['-c', psqlStandIn, inventoryScript, output], {
    env: { ...process.env, STAND_IN: services },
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
  const status = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code) => {
      resolve(code)
    })
  })
  const directory = /^Run directory: (.+)$/m.exec(stdout)?.[1]
  const report = directory === undefined ? undefined : path.join(directory, 'report.txt')
  return {
    status,
    stdout,
    stderr,
    directory,
    report: report !== undefined && existsSync(report) ? await readFile(report, 'utf8') : undefined,
  }
}

/** Waits until `file` exists, for up to four seconds. */
async function waitForFile(file: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (existsSync(file)) return
    await delay(20)
  }
  throw new Error(`${file} did not appear`)
}

/** What a run printed after the line that names its directory. */
function printedReport(run: InventoryRun): string {
  return run.stdout.slice(run.stdout.indexOf('\n') + 1)
}

const earlierReport = 'Inventory complete. Rows to account for: 0\n'

/**
 * Runs restore-inventory.sh once, with the psql stand-in. The output directory already holds an
 * earlier run's directory and report, which the run must leave as they are: it writes into a new
 * directory of its own inside the output directory.
 */
async function runInventory(services: InventoryServices): Promise<InventoryRun> {
  const root = await mkdtemp(path.join(tmpdir(), 'restore-inventory-'))
  try {
    const output = path.join(root, 'inventory')
    const earlier = path.join(output, 'run-earlier')
    await mkdir(earlier, { recursive: true })
    await writeFile(path.join(earlier, 'report.txt'), earlierReport)
    const run = await startInventory(await standInServices(root, 'services', services), output)
    expect(run.directory && path.dirname(run.directory)).toBe(output)
    expect(run.directory).not.toBe(earlier)
    expect(await readFile(path.join(earlier, 'report.txt'), 'utf8')).toBe(earlierReport)
    return run
  } finally {
    await rm(root, { recursive: true, force: true })
  }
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

describe('runbook shell blocks', () => {
  it('run under sh, bash and zsh, quote placeholders, stop psql at the first error and keep heredoc scripts whole', async () => {
    const blocks = await runbookBlocks()
    // Guard against an empty or wrong scan root.
    expect(new Set(blocks.map(({ file }) => file))).toEqual(
      new Set([
        'deployment.md',
        'migration-rollback.md',
        'provider-exit.md',
        'rollback-rehearsal.md',
      ]),
    )
    expect(shellProblems(blocks, (file) => existsSync(path.join(repositoryRoot, file)))).toEqual([])
  })

  it('reports bash-only features outside bash and accepts them under bash', () => {
    const document = [
      '```sh',
      '(',
      '  set -euo pipefail',
      '  [[ -s missing.sha256 ]] && names=(one two)',
      '  echo "${names[0]}"',
      '  cat <<< here',
      '  diff <(sort expected) <(sort copied)',
      ')',
      '```',
      '',
      '1. The same features under bash:',
      '',
      '   ```sh',
      "   bash -euo pipefail <<'EOF'",
      '   set -o pipefail',
      '   [[ -s missing.sha256 ]] && names=(one two)',
      '   EOF',
      '   ```',
      '',
      '```bash',
      'set -o pipefail',
      '```',
    ].join('\n')
    expect(shellProblems(codeBlocks('synthetic.md', document), () => true)).toEqual([
      'synthetic.md:3 uses pipefail outside bash',
      'synthetic.md:4 uses [[ outside bash',
      'synthetic.md:4 uses an array outside bash',
      'synthetic.md:5 uses an array outside bash',
      'synthetic.md:6 uses a here-string outside bash',
      'synthetic.md:7 uses process substitution outside bash',
    ])
  })

  it('reports a ! that interactive bash and zsh expand as history', () => {
    const document = [
      '```sh',
      `psql --command="SELECT 1 WHERE name !~ '^pg_'"`,
      `psql --command="SELECT 1 WHERE name != 'pg'"`,
      "psql --command='SELECT 1 WHERE name !~ x'",
      'test ! -s missing.sha256',
      'echo "done!"',
      "psql --variable=ON_ERROR_STOP=1 --file=- <<'SQL'",
      "SELECT 1 WHERE name !~ '^pg_';",
      'SQL',
      '```',
    ].join('\n')
    expect(shellProblems(codeBlocks('synthetic.md', document), () => true)).toEqual([
      'synthetic.md:2 has a ! that interactive bash and zsh expand as history',
      'synthetic.md:6 has a ! that interactive bash and zsh expand as history',
    ])
  })

  it('reports a variable named after a parameter that zsh reserves', () => {
    const document = [
      '```sh',
      'for path in / /feed.xml; do curl --silent "$host$path"; done',
      'status=$(curl --silent --output /dev/null --write-out "%{http_code}" "$host")',
      'for route in / /feed.xml; do curl --silent "$host$route"; done',
      '```',
    ].join('\n')
    expect(shellProblems(codeBlocks('synthetic.md', document), () => true)).toEqual([
      'synthetic.md:2 names a variable path, which zsh reserves',
      'synthetic.md:3 names a variable status, which zsh reserves',
    ])
  })

  it('reports a placeholder outside quotes, which the shell reads as a redirection', () => {
    const document = [
      '```sh',
      'dig +noall +answer <canonical-host>',
      "dig +noall +answer '<canonical-host>'",
      'curl --silent "https://<canonical-host>/api/health"',
      'rclone copy --immutable --checksum old:<old-bucket> new:<new-bucket>',
      'candidate_port=<3001 or 3002>',
      '# Replace <canonical-host> before you paste.',
      'wc -l < expected.sha256 > count.txt',
      'sort <"$file" >sorted.txt',
      "psql --variable=ON_ERROR_STOP=1 --file=- <<'SQL'",
      "SELECT '<not-shell>' WHERE 1 <2 AND 3> 2;",
      'SQL',
      "new_bucket='new:<new-bucket>'",
      `bash -euo pipefail -s -- "$new_bucket" <<'EOF'`,
      'rclone hashsum sha256 --download new:<new-bucket>',
      'rclone hashsum sha256 --download "$1"',
      'EOF',
      '```',
    ].join('\n')
    const reads = 'outside quotes, which the shell reads as a redirection'
    expect(shellProblems(codeBlocks('synthetic.md', document), () => true)).toEqual([
      `synthetic.md:2 has the placeholder <canonical-host> ${reads}`,
      `synthetic.md:5 has the placeholder <old-bucket> ${reads}`,
      `synthetic.md:5 has the placeholder <new-bucket> ${reads}`,
      `synthetic.md:6 has the placeholder <3001 or 3002> ${reads}`,
      `synthetic.md:15 has the placeholder <new-bucket> ${reads}`,
    ])
  })

  it('reports psql scripts without ON_ERROR_STOP and missing files', () => {
    const present = 'packages/web/migrations/0010_subscriber_privacy_events.down.sql'
    const document = [
      '```sh',
      'psql --no-psqlrc --file=docs/deployment/runbooks/missing.sql',
      'psql --no-psqlrc --variable=ON_ERROR_STOP=1 --single-transaction \\',
      `  --file=${present}`,
      'psql --no-psqlrc --command="SELECT 1"',
      'psql --no-psqlrc --variable=ON_ERROR_STOP=1 --file="$incident_dir/repair.sql"',
      "psql --no-psqlrc --variable=ON_ERROR_STOP=1 --file='packages/web/migrations/<id>.down.sql'",
      // The --file here is docker compose's, not psql's.
      'docker compose --file packages/web/tests/content/docker-compose.yml exec postgres \\',
      '  psql --command="SELECT 1" | sort',
      "bash -euo pipefail <<'EOF'",
      'psql --no-psqlrc --single-transaction --file=/absolute/private/incident/repair.sql',
      'EOF',
      '```',
    ].join('\n')
    expect(shellProblems(codeBlocks('synthetic.md', document), (file) => file === present)).toEqual(
      [
        'synthetic.md:2 runs psql on a script without ON_ERROR_STOP=1',
        'synthetic.md:2 passes psql a missing file: docs/deployment/runbooks/missing.sql',
        'synthetic.md:11 runs psql on a script without ON_ERROR_STOP=1',
      ],
    )
  })

  it('reports a script path that does not exist', () => {
    const present = 'docs/deployment/runbooks/restore-inventory.sh'
    const document = [
      '```sh',
      `bash ${present} "$private_dir/inventory"`,
      'bash docs/deployment/runbooks/missing.sh "$private_dir/inventory"',
      'bash /absolute/path/check.sh < /dev/null',
      '```',
    ].join('\n')
    expect(shellProblems(codeBlocks('synthetic.md', document), (file) => file === present)).toEqual(
      ['synthetic.md:3 runs a script that does not exist: docs/deployment/runbooks/missing.sh'],
    )
  })

  it('reports a command that takes the rest of a heredoc script as its input', () => {
    const document = [
      '```sh',
      "bash -euo pipefail <<'EOF'",
      'docker compose --file compose.yml exec -T postgres psql --command="SELECT 1"',
      'docker compose --file compose.yml exec -T postgres psql --command="SELECT 1" < /dev/null',
      'docker exec rehearsal-postgres pg_isready',
      'docker run --rm -it alpine true',
      'docker run --rm alpine true',
      'ssh backup-host true',
      'ssh backup-host true < /dev/null',
      'psql --dbname=service=magazine-new',
      'psql --dbname=service=magazine-new --command="SELECT 1"',
      'psql --dbname=service=magazine-new --variable=ON_ERROR_STOP=1 --file=- < check.sql',
      "psql --dbname=service=magazine-new --variable=ON_ERROR_STOP=1 --file=- <<'SQL'",
      'SELECT 1;',
      'SQL',
      'sort check.sql | psql --dbname=service=magazine-new --variable=ON_ERROR_STOP=1 --file=-',
      `test "$(docker compose exec -T postgres psql --tuples-only --command='SELECT 1')" = 1`,
      'read -r answer',
      'read -r answer < /dev/null',
      'fixture() { docker compose --file compose.yml --project-name rehearsal "$@"; }',
      'fixture exec -T postgres pg_isready',
      'fixture exec -T postgres pg_isready < /dev/null',
      'fixture down --volumes',
      'sql() {',
      '  fixture exec -T postgres psql --username=task42 "$@"',
      '}',
      'sql --command="SELECT 1"',
      'sql --variable=ON_ERROR_STOP=1 --file=- < check.sql',
      'echo "every check ran"',
      'EOF',
      '```',
      '',
      '```sh',
      "ssh backup-host sh <<'EOF'",
      'read -r answer',
      'EOF',
      '```',
    ].join('\n')
    const takes = 'which takes the rest of the heredoc as its input'
    expect(shellProblems(codeBlocks('synthetic.md', document), () => true)).toEqual([
      `synthetic.md:3 runs docker compose exec, ${takes}`,
      `synthetic.md:5 runs docker exec, ${takes}`,
      `synthetic.md:6 runs docker run -i, ${takes}`,
      `synthetic.md:8 runs ssh, ${takes}`,
      `synthetic.md:10 runs psql, ${takes}`,
      `synthetic.md:17 runs docker compose exec, ${takes}`,
      `synthetic.md:18 runs read, ${takes}`,
      `synthetic.md:21 runs docker compose exec through fixture, ${takes}`,
      `synthetic.md:27 runs docker compose exec through sql, ${takes}`,
      `synthetic.md:35 runs read, ${takes}`,
    ])
  })
})

describe('the scheduled backup in the provider exit and the restore', () => {
  it('skips, in the provider-exit rehearsal, each item of step 10 that acts on the backup job', async () => {
    expect(rehearsalProblems(await readFile(providerExitPath, 'utf8'))).toEqual([])
  })

  it('reports a rehearsal that would run a backup item of step 10', async () => {
    const exit = await readFile(providerExitPath, 'utf8')
    const unskipped = (item: string) =>
      `Step 4 must skip step 10 item ${item}, which acts on the backup job: "${rehearsalSkip}"`
    expect(exit.split(rehearsalSkip)).toHaveLength(2)
    expect(rehearsalProblems(exit.replace(rehearsalSkip, 'as written'))).toEqual([unskipped('5')])
    // A new backup item in step 10 needs a skip line of its own, and so does a renumbered one.
    const added = exit.replace(
      '\n## 11. ',
      '\n6. **Check the paused backup.** It is still paused.\n\n## 11. ',
    )
    expect(rehearsalProblems(added)).toEqual([unskipped('6')])
    const renumbered = exit.replace('5. **Point the paused backup', '6. **Point the paused backup')
    expect(rehearsalProblems(renumbered)).toEqual([unskipped('6')])
    expect(rehearsalProblems('# Nothing')).toEqual([
      'The provider exit must keep its steps 4 and 10',
    ])
  })

  it('compares the live backup job at the end of the rehearsal without printing a value', async () => {
    const command = liveSourceCommand(await readFile(providerExitPath, 'utf8'))
    expect(command?.file).toBe('/absolute/private/backup-source.json')
    expect(command?.expected).toEqual([
      '<old-host>:<port>/<old-database>',
      '<old-endpoint-origin>',
      '<old-bucket>',
    ])
    const script = command?.script ?? ''
    const root = await mkdtemp(path.join(tmpdir(), 'live-backup-source-'))
    try {
      // The credentials exist only in this run. The hexadecimal one has the shape of a bucket and a
      // database name, so only never printing a value from the file keeps it out of the output.
      const password = randomBytes(16).toString('base64url')
      const secretAccessKey = randomBytes(16).toString('base64url')
      const hexCredential = randomBytes(20).toString('hex')
      const objects = {
        endpoint: 'https://objects.old.example.test',
        bucket: 'magazine-originals',
        region: 'auto',
        accessKeyId: 'fixture',
        secretAccessKey,
      }
      const write = async (name: string, contents: unknown) => {
        const file = path.join(root, name)
        await writeFile(file, typeof contents === 'string' ? contents : JSON.stringify(contents))
        return file
      }
      const source = await write('backup-source.json', {
        databaseUrl: `postgresql://backup:${password}@db.old.example.test:5432/magazine?sslmode=verify-full`,
        objects,
      })
      const expected = [
        'DB.old.example.test/magazine',
        'https://objects.old.example.test',
        'magazine-originals',
      ]
      const run = (file: string, targets = expected) =>
        runNode(['--input-type=module', '-e', script, file, ...targets])
      // No port means 5432, and a host compares without case.
      expect(await run(source)).toEqual({
        status: 0,
        stdout: 'the file names the expected database and bucket\n',
        stderr: '',
      })
      // A difference is named by its field, never by its value.
      const pasted = await write('pasted.json', {
        databaseUrl: `postgresql://backup:${password}@db.old.example.test/${hexCredential}`,
        objects: { ...objects, bucket: hexCredential },
      })
      expect(await run(pasted)).toEqual({
        status: 1,
        stdout: '',
        stderr: 'the file names a different database, bucket\n',
      })
      expect(
        await run(source, [
          'db.new.example.test/magazine',
          'https://objects.new.example.test',
          'magazine-originals',
        ]),
      ).toEqual({
        status: 1,
        stdout: '',
        stderr: 'the file names a different database, endpoint\n',
      })
      // A missing file, a file that is not JSON, a URL that backup:create refuses and a missing
      // expectation each print a fixed line. With one slash, the URL has no host, and its path would
      // hold the password.
      const refused = {
        status: 1,
        stdout: '',
        stderr: 'no database and bucket to compare in this file\n',
      }
      const truncated = await write(
        'truncated.json',
        `{"databaseUrl": "postgresql://backup:${password}@db.old`,
      )
      const hostless = await write('hostless.json', {
        databaseUrl: `postgresql:/backup:${password}@db.old.example.test/magazine`,
        objects,
      })
      for (const file of [path.join(root, 'none'), truncated, hostless]) {
        expect(await run(file)).toEqual(refused)
      }
      expect(await run(source, [])).toEqual(refused)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('checks the paused job with backup:check, which is the job’s own command with the expected targets', async () => {
    const [exit, manifest] = await Promise.all([
      readFile(providerExitPath, 'utf8'),
      readFile(path.join(webRoot, 'package.json'), 'utf8'),
    ])
    const create = /^ {3}corepack pnpm --filter web backup:create (--directory \S+) (< \S+)$/m.exec(
      markdownSection(exit, '13. Accept and decommission') ?? '',
    )
    expect(create).not.toBeNull()
    // The same directory and source file as the job's create, and the flags in the order that
    // scripts/backup.mjs requires; that command applies the backup's rules (backup.test.mjs).
    expect(effectiveConfigurationCommand(exit)).toBe(
      [
        'corepack pnpm --filter web backup:check',
        create?.[1],
        "--source '<new-host>:<port>/<new-database>'",
        "--endpoint '<new-endpoint-origin>'",
        "--bucket '<new-bucket>'",
        "--records-in '<new-host>:<port>/<new-database>'",
        create?.[2],
      ].join(' '),
    )
    const scripts = (JSON.parse(manifest) as { scripts: Record<string, string> }).scripts
    expect(scripts['backup:check']).toBe('node scripts/backup.mjs check')
    expect(
      markdownSection(exit, '10. Start and check the new provider, closed to the public'),
    ).not.toContain('node --input-type=module')
  })

  it('compares only the backup source’s database in the deployment preflight, and prints no value from the file', async () => {
    const script = preflightSourceScript(await readFile(deploymentPath, 'utf8'))
    expect(script).toBeDefined()
    expect(await readFile(deploymentPath, 'utf8')).toContain(
      "  '<host>:<port>/<database>' < /absolute/private/backup-source.json\n",
    )
    const root = await mkdtemp(path.join(tmpdir(), 'preflight-source-'))
    try {
      // The markers exist only in this run. The hexadecimal one has the shape of a database name.
      const password = `synthetic-password-${randomBytes(12).toString('base64url')}`
      const hexCredential = randomBytes(20).toString('hex')
      const write = async (name: string, contents: string) => {
        const file = path.join(root, name)
        await writeFile(file, contents)
        return file
      }
      const run = (input: string, expected = 'DB.example.test/magazine') =>
        runNode(['--input-type=module', '--eval', script ?? '', expected], { input })
      const good = await write(
        'good.json',
        JSON.stringify({
          databaseUrl: `postgresql://backup:${password}@db.example.test:5432/magazine?sslmode=verify-full`,
        }),
      )
      // No port means 5432, and a host compares without case.
      expect(await run(good)).toEqual({
        status: 0,
        stdout: 'the backup source names the expected database\n',
        stderr: '',
      })
      const different = {
        status: 1,
        stdout: '',
        stderr: 'the backup source names a different database\n',
      }
      expect(await run(good, 'db.example.test:5433/magazine')).toEqual(different)
      const pasted = await write(
        'pasted.json',
        JSON.stringify({
          databaseUrl: `postgresql://backup:${password}@db.example.test:5432/${hexCredential}`,
        }),
      )
      expect(await run(pasted)).toEqual(different)
      const refused = { status: 1, stdout: '', stderr: 'no database to compare in this file\n' }
      const malformed = [
        `{"databaseUrl": "postgresql://backup:${password}@[db.example.test/magazine"}`,
        `{"databaseUrl": "postgresql:/backup:${password}@db.example.test/magazine"}`,
        `{"databaseUrl": "postgresql://backup:${password}@db.example.test/magazine/extra"}`,
        `{"databaseUrl": "https://backup:${password}@db.example.test/magazine"}`,
        `{"databaseUrl": "postgresql://backup:${password}@db.example`,
        '{}',
      ]
      for (const [index, contents] of malformed.entries()) {
        const result = await run(await write(`malformed-${String(index)}.json`, contents))
        expect(result).toEqual(refused)
      }
      expect(await run(good, '')).toEqual(refused)
      for (const result of [await run(good), await run(pasted)]) {
        expect(JSON.stringify(result)).not.toContain(password)
        expect(JSON.stringify(result)).not.toContain(hexCredential)
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('points the restored backup at both targets through the provider exit, without copying its commands', async () => {
    const [rollback, exit] = await Promise.all([
      readFile(runbookPath, 'utf8'),
      readFile(providerExitPath, 'utf8'),
    ])
    expect(restoreBackupProblems(rollback, exit)).toEqual([])
  })

  it('reports a restore without the first backup of the recovered pair, a broken link or a copied command', async () => {
    const [rollback, exit] = await Promise.all([
      readFile(runbookPath, 'utf8'),
      readFile(providerExitPath, 'utf8'),
    ])
    const link = `](provider-exit.md#${firstBackupAnchor})`
    const unlinked = `The restore must link provider-exit.md#${firstBackupAnchor} for the first backup of the recovered pair`
    expect(rollback.split(link)).toHaveLength(2)
    expect(restoreBackupProblems(rollback.replace(link, ']()'), exit)).toEqual([unlinked])
    expect(
      restoreBackupProblems(rollback.replace(link, '](provider-exit.md#13-accept)'), exit),
    ).toEqual([
      'The restore links provider-exit.md#13-accept, which names no heading there',
      unlinked,
    ])
    const renamed = exit.replace('## 13. Accept and decommission', '## 13. Accept the move')
    expect(restoreBackupProblems(rollback, renamed)).toEqual([
      `The restore links provider-exit.md#${firstBackupAnchor}, which names no heading there`,
    ])
    const copied = [
      rollback,
      '```sh',
      'corepack pnpm --filter web backup:create --directory /absolute/private/backup-staging < /absolute/private/backup-source-new.json',
      '```',
      '',
    ].join('\n')
    expect(restoreBackupProblems(copied, exit)).toEqual([
      "The restore must link the provider exit's backup commands, not copy them",
    ])
    expect(restoreBackupProblems('# Nothing', exit)).toEqual([
      'The rollback runbook must keep its "Restore lost rows"',
    ])
  })
})

/**
 * How a source-side stop's verdict begins: the frozen source may itself be unsafe, so neither
 * database opens.
 */
const closed = 'STOP, keep both databases closed: '
/** How the verdict of a stop that says nothing against the frozen source begins. */
const mayReopen = 'STOP, the frozen source may reopen: '
/** The inventory's verdict when a table is missing on one side. */
const missingTable = `${closed}a table is missing on one side; no recorded evidence proves its rows`
/** The inventory's verdict when subscriber records differ, which restore-reconcile.sh plans. */
const reconcileVerdict =
  'RECONCILE: subscriber records differ between the two sides; plan them with restore-reconcile.sh'
/** The inventory's verdict when no record differs, but a side's rows contradict its erasures. */
const erasureContradicted = `${closed}a database's rows contradict an erasure that its history records`

describe('restore inventory', () => {
  it('has nothing to account for when both sides hold the same rows', async () => {
    const tables = { articles: ['article-1'], subscribers: ['subscriber-1'] }
    const run = await runInventory({
      'magazine-old': inventoryLines('damaged', tables, ['subscriber-1']),
      'magazine-new': inventoryLines('restored', tables, ['subscriber-1']),
    })
    expect(run.status).toBe(0)
    expect(run.report).toBe('Inventory complete. Rows to account for: 0\n')
    expect(run.stdout).toMatch(/^Run directory: \/.+\/inventory\/run-\d{8}T\d{6}Z-\d+\n/)
    expect(printedReport(run)).toBe(run.report)
  })

  it('lists by key each row that only the frozen source has, and stops for none of them', async () => {
    const run = await runInventory({
      'magazine-old': inventoryLines('damaged', {
        articles: ['article-1', 'article-2'],
        article_revisions: ['revision-1', 'revision-2'],
        subscribers: ['subscriber-1'],
      }),
      // A row that only the restored copy has was deleted after the snapshot; it is not listed.
      'magazine-new': inventoryLines('restored', {
        articles: ['article-0', 'article-1'],
        article_revisions: ['revision-1'],
        subscribers: ['subscriber-1'],
      }),
    })
    expect(run.status).toBe(0)
    expect(run.report).toBe(
      [
        'only in the frozen source: article_revisions ["revision-2"]',
        'only in the frozen source: articles ["article-2"]',
        'Inventory complete. Rows to account for: 2',
        '',
      ].join('\n'),
    )
  })

  it('reports a table missing on either side, goes on with the others, and stops', async () => {
    const run = await runInventory({
      'magazine-old': inventoryLines('damaged', {
        articles: ['article-1', 'article-2'],
        retired_table: ['retired-1'],
        subscribers: ['subscriber-1', 'subscriber-2'],
      }),
      'magazine-new': inventoryLines('restored', {
        article_authors: ['byline-1'],
        articles: ['article-1'],
        subscribers: ['subscriber-1'],
      }),
    })
    expect(run.status).toBe(0)
    // A missing table stops even when subscriber records differ as well: what changed in the table
    // after the snapshot is gone with it.
    expect(run.report).toBe(
      [
        'missing in the restored copy: retired_table',
        'missing in the frozen source: article_authors',
        'only in the frozen source: articles ["article-2"]',
        'only in the frozen source: subscribers ["subscriber-2"]',
        missingTable,
        '',
      ].join('\n'),
    )
  })

  it('sends a subscriber row in either direction, and an erasure that differs, to the reconciliation', async () => {
    const history = (events: readonly string[], tokens: readonly string[]) => ({
      subscribers: ['subscriber-1'],
      subscription_events: events,
      subscription_tokens: tokens,
    })
    const added = await runInventory({
      'magazine-old': inventoryLines('damaged', history(['event-1', 'event-2'], [])),
      'magazine-new': inventoryLines('restored', history(['event-1'], [])),
    })
    expect(added.report).toBe(
      ['only in the frozen source: subscription_events ["event-2"]', reconcileVerdict, ''].join(
        '\n',
      ),
    )
    const removed = await runInventory({
      'magazine-old': inventoryLines('damaged', history(['event-1'], [])),
      'magazine-new': inventoryLines('restored', history(['event-1'], ['token-1'])),
    })
    expect(removed.report).toBe(
      ['only in the restored copy: subscription_tokens ["token-1"]', reconcileVerdict, ''].join(
        '\n',
      ),
    )
    const erased = await runInventory({
      'magazine-old': inventoryLines('damaged', history(['event-1'], []), ['subscriber-1']),
      'magazine-new': inventoryLines('restored', history(['event-1'], [])),
    })
    expect(erased.report).toBe(
      ['erased only in the frozen source: subscribers ["subscriber-1"]', reconcileVerdict, ''].join(
        '\n',
      ),
    )
  })

  it('sends a privacy record whose contents differ under the same key to the reconciliation', async () => {
    const tables = {
      articles: ['article-1'],
      subscribers: ['subscriber-1'],
      subscriber_consents: ['consent-1', 'consent-2'],
    }
    // A consent keeps its ID when its withdrawal date or its consent version changes, so only its
    // contents can show the change, on either side.
    const withdrawn = await runInventory({
      'magazine-old': inventoryLines('damaged', tables, [], { 'consent-1': 'withdrawn later' }),
      'magazine-new': inventoryLines('restored', tables),
    })
    const version = await runInventory({
      'magazine-old': inventoryLines('damaged', tables),
      'magazine-new': inventoryLines('restored', tables, [], { 'consent-2': 'version v2' }),
    })
    expect([withdrawn.status, version.status]).toEqual([0, 0])
    expect(withdrawn.report).toBe(
      [
        'differs between the two sides: subscriber_consents ["consent-1"]',
        reconcileVerdict,
        '',
      ].join('\n'),
    )
    expect(version.report).toBe(
      [
        'differs between the two sides: subscriber_consents ["consent-2"]',
        reconcileVerdict,
        '',
      ].join('\n'),
    )
  })

  it('keeps each verdict to its own run when two runs overlap in one directory', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'restore-inventory-'))
    try {
      const output = path.join(root, 'inventory')
      // The first run must reconcile: the frozen source has a subscription event that the copy lacks.
      const first = await standInServices(root, 'first', {
        'magazine-old': inventoryLines('damaged', { subscription_events: ['event-1', 'event-2'] }),
        'magazine-new': inventoryLines('restored', { subscription_events: ['event-1'] }),
      })
      // The second run compares two other databases, which hold the same rows.
      const second = await standInServices(root, 'second', {
        'magazine-old': inventoryLines('damaged-twin', { subscription_events: ['event-1'] }),
        'magazine-new': inventoryLines('restored-twin', { subscription_events: ['event-1'] }),
      })
      // The first run waits in its read of its copy, which comes first, while the second runs.
      await writeFile(path.join(first, 'hold'), '')
      const running = startInventory(first, output)
      await waitForFile(path.join(first, 'held'))
      const overlapping = await startInventory(second, output)
      await rm(path.join(first, 'hold'))
      const held = await running

      const verdict = (run: InventoryRun) => run.stdout.trimEnd().split('\n').at(-1)
      expect([verdict(held), verdict(overlapping)]).toEqual([
        reconcileVerdict,
        'Inventory complete. Rows to account for: 0',
      ])
      expect([held.status, overlapping.status]).toEqual([0, 0])
      expect(held.report).toBe(
        ['only in the frozen source: subscription_events ["event-2"]', reconcileVerdict, ''].join(
          '\n',
        ),
      )
      expect(printedReport(held)).toBe(held.report)
      expect(overlapping.report).toBe('Inventory complete. Rows to account for: 0\n')
      expect(held.directory).not.toBe(overlapping.directory)
      expect((await readdir(output)).sort()).toEqual(
        [held.directory, overlapping.directory].map((run) => path.basename(run ?? '')).sort(),
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('leaves no verdict when an inventory fails, stops short or names the same database', async () => {
    const tables = { articles: ['article-1'] }
    const failed = await runInventory({
      'magazine-old': inventoryLines('damaged', tables),
      'magazine-new': undefined,
    })
    expect(failed.status).toBe(2)
    expect(failed.report).toBeUndefined()
    const cut = await runInventory({
      'magazine-old': inventoryLines('damaged', tables).slice(0, -1),
      'magazine-new': inventoryLines('restored', tables),
    })
    expect([cut.status, cut.stderr, cut.report]).toEqual([
      1,
      'restore-inventory: the source inventory did not complete\n',
      undefined,
    ])
    const same = await runInventory({
      'magazine-old': inventoryLines('damaged', tables),
      'magazine-new': inventoryLines('damaged', tables),
    })
    expect([same.status, same.stderr, same.report]).toEqual([
      1,
      'restore-inventory: magazine-old and magazine-new name the same database\n',
      undefined,
    ])
    const empty = await runInventory({
      'magazine-old': inventoryLines('damaged', tables),
      'magazine-new': inventoryLines('restored', {}),
    })
    expect([empty.status, empty.stderr, empty.report]).toEqual([
      1,
      'restore-inventory: the restored copy has no tables\n',
      undefined,
    ])
  })
})

const reconcileScript = path.join(runbookDirectory, 'restore-reconcile.sh')

interface SubscriberFixture {
  readonly status: 'confirmed' | 'pending' | 'unsubscribed'
  /** The canonical address, or null once it is erased. */
  readonly email: string | null
  readonly createdAt?: string
  readonly updatedAt?: string
  readonly confirmedAt?: string
  readonly unsubscribedAt?: string
}

interface ConsentFixture {
  readonly subscriber: string
  readonly version?: string
  /** The time of the request that granted it; `fixtureTime` when left out. */
  readonly grantedAt?: string
  readonly withdrawnAt?: string
}

interface EventFixture {
  readonly subscriber: string
  readonly type: 'confirmation-requested' | 'confirmed' | 'unsubscribed' | 'exported' | 'erased'
  readonly consent?: string
  readonly createdAt?: string
}

interface TokenFixture {
  readonly subscriber: string
  readonly purpose: 'confirm' | 'unsubscribe'
  readonly consent?: string
  /** When the application issued it; `fixtureTime` when left out. */
  readonly createdAt?: string
  /**
   * When it expires; when left out, as the application sets it: its issue time plus the lifetime
   * of its purpose in tokens.ts.
   */
  readonly expiresAt?: string
  readonly consumedAt?: string
  /**
   * Used before its creation time or once it had expired, which the application never does with
   * the token that it accepts. Without it, a used token was used between the two.
   */
  readonly outOfTime?: true
}

interface OutboxFixture {
  readonly type: string
  /** Its aggregate_id. */
  readonly subscriber: string
  readonly consent?: string
  /** The subscriber that its payload names; `subscriber` when left out, as the application does. */
  readonly payloadSubscriber?: string
  /** Its delivery state; `pending` when left out, as the application queues it. */
  readonly status?: 'pending' | 'completed' | 'failed' | 'dead_letter'
}

/**
 * One database of a reconciliation fixture: the rows of the subscriber tables and the outbox by ID,
 * which is also a token's hash, and the IDs of the rows of other tables. `dropped` names subscriber
 * tables that this side lacks, as after a down file dropped them, and `extraColumn` adds a column
 * to `subscribers`.
 */
interface PrivacyDatabase {
  readonly subscribers?: Readonly<Record<string, SubscriberFixture>>
  readonly consents?: Readonly<Record<string, ConsentFixture>>
  readonly events?: Readonly<Record<string, EventFixture>>
  readonly tokens?: Readonly<Record<string, TokenFixture>>
  readonly outbox?: Readonly<Record<string, OutboxFixture>>
  readonly tables?: Readonly<Record<string, readonly string[]>>
  readonly dropped?: readonly string[]
  readonly extraColumn?: string
}

/** A row of a fixture: its table, its ID, its columns and the facts that the inventory records. */
interface FixtureRow {
  readonly table: string
  readonly id: string
  readonly row: Readonly<Record<string, unknown>>
  readonly facts?: readonly string[]
}

const fixtureTime = '2026-11-01T10:00:00+00:00'
const fixtureColumns: Readonly<Record<string, readonly string[]>> = {
  outbox_events: ['aggregate_id|text', 'id|text', 'payload|jsonb', 'status|text', 'type|text'],
  subscriber_consents: [
    'consent_text_version|text',
    'granted_at|timestamp with time zone',
    'id|text',
    'subscriber_id|text',
    'withdrawn_at|timestamp with time zone',
  ],
  subscribers: [
    'confirmed_at|timestamp with time zone',
    'created_at|timestamp with time zone',
    'email_canonical|text',
    'id|text',
    'status|text',
    'unsubscribed_at|timestamp with time zone',
    'updated_at|timestamp with time zone',
  ],
  subscription_events: [
    'consent_id|text',
    'created_at|timestamp with time zone',
    'id|text',
    'subscriber_id|text',
    'type|text',
  ],
  subscription_tokens: [
    'consent_id|text',
    'consumed_at|timestamp with time zone',
    'created_at|timestamp with time zone',
    'expires_at|timestamp with time zone',
    'purpose|text',
    'subscriber_id|text',
    'token_hash|text',
  ],
}

/** The SHA-256 that stands in for PostgreSQL's fingerprint of a value. */
function fixtureHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/** A time as the inventory's facts give it: the fingerprint of [time], or "-" for none. */
function fixtureTimeFact(time: string | undefined): string {
  return time === undefined ? '-' : fixtureHash([time])
}

/** A row's key as the inventory prints it: its primary key as a JSON array. */
function fixtureKey(id: string): string {
  return JSON.stringify([id])
}

/** A row's text as the reconciliation reads it from the frozen source: hexadecimal UTF-8. */
function hexadecimal(text: string): string {
  return Buffer.from(text, 'utf8').toString('hex')
}

function withoutColumns(
  row: Readonly<Record<string, unknown>>,
  ...columns: readonly string[]
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).filter(([name]) => !columns.includes(name)))
}

/**
 * The place of each event of a fixture in its subscriber's history on that side, from 1, as the
 * inventory records it: by creation time, then by ID in byte order.
 */
function eventPlaces(events: Readonly<Record<string, EventFixture>>): Map<string, number> {
  const bySubscriber = new Map<string, [string, string][]>()
  for (const [id, event] of Object.entries(events)) {
    const list = bySubscriber.get(event.subscriber) ?? []
    list.push([event.createdAt ?? fixtureTime, id])
    bySubscriber.set(event.subscriber, list)
  }
  const places = new Map<string, number>()
  for (const list of bySubscriber.values()) {
    list.sort(([leftAt, left], [rightAt, right]) =>
      leftAt === rightAt ? (left < right ? -1 : 1) : leftAt < rightAt ? -1 : 1,
    )
    list.forEach(([, id], index) => places.set(id, index + 1))
  }
  return places
}

/** The rows of the subscriber tables and the outbox of a fixture, with their facts. */
function fixtureRows(database: PrivacyDatabase): FixtureRow[] {
  const dropped = new Set(database.dropped ?? [])
  const places = eventPlaces(database.events ?? {})
  const rows: FixtureRow[] = [
    ...Object.entries(database.subscribers ?? {}).map(([id, subscriber]) => {
      const created = subscriber.createdAt ?? fixtureTime
      const updated = subscriber.updatedAt ?? created
      const row = {
        id,
        email_canonical: subscriber.email,
        status: subscriber.status,
        created_at: created,
        updated_at: updated,
        confirmed_at: subscriber.confirmedAt ?? null,
        unsubscribed_at: subscriber.unsubscribedAt ?? null,
      }
      return {
        table: 'subscribers',
        id,
        row,
        facts: [
          subscriber.status,
          subscriber.email === null ? 'erased' : 'address',
          fixtureHash([created]),
          fixtureHash([created, subscriber.email]),
          fixtureTimeFact(subscriber.confirmedAt),
          fixtureTimeFact(subscriber.unsubscribedAt),
          fixtureTimeFact(updated),
          fixtureHash(
            withoutColumns(
              row,
              'email_canonical',
              'status',
              'confirmed_at',
              'unsubscribed_at',
              'updated_at',
            ),
          ),
        ],
      }
    }),
    ...Object.entries(database.consents ?? {}).map(([id, consent]) => {
      const granted = consent.grantedAt ?? fixtureTime
      const row = {
        id,
        subscriber_id: consent.subscriber,
        consent_text_version: consent.version ?? 'v1',
        granted_at: granted,
        withdrawn_at: consent.withdrawnAt ?? null,
      }
      return {
        table: 'subscriber_consents',
        id,
        row,
        facts: [
          fixtureKey(consent.subscriber),
          consent.withdrawnAt === undefined ? 'open' : 'withdrawn',
          fixtureHash(withoutColumns(row, 'withdrawn_at')),
          fixtureTimeFact(consent.withdrawnAt),
          fixtureTimeFact(granted),
        ],
      }
    }),
    ...Object.entries(database.events ?? {}).map(([id, event]) => {
      const created = event.createdAt ?? fixtureTime
      return {
        table: 'subscription_events',
        id,
        row: {
          id,
          subscriber_id: event.subscriber,
          type: event.type,
          consent_id: event.consent ?? null,
          created_at: created,
        },
        facts: [
          fixtureKey(event.subscriber),
          event.type,
          event.consent === undefined ? '-' : fixtureKey(event.consent),
          fixtureTimeFact(created),
          String(places.get(id)),
        ],
      }
    }),
    ...Object.entries(database.tokens ?? {}).map(([id, token]) => {
      const issued = token.createdAt ?? fixtureTime
      const expires =
        token.expiresAt ??
        new Date(Date.parse(issued) + subscriptionTokenLifetimesMs[token.purpose]).toISOString()
      const row = {
        token_hash: id,
        subscriber_id: token.subscriber,
        purpose: token.purpose,
        consent_id: token.consent ?? null,
        created_at: issued,
        expires_at: expires,
        consumed_at: token.consumedAt ?? null,
      }
      // The place of its issue in its subscriber's history: the events stamped before it, and those
      // stamped no later. The inventory reads them from the events table, without which it records
      // no token facts.
      const history = Object.values(database.events ?? {})
        .filter(({ subscriber }) => subscriber === token.subscriber)
        .map(({ createdAt }) => createdAt ?? fixtureTime)
      return {
        table: 'subscription_tokens',
        id,
        row,
        ...(dropped.has('subscription_events')
          ? {}
          : {
              facts: [
                fixtureKey(token.subscriber),
                token.purpose,
                token.consumedAt === undefined ? 'unused' : 'consumed',
                fixtureHash(withoutColumns(row, 'consumed_at')),
                fixtureTimeFact(token.consumedAt),
                token.consent === undefined ? '-' : fixtureKey(token.consent),
                token.consumedAt === undefined ? '-' : token.outOfTime ? 'invalid' : 'valid',
                String(history.filter((at) => at < issued).length),
                String(history.filter((at) => at <= issued).length),
                // How long it was issued for, in microseconds.
                String((Date.parse(expires) - Date.parse(issued)) * 1000),
              ],
            }),
      }
    }),
    ...Object.entries(database.outbox ?? {}).map(([id, event]) => {
      const payloadSubscriber = event.payloadSubscriber ?? event.subscriber
      const row = {
        id,
        type: event.type,
        aggregate_id: event.subscriber,
        payload: { consentId: event.consent, subscriberId: payloadSubscriber },
        status: event.status ?? 'pending',
      }
      return {
        table: 'outbox_events',
        id,
        row,
        // The inventory records facts for confirmation emails only, the row's fingerprint last.
        ...(event.type === 'email.subscription-confirm'
          ? {
              facts: [
                event.type,
                fixtureKey(event.subscriber),
                event.consent === undefined ? '-' : fixtureKey(event.consent),
                fixtureKey(payloadSubscriber),
                fixtureHash(row),
              ],
            }
          : {}),
      }
    }),
  ]
  return rows.filter(({ table }) => !dropped.has(table))
}

/** The lines that restore-inventory.sh's SQL prints for a fixture database, facts included. */
function privacyInventory(database: string, fixture: PrivacyDatabase): string[] {
  const dropped = new Set(fixture.dropped ?? [])
  const rows = fixtureRows(fixture)
  const tables = new Set(
    [...privacyTables, 'outbox_events', ...Object.keys(fixture.tables ?? {})].filter(
      (table) => !dropped.has(table),
    ),
  )
  const columns = Object.entries(fixtureColumns)
    .filter(([table]) => tables.has(table))
    .flatMap(([table, list]) => list.map((column) => `column|${table}|${column}`))
  if (fixture.extraColumn !== undefined) columns.push(`column|subscribers|${fixture.extraColumn}`)
  return [
    `database|${database}|16384|2026-11-27 13:00:00+00`,
    ...[...tables].map((table) => `table|${table}`),
    ...rows.map(({ table, id }) => `row|${table}|${fixtureKey(id)}`),
    ...Object.entries(fixture.tables ?? {}).flatMap(([table, ids]) =>
      ids.map((id) => `row|${table}|${fixtureKey(id)}`),
    ),
    ...rows
      .filter(({ table }) => privacyTables.has(table))
      .map(({ table, id, row }) => `content|${table}|${fixtureKey(id)}\t${fixtureHash(row)}`),
    ...rows
      .filter(({ table, row }) => table === 'subscribers' && row.email_canonical === null)
      .map(({ id }) => `erased|${fixtureKey(id)}`),
    ...columns,
    ...rows.flatMap(({ table, id, facts }) =>
      facts ? [[`fact|${table}|${fixtureKey(id)}`, ...facts].join('\t')] : [],
    ),
    'end',
  ]
}

/**
 * What restore-reconcile.sh's read of the planned rows prints for a fixture database: each row of
 * the subscriber tables and the outbox with its fingerprint and, on the frozen source, the row in
 * hexadecimal and a statement that names the row by its key only. The real read prints the row and
 * the statement of the planned rows only, and the outbox's planned rows only; on the frozen source
 * it prints every row of the subscriber tables, which the script checks against the inventory.
 */
function currentRows(fixture: PrivacyDatabase, frozen: boolean): string[] {
  return [
    ...fixtureRows(fixture).map(({ table, id, row }) =>
      [
        table,
        fixtureKey(id),
        fixtureHash(row),
        ...(frozen
          ? [
              hexadecimal(JSON.stringify(row)),
              `-- stand-in statement for ${table} ${fixtureKey(id)}`,
            ]
          : []),
      ].join('\t'),
    ),
    'end',
  ]
}

/**
 * A stand-in for psql that serves both scripts: the inventory in $STAND_IN/<service>, and for the
 * reconciliation's read of the planned rows, $STAND_IN/<service>.current. It fails as psql does for
 * a service without one, and lists each file that it serves in $STAND_IN/reads, in order. While
 * $STAND_IN/hold exists and names a service, it prints the reconciliation's read of that service,
 * then holds the read open, for up to ten seconds, and leaves $STAND_IN/held: so a test can change
 * a database while the run waits in its read of the other, or signal the run while the frozen
 * source's rows are on disk.
 */
const privacyStandIn = [
  'psql() {',
  '  local sql file',
  '  sql=$(cat)',
  '  case "$1" in',
  '    --dbname=service=magazine-old) file="$STAND_IN/magazine-old" ;;',
  '    --dbname=service=magazine-new) file="$STAND_IN/magazine-new" ;;',
  '    *) return 2 ;;',
  '  esac',
  '  case "$sql" in *"restore-reconcile: current rows"*) file="$file.current" ;; esac',
  '  echo "${file##*/}" >> "$STAND_IN/reads"',
  '  [ -f "$file" ] || return 2',
  '  cat "$file"',
  '  if [ -e "$STAND_IN/hold" ] && [ "$file" = "$STAND_IN/$(cat "$STAND_IN/hold").current" ]; then',
  '    : > "$STAND_IN/held"',
  '    for _ in $(seq 500); do [ -e "$STAND_IN/hold" ] || break; sleep 0.02; done',
  '  fi',
  '}',
  'export -f psql',
  'exec bash "$0" "$@"',
].join('\n')

interface ScriptRun {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

/**
 * The awk programs of this machine. Debian and Ubuntu install mawk as awk, macOS a BWK awk, and many
 * hosts gawk, so the scripts must decide the same under each.
 */
const awkPrograms = ['/usr/bin/mawk', '/usr/bin/gawk', '/usr/bin/original-awk'].filter((file) =>
  existsSync(file),
)

/**
 * Runs a runbook script with the privacy stand-in for psql, which reads `services`. With `awk`, the
 * script's awk is that program, through an `awk` link in `services/bin` placed first on PATH.
 */
async function runWithStandIn(
  script: string,
  args: readonly string[],
  services: string,
  awk?: string,
): Promise<ScriptRun> {
  let searchPath = process.env.PATH ?? ''
  if (awk !== undefined) {
    const bin = path.join(services, 'bin')
    await mkdir(bin, { recursive: true })
    if (!existsSync(path.join(bin, 'awk'))) await symlink(awk, path.join(bin, 'awk'))
    searchPath = `${bin}:${searchPath}`
  }
  const child = spawn('bash', ['-c', privacyStandIn, script, ...args], {
    env: { ...process.env, PATH: searchPath, STAND_IN: services },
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
  const status = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code) => {
      resolve(code)
    })
  })
  return { status, stdout, stderr }
}

/** A file of a run directory, or undefined when the run left none. */
async function runFile(directory: string | undefined, name: string): Promise<string | undefined> {
  const file = directory === undefined ? undefined : path.join(directory, name)
  return file !== undefined && existsSync(file) ? readFile(file, 'utf8') : undefined
}

interface Reconciliation extends ScriptRun {
  /** The inventory's report.txt. */
  readonly report: string | undefined
  readonly summary: string | undefined
  readonly plan: string | undefined
  readonly expected: string | undefined
  /** Every file of the plan's run directory, by name. */
  readonly files: Readonly<Record<string, string>>
  /** The files that the stand-in served, in order: the inventory's, then the reconciliation's. */
  readonly reads: readonly string[]
}

interface ServiceLines {
  readonly inventory: Readonly<Record<'magazine-old' | 'magazine-new', readonly string[]>>
  readonly current: Readonly<Record<'magazine-old' | 'magazine-new', readonly string[]>>
  /** The awk program both scripts run, instead of the one on PATH. */
  readonly awk?: string
  /** Runs the reopen check instead of the plan. */
  readonly check?: boolean
}

/**
 * Runs restore-inventory.sh, then restore-reconcile.sh on its run, with the privacy stand-in: the
 * plan, or with `check`, the reopen check.
 */
async function reconcileLines({
  inventory,
  current,
  awk,
  check = false,
}: ServiceLines): Promise<Reconciliation> {
  const root = await mkdtemp(path.join(tmpdir(), 'restore-reconcile-'))
  try {
    const services = path.join(root, 'services')
    await mkdir(services)
    for (const service of ['magazine-old', 'magazine-new'] as const) {
      await writeFile(path.join(services, service), `${inventory[service].join('\n')}\n`)
      await writeFile(path.join(services, `${service}.current`), `${current[service].join('\n')}\n`)
    }
    const listed = await runWithStandIn(
      inventoryScript,
      [path.join(root, 'inventory')],
      services,
      awk,
    )
    const inventoryRun = /^Run directory: (.+)$/m.exec(listed.stdout)?.[1]
    const run = await runWithStandIn(
      reconcileScript,
      [
        ...(check ? ['--reopen-check'] : []),
        inventoryRun ?? path.join(root, 'none'),
        path.join(root, 'reconcile'),
      ],
      services,
      awk,
    )
    const directory = /^Run directory: (.+)$/m.exec(run.stdout)?.[1]
    const files: Record<string, string> = {}
    for (const name of directory === undefined ? [] : await readdir(directory)) {
      files[name] = await readFile(path.join(directory ?? '', name), 'utf8')
    }
    return {
      ...run,
      report: await runFile(inventoryRun, 'report.txt'),
      summary: await runFile(directory, 'summary.txt'),
      plan: await runFile(directory, 'plan.sql'),
      expected: await runFile(directory, 'expected-report.txt'),
      files,
      reads: ((await runFile(services, 'reads')) ?? '').split('\n').filter((line) => line !== ''),
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

/**
 * Runs the inventory and the reconciliation on a frozen source and a restored copy. `now` gives
 * what each database holds when the reconciliation reads it, when that differs from what the
 * inventory read, and with `check`, the reconciliation is the reopen check.
 */
function reconcile(
  frozen: PrivacyDatabase,
  restored: PrivacyDatabase,
  now: {
    readonly frozen?: PrivacyDatabase
    readonly restored?: PrivacyDatabase
    readonly awk?: string
    readonly check?: boolean
  } = {},
): Promise<Reconciliation> {
  return reconcileLines({
    inventory: {
      'magazine-old': privacyInventory('damaged', frozen),
      'magazine-new': privacyInventory('restored', restored),
    },
    current: {
      'magazine-old': currentRows(now.frozen ?? frozen, true),
      'magazine-new': currentRows(now.restored ?? restored, false),
    },
    ...(now.awk === undefined ? {} : { awk: now.awk }),
    ...(now.check === undefined ? {} : { check: now.check }),
  })
}

/** What a run printed after the line that names its directory. */
function afterDirectory(run: ScriptRun): string {
  return run.stdout.slice(run.stdout.indexOf('\n') + 1)
}

/** Everything a reconciliation shows on screen or keeps outside plan.sql. */
function shown(run: Reconciliation): string {
  const kept = Object.entries(run.files)
    .filter(([name]) => name !== 'plan.sql')
    .map(([, contents]) => contents)
  return [run.stdout, run.stderr, run.report ?? '', ...kept].join('\n')
}

/** A confirmed subscriber with a consent, its history and an unused unsubscribe token. */
const confirmedReader = {
  subscribers: {
    'subscriber-1': { status: 'confirmed', email: 'reader@example.test', confirmedAt: fixtureTime },
  },
  consents: { 'consent-1': { subscriber: 'subscriber-1' } },
  events: {
    'event-1': {
      subscriber: 'subscriber-1',
      type: 'confirmation-requested',
      consent: 'consent-1',
    },
    'event-2': { subscriber: 'subscriber-1', type: 'confirmed', consent: 'consent-1' },
  },
  tokens: { 'token-1': { subscriber: 'subscriber-1', purpose: 'unsubscribe' } },
} as const satisfies PrivacyDatabase

/**
 * The confirmed reader after an erasure: no address, no confirmation time, unsubscribed at the
 * erasure, consent withdrawn, no token.
 */
const erasedReader = {
  subscribers: {
    'subscriber-1': {
      status: 'unsubscribed',
      email: null,
      updatedAt: '2026-11-20T09:59:59+00:00',
      unsubscribedAt: '2026-11-20T09:59:59+00:00',
    },
  },
  consents: {
    'consent-1': { subscriber: 'subscriber-1', withdrawnAt: '2026-11-20T09:59:59+00:00' },
  },
  events: {
    ...confirmedReader.events,
    'event-3': {
      subscriber: 'subscriber-1',
      type: 'erased',
      createdAt: '2026-11-20T09:59:59+00:00',
    },
  },
} as const satisfies PrivacyDatabase

describe('restore reconciliation', () => {
  const planReady = (rows: number, owner: number) =>
    `Plan ready. Rows to apply: ${String(rows)}; rows left for the owner: ${String(owner)}`

  it('plans an unsubscribe made after the snapshot: the subscriber, its withdrawn consent, its used token and the new event', async () => {
    const at = '2026-11-21T08:00:00+00:00'
    const run = await reconcile(
      {
        subscribers: {
          'subscriber-1': {
            status: 'unsubscribed',
            email: 'reader@example.test',
            updatedAt: at,
            confirmedAt: fixtureTime,
            unsubscribedAt: at,
          },
        },
        consents: { 'consent-1': { subscriber: 'subscriber-1', withdrawnAt: at } },
        events: {
          ...confirmedReader.events,
          'event-3': { subscriber: 'subscriber-1', type: 'unsubscribed', createdAt: at },
        },
        tokens: {
          'token-1': { subscriber: 'subscriber-1', purpose: 'unsubscribe', consumedAt: at },
        },
      },
      confirmedReader,
    )
    expect(run.report?.trimEnd().split('\n').at(-1)).toBe(reconcileVerdict)
    expect(run.status).toBe(0)
    expect(run.stdout).toMatch(/^Run directory: \/.+\/reconcile\/run-\d{8}T\d{6}Z-\d+\n/)
    expect(run.summary).toBe(
      [
        'update: subscribers ["subscriber-1"]',
        'update: subscriber_consents ["consent-1"]',
        'insert: subscription_events ["event-3"]',
        'update: subscription_tokens ["token-1"]',
        planReady(4, 0),
        '',
      ].join('\n'),
    )
    expect(afterDirectory(run)).toBe(run.summary)
    expect(run.expected).toBe('Inventory complete. Rows to account for: 0\n')
    // Each planned row carries the restored copy's fingerprint, which it must have before the
    // apply, and the frozen source's, which it must have after.
    const subscriber = {
      id: 'subscriber-1',
      email_canonical: 'reader@example.test',
      status: 'confirmed',
      created_at: fixtureTime,
      updated_at: fixtureTime,
      confirmed_at: fixtureTime,
      unsubscribed_at: null,
    }
    const unsubscribed = {
      ...subscriber,
      status: 'unsubscribed',
      updated_at: at,
      unsubscribed_at: at,
    }
    const before = fixtureHash(subscriber)
    const after = fixtureHash(unsubscribed)
    // The replay read the reader's row and every consent, event and token of it in the restored
    // copy, the unchanged events included. The plan lists each with the fingerprint that the
    // inventory read, so that the apply can check them all.
    const reads = fixtureRows(confirmedReader)
      .filter(({ table }) => privacyTables.has(table))
      .map(({ table, id, row }) => ({
        table,
        line: `'${table}', '${table === 'subscription_tokens' ? 'token_hash' : 'id'}', '${fixtureKey(id)}', '["subscriber-1"]', '${fixtureHash(row)}'`,
      }))
      .sort((left, right) => (left.line < right.line ? -1 : 1))
      .map(({ line }, index) => `  (${String(index + 1)}, ${line})`)
    expect(reads.map((line) => line.split("'")[1])).toEqual([
      'subscriber_consents',
      'subscribers',
      'subscription_events',
      'subscription_events',
      'subscription_tokens',
    ])
    // The plan reads every statement at READ COMMITTED, as its first statement, then checks the
    // target's identity before it sends anything else. It locks the tables before any check reads
    // a row, loads the frozen source's rows as bind parameters, and applies statements that name
    // each row by its key only, in the planned order, between its checks.
    const plan = run.plan ?? ''
    const identity = 'restored|16384|2026-11-27 13:00:00+00'
    const order = [
      '\\set ON_ERROR_STOP 1',
      '\\set VERBOSITY terse',
      'SET TRANSACTION ISOLATION LEVEL READ COMMITTED;\nSAVEPOINT restore_reconcile;',
      "SET LOCAL TimeZone = 'UTC';\nSET LOCAL DateStyle = 'ISO, YMD';",
      'CREATE FUNCTION pg_temp.restore_reconcile_check(phase text, expected_identity text)',
      `SELECT pg_temp.restore_reconcile_check('target', '${identity}') AS restore_reconcile_target \\gset`,
      'DO $restore_reconcile_log$',
      "SET LOCAL lock_timeout = '1min';",
      'LOCK TABLE public.subscribers, public.subscriber_consents, public.subscription_events,\n  public.subscription_tokens, public.outbox_events IN SHARE ROW EXCLUSIVE MODE;',
      'SET LOCAL log_parameter_max_length_on_error = 0;',
      'CREATE TEMP TABLE restore_reconcile_rows (',
      `  (1, 'subscribers', 'id', '["subscriber-1"]', 'update', '${before}', '${after}'),\n`,
      `  (3, 'subscription_events', 'id', '["event-3"]', 'insert', NULL, '`,
      `  (4, 'subscription_tokens', 'token_hash', '["token-1"]', 'update', '`,
      `CREATE TEMP TABLE restore_reconcile_reads (`,
      `INSERT INTO restore_reconcile_reads VALUES\n${reads.join(',\n')};\n`,
      `UPDATE restore_reconcile_rows SET content = $1 WHERE ordinal = 1 \\bind '${hexadecimal(JSON.stringify(unsubscribed))}' \\g\n`,
      'UPDATE restore_reconcile_rows SET content = $1 WHERE ordinal = 4 \\bind ',
      `SELECT pg_temp.restore_reconcile_check('before', '${identity}') AS restore_reconcile_before \\gset`,
      '-- stand-in statement for subscribers ["subscriber-1"]',
      '-- stand-in statement for subscriber_consents ["consent-1"]',
      '-- stand-in statement for subscription_events ["event-3"]',
      '-- stand-in statement for subscription_tokens ["token-1"]',
      `SELECT format('Plan applied: %s rows as planned', pg_temp.restore_reconcile_check('after', '${identity}'));`,
      'RELEASE SAVEPOINT restore_reconcile;',
    ].map((text) => plan.indexOf(text))
    expect(order.every((position) => position >= 0)).toBe(true)
    expect([...order].sort((left, right) => left - right)).toEqual(order)
    // The isolation level is the transaction's first statement: psql's meta-commands and the
    // comments send nothing.
    expect(plan.split('\n').find((line) => line !== '' && !/^(?:--|\\)/.test(line))).toBe(
      'SET TRANSACTION ISOLATION LEVEL READ COMMITTED;',
    )
    // The target's identity is checked before the first row leaves for the server, and every
    // check of the function checks it first.
    expect(plan.indexOf("restore_reconcile_check('target'")).toBeLessThan(plan.indexOf('\\bind'))
    const check = plan.slice(
      plan.indexOf('CREATE FUNCTION pg_temp.restore_reconcile_check'),
      plan.indexOf('$restore_reconcile$;'),
    )
    expect(check.indexOf('pg_postmaster_start_time()')).toBeLessThan(
      check.indexOf("IF phase = 'target' THEN"),
    )
    expect(check.indexOf("IF phase = 'target' THEN")).toBeLessThan(check.indexOf('FOR planned IN'))
    // The read set's check names a subscriber at most, and comes before any statement.
    expect(check).toContain(
      "RAISE EXCEPTION 'restore-reconcile: the rows of subscribers % changed after the plan read them',",
    )
    // Before the first row is loaded, the plan checks every setting that could log a loaded row.
    const logCheck = plan.slice(
      plan.indexOf('DO $restore_reconcile_log$'),
      plan.indexOf('$restore_reconcile_log$;'),
    )
    for (const setting of [
      'log_statement',
      'log_min_duration_statement',
      'log_min_duration_sample',
      'log_statement_sample_rate',
      'log_transaction_sample_rate',
      'log_parameter_max_length',
      'debug_print_plan',
      'auto_explain',
      'pgaudit',
      'shared_preload_libraries',
      'session_preload_libraries',
    ]) {
      expect(logCheck).toContain(`'${setting}'`)
    }
    expect(logCheck).toContain(
      "RAISE EXCEPTION 'restore-reconcile: the restored copy would log the rows of the plan (%); turn that logging off and apply the plan again', logging;",
    )
    // A row is in plan.sql only as the hexadecimal parameter of the line that loads it: no
    // statement holds it in its text, so no server log of a failing statement can show it.
    expect(plan).not.toContain('reader@example.test')
    const holding = plan
      .split('\n')
      .filter((line) => line.includes(hexadecimal('reader@example.test')))
    expect(holding).toHaveLength(1)
    expect(holding[0]).toMatch(
      /^UPDATE restore_reconcile_rows SET content = \$1 WHERE ordinal = 1 \\bind '[0-9a-f]+' \\g$/,
    )
  })

  it('carries an erasure that only the frozen source holds, though the restored copy keeps the address', async () => {
    const run = await reconcile(erasedReader, {
      ...confirmedReader,
      tokens: {
        ...confirmedReader.tokens,
        'token-2': {
          subscriber: 'subscriber-1',
          purpose: 'confirm',
          consent: 'consent-1',
          consumedAt: fixtureTime,
        },
      },
    })
    expect(run.report).toBe(
      [
        'only in the frozen source: subscription_events ["event-3"]',
        'only in the restored copy: subscription_tokens ["token-1"]',
        'only in the restored copy: subscription_tokens ["token-2"]',
        'differs between the two sides: subscriber_consents ["consent-1"]',
        'differs between the two sides: subscribers ["subscriber-1"]',
        'erased only in the frozen source: subscribers ["subscriber-1"]',
        reconcileVerdict,
        '',
      ].join('\n'),
    )
    expect(run.summary).toBe(
      [
        'update: subscribers ["subscriber-1"]',
        'update: subscriber_consents ["consent-1"]',
        'insert: subscription_events ["event-3"]',
        'delete: subscription_tokens ["token-1"]',
        'delete: subscription_tokens ["token-2"]',
        planReady(5, 0),
        '',
      ].join('\n'),
    )
    // The frozen source's row has no address, and the plan never reads the restored copy's.
    expect(`${shown(run)}${run.plan ?? ''}`).not.toContain('reader@example.test')
    expect(run.plan).not.toContain(hexadecimal('reader@example.test'))
    expect(run.plan).toContain(
      `DELETE FROM public.subscription_tokens AS t WHERE t.token_hash = ('["token-1"]'::json ->> 0);`,
    )
  })

  it('carries a privacy transaction that straddles the snapshot by its identity, whatever its time', async () => {
    // The backup's snapshot was taken at 10:00:00. The erasure was stamped a second before it and
    // committed after it, so only the frozen source holds it. The export was stamped after the
    // snapshot by a clock that runs ahead, and committed before it, so both sides hold it.
    const snapshotAt = '2026-11-20T10:00:00+00:00'
    const exported = {
      subscriber: 'subscriber-1',
      type: 'exported',
      createdAt: '2026-11-20T10:00:01+00:00',
    } as const
    const run = await reconcile(
      { ...erasedReader, events: { ...erasedReader.events, 'event-0': exported } },
      { ...confirmedReader, events: { ...confirmedReader.events, 'event-0': exported } },
    )
    expect(erasedReader.events['event-3'].createdAt < snapshotAt).toBe(true)
    expect(exported.createdAt > snapshotAt).toBe(true)
    expect(run.summary).toBe(
      [
        'update: subscribers ["subscriber-1"]',
        'update: subscriber_consents ["consent-1"]',
        'insert: subscription_events ["event-3"]',
        'delete: subscription_tokens ["token-1"]',
        planReady(4, 0),
        '',
      ].join('\n'),
    )
  })

  it('plans a new subscriber with its consent, request, token and confirmation email, and leaves other rows to the owner', async () => {
    const restored: PrivacyDatabase = {
      ...confirmedReader,
      outbox: {},
      tables: { articles: ['article-1'] },
    }
    const run = await reconcile(
      {
        ...confirmedReader,
        subscribers: {
          ...confirmedReader.subscribers,
          'subscriber-2': { status: 'pending', email: 'new-reader@example.test' },
        },
        consents: { ...confirmedReader.consents, 'consent-2': { subscriber: 'subscriber-2' } },
        events: {
          ...confirmedReader.events,
          'event-4': {
            subscriber: 'subscriber-2',
            type: 'confirmation-requested',
            consent: 'consent-2',
          },
        },
        tokens: {
          ...confirmedReader.tokens,
          'token-3': { subscriber: 'subscriber-2', purpose: 'confirm', consent: 'consent-2' },
        },
        outbox: {
          'outbox-1': {
            type: 'email.subscription-confirm',
            subscriber: 'subscriber-2',
            consent: 'consent-2',
          },
          'outbox-2': { type: 'search.upsert', subscriber: 'article-2' },
        },
        tables: { articles: ['article-1', 'article-2'] },
      },
      restored,
    )
    expect(run.summary).toBe(
      [
        'insert: subscribers ["subscriber-2"]',
        'insert: subscriber_consents ["consent-2"]',
        'insert: subscription_events ["event-4"]',
        'insert: subscription_tokens ["token-3"]',
        'insert: outbox_events ["outbox-1"]',
        planReady(5, 2),
        '',
      ].join('\n'),
    )
    expect(run.expected).toBe(
      [
        'only in the frozen source: articles ["article-2"]',
        'only in the frozen source: outbox_events ["outbox-2"]',
        'Inventory complete. Rows to account for: 2',
        '',
      ].join('\n'),
    )
    // The address goes into plan.sql, which stays in the private directory, as a bind parameter in
    // hexadecimal, and nowhere else.
    expect(run.plan).toContain(hexadecimal('new-reader@example.test'))
    expect(run.plan).not.toContain('new-reader@example.test')
    for (const address of ['new-reader@example.test', 'reader@example.test']) {
      expect(shown(run)).not.toContain(address)
      expect(shown(run)).not.toContain(hexadecimal(address))
    }
    // plan.sql is the only file that keeps the rows: the working files that held them are gone.
    expect(Object.keys(run.files).sort()).toEqual([
      'carried.rows',
      'current.sql',
      'decisions',
      'expectations.values',
      'expected-report.txt',
      'owner.rows',
      'plan.sql',
      'planned',
      'reads',
      'reads.values',
      'restored.columns',
      'restored.current',
      'restored.records',
      'source.columns',
      'source.records',
      'stops',
      'summary.txt',
      'wanted.values',
      'watched',
      'watched.values',
    ])
    // The plan reads the email in full, with its planned rows, so it watches none.
    expect(run.files.watched).toBe('')
    // The restored copy holds no row of the new reader: the apply checks that it still has none.
    // The first reader's records are not planned, so the apply does not check them.
    expect(run.files['reads.values']).toBe(
      `  (1, 'subscribers', 'id', '["subscriber-2"]', '["subscriber-2"]', NULL);\n`,
    )
    // The read of the planned rows wants each of them, the confirmation email included, and
    // watches no row.
    expect(run.files['current.sql']).toContain(
      [
        'WITH wanted (table_name, row_key, action) AS (',
        '  VALUES',
        `    ('subscribers', '["subscriber-2"]', 'insert'),`,
        `    ('subscriber_consents', '["consent-2"]', 'insert'),`,
        `    ('subscription_events', '["event-4"]', 'insert'),`,
        `    ('subscription_tokens', '["token-3"]', 'insert'),`,
        `    ('outbox_events', '["outbox-1"]', 'insert')`,
        '), watched (table_name, row_key) AS (',
        '  SELECT NULL::text, NULL::text WHERE false',
        '), found AS (',
      ].join('\n'),
    )
  })

  it('carries a confirmation email only as the inventory read it, and only for the subscriber of its consent', async () => {
    const changed = `${closed}a privacy record changed in a way the application never makes`
    // A new reader asked to subscribe after the snapshot, and the request queued its confirmation
    // email: the plan carries it with the reader's consent.
    const queued = {
      type: 'email.subscription-confirm',
      subscriber: 'subscriber-2',
      consent: 'consent-2',
    } as const satisfies OutboxFixture
    const arrived = (email: OutboxFixture): PrivacyDatabase => ({
      ...confirmedReader,
      subscribers: {
        ...confirmedReader.subscribers,
        'subscriber-2': { status: 'pending', email: 'new-reader@example.test' },
      },
      consents: { ...confirmedReader.consents, 'consent-2': { subscriber: 'subscriber-2' } },
      events: {
        ...confirmedReader.events,
        'event-4': {
          subscriber: 'subscriber-2',
          type: 'confirmation-requested',
          consent: 'consent-2',
        },
      },
      outbox: { 'outbox-1': email },
    })
    const carried = await reconcile(arrived(queued), confirmedReader)
    expect(carried.summary).toBe(
      [
        'insert: subscribers ["subscriber-2"]',
        'insert: subscriber_consents ["consent-2"]',
        'insert: subscription_events ["event-4"]',
        'insert: outbox_events ["outbox-1"]',
        planReady(4, 0),
        '',
      ].join('\n'),
    )

    // After the inventory, the frozen source holds another row under the email's ID: its payload
    // names another consent, or it is an issue email. The plan selected the email by the facts that
    // the inventory read, and carries it only while it is that row: the frozen source changed.
    for (const other of [
      { ...queued, consent: 'consent-1' },
      { ...queued, type: 'email.issue' },
    ]) {
      const run = await reconcile(arrived(queued), confirmedReader, { frozen: arrived(other) })
      expect(run.summary).toBe(
        [
          'stop: outbox_events ["outbox-1"]: not as the inventory read it in the frozen source',
          `${closed}the frozen source changed after the inventory`,
          '',
        ].join('\n'),
      )
      expect(run.plan).toBeUndefined()
    }
    // A row under that ID that appears in the restored copy after the inventory: the restored copy
    // changed, and the frozen source did not.
    const appeared = await reconcile(arrived(queued), confirmedReader, {
      restored: { ...confirmedReader, outbox: { 'outbox-1': queued } },
    })
    expect(appeared.summary).toBe(
      [
        'stop: outbox_events ["outbox-1"]: not as the inventory read it in the restored copy',
        `${mayReopen}the restored copy changed after the inventory`,
        '',
      ].join('\n'),
    )

    // The application queues the email for the subscriber of its consent, and names that
    // subscriber in its aggregate_id and its payload. An email that names another in either one is
    // no email that the application queues, and its handler would refuse it.
    for (const stray of [
      { ...queued, subscriber: 'subscriber-1', payloadSubscriber: 'subscriber-2' },
      { ...queued, payloadSubscriber: 'subscriber-1' },
    ]) {
      const run = await reconcile(arrived(stray), confirmedReader)
      expect(run.summary).toBe(
        [
          'stop: outbox_events ["outbox-1"]: this confirmation email names another subscriber than the consent that it was queued for',
          changed,
          '',
        ].join('\n'),
      )
      expect(run.plan).toBeUndefined()
    }
  })

  it('plans a reader who unsubscribed, asked again and confirmed after the snapshot, each change at the time of its event', async () => {
    // The replay: the unsubscribe withdraws consent-1 and uses token-1; asking again makes the
    // reader pending and opens consent-2, for which token-2 is issued; the confirmation uses it.
    const unsubscribedAt = '2026-11-21T08:00:00+00:00'
    const askedAt = '2026-11-22T08:00:00+00:00'
    const issuedAt = '2026-11-22T08:01:00+00:00'
    const confirmedAt = '2026-11-22T08:05:00+00:00'
    const run = await reconcile(
      {
        subscribers: {
          'subscriber-1': {
            status: 'confirmed',
            email: 'reader@example.test',
            confirmedAt,
            updatedAt: confirmedAt,
          },
        },
        consents: {
          'consent-1': { subscriber: 'subscriber-1', withdrawnAt: unsubscribedAt },
          'consent-2': { subscriber: 'subscriber-1', grantedAt: askedAt },
        },
        events: {
          ...confirmedReader.events,
          'event-3': {
            subscriber: 'subscriber-1',
            type: 'unsubscribed',
            createdAt: unsubscribedAt,
          },
          'event-4': {
            subscriber: 'subscriber-1',
            type: 'confirmation-requested',
            consent: 'consent-2',
            createdAt: askedAt,
          },
          'event-5': {
            subscriber: 'subscriber-1',
            type: 'confirmed',
            consent: 'consent-2',
            createdAt: confirmedAt,
          },
        },
        tokens: {
          'token-1': {
            subscriber: 'subscriber-1',
            purpose: 'unsubscribe',
            consumedAt: unsubscribedAt,
          },
          'token-2': {
            subscriber: 'subscriber-1',
            purpose: 'confirm',
            consent: 'consent-2',
            createdAt: issuedAt,
            consumedAt: confirmedAt,
          },
        },
        outbox: {
          'outbox-1': {
            type: 'email.subscription-confirm',
            subscriber: 'subscriber-1',
            consent: 'consent-2',
          },
        },
      },
      confirmedReader,
    )
    expect(run.summary).toBe(
      [
        'update: subscribers ["subscriber-1"]',
        'update: subscriber_consents ["consent-1"]',
        'insert: subscriber_consents ["consent-2"]',
        'insert: subscription_events ["event-3"]',
        'insert: subscription_events ["event-4"]',
        'insert: subscription_events ["event-5"]',
        'update: subscription_tokens ["token-1"]',
        'insert: subscription_tokens ["token-2"]',
        'insert: outbox_events ["outbox-1"]',
        planReady(9, 0),
        '',
      ].join('\n'),
    )
  })

  it('stops on a subscriber field that its new events do not explain, an export above all', async () => {
    const at = '2026-11-21T08:00:00+00:00'
    const exported = (createdAt: string) =>
      ({
        ...confirmedReader.events,
        'event-3': { subscriber: 'subscriber-1', type: 'exported', createdAt },
      }) as const
    const changed = `${closed}a privacy record changed in a way the application never makes`
    const unexplained = `${closed}a privacy change has no matching event in the frozen source's history`
    // An export appends its event and changes no field, so it explains no new confirmation time,
    // not even one at its own time.
    const confirmation = await reconcile(
      {
        ...confirmedReader,
        subscribers: {
          'subscriber-1': { status: 'confirmed', email: 'reader@example.test', confirmedAt: at },
        },
        events: exported(at),
      },
      confirmedReader,
    )
    expect(confirmation.summary).toBe(
      [
        'stop: subscribers ["subscriber-1"]: its confirmed_at changed in a way that no new event explains',
        unexplained,
        '',
      ].join('\n'),
    )
    expect(confirmation.plan).toBeUndefined()
    // No event of the application changes a creation time.
    const creation = await reconcile(
      {
        ...confirmedReader,
        subscribers: {
          'subscriber-1': {
            status: 'confirmed',
            email: 'reader@example.test',
            confirmedAt: fixtureTime,
            createdAt: '2026-10-01T10:00:00+00:00',
            updatedAt: fixtureTime,
          },
        },
        events: exported(at),
      },
      confirmedReader,
    )
    expect(creation.summary).toBe(
      [
        'stop: subscribers ["subscriber-1"]: the creation time of this subscriber changed',
        changed,
        '',
      ].join('\n'),
    )
    // A confirmation sets confirmed_at and updated_at to the time of its own event, and no other.
    // The reader holds a confirmation token, which the confirmation uses.
    const pending = {
      subscribers: { 'subscriber-1': { status: 'pending', email: 'reader@example.test' } },
      consents: { 'consent-1': { subscriber: 'subscriber-1' } },
      events: { 'event-1': confirmedReader.events['event-1'] },
      tokens: {
        'token-2': { subscriber: 'subscriber-1', purpose: 'confirm', consent: 'consent-1' },
      },
    } as const satisfies PrivacyDatabase
    const usedAt = (consumedAt: string): Readonly<Record<string, TokenFixture>> => ({
      'token-2': {
        subscriber: 'subscriber-1',
        purpose: 'confirm',
        consent: 'consent-1',
        consumedAt,
      },
    })
    const confirmedLater = '2026-11-21T09:00:00+00:00'
    const elsewhen = await reconcile(
      {
        ...pending,
        subscribers: {
          'subscriber-1': {
            status: 'confirmed',
            email: 'reader@example.test',
            confirmedAt: at,
            updatedAt: at,
          },
        },
        events: {
          ...pending.events,
          'event-2': {
            subscriber: 'subscriber-1',
            type: 'confirmed',
            consent: 'consent-1',
            createdAt: confirmedLater,
          },
        },
        tokens: usedAt(confirmedLater),
      },
      pending,
    )
    expect(elsewhen.summary).toBe(
      [
        'stop: subscribers ["subscriber-1"]: its confirmed_at is not what its new events make it',
        changed,
        '',
      ].join('\n'),
    )
    // A confirmation uses confirmation tokens only: an unsubscribe token, issued to the reader once
    // confirmed, needs an unsubscribe.
    const use = await reconcile(
      {
        ...pending,
        subscribers: {
          'subscriber-1': {
            status: 'confirmed',
            email: 'reader@example.test',
            confirmedAt: at,
            updatedAt: at,
          },
        },
        events: {
          ...pending.events,
          'event-2': {
            subscriber: 'subscriber-1',
            type: 'confirmed',
            consent: 'consent-1',
            createdAt: at,
          },
        },
        tokens: {
          ...usedAt(at),
          'token-1': {
            subscriber: 'subscriber-1',
            purpose: 'unsubscribe',
            createdAt: at,
            consumedAt: at,
          },
        },
      },
      pending,
    )
    expect(use.summary).toBe(
      [
        'stop: subscription_tokens ["token-1"]: no new confirmation or unsubscribe explains the use of this token',
        unexplained,
        '',
      ].join('\n'),
    )
  })

  it('stops on a new unsubscribe whose effects the frozen source lacks', async () => {
    // The frozen source holds the unsubscribe event, but its reader is still confirmed, with an
    // open consent and an unused token, as in the restored copy. Carrying the event alone would
    // record an unsubscribe that never took effect, and the copies would agree after the apply.
    // The token that the unsubscribe used is still unused, so the event lacks it as well.
    const at = '2026-11-21T08:00:00+00:00'
    const run = await reconcile(
      {
        ...confirmedReader,
        events: {
          ...confirmedReader.events,
          'event-3': { subscriber: 'subscriber-1', type: 'unsubscribed', createdAt: at },
        },
      },
      confirmedReader,
    )
    expect(run.report).toBe(
      ['only in the frozen source: subscription_events ["event-3"]', reconcileVerdict, ''].join(
        '\n',
      ),
    )
    expect(run.summary).toBe(
      [
        'stop: subscriber_consents ["consent-1"]: its new events withdraw this consent, but the frozen source holds it open',
        'stop: subscribers ["subscriber-1"]: its status is not the one that its new events lead to',
        'stop: subscription_events ["event-3"]: the frozen source holds no unsubscribe token that this unsubscribe used',
        'stop: subscription_tokens ["token-1"]: its new events use this token, but the frozen source holds it unused',
        `${closed}a privacy record changed in a way the application never makes`,
        '',
      ].join('\n'),
    )
    expect(run.plan).toBeUndefined()
  })

  it('never puts a reader back on the list on a confirmation without the token that it used', async () => {
    // A reader who unsubscribed before the snapshot asks again after it, and the frozen source
    // then records a confirmation, which the application records only with the token it used.
    const unsubscribedAt = '2026-11-15T08:00:00+00:00'
    const askedAt = '2026-11-21T08:00:00+00:00'
    const issuedAt = '2026-11-21T08:01:00+00:00'
    const confirmedAt = '2026-11-21T08:05:00+00:00'
    const left = {
      subscribers: {
        'subscriber-1': {
          status: 'unsubscribed',
          email: 'reader@example.test',
          confirmedAt: fixtureTime,
          unsubscribedAt,
          updatedAt: unsubscribedAt,
        },
      },
      consents: { 'consent-1': { subscriber: 'subscriber-1', withdrawnAt: unsubscribedAt } },
      events: {
        ...confirmedReader.events,
        'event-3': { subscriber: 'subscriber-1', type: 'unsubscribed', createdAt: unsubscribedAt },
      },
      tokens: {
        'token-1': {
          subscriber: 'subscriber-1',
          purpose: 'unsubscribe',
          consumedAt: unsubscribedAt,
        },
      },
    } as const satisfies PrivacyDatabase
    const askedAgain = {
      ...left.events,
      'event-4': {
        subscriber: 'subscriber-1',
        type: 'confirmation-requested',
        consent: 'consent-2',
        createdAt: askedAt,
      },
      'event-5': {
        subscriber: 'subscriber-1',
        type: 'confirmed',
        consent: 'consent-2',
        createdAt: confirmedAt,
      },
    } as const
    const confirmedAgain = (tokens: Readonly<Record<string, TokenFixture>>): PrivacyDatabase => ({
      subscribers: {
        'subscriber-1': {
          status: 'confirmed',
          email: 'reader@example.test',
          confirmedAt,
          updatedAt: confirmedAt,
        },
      },
      consents: {
        ...left.consents,
        'consent-2': { subscriber: 'subscriber-1', grantedAt: askedAt },
      },
      events: askedAgain,
      tokens: { ...left.tokens, ...tokens },
    })
    // The token that the request's email carried, issued once the request had opened its consent.
    const token = (fields: Partial<TokenFixture>): TokenFixture => ({
      subscriber: 'subscriber-1',
      purpose: 'confirm',
      consent: 'consent-2',
      createdAt: issuedAt,
      ...fields,
    })
    const tokenless =
      'stop: subscription_events ["event-5"]: the frozen source holds no confirmation token of its consent that this confirmation used'
    const changed = `${closed}a privacy record changed in a way the application never makes`
    // Without any token, the reader would be on the list again on the confirmation's word alone.
    const none = await reconcile(confirmedAgain({}), left)
    expect(none.summary).toBe([tokenless, changed, ''].join('\n'))
    expect(none.plan).toBeUndefined()
    // A token that the confirmation did not use: still unused, used at another time, used out of
    // its time, or one of another purpose. The replay holds it from its issue, so the confirmation
    // uses it, at its own time.
    const unused = await reconcile(confirmedAgain({ 'token-2': token({}) }), left)
    expect(unused.summary).toBe(
      [
        tokenless,
        'stop: subscription_tokens ["token-2"]: its new events use this token, but the frozen source holds it unused',
        changed,
        '',
      ].join('\n'),
    )
    const elsewhen = await reconcile(
      confirmedAgain({ 'token-2': token({ consumedAt: '2026-11-21T09:05:00+00:00' }) }),
      left,
    )
    expect(elsewhen.summary).toBe(
      [
        tokenless,
        'stop: subscription_tokens ["token-2"]: this token was used at another time than its new events use it',
        changed,
        '',
      ].join('\n'),
    )
    const expired = await reconcile(
      confirmedAgain({ 'token-2': token({ consumedAt: confirmedAt, outOfTime: true }) }),
      left,
    )
    expect(expired.summary).toBe([tokenless, changed, ''].join('\n'))
    for (const run of [unused, elsewhen, expired]) expect(run.plan).toBeUndefined()
    // With the token that it used, the confirmation is carried.
    const used = await reconcile(
      confirmedAgain({ 'token-2': token({ consumedAt: confirmedAt }) }),
      left,
    )
    expect(used.summary).toBe(
      [
        'update: subscribers ["subscriber-1"]',
        'insert: subscriber_consents ["consent-2"]',
        'insert: subscription_events ["event-4"]',
        'insert: subscription_events ["event-5"]',
        'insert: subscription_tokens ["token-2"]',
        planReady(5, 0),
        '',
      ].join('\n'),
    )
    // A later erasure deletes every token, the confirmation's included. The erasure wins: the
    // reader ends erased whatever the confirmation did, so the plan carries both, and the reader
    // is not on the list.
    const erasedAt = '2026-11-21T09:00:00+00:00'
    const erased = await reconcile(
      {
        subscribers: {
          'subscriber-1': {
            status: 'unsubscribed',
            email: null,
            unsubscribedAt: erasedAt,
            updatedAt: erasedAt,
          },
        },
        consents: {
          ...left.consents,
          'consent-2': { subscriber: 'subscriber-1', grantedAt: askedAt, withdrawnAt: erasedAt },
        },
        events: {
          ...askedAgain,
          'event-6': { subscriber: 'subscriber-1', type: 'erased', createdAt: erasedAt },
        },
      },
      left,
    )
    expect(erased.summary).toBe(
      [
        'update: subscribers ["subscriber-1"]',
        'insert: subscriber_consents ["consent-2"]',
        'insert: subscription_events ["event-4"]',
        'insert: subscription_events ["event-5"]',
        'insert: subscription_events ["event-6"]',
        'delete: subscription_tokens ["token-1"]',
        planReady(6, 0),
        '',
      ].join('\n'),
    )
    expect(erased.plan).not.toContain(hexadecimal('reader@example.test'))
    // An unsubscribe needs the token that it used as well.
    const unsubscribeAt = '2026-11-21T08:00:00+00:00'
    const unsubscribed = await reconcile(
      {
        subscribers: {
          'subscriber-1': {
            status: 'unsubscribed',
            email: 'reader@example.test',
            confirmedAt: fixtureTime,
            unsubscribedAt: unsubscribeAt,
            updatedAt: unsubscribeAt,
          },
        },
        consents: { 'consent-1': { subscriber: 'subscriber-1', withdrawnAt: unsubscribeAt } },
        events: {
          ...confirmedReader.events,
          'event-3': { subscriber: 'subscriber-1', type: 'unsubscribed', createdAt: unsubscribeAt },
        },
        tokens: {
          'token-1': {
            subscriber: 'subscriber-1',
            purpose: 'unsubscribe',
            consumedAt: unsubscribeAt,
            outOfTime: true,
          },
        },
      },
      confirmedReader,
    )
    expect(unsubscribed.summary).toBe(
      [
        'stop: subscription_events ["event-3"]: the frozen source holds no unsubscribe token that this unsubscribe used',
        changed,
        '',
      ].join('\n'),
    )
  })

  it('authorizes a confirmation or an unsubscribe only with a token that the application could issue at its issue time', async () => {
    const changed = `${closed}a privacy record changed in a way the application never makes`
    const unissued = (token: string) =>
      `stop: subscription_tokens ["${token}"]: the application cannot issue this token in the state of its subscriber at the time of its issue`
    const noConfirmationToken = (event: string) =>
      `stop: subscription_events ["${event}"]: the frozen source holds no confirmation token of its consent that this confirmation used`
    // A reader who unsubscribed before the snapshot asks again after it, and confirms with the
    // token of the request's email.
    const unsubscribedAt = '2026-11-15T08:00:00+00:00'
    const askedAt = '2026-11-21T08:00:00+00:00'
    const confirmedAt = '2026-11-21T08:05:00+00:00'
    const left = {
      subscribers: {
        'subscriber-1': {
          status: 'unsubscribed',
          email: 'reader@example.test',
          confirmedAt: fixtureTime,
          unsubscribedAt,
          updatedAt: unsubscribedAt,
        },
      },
      consents: { 'consent-1': { subscriber: 'subscriber-1', withdrawnAt: unsubscribedAt } },
      events: {
        ...confirmedReader.events,
        'event-3': { subscriber: 'subscriber-1', type: 'unsubscribed', createdAt: unsubscribedAt },
      },
      tokens: {
        'token-1': {
          subscriber: 'subscriber-1',
          purpose: 'unsubscribe',
          consumedAt: unsubscribedAt,
        },
      },
    } as const satisfies PrivacyDatabase
    const confirmedAgain = (issuedAt: string): PrivacyDatabase => ({
      subscribers: {
        'subscriber-1': {
          status: 'confirmed',
          email: 'reader@example.test',
          confirmedAt,
          updatedAt: confirmedAt,
        },
      },
      consents: {
        ...left.consents,
        'consent-2': { subscriber: 'subscriber-1', grantedAt: askedAt },
      },
      events: {
        ...left.events,
        'event-4': {
          subscriber: 'subscriber-1',
          type: 'confirmation-requested',
          consent: 'consent-2',
          createdAt: askedAt,
        },
        'event-5': {
          subscriber: 'subscriber-1',
          type: 'confirmed',
          consent: 'consent-2',
          createdAt: confirmedAt,
        },
      },
      tokens: {
        ...left.tokens,
        'token-2': {
          subscriber: 'subscriber-1',
          purpose: 'confirm',
          consent: 'consent-2',
          createdAt: issuedAt,
          consumedAt: confirmedAt,
        },
      },
    })
    // Issued after the request, or at the request's own time by a clock that gives both the same
    // reading: the application could issue it then, and the plan carries the confirmation.
    for (const issuedAt of ['2026-11-21T08:01:00+00:00', askedAt]) {
      const carried = await reconcile(confirmedAgain(issuedAt), left)
      expect(carried.summary).toBe(
        [
          'update: subscribers ["subscriber-1"]',
          'insert: subscriber_consents ["consent-2"]',
          'insert: subscription_events ["event-4"]',
          'insert: subscription_events ["event-5"]',
          'insert: subscription_tokens ["token-2"]',
          planReady(5, 0),
          '',
        ].join('\n'),
      )
    }
    // Dated before the request that granted its consent, though used at the confirmation's time,
    // after its issue and before its expiry: the application issues a confirmation token only for
    // a consent that is open at that time, so it never issued this one, and the confirmation
    // lacks the token that it used.
    const beforeConsent = await reconcile(confirmedAgain('2026-11-21T07:59:00+00:00'), left)
    expect(beforeConsent.summary).toBe(
      [noConfirmationToken('event-5'), unissued('token-2'), changed, ''].join('\n'),
    )
    expect(beforeConsent.plan).toBeUndefined()

    // The same for a consent that the restored copy already holds: a token dated before the
    // request that granted it comes before an event that the replay starts after.
    const at = '2026-11-21T08:00:00+00:00'
    const pending = {
      subscribers: { 'subscriber-1': { status: 'pending', email: 'reader@example.test' } },
      consents: { 'consent-1': { subscriber: 'subscriber-1' } },
      events: { 'event-1': confirmedReader.events['event-1'] },
    } as const satisfies PrivacyDatabase
    const olderConsent = await reconcile(
      {
        ...pending,
        subscribers: {
          'subscriber-1': {
            status: 'confirmed',
            email: 'reader@example.test',
            confirmedAt: at,
            updatedAt: at,
          },
        },
        events: {
          ...pending.events,
          'event-2': {
            subscriber: 'subscriber-1',
            type: 'confirmed',
            consent: 'consent-1',
            createdAt: at,
          },
        },
        tokens: {
          'token-9': {
            subscriber: 'subscriber-1',
            purpose: 'confirm',
            consent: 'consent-1',
            createdAt: '2026-10-31T10:00:00+00:00',
            consumedAt: at,
          },
        },
      },
      pending,
    )
    expect(olderConsent.summary).toBe(
      [
        noConfirmationToken('event-2'),
        'stop: subscription_tokens ["token-9"]: this token was issued before an event that the restored copy already holds',
        changed,
        '',
      ].join('\n'),
    )
    expect(olderConsent.plan).toBeUndefined()

    // Issued for a consent that an unsubscribe had already withdrawn, while the reader waited to
    // confirm another one: the application issues no token for a withdrawn consent.
    const withdrawn = await reconcile(
      {
        subscribers: {
          'subscriber-1': {
            status: 'confirmed',
            email: 'reader@example.test',
            confirmedAt: '2026-11-21T10:00:00+00:00',
            updatedAt: '2026-11-21T10:00:00+00:00',
          },
        },
        consents: {
          'consent-1': { subscriber: 'subscriber-1', withdrawnAt: at },
          'consent-2': { subscriber: 'subscriber-1', grantedAt: '2026-11-21T09:00:00+00:00' },
        },
        events: {
          ...confirmedReader.events,
          'event-3': { subscriber: 'subscriber-1', type: 'unsubscribed', createdAt: at },
          'event-4': {
            subscriber: 'subscriber-1',
            type: 'confirmation-requested',
            consent: 'consent-2',
            createdAt: '2026-11-21T09:00:00+00:00',
          },
          'event-5': {
            subscriber: 'subscriber-1',
            type: 'confirmed',
            consent: 'consent-1',
            createdAt: '2026-11-21T10:00:00+00:00',
          },
        },
        tokens: {
          'token-1': { subscriber: 'subscriber-1', purpose: 'unsubscribe', consumedAt: at },
          'token-9': {
            subscriber: 'subscriber-1',
            purpose: 'confirm',
            consent: 'consent-1',
            createdAt: '2026-11-21T09:30:00+00:00',
            consumedAt: '2026-11-21T10:00:00+00:00',
          },
        },
      },
      confirmedReader,
    )
    expect(withdrawn.summary).toBe(
      [noConfirmationToken('event-5'), unissued('token-9'), changed, ''].join('\n'),
    )
    expect(withdrawn.plan).toBeUndefined()

    // An unsubscribe token goes only to a confirmed reader. A reader unsubscribes, asks again,
    // confirms and unsubscribes again with a token issued once confirmed: the plan carries it all.
    // A token dated while the reader was still unsubscribed was never issued, whatever the later
    // unsubscribe shows.
    const cycle = (issuedAt: string): PrivacyDatabase => ({
      subscribers: {
        'subscriber-1': {
          status: 'unsubscribed',
          email: 'reader@example.test',
          confirmedAt: '2026-11-21T09:10:00+00:00',
          unsubscribedAt: '2026-11-21T10:00:00+00:00',
          updatedAt: '2026-11-21T10:00:00+00:00',
        },
      },
      consents: {
        'consent-1': { subscriber: 'subscriber-1', withdrawnAt: at },
        'consent-2': {
          subscriber: 'subscriber-1',
          grantedAt: '2026-11-21T09:00:00+00:00',
          withdrawnAt: '2026-11-21T10:00:00+00:00',
        },
      },
      events: {
        ...confirmedReader.events,
        'event-3': { subscriber: 'subscriber-1', type: 'unsubscribed', createdAt: at },
        'event-4': {
          subscriber: 'subscriber-1',
          type: 'confirmation-requested',
          consent: 'consent-2',
          createdAt: '2026-11-21T09:00:00+00:00',
        },
        'event-5': {
          subscriber: 'subscriber-1',
          type: 'confirmed',
          consent: 'consent-2',
          createdAt: '2026-11-21T09:10:00+00:00',
        },
        'event-6': {
          subscriber: 'subscriber-1',
          type: 'unsubscribed',
          createdAt: '2026-11-21T10:00:00+00:00',
        },
      },
      tokens: {
        'token-1': { subscriber: 'subscriber-1', purpose: 'unsubscribe', consumedAt: at },
        'token-2': {
          subscriber: 'subscriber-1',
          purpose: 'confirm',
          consent: 'consent-2',
          createdAt: '2026-11-21T09:05:00+00:00',
          consumedAt: '2026-11-21T09:10:00+00:00',
        },
        'token-3': {
          subscriber: 'subscriber-1',
          purpose: 'unsubscribe',
          createdAt: issuedAt,
          consumedAt: '2026-11-21T10:00:00+00:00',
        },
      },
    })
    const confirmedThen = await reconcile(cycle('2026-11-21T09:30:00+00:00'), confirmedReader)
    expect(confirmedThen.summary).toBe(
      [
        'update: subscribers ["subscriber-1"]',
        'update: subscriber_consents ["consent-1"]',
        'insert: subscriber_consents ["consent-2"]',
        'insert: subscription_events ["event-3"]',
        'insert: subscription_events ["event-4"]',
        'insert: subscription_events ["event-5"]',
        'insert: subscription_events ["event-6"]',
        'update: subscription_tokens ["token-1"]',
        'insert: subscription_tokens ["token-2"]',
        'insert: subscription_tokens ["token-3"]',
        planReady(10, 0),
        '',
      ].join('\n'),
    )
    const unsubscribedThen = await reconcile(cycle('2026-11-21T08:30:00+00:00'), confirmedReader)
    expect(unsubscribedThen.summary).toBe(
      [
        'stop: subscription_events ["event-6"]: the frozen source holds no unsubscribe token that this unsubscribe used',
        unissued('token-3'),
        changed,
        '',
      ].join('\n'),
    )
    expect(unsubscribedThen.plan).toBeUndefined()
  })

  it('lets a token that only the frozen source holds authorize or travel only with the expiry that the application gives it', async () => {
    const changed = `${closed}a privacy record changed in a way the application never makes`
    const moved = (token: string) =>
      `stop: subscription_tokens ["${token}"]: the expiry of this token is not its issue time plus the lifetime that the application gives a token of its purpose`
    // A reader who was pending at the snapshot is sent a confirmation token after it, and confirms
    // with it. The application gives a confirmation token three days.
    const issuedAt = '2026-11-21T08:00:00+00:00'
    const pending = {
      subscribers: { 'subscriber-1': { status: 'pending', email: 'reader@example.test' } },
      consents: { 'consent-1': { subscriber: 'subscriber-1' } },
      events: { 'event-1': confirmedReader.events['event-1'] },
    } as const satisfies PrivacyDatabase
    const confirmed = (confirmedAt: string, expiresAt?: string): PrivacyDatabase => ({
      ...pending,
      subscribers: {
        'subscriber-1': {
          status: 'confirmed',
          email: 'reader@example.test',
          confirmedAt,
          updatedAt: confirmedAt,
        },
      },
      events: {
        ...pending.events,
        'event-2': {
          subscriber: 'subscriber-1',
          type: 'confirmed',
          consent: 'consent-1',
          createdAt: confirmedAt,
        },
      },
      tokens: {
        'token-2': {
          subscriber: 'subscriber-1',
          purpose: 'confirm',
          consent: 'consent-1',
          createdAt: issuedAt,
          ...(expiresAt === undefined ? {} : { expiresAt }),
          consumedAt: confirmedAt,
        },
      },
    })
    // Used two days after its issue, within its three days: the plan carries the confirmation.
    const inTime = await reconcile(confirmed('2026-11-23T08:00:00+00:00'), pending)
    expect(inTime.summary).toBe(
      [
        'update: subscribers ["subscriber-1"]',
        'insert: subscription_events ["event-2"]',
        'insert: subscription_tokens ["token-2"]',
        planReady(3, 0),
        '',
      ].join('\n'),
    )
    // The review's case: used four days after its issue, past its three days, while the damage
    // moved its expiry to ten days after its issue. The inventory finds the use before that expiry,
    // so only the lifetime shows the damage. The replay never issues the token: it authorizes no
    // confirmation, and the plan stops on both.
    const late = await reconcile(
      confirmed('2026-11-25T08:00:00+00:00', '2026-12-01T08:00:00+00:00'),
      pending,
    )
    expect(late.summary).toBe(
      [
        'stop: subscription_events ["event-2"]: the frozen source holds no confirmation token of its consent that this confirmation used',
        moved('token-2'),
        changed,
        '',
      ].join('\n'),
    )
    expect(late.plan).toBeUndefined()

    // An unused token with a moved expiry does not travel either, later or earlier, nor does an
    // unsubscribe token that expires after three days, the lifetime of a confirmation token.
    const withToken = (token: TokenFixture): PrivacyDatabase => ({
      ...confirmedReader,
      tokens: { ...confirmedReader.tokens, 'token-3': token },
    })
    const unsubscribeToken = {
      subscriber: 'subscriber-1',
      purpose: 'unsubscribe',
      createdAt: issuedAt,
    } as const satisfies TokenFixture
    expect((await reconcile(withToken(unsubscribeToken), confirmedReader)).summary).toBe(
      ['insert: subscription_tokens ["token-3"]', planReady(1, 0), ''].join('\n'),
    )
    for (const expiresAt of [
      '2027-11-22T08:00:00+00:00',
      '2027-11-20T08:00:00+00:00',
      '2026-11-24T08:00:00+00:00',
    ]) {
      const run = await reconcile(withToken({ ...unsubscribeToken, expiresAt }), confirmedReader)
      expect(run.summary).toBe([moved('token-3'), changed, ''].join('\n'))
      expect(run.plan).toBeUndefined()
    }
  })

  it('mirrors the lifetimes of tokens that the application gives', async () => {
    const script = await readFile(reconcileScript, 'utf8')
    const mirrored = (purpose: string) =>
      Number(new RegExp(`^${purpose}_lifetime_ms=(\\d+)$`, 'm').exec(script)?.[1])
    expect({ confirm: mirrored('confirm'), unsubscribe: mirrored('unsubscribe') }).toEqual(
      subscriptionTokenLifetimesMs,
    )
  })

  it('stops on new events that the application never records in that order', async () => {
    const askedAt = '2026-11-21T08:00:00+00:00'
    const unsubscribedAt = '2026-11-21T09:00:00+00:00'
    // The confirmed reader ends unsubscribed with its confirmation cleared, which one request and
    // one unsubscribe seem to explain field by field.
    const cleared = (requestAt: string, unsubscribeAt: string, updatedAt: string) =>
      ({
        subscribers: {
          'subscriber-1': {
            status: 'unsubscribed',
            email: 'reader@example.test',
            unsubscribedAt: unsubscribeAt,
            updatedAt,
          },
        },
        consents: {
          'consent-1': { subscriber: 'subscriber-1', withdrawnAt: unsubscribeAt },
          'consent-2': { subscriber: 'subscriber-1', grantedAt: requestAt },
        },
        events: {
          ...confirmedReader.events,
          'event-3': {
            subscriber: 'subscriber-1',
            type: 'confirmation-requested',
            consent: 'consent-2',
            createdAt: requestAt,
          },
          'event-4': { subscriber: 'subscriber-1', type: 'unsubscribed', createdAt: unsubscribeAt },
        },
        tokens: {
          'token-1': {
            subscriber: 'subscriber-1',
            purpose: 'unsubscribe',
            consumedAt: unsubscribeAt,
          },
        },
      }) satisfies PrivacyDatabase
    const changed = `${closed}a privacy record changed in a way the application never makes`
    // A request on a confirmed reader records no event.
    const requested = await reconcile(
      cleared(askedAt, unsubscribedAt, unsubscribedAt),
      confirmedReader,
    )
    expect(requested.summary).toBe(
      [
        'stop: subscription_events ["event-3"]: this request names a confirmed subscriber, for whom the application records no request',
        changed,
        '',
      ].join('\n'),
    )
    // A request after the unsubscribe makes the reader pending again.
    const later = await reconcile(cleared(unsubscribedAt, askedAt, unsubscribedAt), confirmedReader)
    expect(later.summary).toBe(
      [
        'stop: subscribers ["subscriber-1"]: its status is not the one that its new events lead to',
        changed,
        '',
      ].join('\n'),
    )
    expect([requested.plan, later.plan]).toEqual([undefined, undefined])
  })

  it('stops with a named reason, never a plan, on a request stamped before the unsubscribe that it waited for', async () => {
    // A known limitation (blog-pm6k). A request reads the clock before it takes its subscriber's
    // lock. This one waited for an unsubscribe, then made the reader pending again with a new
    // consent: a valid history, whose request carries an earlier time than the unsubscribe that
    // it followed. The replay orders a subscriber's events by time, so it applies the request to
    // the confirmed reader first, and stops there.
    const requestedAt = '2026-11-21T08:00:00+00:00'
    const unsubscribedAt = '2026-11-21T08:00:01+00:00'
    const run = await reconcile(
      {
        subscribers: {
          'subscriber-1': {
            status: 'pending',
            email: 'reader@example.test',
            updatedAt: requestedAt,
          },
        },
        consents: {
          'consent-1': { subscriber: 'subscriber-1', withdrawnAt: unsubscribedAt },
          'consent-2': { subscriber: 'subscriber-1', grantedAt: requestedAt },
        },
        events: {
          ...confirmedReader.events,
          'event-3': {
            subscriber: 'subscriber-1',
            type: 'unsubscribed',
            createdAt: unsubscribedAt,
          },
          'event-4': {
            subscriber: 'subscriber-1',
            type: 'confirmation-requested',
            consent: 'consent-2',
            createdAt: requestedAt,
          },
        },
        tokens: {
          'token-1': {
            subscriber: 'subscriber-1',
            purpose: 'unsubscribe',
            consumedAt: unsubscribedAt,
          },
        },
      },
      confirmedReader,
    )
    expect(run.summary).toBe(
      [
        'stop: subscription_events ["event-4"]: this request names a confirmed subscriber, for whom the application records no request',
        `${closed}a privacy record changed in a way the application never makes`,
        '',
      ].join('\n'),
    )
    expect(run.plan).toBeUndefined()
  })

  it('stops on a consent or an event that names the consent of another subscriber', async () => {
    const at = '2026-11-21T08:00:00+00:00'
    const changed = `${closed}a privacy record changed in a way the application never makes`
    // A new reader's request names a consent that belongs to the first reader.
    const borrowed = await reconcile(
      {
        ...confirmedReader,
        subscribers: {
          ...confirmedReader.subscribers,
          'subscriber-2': { status: 'pending', email: 'new-reader@example.test' },
        },
        consents: { ...confirmedReader.consents, 'consent-2': { subscriber: 'subscriber-1' } },
        events: {
          ...confirmedReader.events,
          'event-4': {
            subscriber: 'subscriber-2',
            type: 'confirmation-requested',
            consent: 'consent-2',
          },
        },
      },
      confirmedReader,
    )
    expect(borrowed.summary).toBe(
      [
        'stop: subscriber_consents ["consent-2"]: no new confirmation request names this consent',
        'stop: subscription_events ["event-4"]: this request names a consent of another subscriber',
        `${changed}; a privacy change has no matching event in the frozen source's history`,
        '',
      ].join('\n'),
    )
    // A pending reader's confirmation names the first reader's consent.
    const pendingReader: PrivacyDatabase = {
      ...confirmedReader,
      subscribers: {
        ...confirmedReader.subscribers,
        'subscriber-2': { status: 'pending', email: 'new-reader@example.test' },
      },
      consents: { ...confirmedReader.consents, 'consent-2': { subscriber: 'subscriber-2' } },
      events: {
        ...confirmedReader.events,
        'event-4': {
          subscriber: 'subscriber-2',
          type: 'confirmation-requested',
          consent: 'consent-2',
        },
      },
    }
    const confirmed = await reconcile(
      {
        ...pendingReader,
        subscribers: {
          ...pendingReader.subscribers,
          'subscriber-2': {
            status: 'confirmed',
            email: 'new-reader@example.test',
            confirmedAt: at,
            updatedAt: at,
          },
        },
        events: {
          ...pendingReader.events,
          'event-5': {
            subscriber: 'subscriber-2',
            type: 'confirmed',
            consent: 'consent-1',
            createdAt: at,
          },
        },
      },
      pendingReader,
    )
    expect(confirmed.summary).toBe(
      [
        'stop: subscription_events ["event-5"]: this confirmation names no consent of its subscriber',
        changed,
        '',
      ].join('\n'),
    )
    // A consent that names another subscriber on each side.
    const moved = await reconcile(
      {
        ...pendingReader,
        consents: { ...pendingReader.consents, 'consent-1': { subscriber: 'subscriber-2' } },
      },
      pendingReader,
    )
    expect(moved.summary).toBe(
      [
        'stop: subscriber_consents ["consent-1"]: this consent names another subscriber on each side',
        changed,
        '',
      ].join('\n'),
    )
  })

  it('issues a new token where its issue time places it, and stops when the application could not issue it there', async () => {
    const at = '2026-11-21T08:00:00+00:00'
    // An email to a confirmed reader carries a new unsubscribe token, which writes no event: it is
    // carried, though the reader has no new event.
    const sent = await reconcile(
      {
        ...confirmedReader,
        tokens: {
          ...confirmedReader.tokens,
          'token-9': { subscriber: 'subscriber-1', purpose: 'unsubscribe' },
        },
      },
      confirmedReader,
    )
    expect(sent.summary).toBe(
      ['insert: subscription_tokens ["token-9"]', planReady(1, 0), ''].join('\n'),
    )
    const pending = {
      subscribers: { 'subscriber-1': { status: 'pending', email: 'reader@example.test' } },
      consents: { 'consent-1': { subscriber: 'subscriber-1' } },
      events: { 'event-1': confirmedReader.events['event-1'] },
    } as const satisfies PrivacyDatabase
    // An unsubscribe token goes only to a confirmed reader.
    const unconfirmed = await reconcile(
      {
        ...pending,
        tokens: { 'token-9': { subscriber: 'subscriber-1', purpose: 'unsubscribe' } },
      },
      pending,
    )
    expect(unconfirmed.summary).toBe(
      [
        'stop: subscription_tokens ["token-9"]: the application cannot issue this token in the state of its subscriber at the time of its issue',
        `${closed}a privacy record changed in a way the application never makes`,
        '',
      ].join('\n'),
    )
    // A confirmation token goes only to a pending reader, and the confirmation that follows uses
    // every such token: one that was issued before it and is still unused stops.
    const unused = await reconcile(
      {
        ...pending,
        subscribers: {
          'subscriber-1': {
            status: 'confirmed',
            email: 'reader@example.test',
            confirmedAt: at,
            updatedAt: at,
          },
        },
        events: {
          ...pending.events,
          'event-2': {
            subscriber: 'subscriber-1',
            type: 'confirmed',
            consent: 'consent-1',
            createdAt: at,
          },
        },
        tokens: {
          'token-8': {
            subscriber: 'subscriber-1',
            purpose: 'confirm',
            consent: 'consent-1',
            consumedAt: at,
          },
          'token-9': { subscriber: 'subscriber-1', purpose: 'confirm', consent: 'consent-1' },
        },
      },
      pending,
    )
    expect(unused.summary).toBe(
      [
        'stop: subscription_tokens ["token-9"]: its new events use this token, but the frozen source holds it unused',
        `${closed}a privacy record changed in a way the application never makes`,
        '',
      ].join('\n'),
    )
  })

  it('stops on a consent that kept its ID but changed in a way the application never makes', async () => {
    const run = await reconcile(
      {
        ...confirmedReader,
        consents: { 'consent-1': { subscriber: 'subscriber-1', version: 'v2' } },
      },
      confirmedReader,
    )
    expect(run.status).toBe(0)
    expect(run.summary).toBe(
      [
        'stop: subscriber_consents ["consent-1"]: this consent changed in more than its withdrawal',
        `${closed}a privacy record changed in a way the application never makes`,
        '',
      ].join('\n'),
    )
    expect(run.plan).toBeUndefined()
    expect(run.expected).toBeUndefined()
  })

  it('stops on a withdrawal, a status, a use or a new consent that no new event explains', async () => {
    const at = '2026-11-21T08:00:00+00:00'
    const run = await reconcile(
      {
        ...confirmedReader,
        subscribers: {
          'subscriber-1': {
            status: 'unsubscribed',
            email: 'reader@example.test',
            updatedAt: at,
            confirmedAt: fixtureTime,
            unsubscribedAt: at,
          },
        },
        consents: {
          'consent-1': { subscriber: 'subscriber-1', withdrawnAt: at },
          'consent-2': { subscriber: 'subscriber-1' },
        },
        tokens: {
          'token-1': { subscriber: 'subscriber-1', purpose: 'unsubscribe', consumedAt: at },
        },
      },
      confirmedReader,
    )
    const unexplained = `${closed}a privacy change has no matching event in the frozen source's history`
    expect(run.summary).toBe(
      [
        'stop: subscriber_consents ["consent-1"]: no new unsubscribe or erasure explains this withdrawal',
        'stop: subscriber_consents ["consent-2"]: no new confirmation request names this consent',
        'stop: subscribers ["subscriber-1"]: no new event explains the status of this subscriber',
        'stop: subscription_tokens ["token-1"]: no new confirmation or unsubscribe explains the use of this token',
        unexplained,
        '',
      ].join('\n'),
    )
  })

  it('stops when the frozen source lacks a privacy record that the restored copy holds', async () => {
    const run = await reconcile(
      { ...confirmedReader, events: { 'event-1': confirmedReader.events['event-1'] } },
      confirmedReader,
    )
    expect(run.report).toBe(
      ['only in the restored copy: subscription_events ["event-2"]', reconcileVerdict, ''].join(
        '\n',
      ),
    )
    expect(run.summary).toBe(
      [
        'stop: subscription_events ["event-2"]: only the restored copy holds this event',
        `${closed}the frozen source lacks privacy records that the restored copy holds`,
        '',
      ].join('\n'),
    )
    // A token that only the restored copy holds stops too, unless an erasure explains it.
    const token = await reconcile({ ...confirmedReader, tokens: {} }, confirmedReader)
    expect(token.summary).toBe(
      [
        'stop: subscription_tokens ["token-1"]: only the restored copy holds this token, and no erasure explains that',
        `${closed}the frozen source lacks privacy records that the restored copy holds`,
        '',
      ].join('\n'),
    )
  })

  it('stops when the frozen source keeps an erasure in its history but not its effect', async () => {
    const contradicted = `${closed}the frozen source's rows contradict an erasure that its history records`
    // A damaged frozen source keeps the erasure's event and the withdrawal, but shows the row from
    // before the erasure again, as the restored copy does. Carrying only the event and the
    // withdrawal would record an erasure while the address survives.
    const reappeared = await reconcile(
      {
        ...confirmedReader,
        consents: erasedReader.consents,
        events: erasedReader.events,
        tokens: {},
      },
      { ...confirmedReader, tokens: {} },
    )
    // The inventory lists the contradiction, and leaves the stop to the reconciliation, which
    // names each record.
    expect(reappeared.report).toBe(
      [
        'only in the frozen source: subscription_events ["event-3"]',
        'differs between the two sides: subscriber_consents ["consent-1"]',
        'erasure contradicted in the frozen source: subscribers ["subscriber-1"]',
        reconcileVerdict,
        '',
      ].join('\n'),
    )
    expect(reappeared.summary).toBe(
      [
        'stop: subscribers ["subscriber-1"]: an erasure of this subscriber is in the history, but its row is not anonymized',
        contradicted,
        '',
      ].join('\n'),
    )
    expect(reappeared.plan).toBeUndefined()
    expect(reappeared.expected).toBeUndefined()
    // An open consent or a token left behind contradicts the erasure as well.
    const left = await reconcile(
      {
        ...erasedReader,
        consents: confirmedReader.consents,
        tokens: confirmedReader.tokens,
      },
      confirmedReader,
    )
    expect(left.summary).toBe(
      [
        'stop: subscriber_consents ["consent-1"]: an erasure of its subscriber is in the history, but this consent is open',
        'stop: subscription_tokens ["token-1"]: an erasure of its subscriber is in the history, but the frozen source holds this token',
        contradicted,
        '',
      ].join('\n'),
    )
    expect(left.plan).toBeUndefined()
  })

  it('stops when the restored copy keeps a token of a subscriber whose erasure both sides record', async () => {
    // Both sides hold the erasure and the anonymized row, but the restored copy kept a token. The
    // restored copy then contradicts its own history: it is not the state that the replay starts
    // from, and no new event explains the difference.
    const run = await reconcile(erasedReader, {
      ...erasedReader,
      tokens: confirmedReader.tokens,
    })
    expect(run.report).toBe(
      [
        'only in the restored copy: subscription_tokens ["token-1"]',
        'erasure contradicted in the restored copy: subscribers ["subscriber-1"]',
        reconcileVerdict,
        '',
      ].join('\n'),
    )
    expect(run.summary).toBe(
      [
        'stop: subscription_tokens ["token-1"]: an erasure of its subscriber is in the history of the restored copy, but the restored copy holds this token',
        `${closed}the restored copy's rows contradict an erasure that its history records`,
        '',
      ].join('\n'),
    )
    expect(run.plan).toBeUndefined()
  })

  it('stops at the inventory when both sides hold the same erasure and the same surviving address', async () => {
    // Both sides record the erasure, but keep the address and an open consent, as the same
    // damage would show in both: no subscriber record differs, so only this check can stop it.
    const survived: PrivacyDatabase = {
      ...erasedReader,
      subscribers: {
        'subscriber-1': {
          ...erasedReader.subscribers['subscriber-1'],
          email: 'reader@example.test',
        },
      },
    }
    const run = await reconcile(survived, survived)
    expect(run.report).toBe(
      [
        'erasure contradicted in the frozen source: subscribers ["subscriber-1"]',
        'erasure contradicted in the restored copy: subscribers ["subscriber-1"]',
        erasureContradicted,
        '',
      ].join('\n'),
    )
    expect([run.status, run.stdout, run.stderr]).toEqual([
      1,
      '',
      'restore-reconcile: the inventory verdict is not RECONCILE, so there is nothing to plan\n',
    ])
    expect(run.report).not.toContain('reader@example.test')
    // An open consent, or a token left, contradicts the erasure as well, on either side.
    for (const [consents, tokens] of [
      [confirmedReader.consents, {}],
      [erasedReader.consents, confirmedReader.tokens],
    ] as const) {
      const left: PrivacyDatabase = { ...erasedReader, consents, tokens }
      const stopped = await reconcile(left, left)
      expect(stopped.report?.trimEnd().split('\n').slice(-3)).toEqual([
        'erasure contradicted in the frozen source: subscribers ["subscriber-1"]',
        'erasure contradicted in the restored copy: subscribers ["subscriber-1"]',
        erasureContradicted,
      ])
    }
    // Without the damage, the inventory is complete.
    const complete = await reconcile(erasedReader, erasedReader)
    expect(complete.report).toBe('Inventory complete. Rows to account for: 0\n')
  })

  it('stops at a dropped table, and plans nothing', async () => {
    const run = await reconcile(
      {
        dropped: [
          'subscriber_consents',
          'subscribers',
          'subscription_events',
          'subscription_tokens',
        ],
      },
      confirmedReader,
    )
    expect(run.report).toBe(
      [
        'missing in the frozen source: subscriber_consents',
        'missing in the frozen source: subscribers',
        'missing in the frozen source: subscription_events',
        'missing in the frozen source: subscription_tokens',
        missingTable,
        '',
      ].join('\n'),
    )
    expect([run.status, run.stdout, run.stderr]).toEqual([
      1,
      '',
      'restore-reconcile: the inventory verdict is not RECONCILE, so there is nothing to plan\n',
    ])
  })

  it('stops when the restored copy changed after the inventory, and lets the frozen source reopen', async () => {
    const at = '2026-11-21T08:00:00+00:00'
    const frozen: PrivacyDatabase = {
      ...confirmedReader,
      events: {
        ...confirmedReader.events,
        'event-3': { subscriber: 'subscriber-1', type: 'exported', createdAt: at },
      },
    }
    // Someone wrote to the restored copy, and an event appeared there.
    const run = await reconcile(frozen, confirmedReader, { restored: frozen })
    expect(run.summary).toBe(
      [
        'stop: subscription_events ["event-3"]: not as the inventory read it in the restored copy',
        // The only stop that says nothing against the frozen source: the replay explained every
        // difference, and the plan's second read found every privacy record of the frozen source
        // as the inventory read it.
        `${mayReopen}the restored copy changed after the inventory`,
        '',
      ].join('\n'),
    )
    expect(run.plan).toBeUndefined()
  })

  it('keeps both databases closed when the frozen source changed after the inventory, whichever of its privacy records changed', async () => {
    // The review's case: the inventory read an erasure on the frozen source, complete, and when the
    // plan reads the frozen source again, the address is back while the erasure's event stays. The
    // replay cleared the erased row that the inventory read, not the row that is there now.
    const regained: PrivacyDatabase = {
      ...erasedReader,
      subscribers: {
        'subscriber-1': {
          ...erasedReader.subscribers['subscriber-1'],
          email: 'reader@example.test',
        },
      },
    }
    const planned = await reconcile(erasedReader, confirmedReader, { frozen: regained })
    expect(planned.summary).toBe(
      [
        'stop: subscribers ["subscriber-1"]: not as the inventory read it in the frozen source',
        `${closed}the frozen source changed after the inventory`,
        '',
      ].join('\n'),
    )
    expect(planned.plan).toBeUndefined()
    expect(shown(planned)).not.toContain('reader@example.test')
    expect(shown(planned)).not.toContain(hexadecimal('reader@example.test'))

    // A privacy record that the plan does not carry: both sides hold an older erasure of another
    // reader, whose address comes back on the frozen source after the inventory. The plan carries
    // only an export of the first reader, and the restored copy changed as well, which alone would
    // let the frozen source reopen. The change on the frozen source keeps both databases closed.
    const erasedAt = '2026-11-10T09:00:00+00:00'
    const erasedEarlier = {
      ...confirmedReader,
      subscribers: {
        ...confirmedReader.subscribers,
        'subscriber-2': {
          status: 'unsubscribed',
          email: null,
          updatedAt: erasedAt,
          unsubscribedAt: erasedAt,
        },
      },
      consents: {
        ...confirmedReader.consents,
        'consent-2': { subscriber: 'subscriber-2', withdrawnAt: erasedAt },
      },
      events: {
        ...confirmedReader.events,
        'event-21': {
          subscriber: 'subscriber-2',
          type: 'confirmation-requested',
          consent: 'consent-2',
        },
        'event-22': { subscriber: 'subscriber-2', type: 'erased', createdAt: erasedAt },
      },
    } as const satisfies PrivacyDatabase
    const exported: PrivacyDatabase = {
      ...erasedEarlier,
      events: {
        ...erasedEarlier.events,
        'event-3': {
          subscriber: 'subscriber-1',
          type: 'exported',
          createdAt: '2026-11-21T08:00:00+00:00',
        },
      },
    }
    const unplanned = await reconcile(exported, erasedEarlier, {
      frozen: {
        ...exported,
        subscribers: {
          ...erasedEarlier.subscribers,
          'subscriber-2': {
            ...erasedEarlier.subscribers['subscriber-2'],
            email: 'erased-reader@example.test',
          },
        },
      },
      restored: exported,
    })
    expect(unplanned.summary).toBe(
      [
        'stop: subscribers ["subscriber-2"]: not as the inventory read it in the frozen source',
        'stop: subscription_events ["event-3"]: not as the inventory read it in the restored copy',
        `${closed}the restored copy changed after the inventory; the frozen source changed after the inventory`,
        '',
      ].join('\n'),
    )
    expect(unplanned.plan).toBeUndefined()
    expect(shown(unplanned)).not.toContain('erased-reader@example.test')
    expect(shown(unplanned)).not.toContain(hexadecimal('erased-reader@example.test'))
  })

  it('keeps both databases closed when the frozen source changes while the plan reads the restored copy', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'restore-reconcile-'))
    try {
      const services = path.join(root, 'services')
      await mkdir(services)
      // The plan carries an export. After the inventory, the export also appeared in the restored
      // copy, which alone lets the frozen source reopen.
      const exported: PrivacyDatabase = {
        ...confirmedReader,
        events: {
          ...confirmedReader.events,
          'event-3': {
            subscriber: 'subscriber-1',
            type: 'exported',
            createdAt: '2026-11-21T08:00:00+00:00',
          },
        },
      }
      for (const [service, name, inventoried, current] of [
        ['magazine-old', 'damaged', exported, exported],
        ['magazine-new', 'restored', confirmedReader, exported],
      ] as const) {
        await writeFile(
          path.join(services, service),
          `${privacyInventory(name, inventoried).join('\n')}\n`,
        )
        await writeFile(
          path.join(services, `${service}.current`),
          `${currentRows(current, service === 'magazine-old').join('\n')}\n`,
        )
      }
      const listed = await runWithStandIn(inventoryScript, [path.join(root, 'inventory')], services)
      const inventoryRun = /^Run directory: (.+)$/m.exec(listed.stdout)?.[1] ?? ''
      // The plan reads the restored copy, and that read waits. Meanwhile a writer that the lockout
      // missed changes a privacy record of the frozen source: the reader's consent. The plan reads
      // the frozen source after the restored copy, so it sees the change, and both databases stay
      // closed. Read before the restored copy, the frozen source would have shown the consent as
      // the inventory read it, and the plan would have let it reopen.
      await writeFile(path.join(services, 'hold'), 'magazine-new')
      const running = runWithStandIn(
        reconcileScript,
        [inventoryRun, path.join(root, 'reconcile')],
        services,
      )
      await waitForFile(path.join(services, 'held'))
      await writeFile(
        path.join(services, 'magazine-old.current'),
        `${currentRows(
          {
            ...exported,
            consents: { 'consent-1': { subscriber: 'subscriber-1', version: 'v2' } },
          },
          true,
        ).join('\n')}\n`,
      )
      await rm(path.join(services, 'hold'))
      const run = await running
      const directory = /^Run directory: (.+)$/m.exec(run.stdout)?.[1]
      expect(await runFile(directory, 'summary.txt')).toBe(
        [
          'stop: subscriber_consents ["consent-1"]: not as the inventory read it in the frozen source',
          'stop: subscription_events ["event-3"]: not as the inventory read it in the restored copy',
          `${closed}the restored copy changed after the inventory; the frozen source changed after the inventory`,
          '',
        ].join('\n'),
      )
      expect(await runFile(directory, 'plan.sql')).toBeUndefined()
      // The inventory and the plan each read the restored copy first and the frozen source last.
      expect((await readFile(path.join(services, 'reads'), 'utf8')).split('\n')).toEqual([
        'magazine-new',
        'magazine-old',
        'magazine-new.current',
        'magazine-old.current',
        '',
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('lets the frozen source reopen only on a check of it that passes, which reads nothing of the restored copy', async () => {
    const passed =
      'Reopen check passed: the frozen source holds the privacy records that the replay cleared\n'
    const at = '2026-11-21T08:00:00+00:00'
    // The inventory of an unsubscribe after the snapshot, which the plan carries.
    const unsubscribed: PrivacyDatabase = {
      subscribers: {
        'subscriber-1': {
          status: 'unsubscribed',
          email: 'reader@example.test',
          updatedAt: at,
          confirmedAt: fixtureTime,
          unsubscribedAt: at,
        },
      },
      consents: { 'consent-1': { subscriber: 'subscriber-1', withdrawnAt: at } },
      events: {
        ...confirmedReader.events,
        'event-3': { subscriber: 'subscriber-1', type: 'unsubscribed', createdAt: at },
      },
      tokens: {
        'token-1': { subscriber: 'subscriber-1', purpose: 'unsubscribe', consumedAt: at },
      },
    }
    // The frozen source is as the inventory read it: the check passes, plans nothing and reads the
    // frozen source alone, after the inventory's two reads. It keeps no row: the read gave
    // fingerprints only, and its working files are gone.
    const check = await reconcile(unsubscribed, confirmedReader, { check: true })
    expect(check.status).toBe(0)
    expect(check.summary).toBe(passed)
    expect(afterDirectory(check)).toBe(passed)
    expect(check.plan).toBeUndefined()
    expect(check.expected).toBeUndefined()
    expect(check.reads).toEqual(['magazine-new', 'magazine-old', 'magazine-old.current'])
    expect(Object.keys(check.files).sort()).toEqual([
      'current.sql',
      'decisions',
      'planned',
      'restored.columns',
      'restored.records',
      'source.columns',
      'source.records',
      'stops',
      'summary.txt',
      'wanted.values',
      'watched',
      'watched.values',
    ])
    expect(check.files.planned).toBe('')
    expect(check.files['wanted.values']).toBe(
      '  SELECT NULL::text, NULL::text, NULL::text WHERE false\n',
    )
    // The unsubscribe queues no confirmation email, so the check watches none.
    expect(check.files.watched).toBe('')
    expect(check.files['watched.values']).toBe('  SELECT NULL::text, NULL::text WHERE false\n')
    // The restored copy changed after the inventory, as an apply or the checks of step 9 change
    // it. The check never reads it, so it still passes.
    const applied = await reconcile(unsubscribed, confirmedReader, {
      restored: { ...unsubscribed, tables: { articles: ['article-1'] } },
      check: true,
    })
    expect(applied.summary).toBe(passed)
    // The frozen source changed after the inventory: the reader's consent is open again. The
    // check keeps both databases closed.
    const reopened = await reconcile(unsubscribed, confirmedReader, {
      frozen: { ...unsubscribed, consents: { 'consent-1': { subscriber: 'subscriber-1' } } },
      check: true,
    })
    expect(reopened.summary).toBe(
      [
        'stop: subscriber_consents ["consent-1"]: not as the inventory read it in the frozen source',
        `${closed}the frozen source changed after the inventory`,
        '',
      ].join('\n'),
    )
    // The check decides as the plan does: an inventory whose replay stops never clears the frozen
    // source, whatever it holds now, and the check reads nothing more.
    const unexplained = await reconcile(
      { ...confirmedReader, events: { 'event-1': confirmedReader.events['event-1'] } },
      confirmedReader,
      { check: true },
    )
    expect(unexplained.summary).toBe(
      [
        'stop: subscription_events ["event-2"]: only the restored copy holds this event',
        `${closed}the frozen source lacks privacy records that the restored copy holds`,
        '',
      ].join('\n'),
    )
    expect(unexplained.reads).toEqual(['magazine-new', 'magazine-old'])
    // A complete inventory, where no subscriber record differs: the check passes while the frozen
    // source is as that inventory read it, and stops once it changed, here by losing a token.
    const complete = await reconcile(confirmedReader, confirmedReader, { check: true })
    expect(complete.report).toBe('Inventory complete. Rows to account for: 0\n')
    expect(complete.summary).toBe(passed)
    const lost = await reconcile(confirmedReader, confirmedReader, {
      frozen: { ...confirmedReader, tokens: {} },
      check: true,
    })
    expect(lost.summary).toBe(
      [
        'stop: subscription_tokens ["token-1"]: not as the inventory read it in the frozen source',
        `${closed}the frozen source changed after the inventory`,
        '',
      ].join('\n'),
    )
    // An inventory that stopped cleared nothing: the check refuses it, and the plan refuses a
    // complete inventory, which has nothing to plan.
    const dropped = await reconcile(
      { ...confirmedReader, dropped: ['subscription_tokens'] },
      confirmedReader,
      { check: true },
    )
    expect(dropped.report?.trimEnd().split('\n').at(-1)).toBe(missingTable)
    expect([dropped.status, dropped.stdout, dropped.stderr]).toEqual([
      1,
      '',
      'restore-reconcile: the inventory ended with neither RECONCILE nor completion, so it cleared nothing that a reopen could rest on\n',
    ])
    const nothing = await reconcile(confirmedReader, confirmedReader)
    expect([nothing.status, nothing.stdout, nothing.stderr]).toEqual([
      1,
      '',
      'restore-reconcile: the inventory verdict is not RECONCILE, so there is nothing to plan\n',
    ])
    for (const run of [check, applied, reopened, unexplained, complete, lost]) {
      expect(shown(run)).not.toContain('reader@example.test')
      expect(shown(run)).not.toContain(hexadecimal('reader@example.test'))
    }
  })

  it('keeps both databases closed on a reopen check when a confirmation email that the plan selected changed or went, and reads only its fingerprint', async () => {
    const passed =
      'Reopen check passed: the frozen source holds the privacy records that the replay cleared\n'
    // A new reader asked to subscribe after the snapshot, and the request queued its confirmation
    // email, which the plan selects by the inventory's facts and carries with the reader's consent.
    const queued = {
      type: 'email.subscription-confirm',
      subscriber: 'subscriber-2',
      consent: 'consent-2',
    } as const satisfies OutboxFixture
    const arrived = (outbox: Readonly<Record<string, OutboxFixture>>): PrivacyDatabase => ({
      ...confirmedReader,
      subscribers: {
        ...confirmedReader.subscribers,
        'subscriber-2': { status: 'pending', email: 'new-reader@example.test' },
      },
      consents: { ...confirmedReader.consents, 'consent-2': { subscriber: 'subscriber-2' } },
      events: {
        ...confirmedReader.events,
        'event-4': {
          subscriber: 'subscriber-2',
          type: 'confirmation-requested',
          consent: 'consent-2',
        },
      },
      outbox,
    })
    const inventoried = arrived({ 'outbox-1': queued })
    // The frozen source as the inventory read it: the check passes. It plans nothing, so its read
    // of the frozen source wants no row, and it watches the email: the read gives its fingerprint
    // alone, with those of the privacy records, never the row itself.
    const check = await reconcile(inventoried, confirmedReader, { check: true })
    expect(check.summary).toBe(passed)
    expect(check.files.planned).toBe('')
    expect(check.files.watched).toBe('outbox_events\t["outbox-1"]\n')
    expect(check.files['current.sql']).toContain(
      [
        'WITH wanted (table_name, row_key, action) AS (',
        '  SELECT NULL::text, NULL::text, NULL::text WHERE false',
        '), watched (table_name, row_key) AS (',
        '  VALUES',
        `    ('outbox_events', '["outbox-1"]')`,
        '), found AS (',
      ].join('\n'),
    )
    expect(check.reads).toEqual(['magazine-new', 'magazine-old', 'magazine-old.current'])

    // After the plan, a writer that the lockout missed sends the email, so that its delivery state
    // changes, or deletes it. The four subscriber tables stay as the inventory read them. A plan on
    // the same inventory keeps both databases closed, and so does the check.
    const stopped = [
      'stop: outbox_events ["outbox-1"]: not as the inventory read it in the frozen source',
      `${closed}the frozen source changed after the inventory`,
      '',
    ].join('\n')
    for (const frozen of [
      arrived({ 'outbox-1': { ...queued, status: 'completed' } }),
      arrived({}),
    ]) {
      const [planned, checked] = await Promise.all([
        reconcile(inventoried, confirmedReader, { frozen }),
        reconcile(inventoried, confirmedReader, { frozen, check: true }),
      ])
      expect(planned.summary).toBe(stopped)
      expect(planned.plan).toBeUndefined()
      expect(checked.summary).toBe(stopped)
      for (const run of [planned, checked]) {
        expect(shown(run)).not.toContain('new-reader@example.test')
        expect(shown(run)).not.toContain(hexadecimal('new-reader@example.test'))
      }
    }
  })

  it("stops when the two sides' tables differ in their columns", async () => {
    const run = await reconcile(
      { ...confirmedReader, tokens: {}, extraColumn: 'nickname|text' },
      confirmedReader,
    )
    expect(run.summary).toBe(
      [
        'stop: subscribers: its columns differ between the two sides',
        `${closed}the two sides' subscriber or outbox tables differ in their columns`,
        '',
      ].join('\n'),
    )
  })

  it.each([
    ['SIGHUP', 129],
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)(
    'removes the working files that hold rows when %s ends a run',
    async (signal, code) => {
      const root = await mkdtemp(path.join(tmpdir(), 'restore-reconcile-'))
      try {
        const services = path.join(root, 'services')
        await mkdir(services)
        // A new reader, whose row the plan reads from the frozen source.
        const frozen: PrivacyDatabase = {
          ...confirmedReader,
          subscribers: {
            ...confirmedReader.subscribers,
            'subscriber-2': { status: 'pending', email: 'new-reader@example.test' },
          },
          consents: { ...confirmedReader.consents, 'consent-2': { subscriber: 'subscriber-2' } },
          events: {
            ...confirmedReader.events,
            'event-4': {
              subscriber: 'subscriber-2',
              type: 'confirmation-requested',
              consent: 'consent-2',
            },
          },
        }
        for (const [service, name, database] of [
          ['magazine-old', 'damaged', frozen],
          ['magazine-new', 'restored', confirmedReader],
        ] as const) {
          await writeFile(
            path.join(services, service),
            `${privacyInventory(name, database).join('\n')}\n`,
          )
          await writeFile(
            path.join(services, `${service}.current`),
            `${currentRows(database, service === 'magazine-old').join('\n')}\n`,
          )
        }
        const listed = await runWithStandIn(
          inventoryScript,
          [path.join(root, 'inventory')],
          services,
        )
        const inventoryRun = /^Run directory: (.+)$/m.exec(listed.stdout)?.[1] ?? ''
        // The run reads the restored copy, then the frozen source, and waits in that read with its
        // rows on disk, in a process group of its own, so that the signal reaches its commands
        // too, as one from a terminal does.
        await writeFile(path.join(services, 'hold'), 'magazine-old')
        const child = spawn(
          'bash',
          ['-c', privacyStandIn, reconcileScript, inventoryRun, path.join(root, 'reconcile')],
          { env: { ...process.env, STAND_IN: services }, detached: true, stdio: 'ignore' },
        )
        const exited = new Promise<number | null>((resolve, reject) => {
          child.on('error', reject)
          child.on('close', (status) => {
            resolve(status)
          })
        })
        await waitForFile(path.join(services, 'held'))
        const [run = 'none'] = await readdir(path.join(root, 'reconcile'))
        const directory = path.join(root, 'reconcile', run)
        expect(await readFile(path.join(directory, 'source.current'), 'utf8')).toContain(
          hexadecimal('new-reader@example.test'),
        )
        if (child.pid === undefined) throw new Error('The reconciliation did not start')
        process.kill(-child.pid, signal)
        expect(await exited).toBe(code)
        const left = await readdir(directory)
        for (const working of ['source.current', 'contents.sql', 'plan.partial', 'plan.sql']) {
          expect(left).not.toContain(working)
        }
        // The run left no verdict.
        expect(left).not.toContain('summary.txt')
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it('documents the verdicts, and applies the plan to the restored copy only, in one transaction', async () => {
    const rollback = await readFile(runbookPath, 'utf8')
    const restore = markdownSection(rollback, 'Restore lost rows') ?? ''
    // Every stop names its reason; none points at a follow-up.
    expect(rollback).not.toMatch(/blog-0046\.9|escalate/)
    for (const verdict of [missingTable, reconcileVerdict, erasureContradicted]) {
      expect(restore).toContain(`\`${verdict}\``)
    }
    // A plan stops before it loads a row when the restored copy would log it, and the runbook
    // says to turn that logging off, never to go on.
    expect(restore).toContain(
      '`restore-reconcile: the restored copy would log the rows of the plan (<settings>); turn that logging off and apply the plan again`',
    )
    expect(restore).not.toMatch(/where you can, turn statement logging off/i)
    const apply = 'psql --dbname=service=magazine-new --no-psqlrc --variable=ON_ERROR_STOP=1'
    expect(continuedCommand(restore, apply)).toBe(
      `${apply} --single-transaction --quiet --tuples-only --no-align --file="$plan_run/plan.sql"`,
    )
    expect(restore).toContain('`Plan applied: <k> rows as planned`')
    expect(await readFile(reconcileScript, 'utf8')).toContain(
      "SELECT format('Plan applied: %s rows as planned'",
    )
    expect(restore).toContain('cmp "$plan_run/expected-report.txt" "$after_run/report.txt"')
    // The reopen check, with the pass line that the script prints.
    const reopenCheck = 'bash docs/deployment/runbooks/restore-reconcile.sh --reopen-check'
    expect(continuedCommand(restore, reopenCheck)).toBe(
      `${reopenCheck} "$cleared_run" "$private_dir/reconcile"`,
    )
    const passed =
      'Reopen check passed: the frozen source holds the privacy records that the replay cleared'
    expect(restore).toContain(`\`${passed}\``)
    expect(await readFile(reconcileScript, 'utf8')).toContain(`echo '${passed}' > summary.partial`)
  })

  it('names the class of each stop, and never points a source-side stop at the reopen', async () => {
    const rollback = await readFile(runbookPath, 'utf8')
    const restore = markdownSection(rollback, 'Restore lost rows') ?? ''
    const sourceSideTitle = '**Source-side stops: keep both databases closed.**'
    const otherTitle = '**Other stops: the damaged database may reopen.**'
    const sourceSide = restore.slice(restore.indexOf(sourceSideTitle), restore.indexOf(otherTitle))
    const other = restore.slice(restore.indexOf(otherTitle), restore.indexOf('\n9. '))
    expect(sourceSide.startsWith(sourceSideTitle)).toBe(true)
    expect(other.startsWith(otherTitle)).toBe(true)
    // A source-side stop keeps both databases closed until its records are resolved by hand:
    // nothing in its part of the runbook points at the reopen.
    expect(sourceSide).toContain(`\`${closed.trimEnd()}\``)
    expect(sourceSide).toMatch(/resolve by hand/i)
    expect(sourceSide).not.toMatch(/reopen|provider-exit\.md#6-freeze-the-old-provider/i)
    expect(other).toContain(`\`${mayReopen.trimEnd()}\``)
    expect(other).toContain(
      'reopen the damaged database as at the end of [step 6 of the provider exit](provider-exit.md#6-freeze-the-old-provider)',
    )
    // Step 1's offer to give up and reopen does not reach past a source-side stop either.
    expect(restore).toContain(
      'To give up instead, reopen it as at the end of that step 6, but never after a source-side stop of step 8',
    )
    // No stop reopens the damaged database by itself: each reopen, from step 7 on, needs the reopen
    // check right before it, with the lockout still in force.
    expect(other).toContain(
      'reopen the damaged database as at the end of [step 6 of the provider exit](provider-exit.md#6-freeze-the-old-provider), but only once the reopen check below passes, right before the reopen',
    )
    expect(other).toContain('**Reopen check.**')
    expect(other).toContain('**Keep the lockout in force.**')
    expect(other).toContain('items 6 and 7 of [step 6 of the provider exit]')
    expect(restore).toContain(
      'From the inventory of step 7 on, reopen it only once the reopen check of step 8 passes',
    )
    expect(restore).toContain('it may reopen once the reopen check of step 8 passes')
    // Each reason of the plan is listed under its class: only a restored copy that changed after
    // the inventory says nothing against the frozen source. A frozen source that changed after it
    // keeps both databases closed: the replay did not clear what it holds now.
    const script = await readFile(reconcileScript, 'utf8')
    const reasons = [...script.matchAll(/^ {4}(\d)\) echo (['"])(.+)\2 ;;$/gm)].map(
      ([, number = '', , text = '']) => ({ number, text: text.toLowerCase() }),
    )
    expect(reasons.map(({ number }) => number)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8'])
    expect(reasons.find(({ number }) => number === '8')?.text).toBe(
      'the frozen source changed after the inventory',
    )
    for (const { number, text } of reasons) {
      const [listed, unlisted] = number === '4' ? [other, sourceSide] : [sourceSide, other]
      expect(listed.toLowerCase()).toContain(text)
      expect(unlisted.toLowerCase()).not.toContain(text)
    }
    // The scripts name the same classes. Both of the inventory's stops are source-side, and the
    // plan lets the frozen source reopen only on reason 4 alone.
    const inventory = await readFile(inventoryScript, 'utf8')
    expect(inventory).not.toMatch(/STOP: |may reopen/)
    expect(inventory.match(/verdict=.STOP, keep both databases closed: /g)).toHaveLength(2)
    expect(script).toContain("class='the frozen source may reopen'")
    expect(script).toContain('[ "$number" = 4 ] || class=\'keep both databases closed\'')
    expect(script).toContain('echo "STOP, $class: $reasons"')
  })

  it.each(awkPrograms)('decides the same under %s', async (awk) => {
    const frozen: PrivacyDatabase = {
      ...erasedReader,
      subscribers: {
        ...erasedReader.subscribers,
        'subscriber-2': { status: 'pending', email: 'new-reader@example.test' },
      },
      consents: { ...erasedReader.consents, 'consent-2': { subscriber: 'subscriber-2' } },
      events: {
        ...erasedReader.events,
        'event-4': {
          subscriber: 'subscriber-2',
          type: 'confirmation-requested',
          consent: 'consent-2',
        },
      },
      tokens: {
        'token-3': { subscriber: 'subscriber-2', purpose: 'confirm', consent: 'consent-2' },
      },
      outbox: {
        'outbox-1': {
          type: 'email.subscription-confirm',
          subscriber: 'subscriber-2',
          consent: 'consent-2',
        },
      },
      tables: { articles: ['article-1', 'article-2'] },
    }
    const restored: PrivacyDatabase = { ...confirmedReader, tables: { articles: ['article-1'] } }
    const unexplained: PrivacyDatabase = {
      ...confirmedReader,
      consents: { 'consent-1': { subscriber: 'subscriber-1', version: 'v2' } },
      events: { 'event-1': confirmedReader.events['event-1'] },
    }
    // The plan names its own run directory in its first comment line.
    const comparable = (run: Reconciliation) => ({
      report: run.report,
      summary: run.summary,
      expected: run.expected,
      plan: run.plan?.replace(/^-- restore-reconcile plan run-\S+,/m, '-- restore-reconcile plan,'),
    })
    for (const [from, to] of [
      [frozen, restored],
      [unexplained, confirmedReader],
    ] as const) {
      const [reference, other] = await Promise.all([
        reconcile(from, to),
        reconcile(from, to, { awk }),
      ])
      expect(reference.summary).toMatch(/^(?:Plan ready|STOP)/m)
      expect(comparable(other)).toEqual(comparable(reference))
    }
    // The reopen check decides the same as well, whether it passes or stops, on a privacy record
    // or on the confirmation email that it watches.
    for (const now of [
      {},
      { frozen: { ...frozen, tokens: {} } },
      { frozen: { ...frozen, outbox: {} } },
    ]) {
      const [reference, other] = await Promise.all([
        reconcile(frozen, restored, { ...now, check: true }),
        reconcile(frozen, restored, { ...now, check: true, awk }),
      ])
      expect(reference.summary).toMatch(/^(?:Reopen check passed|STOP)/m)
      expect(other.summary).toBe(reference.summary)
    }
  })

  it('refuses an inventory without facts, and an inventory run that it cannot read', async () => {
    // An inventory from an earlier release prints no facts.
    const tables = { subscribers: ['subscriber-1'], subscription_events: ['event-1', 'event-2'] }
    const earlier = await reconcileLines({
      inventory: {
        'magazine-old': [
          ...inventoryLines('damaged', tables).slice(0, -1),
          'table|outbox_events',
          'table|subscriber_consents',
          'table|subscription_tokens',
          'end',
        ],
        'magazine-new': [
          ...inventoryLines('restored', { ...tables, subscription_events: ['event-1'] }).slice(
            0,
            -1,
          ),
          'table|outbox_events',
          'table|subscriber_consents',
          'table|subscription_tokens',
          'end',
        ],
      },
      current: { 'magazine-old': ['end'], 'magazine-new': ['end'] },
    })
    expect(earlier.report?.trimEnd().split('\n').at(-1)).toBe(reconcileVerdict)
    expect([earlier.status, earlier.stdout, earlier.stderr]).toEqual([
      1,
      '',
      'restore-reconcile: the source inventory records no facts; run this release of restore-inventory.sh again\n',
    ])
    // An inventory whose events lack their place in the history, which this release orders them
    // by, is from another release.
    const withoutPlaces = (lines: readonly string[]) =>
      lines.map((line) =>
        line.startsWith('fact|subscription_events|')
          ? line.split('\t').slice(0, -1).join('\t')
          : line,
      )
    const exportedLater: PrivacyDatabase = {
      ...confirmedReader,
      events: {
        ...confirmedReader.events,
        'event-3': { subscriber: 'subscriber-1', type: 'exported' },
      },
    }
    const other = await reconcileLines({
      inventory: {
        'magazine-old': withoutPlaces(privacyInventory('damaged', exportedLater)),
        'magazine-new': withoutPlaces(privacyInventory('restored', confirmedReader)),
      },
      current: { 'magazine-old': ['end'], 'magazine-new': ['end'] },
    })
    expect(other.report?.trimEnd().split('\n').at(-1)).toBe(reconcileVerdict)
    expect([other.status, other.stdout, other.stderr]).toEqual([
      1,
      '',
      'restore-reconcile: the source inventory lacks the facts of this release; run this release of restore-inventory.sh again\n',
    ])
    // So is an inventory whose tokens lack the place of their issue in the history, which this
    // release places them by.
    const withoutIssues = (lines: readonly string[]) =>
      lines.map((line) =>
        line.startsWith('fact|subscription_tokens|')
          ? line.split('\t').slice(0, -2).join('\t')
          : line,
      )
    const unplaced = await reconcileLines({
      inventory: {
        'magazine-old': withoutIssues(privacyInventory('damaged', exportedLater)),
        'magazine-new': withoutIssues(privacyInventory('restored', confirmedReader)),
      },
      current: { 'magazine-old': ['end'], 'magazine-new': ['end'] },
    })
    expect(unplaced.report?.trimEnd().split('\n').at(-1)).toBe(reconcileVerdict)
    expect([unplaced.status, unplaced.stdout, unplaced.stderr]).toEqual([
      1,
      '',
      'restore-reconcile: the source inventory lacks the facts of this release; run this release of restore-inventory.sh again\n',
    ])
    // So is an inventory whose tokens lack how long they were issued for, or whose confirmation
    // emails lack the subscriber of their payload and their fingerprint, which this release checks.
    const withoutLast = (table: string, count: number) => (lines: readonly string[]) =>
      lines.map((line) =>
        line.startsWith(`fact|${table}|`) ? line.split('\t').slice(0, -count).join('\t') : line,
      )
    const queuedLater: PrivacyDatabase = {
      ...exportedLater,
      outbox: {
        'outbox-1': {
          type: 'email.subscription-confirm',
          subscriber: 'subscriber-1',
          consent: 'consent-1',
        },
      },
    }
    for (const earlier of [
      withoutLast('subscription_tokens', 1),
      withoutLast('outbox_events', 2),
    ]) {
      const run = await reconcileLines({
        inventory: {
          'magazine-old': earlier(privacyInventory('damaged', queuedLater)),
          'magazine-new': earlier(privacyInventory('restored', confirmedReader)),
        },
        current: { 'magazine-old': ['end'], 'magazine-new': ['end'] },
      })
      expect(run.report?.trimEnd().split('\n').at(-1)).toBe(reconcileVerdict)
      expect([run.status, run.stdout, run.stderr]).toEqual([
        1,
        '',
        'restore-reconcile: the source inventory lacks the facts of this release; run this release of restore-inventory.sh again\n',
      ])
    }
    const root = await mkdtemp(path.join(tmpdir(), 'restore-reconcile-'))
    try {
      const missing = await runWithStandIn(
        reconcileScript,
        [path.join(root, 'none'), path.join(root, 'reconcile')],
        root,
      )
      expect([missing.status, missing.stdout, missing.stderr]).toEqual([
        1,
        '',
        'restore-reconcile: the inventory run directory has no report.txt\n',
      ])
      expect(existsSync(path.join(root, 'reconcile'))).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

/** The script that the provider-exit media check feeds to bash: its heredoc body. */
async function mediaCheckScript(): Promise<string> {
  const exit = await readFile(providerExitPath, 'utf8')
  const block = codeBlocks('provider-exit.md', exit).find(({ lines }) =>
    lines.some((line) => line.includes('media check passed')),
  )
  if (!block) throw new Error('provider-exit.md has no media check block')
  const start = block.lines.findIndex((line) => line.endsWith("<<'EOF'"))
  const end = block.lines.lastIndexOf('EOF')
  if (start === -1 || end <= start) throw new Error('the media check block has no heredoc script')
  return `${block.lines.slice(start + 1, end).join('\n')}\n`
}

/**
 * Stand-ins for psql and rclone. psql prints $STAND_IN/expected, or the number of its lines for the
 * count query; rclone prints $STAND_IN/<bucket name after the colon>. A run with HOLD set waits in
 * its count query, after both lists are written, until $STAND_IN/hold is gone, and leaves
 * $STAND_IN/held, so that a test can run another check in between.
 */
const mediaStandIns = [
  'psql() {',
  '  case "$*" in',
  '    *"count(*)"*)',
  '      if [ -n "${HOLD:-}" ]; then',
  '        : > "$STAND_IN/held"',
  '        for _ in $(seq 200); do [ -e "$STAND_IN/hold" ] || break; sleep 0.02; done',
  '      fi',
  '      wc -l < "$STAND_IN/expected" | tr -d " " ;;',
  '    *) cat "$STAND_IN/expected" ;;',
  '  esac',
  '}',
  'rclone() { cat "$STAND_IN/${4#*:}"; }',
  'export -f psql rclone',
  'exec bash -euo pipefail "$0" "$1" "$2"',
].join('\n')

interface MediaRun {
  readonly status: number | null
  readonly stdout: string
}

/** Runs the media check `script` on `privateDir` and `bucket`, with the stand-ins of `standIn`. */
async function startMediaCheck(
  script: string,
  standIn: string,
  privateDir: string,
  bucket: string,
  hold: boolean,
): Promise<MediaRun> {
  const file = path.join(standIn, `check-${randomBytes(4).toString('hex')}.sh`)
  await writeFile(file, script)
  const child = spawn('bash', ['-c', mediaStandIns, file, privateDir, bucket], {
    env: { ...process.env, STAND_IN: standIn, ...(hold ? { HOLD: '1' } : {}) },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk
  })
  child.stderr.resume()
  const status = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', resolve)
  })
  return { status, stdout }
}

describe('media check', () => {
  const sha = (text: string) => createHash('sha256').update(text).digest('hex')
  const original = (key: string) => `${sha(key)}  ${key}`

  it('keeps an incomplete bucket failing while a check of a complete bucket runs in the same directory', async () => {
    const script = await mediaCheckScript()
    const root = await mkdtemp(path.join(tmpdir(), 'media-check-'))
    try {
      const standIn = path.join(root, 'stand-in')
      const privateDir = path.join(root, 'private')
      await mkdir(standIn)
      await mkdir(privateDir)
      const expected = ['originals/a.jpg', 'originals/b.jpg'].map(original)
      await writeFile(path.join(standIn, 'expected'), `${expected.join('\n')}\n`)
      await writeFile(path.join(standIn, 'complete'), `${expected.join('\n')}\n`)
      await writeFile(path.join(standIn, 'incomplete'), `${expected[0]}\n`)

      const alone = await startMediaCheck(script, standIn, privateDir, 'new:incomplete', false)
      expect(alone.status).not.toBe(0)
      expect(alone.stdout).not.toContain('media check passed')

      await writeFile(path.join(standIn, 'hold'), '')
      const held = startMediaCheck(script, standIn, privateDir, 'new:incomplete', true)
      await waitForFile(path.join(standIn, 'held'))
      const other = await startMediaCheck(script, standIn, privateDir, 'new:complete', false)
      expect(other.status).toBe(0)
      expect(other.stdout).toContain('media check passed: 2 originals')
      await rm(path.join(standIn, 'hold'))
      const first = await held

      expect(first.status).not.toBe(0)
      expect(first.stdout).not.toContain('media check passed')
      const directories = [first.stdout, other.stdout].map(
        (out) => /^media check files: (.+)$/m.exec(out)?.[1],
      )
      expect(directories.every((directory) => directory?.startsWith(`${privateDir}/`))).toBe(true)
      expect(directories[0]).not.toBe(directories[1])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

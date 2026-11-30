import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { readContentMigrations } from '../../src/server/database/migrations'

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

describe('restore inventory', () => {
  const escalate = 'escalate: see blog-0046.9'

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
      }),
      'magazine-new': inventoryLines('restored', {
        article_authors: ['byline-1'],
        articles: ['article-1'],
      }),
    })
    expect(run.status).toBe(0)
    expect(run.report).toBe(
      [
        'missing in the restored copy: retired_table',
        'missing in the frozen source: article_authors',
        'only in the frozen source: articles ["article-2"]',
        `STOP: a table is missing on one side; ${escalate}`,
        '',
      ].join('\n'),
    )
  })

  it('stops on a subscriber row in either direction, and on an erasure that differs', async () => {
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
      [
        'only in the frozen source: subscription_events ["event-2"]',
        `STOP: the frozen source has subscriber rows that the restored copy lacks; ${escalate}`,
        '',
      ].join('\n'),
    )
    const removed = await runInventory({
      'magazine-old': inventoryLines('damaged', history(['event-1'], [])),
      'magazine-new': inventoryLines('restored', history(['event-1'], ['token-1'])),
    })
    expect(removed.report).toBe(
      [
        'only in the restored copy: subscription_tokens ["token-1"]',
        `STOP: a privacy or erasure record differs between the two sides; ${escalate}`,
        '',
      ].join('\n'),
    )
    const erased = await runInventory({
      'magazine-old': inventoryLines('damaged', history(['event-1'], []), ['subscriber-1']),
      'magazine-new': inventoryLines('restored', history(['event-1'], [])),
    })
    expect(erased.report).toBe(
      [
        'erased only in the frozen source: subscribers ["subscriber-1"]',
        `STOP: a privacy or erasure record differs between the two sides; ${escalate}`,
        '',
      ].join('\n'),
    )
  })

  it('stops on a privacy record whose contents differ under the same key', async () => {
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
        `STOP: a privacy or erasure record differs between the two sides; ${escalate}`,
        '',
      ].join('\n'),
    )
    expect(version.report).toBe(
      [
        'differs between the two sides: subscriber_consents ["consent-2"]',
        `STOP: a privacy or erasure record differs between the two sides; ${escalate}`,
        '',
      ].join('\n'),
    )
  })

  it('keeps each verdict to its own run when two runs overlap in one directory', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'restore-inventory-'))
    try {
      const output = path.join(root, 'inventory')
      // The first run must stop: the frozen source has a subscription event that the copy lacks.
      const first = await standInServices(root, 'first', {
        'magazine-old': inventoryLines('damaged', { subscription_events: ['event-1', 'event-2'] }),
        'magazine-new': inventoryLines('restored', { subscription_events: ['event-1'] }),
      })
      // The second run compares two other databases, which hold the same rows.
      const second = await standInServices(root, 'second', {
        'magazine-old': inventoryLines('damaged-twin', { subscription_events: ['event-1'] }),
        'magazine-new': inventoryLines('restored-twin', { subscription_events: ['event-1'] }),
      })
      // The first run reads the frozen source, then waits for its copy while the second runs.
      await writeFile(path.join(first, 'hold'), '')
      const running = startInventory(first, output)
      await waitForFile(path.join(first, 'held'))
      const overlapping = await startInventory(second, output)
      await rm(path.join(first, 'hold'))
      const held = await running

      const verdict = (run: InventoryRun) => run.stdout.trimEnd().split('\n').at(-1)
      expect([verdict(held), verdict(overlapping)]).toEqual([
        `STOP: the frozen source has subscriber rows that the restored copy lacks; ${escalate}`,
        'Inventory complete. Rows to account for: 0',
      ])
      expect([held.status, overlapping.status]).toEqual([0, 0])
      expect(held.report).toBe(
        [
          'only in the frozen source: subscription_events ["event-2"]',
          `STOP: the frozen source has subscriber rows that the restored copy lacks; ${escalate}`,
          '',
        ].join('\n'),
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

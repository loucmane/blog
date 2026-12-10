import fs from 'node:fs'
import path from 'node:path'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import {
  createDesignLabRegistry,
  defineDesignLabDirection,
  DesignLabDirectionError,
} from './contract'
import {
  designLabDirectionFromPath,
  designLabNewStoryHref,
  designLabStoryHref,
  groupDesignLabDirections,
} from './navigation'
import { designLabRegistry } from './registry'
import type { DesignLabDirection, DesignLabDirectionDefinition, DesignLabViewProps } from './types'

const sourceRoot = path.join(process.cwd(), 'packages/web/src')
const labRoot = path.join(sourceRoot, 'design-lab')
const labRoutes = path.join(sourceRoot, 'app/owner/(workspace)/design-lab')

function View(_props: DesignLabViewProps) {
  return null
}

function definition(
  overrides: Partial<Record<string, unknown>> = {},
): DesignLabDirectionDefinition {
  return {
    id: 'sample',
    metadata: {
      character: 'Paper and ink.',
      collection: 'Round 9 · Samples',
      name: 'Sample',
      order: 'S1',
      ownerFit: 'Suits a test.',
      risk: 'Only a test.',
      signature: 'A sample edge.',
      thesis: 'A direction used to check the contract.',
    },
    views: { write: View },
    ...overrides,
  } as DesignLabDirectionDefinition
}

function withMetadata(changes: Record<string, unknown>) {
  return definition({ metadata: { ...definition().metadata, ...changes } })
}

/** Metadata built by a class: every field is its own, but the record is not a plain object. */
class MetadataRecord {
  constructor(fields: object) {
    Object.assign(this, fields)
  }
}

/**
 * Calls `run` while `Object.prototype` carries one extra field, as after prototype pollution, and
 * removes the field before returning. Nothing else runs while the field is there.
 */
function withInheritedField<T>(field: string, value: unknown, run: () => T): T {
  Object.defineProperty(Object.prototype, field, { configurable: true, value, writable: true })
  try {
    return run()
  } finally {
    delete (Object.prototype as Record<string, unknown>)[field]
  }
}

/**
 * Runs the contract while `Object.prototype` carries one extra field, and returns the direction or
 * what it threw.
 */
function defineWithInheritedField(
  field: string,
  value: unknown,
  input: unknown,
): { readonly direction: DesignLabDirection | null; readonly error: unknown } {
  return withInheritedField(field, value, () => {
    try {
      return {
        direction: defineDesignLabDirection(input as DesignLabDirectionDefinition),
        error: null,
      }
    } catch (error) {
      return { direction: null, error }
    }
  })
}

function sources(directory: string): { readonly file: string; readonly source: string }[] {
  const found: { file: string; source: string }[] = []
  const visit = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name)
      if (entry.isDirectory()) visit(absolute)
      else if (/\.(?:[cm]?[jt]sx?)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
        found.push({
          file: path.relative(process.cwd(), absolute),
          source: fs.readFileSync(absolute, 'utf8'),
        })
      }
    }
  }
  visit(directory)
  return found
}

function moduleSpecifiers(
  source: string,
  file: string,
): { specifier: string; typeOnly: boolean }[] {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const specifiers: { specifier: string; typeOnly: boolean }[] = []
  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const typeOnly = ts.isImportDeclaration(node)
        ? Boolean(node.importClause?.isTypeOnly)
        : node.isTypeOnly
      specifiers.push({ specifier: node.moduleSpecifier.text, typeOnly })
    }
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      specifiers.push({ specifier: node.arguments[0].text, typeOnly: false })
    }
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  return specifiers
}

/** Browser APIs that fetch, store, or stream data. A direction view uses none of them. */
function dataAccess(source: string, file: string): string[] {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const forbidden = new Set([
    'EventSource',
    'XMLHttpRequest',
    'WebSocket',
    'caches',
    'cookieStore',
    'fetch',
    'indexedDB',
    'localStorage',
    'sendBeacon',
    'sessionStorage',
  ])
  const found: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) && forbidden.has(node.text)) found.push(`${file}: ${node.text}`)
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  return found
}

describe('design-lab direction contract', () => {
  it('accepts a complete direction and freezes it with its views in lab order', () => {
    const direction = defineDesignLabDirection(
      definition({ views: { reader: View, write: View, desk: View } }),
    )

    expect(direction.viewOrder).toEqual(['desk', 'write', 'reader'])
    expect(Object.isFrozen(direction)).toBe(true)
    expect(Object.isFrozen(direction.metadata)).toBe(true)
    expect(Object.isFrozen(direction.views)).toBe(true)
    expect(Object.isFrozen(direction.viewOrder)).toBe(true)
    expect(defineDesignLabDirection(direction)).toBe(direction)
  })

  it('trims metadata', () => {
    expect(defineDesignLabDirection(withMetadata({ name: '  Sample  ' })).metadata.name).toBe(
      'Sample',
    )
  })

  it.each([
    ['Folio'],
    ['folio_two'],
    ['1folio'],
    ['-folio'],
    ['folio-'],
    ['folio--two'],
    [''],
    ['a'.repeat(49)],
    [42],
    [undefined],
  ])('rejects the id %j', (id) => {
    expect(() => defineDesignLabDirection(definition({ id }))).toThrow(DesignLabDirectionError)
  })

  it.each([
    ['character'],
    ['collection'],
    ['name'],
    ['order'],
    ['ownerFit'],
    ['risk'],
    ['signature'],
    ['thesis'],
  ])('rejects metadata without %s', (field) => {
    const metadata: Record<string, unknown> = { ...definition().metadata }
    delete metadata[field]
    expect(() => defineDesignLabDirection(definition({ metadata }))).toThrow(
      `metadata.${field} must be a non-empty string`,
    )
  })

  it.each([
    [{ name: '   ' }, 'metadata.name must be a non-empty string'],
    [{ thesis: 7 }, 'metadata.thesis must be a non-empty string'],
    [{ signature: 'Two\nlines' }, 'metadata.signature must be one line'],
    [{ name: 'N'.repeat(49) }, 'metadata.name must be at most 48 characters'],
    [{ thesis: 'T'.repeat(181) }, 'metadata.thesis must be at most 180 characters'],
    [{ mood: 'Calm' }, 'unknown metadata field "mood"'],
  ])('rejects incomplete or unknown metadata %j', (changes, message) => {
    expect(() => defineDesignLabDirection(withMetadata(changes))).toThrow(message)
  })

  it('rejects metadata that is not an object', () => {
    expect(() => defineDesignLabDirection(definition({ metadata: null }))).toThrow(
      'metadata must be a plain object',
    )
  })

  it.each([
    [
      'metadata that only inherits its fields',
      definition({ metadata: Object.create(definition().metadata) }),
      'metadata must be a plain object',
    ],
    [
      'views that only inherit the write view',
      definition({ views: Object.create({ write: View }) }),
      'views must be a plain object',
    ],
    [
      'a direction that only inherits its fields',
      Object.create(definition()),
      'A design-lab direction must be a plain object',
    ],
    [
      'metadata built by a class',
      definition({ metadata: new MetadataRecord(definition().metadata) }),
      'metadata must be a plain object',
    ],
    ['views given as an array', definition({ views: [View] }), 'views must be a plain object'],
  ])('rejects %s', (_case, input, message) => {
    expect(() => defineDesignLabDirection(input as DesignLabDirectionDefinition)).toThrow(message)
  })

  it('accepts null-prototype records that hold every field themselves', () => {
    const metadata = Object.assign(Object.create(null) as object, definition().metadata)
    const views = Object.assign(Object.create(null) as object, { write: View })
    const direction = defineDesignLabDirection(definition({ metadata, views }))

    expect(direction.metadata.name).toBe('Sample')
    expect(direction.viewOrder).toEqual(['write'])
  })

  it('treats a field inherited from Object.prototype as missing', () => {
    const withoutThesis: Record<string, unknown> = { ...definition().metadata }
    delete withoutThesis.thesis

    const metadata = defineWithInheritedField(
      'thesis',
      'An inherited thesis.',
      definition({ metadata: withoutThesis }),
    )
    expect(metadata.error).toBeInstanceOf(DesignLabDirectionError)
    expect((metadata.error as Error).message).toContain(
      'metadata.thesis must be a non-empty string',
    )

    const write = defineWithInheritedField('write', View, definition({ views: {} }))
    expect(write.error).toBeInstanceOf(DesignLabDirectionError)
    expect((write.error as Error).message).toContain('the direction must provide a write view')

    // An optional view that is only inherited is left out, not drawn.
    const desk = defineWithInheritedField('desk', View, definition())
    expect(desk.error).toBeNull()
    expect(desk.direction?.viewOrder).toEqual(['write'])
    expect(Object.hasOwn(desk.direction?.views ?? {}, 'desk')).toBe(false)

    for (const field of ['desk', 'thesis', 'write']) {
      expect(Object.hasOwn(Object.prototype, field)).toBe(false)
    }
  })

  it.each(['desk', 'reader'] as const)(
    'never looks up an inherited %s view, even in a direction validated before it was inherited',
    (view) => {
      function InheritedView(_props: DesignLabViewProps) {
        return null
      }
      // The registry validated its control, which draws only write, when this file loaded. Each
      // lookup runs while every object still inherits the view.
      const lookups = withInheritedField(view, InheritedView, () =>
        [defineDesignLabDirection(definition()), designLabRegistry.control].map((direction) => ({
          found: direction.views[view],
          inherited: view in direction.views,
          viewOrder: [...direction.viewOrder],
        })),
      )

      expect(lookups).toEqual([
        { found: undefined, inherited: false, viewOrder: ['write'] },
        { found: undefined, inherited: false, viewOrder: ['write'] },
      ])
      expect(Object.getPrototypeOf(designLabRegistry.control.views)).toBeNull()
      expect(Object.isFrozen(designLabRegistry.control.views)).toBe(true)
      expect(Object.hasOwn(Object.prototype, view)).toBe(false)
    },
  )

  it.each([
    [{}, 'must provide a write view'],
    [{ desk: View, reader: View }, 'must provide a write view'],
    [{ write: 'FolioWrite' }, 'the write view must be a function component'],
    [{ desk: {}, write: View }, 'the desk view must be a function component'],
    [{ grid: View, write: View }, 'unknown view "grid"'],
    [null, 'views must be a plain object'],
  ])('rejects missing, unknown, or invalid views %#', (views, message) => {
    expect(() => defineDesignLabDirection(definition({ views }))).toThrow(message)
  })

  it('rejects unknown direction fields', () => {
    expect(() => defineDesignLabDirection(definition({ styles: '.x {}' }))).toThrow(
      'unknown direction field "styles"',
    )
  })

  it('rejects an empty registry, a duplicate id or name, and an unregistered control', () => {
    expect(() => createDesignLabRegistry({ controlId: 'sample', directions: [] })).toThrow(
      'at least one direction',
    )
    expect(() =>
      createDesignLabRegistry({ controlId: 'sample', directions: [definition(), definition()] }),
    ).toThrow('"sample" is registered twice')
    expect(() =>
      createDesignLabRegistry({
        controlId: 'sample',
        directions: [definition(), definition({ id: 'other' })],
      }),
    ).toThrow('name "Sample" is already used by "sample"')
    expect(() =>
      createDesignLabRegistry({ controlId: 'missing', directions: [definition()] }),
    ).toThrow('The control direction "missing" is not registered')
  })

  it('finds directions and wraps neighbours at both ends', () => {
    const registry = createDesignLabRegistry({
      controlId: 'one',
      directions: [
        definition({ id: 'one', metadata: { ...definition().metadata, name: 'One' } }),
        definition({ id: 'two', metadata: { ...definition().metadata, name: 'Two' } }),
        definition({ id: 'three', metadata: { ...definition().metadata, name: 'Three' } }),
      ],
    })

    expect(registry.control.id).toBe('one')
    expect(registry.find('two')?.id).toBe('two')
    expect(registry.find('four')).toBeNull()
    expect(registry.find(null)).toBeNull()
    expect(registry.neighbours('one')).toMatchObject({
      next: { id: 'two' },
      position: 1,
      previous: { id: 'three' },
      total: 3,
    })
    expect(registry.neighbours('three')).toMatchObject({ next: { id: 'one' }, position: 3 })
    expect(() => registry.neighbours('four')).toThrow('"four" is not registered')
  })
})

describe('registered design-lab directions', () => {
  it('registers the current workspace as the control, then Folio, Contact, and Halo', () => {
    expect(designLabRegistry.control.id).toBe('current-workspace')
    expect(designLabRegistry.directions.map(({ id }) => id)).toEqual([
      'current-workspace',
      'folio',
      'contact',
      'halo',
    ])
    expect(designLabRegistry.control.viewOrder).toEqual(['write'])
    expect(designLabRegistry.find('folio')?.viewOrder).toEqual(['desk', 'write', 'reader'])
    expect(designLabRegistry.find('folio')?.metadata).toMatchObject({
      collection: 'Round 4 · Finalists',
      name: 'Folio',
      order: 'D1',
    })
  })

  it('groups directions by collection in registry order', () => {
    expect(
      groupDesignLabDirections(designLabRegistry.directions).map(({ directions, label }) => [
        label,
        directions.map(({ id }) => id),
      ]),
    ).toEqual([
      ['Control', ['current-workspace']],
      ['Round 4 · Finalists', ['folio', 'contact', 'halo']],
    ])
  })

  it('keeps the direction in the URL and reads it back', () => {
    expect(designLabNewStoryHref('folio')).toBe('/owner/design-lab/folio/stories/new')
    expect(designLabStoryHref('folio', 'article-1')).toBe(
      '/owner/design-lab/folio/stories/article-1',
    )
    expect(designLabDirectionFromPath('/owner/design-lab/folio/stories/article-1')).toBe('folio')
    expect(designLabDirectionFromPath('/owner/design-lab/current-workspace/stories/new')).toBe(
      'current-workspace',
    )
    expect(designLabDirectionFromPath('/owner/design-lab')).toBeNull()
    expect(designLabDirectionFromPath('/owner/stories/article-1')).toBeNull()
    expect(designLabDirectionFromPath(null)).toBeNull()
  })

  it('keeps direction views to presentation: no fetching, storage, routing, or server code', () => {
    const directionSources = sources(path.join(labRoot, 'directions'))
    expect(directionSources.length).toBeGreaterThan(0)
    expect(directionSources.flatMap(({ file, source }) => dataAccess(source, file))).toEqual([])
    const imports = directionSources.flatMap(({ file, source }) =>
      moduleSpecifiers(source, file)
        .filter(
          ({ specifier, typeOnly }) =>
            specifier === 'next/navigation' ||
            specifier === 'next/headers' ||
            (specifier.startsWith('@/server/') && !typeOnly),
        )
        .map(({ specifier }) => `${file}: ${specifier}`),
    )
    expect(imports).toEqual([])
  })

  it('loads lab code and styles only on design-lab routes', () => {
    const outside = sources(sourceRoot).filter(
      ({ file }) =>
        !path.resolve(file).startsWith(labRoot + path.sep) &&
        !path.resolve(file).startsWith(labRoutes + path.sep),
    )
    expect(outside.length).toBeGreaterThan(0)
    expect(
      outside.flatMap(({ file, source }) =>
        moduleSpecifiers(source, file)
          .filter(({ specifier }) => specifier.includes('design-lab'))
          .map(({ specifier }) => `${file}: ${specifier}`),
      ),
    ).toEqual([])
    const globalCss = fs.readFileSync(path.join(sourceRoot, 'app/globals.css'), 'utf8')
    expect(globalCss).not.toMatch(/design-lab|folio/i)
  })
})

import type {
  DesignLabDirection,
  DesignLabDirectionDefinition,
  DesignLabDirectionMetadata,
  DesignLabDirectionViews,
  DesignLabRegistry,
  DesignLabView,
  DesignLabViewComponent,
} from './types'

/*
 * The design-lab direction contract. It fails closed: a direction with an invalid id, incomplete or
 * unknown metadata, a missing or unknown view, or a view that is not a component is rejected when
 * the registry loads, so the lab never renders half a direction. The direction, its metadata, and
 * its views must be plain records that hold every required field themselves: a field inherited
 * through a prototype counts as missing. Directions are presentation only; the shared editor
 * controller owns the story (see README.md).
 */

export class DesignLabDirectionError extends TypeError {
  constructor(message: string) {
    super(message)
    this.name = 'DesignLabDirectionError'
  }
}

/** Every view in lab order. Only `write` is required. */
export const designLabViews = [
  'desk',
  'write',
  'reader',
] as const satisfies readonly DesignLabView[]
export const requiredDesignLabViews = ['write'] as const satisfies readonly DesignLabView[]

const directionIdPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
const maxIdLength = 48

/** Each metadata field and its longest allowed length. The type keeps the list complete. */
const metadataLimits = {
  character: 200,
  collection: 60,
  name: 48,
  order: 12,
  ownerFit: 200,
  risk: 200,
  signature: 200,
  thesis: 180,
} as const satisfies Record<keyof DesignLabDirectionMetadata, number>
const metadataFields = Object.keys(metadataLimits) as (keyof DesignLabDirectionMetadata)[]
const definitionFields = ['id', 'metadata', 'views'] as const

function fail(id: string, problem: string): never {
  throw new DesignLabDirectionError(`Design-lab direction "${id}": ${problem}`)
}

/**
 * An object literal or a null-prototype record. An array, a class instance, or an object made with
 * `Object.create(other)` is not one.
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * A field the record holds itself. A value inherited from a prototype, even `Object.prototype`,
 * reads as missing, so the check fails closed.
 */
function ownField(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined
}

function requireKnownKeys(
  id: string,
  what: string,
  value: Record<string, unknown>,
  known: readonly string[],
) {
  for (const key of Object.keys(value)) {
    if (!known.includes(key)) fail(id, `unknown ${what} "${key}"; use only ${known.join(', ')}.`)
  }
}

function requireMetadata(id: string, metadata: unknown): DesignLabDirectionMetadata {
  if (!isPlainRecord(metadata)) fail(id, 'metadata must be a plain object.')
  requireKnownKeys(id, 'metadata field', metadata, metadataFields)
  const checked: Partial<Record<keyof DesignLabDirectionMetadata, string>> = {}
  for (const field of metadataFields) {
    const value = ownField(metadata, field)
    const text = typeof value === 'string' ? value.trim() : ''
    if (!text) fail(id, `metadata.${field} must be a non-empty string.`)
    if (/[\r\n]/.test(text)) fail(id, `metadata.${field} must be one line.`)
    if (text.length > metadataLimits[field]) {
      fail(id, `metadata.${field} must be at most ${metadataLimits[field]} characters.`)
    }
    checked[field] = text
  }
  return Object.freeze(checked as DesignLabDirectionMetadata)
}

function requireViews(id: string, views: unknown): DesignLabDirectionViews {
  if (!isPlainRecord(views)) fail(id, 'views must be a plain object.')
  requireKnownKeys(id, 'view', views, designLabViews)
  for (const view of requiredDesignLabViews) {
    if (ownField(views, view) === undefined) fail(id, `the direction must provide a ${view} view.`)
  }
  // No prototype, so a lookup finds only the views checked here, never one inherited from a
  // prototype, even a polluted `Object.prototype`.
  const checked = Object.create(null) as Partial<Record<DesignLabView, DesignLabViewComponent>>
  for (const view of designLabViews) {
    const component = ownField(views, view)
    if (component === undefined) continue
    if (typeof component !== 'function') {
      fail(id, `the ${view} view must be a function component.`)
    }
    checked[view] = component as DesignLabViewComponent
  }
  return Object.freeze(checked as DesignLabDirectionViews)
}

// Only frozen outputs enter this map. Mutable caller definitions are always validated afresh.
const validatedDirections = new WeakMap<DesignLabDirectionDefinition, DesignLabDirection>()

/** Validates a direction and freezes it. Throws a `DesignLabDirectionError` on the first problem. */
export function defineDesignLabDirection(
  definition: DesignLabDirectionDefinition,
): DesignLabDirection {
  const validated = validatedDirections.get(definition)
  if (validated) return validated
  const input: unknown = definition
  if (!isPlainRecord(input)) {
    throw new DesignLabDirectionError('A design-lab direction must be a plain object.')
  }
  const id = ownField(input, 'id')
  if (typeof id !== 'string' || id.length > maxIdLength || !directionIdPattern.test(id)) {
    throw new DesignLabDirectionError(
      `Design-lab direction id ${JSON.stringify(id)} must be short lowercase kebab-case, such as "folio".`,
    )
  }
  requireKnownKeys(id, 'direction field', input, definitionFields)
  const metadata = requireMetadata(id, ownField(input, 'metadata'))
  const views = requireViews(id, ownField(input, 'views'))
  const direction: DesignLabDirection = Object.freeze({
    id,
    metadata,
    viewOrder: Object.freeze(designLabViews.filter((view) => Object.hasOwn(views, view))),
    views,
  })
  validatedDirections.set(direction, direction)
  return direction
}

/**
 * Registers directions in lab order. Fails fast on an invalid direction, a duplicate id or name, an
 * empty list, or a control that is not registered.
 */
export function createDesignLabRegistry(input: {
  readonly controlId: string
  readonly directions: readonly DesignLabDirectionDefinition[]
}): DesignLabRegistry {
  if (input.directions.length === 0) {
    throw new DesignLabDirectionError('The design lab needs at least one direction.')
  }
  const byId = new Map<string, DesignLabDirection>()
  const idsByName = new Map<string, string>()
  for (const definition of input.directions) {
    const direction = defineDesignLabDirection(definition)
    if (byId.has(direction.id)) {
      throw new DesignLabDirectionError(
        `Design-lab direction "${direction.id}" is registered twice.`,
      )
    }
    const name = direction.metadata.name.toLowerCase()
    const sameName = idsByName.get(name)
    if (sameName) {
      throw new DesignLabDirectionError(
        `Design-lab direction name "${direction.metadata.name}" is already used by "${sameName}".`,
      )
    }
    byId.set(direction.id, direction)
    idsByName.set(name, direction.id)
  }
  const control = byId.get(input.controlId)
  if (!control) {
    throw new DesignLabDirectionError(
      `The control direction "${input.controlId}" is not registered.`,
    )
  }
  const directions = Object.freeze([...byId.values()])

  return Object.freeze({
    control,
    directions,
    find(id: string | null | undefined) {
      return typeof id === 'string' ? (byId.get(id) ?? null) : null
    },
    neighbours(id: string) {
      const index = directions.findIndex((direction) => direction.id === id)
      const direction = directions[index]
      if (!direction)
        throw new DesignLabDirectionError(`Design-lab direction "${id}" is not registered.`)
      return {
        next: directions[(index + 1) % directions.length] ?? direction,
        position: index + 1,
        previous: directions[(index - 1 + directions.length) % directions.length] ?? direction,
        total: directions.length,
      }
    },
  })
}

import type { ComponentType } from 'react'

import type { StoryEditorActions, StoryEditorState } from '@/components/owner/use-story-editor'

/**
 * The screens a direction can draw for the story the lab has open. Every direction draws `write`,
 * the editor itself. `desk` (the story at a glance) and `reader` (the story in the direction's
 * reading layout) are optional.
 */
export type DesignLabView = 'desk' | 'reader' | 'write'

/** A lab URL that starts a new story in a direction. */
export type DesignLabNewStoryHref = `/owner/design-lab/${string}/stories/new`

/** Lab navigation a view may use. It never touches the story. */
export interface DesignLabViewNavigation {
  /** Starts a new story in this direction. */
  readonly newStoryHref: DesignLabNewStoryHref
  /** Shows another view this direction draws. */
  readonly showView: (view: DesignLabView) => void
  /** The view on screen. */
  readonly view: DesignLabView
  /** The views this direction draws, in lab order. */
  readonly views: readonly DesignLabView[]
}

/**
 * What every direction view receives: the shared editor controller's state and actions, and lab
 * navigation. A view renders this state and calls these actions. It never fetches, stores, or
 * decides publication state itself.
 */
export interface DesignLabViewProps {
  readonly actions: StoryEditorActions
  readonly navigation: DesignLabViewNavigation
  readonly state: StoryEditorState
}

export type DesignLabViewComponent = ComponentType<DesignLabViewProps>

/** How the lab describes a direction to the owner. Every field is one plain line. */
export interface DesignLabDirectionMetadata {
  /** Materials and palette, such as "Porcelain, graphite, clear cobalt, and quiet chrome." */
  readonly character: string
  /** The round or group it belongs to, such as "Round 4 · Finalists". */
  readonly collection: string
  readonly name: string
  /** Its label within the collection, such as "D1". */
  readonly order: string
  /** When it suits the owner best. */
  readonly ownerFit: string
  /** What to watch out for. */
  readonly risk: string
  /** The one visual idea that carries it. */
  readonly signature: string
  /** The direction's idea, in one line. */
  readonly thesis: string
}

export interface DesignLabDirectionViews {
  readonly desk?: DesignLabViewComponent
  readonly reader?: DesignLabViewComponent
  readonly write: DesignLabViewComponent
}

export interface DesignLabDirectionDefinition {
  /** Short lowercase kebab-case. It appears in lab URLs. */
  readonly id: string
  readonly metadata: DesignLabDirectionMetadata
  readonly views: DesignLabDirectionViews
}

/** A validated, frozen direction. */
export interface DesignLabDirection extends DesignLabDirectionDefinition {
  /** The views it draws, in lab order: desk, write, reader. */
  readonly viewOrder: readonly DesignLabView[]
}

export interface DesignLabNeighbours {
  readonly next: DesignLabDirection
  /** The direction's place in the registry, starting at 1. */
  readonly position: number
  readonly previous: DesignLabDirection
  readonly total: number
}

export interface DesignLabRegistry {
  /** Today's owner workspace, the layout every other direction is compared with. */
  readonly control: DesignLabDirection
  /** Registered directions, in lab order. */
  readonly directions: readonly DesignLabDirection[]
  find(id: string | null | undefined): DesignLabDirection | null
  /** The previous and next directions, wrapping around at either end. */
  neighbours(id: string): DesignLabNeighbours
}

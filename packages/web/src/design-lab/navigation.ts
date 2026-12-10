import type { DesignLabDirection, DesignLabNewStoryHref } from './types'

/*
 * Lab URLs and the direction picker's grouping, ported from the August lab. A direction lives in
 * the path, `/owner/design-lab/<direction>/stories/<story or new>`, so a reload or a shared link
 * opens the same direction on the same story.
 */

export interface DesignLabDirectionGroup {
  readonly directions: readonly DesignLabDirection[]
  /** The collection the group shows, such as "Round 4 · Finalists". */
  readonly label: string
}

/** Directions grouped by collection, in registry order. */
export function groupDesignLabDirections(
  directions: readonly DesignLabDirection[],
): readonly DesignLabDirectionGroup[] {
  const groups = new Map<string, DesignLabDirection[]>()
  for (const direction of directions) {
    const group = groups.get(direction.metadata.collection) ?? []
    group.push(direction)
    groups.set(direction.metadata.collection, group)
  }
  return [...groups].map(([label, members]) => ({ directions: members, label }))
}

export function designLabNewStoryHref(directionId: string): DesignLabNewStoryHref {
  return `/owner/design-lab/${directionId}/stories/new`
}

/** The lab page for a saved story in a direction. */
export function designLabStoryHref(
  directionId: string,
  articleId: string,
): `/owner/design-lab/${string}/stories/${string}` {
  return `/owner/design-lab/${directionId}/stories/${encodeURIComponent(articleId)}`
}

/** The direction a lab story path names, or null for any other path. */
export function designLabDirectionFromPath(pathname: string | null | undefined): string | null {
  return /^\/owner\/design-lab\/([^/]+)\/stories\/[^/]+\/?$/.exec(pathname ?? '')?.[1] ?? null
}

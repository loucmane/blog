import type { JSONContent } from '@tiptap/core'

import type { StoryEditorState } from '@/components/owner/use-story-editor'

/*
 * Read-only helpers for direction views, ported from the August lab and rewired to the editor
 * controller's state. They derive what a view shows from real story state; none of them fetches,
 * stores, or decides anything the server decides.
 */

/** The message the owner should see now: the last action's outcome, else the save status. */
export function statusMessage(state: StoryEditorState): string {
  return state.actionMessage ?? state.message
}

/** The story's status in the workspace's own words: new draft, draft, published, and so on. */
export function storyStatus(state: StoryEditorState): string {
  return state.deleted ? 'deleted' : (state.article?.status ?? 'new draft')
}

/** The number of the revision being edited, or null before the first save. */
export function revisionNumber(state: StoryEditorState): number | null {
  return (
    state.revisions.find(({ id }) => id === state.currentRevisionId)?.revisionNumber ??
    state.revisions[0]?.revisionNumber ??
    null
  )
}

/** A revision number as the folio shows it: two digits, or a dash before the first save. */
export function revisionLabel(state: StoryEditorState): string {
  const number = revisionNumber(state)
  return number === null ? '—' : String(number).padStart(2, '0')
}

function attrsOf(node: JSONContent): Record<string, unknown> {
  return node.attrs ?? {}
}

/** Collects text the way the server does (`collectText` in server/content/document.ts). */
function collectText(node: JSONContent, parts: string[]) {
  if (typeof node.text === 'string') parts.push(node.text)
  const attrs = attrsOf(node)
  if (node.type === 'mediaImage') {
    const credit = attrs.credit as { name?: unknown } | undefined
    parts.push(String(attrs.alt ?? ''), String(attrs.caption ?? ''), String(credit?.name ?? ''))
  }
  if (node.type === 'gallery' && Array.isArray(attrs.items)) {
    for (const item of attrs.items as {
      alt?: unknown
      caption?: unknown
      credit?: { name?: unknown }
    }[]) {
      parts.push(
        String(item.alt ?? ''),
        String(item.caption ?? ''),
        String(item.credit?.name ?? ''),
      )
    }
  }
  if (node.type === 'embed') {
    parts.push(String(attrs.title ?? ''), String(attrs.fallback ?? ''))
  }
  for (const child of node.content ?? []) collectText(child, parts)
}

/** The story's text without its title, as the server measures it before publishing. */
export function storyBodyText(title: string, document: JSONContent): string {
  // The server saves the title trimmed (server/owner/contracts.ts) and removes that trimmed title
  // from the story's text. Removing the untrimmed one would leave a padded headline in the text.
  const headline = title.trim()
  const parts = [headline]
  collectText(document, parts)
  return parts
    .filter((part) => part.trim().length > 0)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(headline, '')
    .trim()
}

/** Words of writing in the body: text nodes only, not image descriptions. */
export function wordCount(document: JSONContent): number {
  const parts: string[] = []
  const visit = (node: JSONContent) => {
    if (typeof node.text === 'string') parts.push(node.text)
    for (const child of node.content ?? []) visit(child)
  }
  visit(document)
  return parts.join(' ').split(/\s+/).filter(Boolean).length
}

/** Minutes to read at 200 words a minute, never less than one. */
export function readingMinutes(document: JSONContent): number {
  return Math.max(1, Math.round(wordCount(document) / 200))
}

export type ReadinessCheckId = 'body' | 'summary' | 'title'

export interface ReadinessCheck {
  readonly id: ReadinessCheckId
  readonly label: string
  readonly ready: boolean
}

/**
 * The checks the server runs before it publishes or schedules a story (`publicationReadiness` in
 * server/owner/document.ts), so a view can show them early. The server still decides: these only
 * explain what it will ask for.
 */
export function readinessChecks(
  state: Pick<StoryEditorState, 'dek' | 'document' | 'title'>,
): readonly ReadinessCheck[] {
  return [
    { id: 'title', label: 'Add a clear headline', ready: state.title.trim().length >= 4 },
    {
      id: 'summary',
      label: 'Add a short summary (about a sentence)',
      ready: state.dek.trim().length >= 12,
    },
    {
      id: 'body',
      label: 'Write at least a few lines of the story',
      ready: storyBodyText(state.title, state.document).length >= 20,
    },
  ]
}

export interface LeadImage {
  readonly alt: string
  readonly caption: string
  readonly credit: string
  /** The image node, so a reading layout can leave it out of the body it renders below. */
  readonly node: JSONContent
  readonly src: string
}

/** The first image in the story, which reading layouts show as its lead image, or null. */
export function leadImage(document: JSONContent): LeadImage | null {
  if (document.type === 'mediaImage') {
    const attrs = attrsOf(document)
    const mediaId = String(attrs.mediaId ?? '')
    if (!mediaId) return null
    const credit = attrs.credit as { name?: unknown } | undefined
    return {
      alt: String(attrs.alt ?? ''),
      caption: String(attrs.caption ?? ''),
      credit: String(credit?.name ?? ''),
      node: document,
      src: `/api/owner/media/${encodeURIComponent(mediaId)}`,
    }
  }
  for (const child of document.content ?? []) {
    const image = leadImage(child)
    if (image) return image
  }
  return null
}

/** The document without one node, compared by identity. */
export function withoutNode(document: JSONContent, node: JSONContent): JSONContent {
  if (!document.content) return document
  return {
    ...document,
    content: document.content
      .filter((child) => child !== node)
      .map((child) => withoutNode(child, node)),
  }
}

/** The story's section headings, in order. */
export function headingOutline(document: JSONContent): readonly string[] {
  const headings: string[] = []
  const visit = (node: JSONContent) => {
    if (node.type === 'heading') {
      const parts: string[] = []
      collectText(node, parts)
      const text = parts.join(' ').replace(/\s+/g, ' ').trim()
      if (text) headings.push(text)
      return
    }
    for (const child of node.content ?? []) visit(child)
  }
  visit(document)
  return headings
}

export interface ScheduledRelease {
  readonly day: string
  readonly place: string
  /**
   * The story already has a published version, so the release replaces it. If the story was live
   * when it was scheduled, the public reader keeps showing that version until the release
   * (`visibleRevisionId` in server/content/reader.ts). If it had been unpublished, readers see
   * nothing until then. The article cannot tell these apart: only the publication job, which the
   * editor never loads, records the status the story was scheduled from.
   */
  readonly replacesPublished: boolean
  readonly time: string
}

/** The scheduled release in the owner's time zone, or null when nothing is scheduled. */
export function scheduledRelease(state: StoryEditorState): ScheduledRelease | null {
  const { article } = state
  const scheduledAt = article?.status === 'scheduled' ? article.scheduledAt : null
  if (!article || !scheduledAt || state.deleted) return null
  const date = new Date(scheduledAt)
  if (Number.isNaN(date.getTime())) return null
  const { timeZone } = state
  return {
    day: date.toLocaleDateString(undefined, {
      day: 'numeric',
      month: 'short',
      timeZone,
      weekday: 'long',
    }),
    place: (timeZone.split('/').at(-1) ?? timeZone).replaceAll('_', ' '),
    // The reader needs both fields before it shows a published version.
    replacesPublished: article.publishedRevisionId !== null && article.publishedAt !== null,
    time: date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', timeZone }),
  }
}

import type { JSONContent } from '@tiptap/core'
import { describe, expect, it } from 'vitest'

import type { StoryEditorState } from '@/components/owner/use-story-editor'
import type { Article, ArticleRevision } from '@/server/content/domain'
import { createOwnerContentDocument, publicationReadiness } from '@/server/owner/document'

import {
  headingOutline,
  leadImage,
  readingMinutes,
  readinessChecks,
  revisionLabel,
  scheduledRelease,
  statusMessage,
  storyStatus,
  withoutNode,
  wordCount,
} from './view-helpers'

const image = {
  attrs: {
    alt: 'A reading room in winter',
    caption: 'The north window',
    credit: { name: 'Studio North', url: null },
    focalPoint: { x: 0.5, y: 0.5 },
    mediaId: 'media-1',
  },
  type: 'mediaImage',
} satisfies JSONContent

function paragraph(text: string): JSONContent {
  return { content: [{ text, type: 'text' }], type: 'paragraph' }
}

function state(overrides: Partial<StoryEditorState> = {}): StoryEditorState {
  return {
    actionMessage: null,
    article: null,
    confirmingUnpublish: false,
    currentRevisionId: null,
    deleted: false,
    deleteConfirmation: '',
    dek: '',
    document: { content: [{ type: 'paragraph' }], type: 'doc' },
    isLifecyclePending: false,
    isPreviewPending: false,
    isRestoringRevision: false,
    media: [],
    message: 'Your work saves automatically.',
    ownerControlsDisabled: false,
    recovery: null,
    revisions: [],
    saveState: 'idle',
    scheduleAt: '',
    timeZone: 'Europe/Stockholm',
    title: '',
    unpublishReason: '',
    ...overrides,
  }
}

const article: Article = {
  createdAt: '2026-12-01T09:00:00.000Z',
  currentDraftRevisionId: 'revision-2',
  deletedAt: null,
  dek: 'Summary',
  id: 'article-1',
  preDeleteStatus: null,
  publishedAt: null,
  publishedRevisionId: null,
  scheduledAt: '2026-12-06T07:00:00.000Z',
  scheduledRevisionId: 'revision-2',
  slug: 'story',
  status: 'scheduled',
  title: 'Story',
  updatedAt: '2026-12-01T09:00:00.000Z',
  version: 3,
}

describe('design-lab view helpers', () => {
  it.each([
    ['an empty story', 'A', '', { content: [{ type: 'paragraph' }], type: 'doc' }],
    ['a short title and summary', 'Hi', 'Too short', { content: [paragraph('x')], type: 'doc' }],
    [
      'a ready story',
      'A clear headline',
      'A sentence that summarises the story.',
      { content: [paragraph('Enough words to tell readers what happened today.')], type: 'doc' },
    ],
    [
      'a story whose only text repeats its title',
      'Repeated words of the headline here',
      'A summary long enough for readers.',
      { content: [paragraph('Repeated words of the headline here')], type: 'doc' },
    ],
    [
      'a story whose text is an image description',
      'Pictures only',
      'A summary long enough for readers.',
      { content: [image], type: 'doc' },
    ],
    [
      'a title with doubled spaces',
      'Two  spaces',
      'A summary long enough for readers.',
      { content: [paragraph('Some body text that is long enough.')], type: 'doc' },
    ],
    [
      'a long headline with padding over an empty body',
      '   A headline long enough to pass for story text   ',
      'A summary long enough for readers.',
      { content: [{ type: 'paragraph' }], type: 'doc' },
    ],
  ])('matches the server publication checks for %s', (_case, title, dek, document) => {
    const server = publicationReadiness({
      dek,
      document: createOwnerContentDocument({ articleId: 'article-1', document, title }),
      title,
    })
    const blocked = readinessChecks({ dek, document, title })
      .filter(({ ready }) => !ready)
      .map(({ id }) => (id === 'summary' ? 'dek' : id))
    expect(blocked).toEqual(server.map(({ field }) => field))
  })

  it('does not count a padded headline as story text', () => {
    const checks = readinessChecks({
      dek: 'A summary long enough for readers.',
      document: { content: [{ type: 'paragraph' }], type: 'doc' },
      title: '\t  A headline long enough to pass for story text  \n',
    })

    expect(checks.map(({ id, ready }) => [id, ready])).toEqual([
      ['title', true],
      ['summary', true],
      ['body', false],
    ])
  })

  it('finds the first image as the lead image and can leave it out of the body', () => {
    const document: JSONContent = {
      content: [
        paragraph('Opening.'),
        image,
        { ...image, attrs: { ...image.attrs, mediaId: 'm2' } },
      ],
      type: 'doc',
    }
    const lead = leadImage(document)

    expect(lead).toMatchObject({
      alt: 'A reading room in winter',
      caption: 'The north window',
      credit: 'Studio North',
      src: '/api/owner/media/media-1',
    })
    expect(withoutNode(document, lead!.node).content?.map(({ attrs }) => attrs?.mediaId)).toEqual([
      undefined,
      'm2',
    ])
    expect(leadImage({ content: [paragraph('No images.')], type: 'doc' })).toBeNull()
  })

  it('counts words, reading time, and section headings from the document', () => {
    const document: JSONContent = {
      content: [
        {
          attrs: { level: 2 },
          content: [{ text: 'Rooms facing north', type: 'text' }],
          type: 'heading',
        },
        paragraph('one two three'),
        image,
        {
          attrs: { level: 3 },
          content: [{ text: 'The blue hour', type: 'text' }],
          type: 'heading',
        },
      ],
      type: 'doc',
    }

    expect(wordCount(document)).toBe(9)
    expect(readingMinutes(document)).toBe(1)
    expect(readingMinutes({ content: [paragraph('word '.repeat(700))], type: 'doc' })).toBe(4)
    expect(headingOutline(document)).toEqual(['Rooms facing north', 'The blue hour'])
  })

  it('describes the story with real state only', () => {
    expect(storyStatus(state())).toBe('new draft')
    expect(storyStatus(state({ article }))).toBe('scheduled')
    expect(storyStatus(state({ article, deleted: true }))).toBe('deleted')
    expect(statusMessage(state())).toBe('Your work saves automatically.')
    expect(statusMessage(state({ actionMessage: 'Published.' }))).toBe('Published.')
    expect(revisionLabel(state())).toBe('—')
    const revisions = [
      { id: 'revision-2', revisionNumber: 2 },
      { id: 'revision-1', revisionNumber: 1 },
    ] as ArticleRevision[]
    expect(revisionLabel(state({ currentRevisionId: 'revision-2', revisions }))).toBe('02')
  })

  it('shows a scheduled release in the owner time zone, and nothing otherwise', () => {
    expect(scheduledRelease(state({ article }))).toEqual({
      day: new Date(article.scheduledAt!).toLocaleDateString(undefined, {
        day: 'numeric',
        month: 'short',
        timeZone: 'Europe/Stockholm',
        weekday: 'long',
      }),
      place: 'Stockholm',
      replacesPublished: false,
      time: new Date(article.scheduledAt!).toLocaleTimeString(undefined, {
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'Europe/Stockholm',
      }),
    })
    expect(scheduledRelease(state())).toBeNull()
    expect(scheduledRelease(state({ article: { ...article, status: 'draft' } }))).toBeNull()
    expect(scheduledRelease(state({ article, deleted: true }))).toBeNull()
  })

  it('tells a first scheduled publication from an update that replaces a published version', () => {
    const update = {
      ...article,
      publishedAt: '2026-12-01T08:30:00.000Z',
      publishedRevisionId: 'revision-1',
    }

    expect(scheduledRelease(state({ article }))?.replacesPublished).toBe(false)
    expect(scheduledRelease(state({ article: update }))?.replacesPublished).toBe(true)
    // The public reader needs both fields before it shows a published version.
    expect(
      scheduledRelease(state({ article: { ...update, publishedAt: null } }))?.replacesPublished,
    ).toBe(false)
  })
})

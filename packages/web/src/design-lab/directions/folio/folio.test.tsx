// @vitest-environment jsdom

import { createRequire } from 'node:module'

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { StoryEditorActions, StoryEditorState } from '@/components/owner/use-story-editor'
import type { Article, ArticleRevision } from '@/server/content/domain'

import { defineDesignLabDirection } from '../../contract'
import type { DesignLabView, DesignLabViewNavigation, DesignLabViewProps } from '../../types'

import { folioDirection } from './index'
import { FolioDesk, FolioReader, FolioWrite } from './views'

// The shared editing widgets have their own tests; light stand-ins keep this a view test.
vi.mock('@/components/owner/structured-editor', () => ({
  StructuredEditor: ({ disabled }: { disabled?: boolean }) => (
    <textarea aria-label="Story body" disabled={disabled} readOnly value="" />
  ),
}))
vi.mock('@/components/owner/media-library', () => ({
  MediaLibrary: () => (
    <section aria-labelledby="media-library-title">
      <h2 id="media-library-title">Media library</h2>
    </section>
  ),
}))

// The axe engine pinned by our Playwright accessibility dependency.
const loadAxe = createRequire(createRequire(import.meta.url).resolve('@axe-core/playwright'))
const axe = loadAxe('axe-core') as {
  run: (element: HTMLElement, options: object) => Promise<{ violations: unknown[] }>
}
// jsdom has no layout or computed colour, so contrast stays a browser check.
const axeOptions = { rules: { 'color-contrast': { enabled: false } } }

const article: Article = {
  createdAt: '2026-12-01T09:00:00.000Z',
  currentDraftRevisionId: 'revision-2',
  deletedAt: null,
  dek: 'How northern rooms turn a brief season into an atmosphere.',
  id: 'article-1',
  preDeleteStatus: null,
  publishedAt: null,
  publishedRevisionId: null,
  scheduledAt: null,
  scheduledRevisionId: null,
  slug: 'winter-light',
  status: 'draft',
  title: 'The quiet architecture of winter light',
  updatedAt: '2026-12-01T09:00:00.000Z',
  version: 2,
}

const revisions = [
  { createdAt: '2026-12-01T09:00:00.000Z', id: 'revision-2', revisionNumber: 2, title: 'Two' },
  { createdAt: '2026-12-01T08:00:00.000Z', id: 'revision-1', revisionNumber: 1, title: 'One' },
] as ArticleRevision[]

function state(overrides: Partial<StoryEditorState> = {}): StoryEditorState {
  return {
    actionMessage: null,
    article,
    confirmingUnpublish: false,
    currentRevisionId: 'revision-2',
    deleted: false,
    deleteConfirmation: '',
    dek: article.dek,
    document: {
      content: [
        {
          attrs: { level: 2 },
          content: [{ text: 'Rooms facing north', type: 'text' }],
          type: 'heading',
        },
        {
          content: [{ text: 'At four in the afternoon, the room holds the sky.', type: 'text' }],
          type: 'paragraph',
        },
        {
          attrs: {
            alt: 'A quiet room with a wide window',
            caption: 'The north window',
            credit: { name: 'Studio North', url: null },
            mediaId: 'media-1',
          },
          type: 'mediaImage',
        },
      ],
      type: 'doc',
    },
    isLifecyclePending: false,
    isPreviewPending: false,
    isRestoringRevision: false,
    media: [],
    message: 'Saved 10:00.',
    ownerControlsDisabled: false,
    recovery: null,
    revisions,
    saveState: 'saved',
    scheduleAt: '',
    timeZone: 'Europe/Stockholm',
    title: article.title,
    unpublishReason: '',
    ...overrides,
  }
}

function actions(): { [Key in keyof StoryEditorActions]: ReturnType<typeof vi.fn> } {
  return {
    addMedia: vi.fn(),
    cancelUnpublish: vi.fn(),
    changeDeleteConfirmation: vi.fn(),
    changeDek: vi.fn(),
    changeDocument: vi.fn(),
    changeScheduleAt: vi.fn(),
    changeTitle: vi.fn(),
    changeUnpublishReason: vi.fn(),
    discardRecovery: vi.fn(),
    lifecycle: vi.fn(async () => {}),
    openPreview: vi.fn(async () => {}),
    openRecovery: vi.fn(),
    requestUnpublish: vi.fn(),
    resolveConflict: vi.fn(async () => {}),
    restoreRevision: vi.fn(async () => {}),
    saveNow: vi.fn(async () => {}),
  }
}

function navigation(view: DesignLabView) {
  return {
    newStoryHref: '/owner/design-lab/folio/stories/new',
    showView: vi.fn(),
    view,
    views: ['desk', 'write', 'reader'],
  } satisfies DesignLabViewNavigation
}

function renderView(
  View: (props: DesignLabViewProps) => React.ReactNode,
  view: DesignLabView,
  overrides: Partial<StoryEditorState> = {},
) {
  const spies = actions()
  const nav = navigation(view)
  const result = render(
    <main>
      <h1>Folio</h1>
      <View
        actions={spies as unknown as StoryEditorActions}
        navigation={nav}
        state={state(overrides)}
      />
    </main>,
  )
  return { ...result, actions: spies, navigation: nav }
}

afterEach(cleanup)

describe('Folio', () => {
  it('passes the contract with its desk, write, and reader views', () => {
    const direction = defineDesignLabDirection(folioDirection)
    expect(direction.viewOrder).toEqual(['desk', 'write', 'reader'])
    expect(direction.metadata.name).toBe('Folio')
  })

  it('writes through the controller: title, summary, saving, preview, and publishing', () => {
    const { actions: spies, navigation: nav } = renderView(FolioWrite, 'write')

    const title = screen.getByRole('textbox', { name: 'Story title' })
    expect(title).toHaveValue('The quiet architecture of winter light')
    fireEvent.change(title, { target: { value: 'Winter\nlight' } })
    expect(spies.changeTitle).toHaveBeenCalledWith('Winter light')
    fireEvent.change(screen.getByRole('textbox', { name: 'Short summary' }), {
      target: { value: 'A new summary.' },
    })
    expect(spies.changeDek).toHaveBeenCalledWith('A new summary.')
    expect(screen.getByRole('textbox', { name: 'Story body' })).toBeEnabled()

    expect(screen.getByRole('status')).toHaveTextContent('Saved 10:00.')
    expect(screen.getByRole('link', { name: 'Publication check' })).toHaveAttribute(
      'href',
      '#folio-publication',
    )
    fireEvent.click(screen.getByRole('button', { name: 'Private preview' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open private preview' }))
    expect(spies.openPreview).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: 'Save now' }))
    expect(spies.saveNow).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: 'Publish now' }))
    expect(spies.lifecycle).toHaveBeenCalledWith('publish')
    expect(screen.getByRole('button', { name: 'Schedule publication' })).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Schedule for'), {
      target: { value: '2026-12-06T08:00' },
    })
    expect(spies.changeScheduleAt).toHaveBeenCalledWith('2026-12-06T08:00')
    fireEvent.click(screen.getByRole('button', { name: 'Desk' }))
    expect(nav.showView).toHaveBeenCalledWith('desk')

    const checklist = within(screen.getByRole('list', { name: 'Before you publish' }))
    expect(checklist.getAllByRole('listitem').map(({ textContent }) => textContent)).toEqual([
      'Add a clear headlineDone',
      'Add a short summary (about a sentence)Done',
      'Write at least a few lines of the storyDone',
    ])
    expect(screen.getByRole('heading', { name: 'Your story is ready for final review.' }))
    expect(screen.getByRole('img', { name: 'A quiet room with a wide window' })).toHaveAttribute(
      'src',
      '/api/owner/media/media-1',
    )
    expect(screen.queryByRole('heading', { level: 1, name: /Folio desk|Shape/ })).toBeNull()
  })

  it('offers schedule, unpublish, and cancel only when they apply', () => {
    const scheduled = renderView(FolioWrite, 'write', {
      article: { ...article, scheduledAt: '2026-12-06T07:00:00.000Z', status: 'scheduled' },
      scheduleAt: '2026-12-06T08:00',
    })
    fireEvent.click(screen.getByRole('button', { name: 'Schedule publication' }))
    expect(scheduled.actions.lifecycle).toHaveBeenCalledWith('schedule')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel scheduled publication' }))
    expect(scheduled.actions.lifecycle).toHaveBeenCalledWith('cancel-schedule')
    fireEvent.click(screen.getByRole('button', { name: 'Unpublish' }))
    expect(scheduled.actions.requestUnpublish).toHaveBeenCalledOnce()
    cleanup()

    const confirming = renderView(FolioWrite, 'write', {
      article: { ...article, status: 'published' },
      confirmingUnpublish: true,
    })
    const group = within(screen.getByRole('group', { name: 'Unpublish this story?' }))
    expect(group.getByRole('button', { name: 'Unpublish story' })).toBeDisabled()
    fireEvent.change(group.getByLabelText('Reason for the editorial record'), {
      target: { value: 'Needs a correction.' },
    })
    expect(confirming.actions.changeUnpublishReason).toHaveBeenCalledWith('Needs a correction.')
    fireEvent.click(group.getByRole('button', { name: 'Keep current status' }))
    expect(confirming.actions.cancelUnpublish).toHaveBeenCalledOnce()
    expect(screen.getByRole('button', { name: 'Publish latest changes' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Cancel scheduled publication' })).toBeNull()
  })

  it('shows the recovery copy and a version conflict with the controller’s choices', () => {
    const { actions: spies } = renderView(FolioWrite, 'write', {
      recovery: {
        articleId: 'article-1',
        baseVersion: 2,
        dek: 'Recovered summary',
        document: { type: 'doc' },
        savedAt: '2026-12-01T09:30:00.000Z',
        title: 'Recovered title',
      },
      saveState: 'conflict',
    })

    const alert = within(screen.getByRole('alert'))
    fireEvent.click(alert.getByRole('button', { name: 'Open recovery copy' }))
    fireEvent.click(alert.getByRole('button', { name: 'Keep server copy' }))
    expect(spies.openRecovery).toHaveBeenCalledOnce()
    expect(spies.discardRecovery).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: 'Keep my copy and save again' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open the newest server copy' }))
    expect(spies.resolveConflict.mock.calls).toEqual([[true], [false]])
  })

  it('keeps history, deletion, and restore wired to the controller', () => {
    const editing = renderView(FolioWrite, 'write', { deleteConfirmation: article.title })
    fireEvent.click(screen.getByRole('button', { name: 'Restore as draft' }))
    expect(editing.actions.restoreRevision).toHaveBeenCalledWith('revision-1')
    fireEvent.click(screen.getByRole('button', { name: 'Move to deleted stories' }))
    expect(editing.actions.lifecycle).toHaveBeenCalledWith('delete')
    cleanup()

    const deleted = renderView(FolioWrite, 'write', {
      article: { ...article, deletedAt: '2026-12-01T10:00:00.000Z' },
      deleted: true,
    })
    fireEvent.click(screen.getByRole('button', { name: 'Restore story' }))
    expect(deleted.actions.lifecycle).toHaveBeenCalledWith('restore')
    for (const name of ['Publish now', 'Save now', 'Private preview', 'Move to deleted stories']) {
      expect(screen.queryByRole('button', { name })).toBeNull()
    }
  })

  it('disables every story control while the controller is busy', () => {
    renderView(FolioWrite, 'write', {
      article: { ...article, status: 'published' },
      ownerControlsDisabled: true,
    })

    for (const name of ['Story title', 'Short summary', 'Story body']) {
      expect(screen.getByRole('textbox', { name })).toBeDisabled()
    }
    for (const name of ['Save now', 'Private preview', 'Publish latest changes', 'Unpublish']) {
      expect(screen.getByRole('button', { name })).toBeDisabled()
    }
  })

  it('asks for a title before a new story can be previewed or published', () => {
    renderView(FolioWrite, 'write', {
      article: null,
      currentRevisionId: null,
      dek: '',
      document: { content: [{ type: 'paragraph' }], type: 'doc' },
      revisions: [],
      title: '',
    })

    expect(screen.getByRole('heading', { name: 'A few details still need you.' }))
    expect(screen.getByText(/Give the story a title/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save now' })).toBeEnabled()
    for (const name of ['Private preview', 'Publish now', 'Schedule publication']) {
      expect(screen.queryByRole('button', { name })).toBeNull()
    }
    expect(screen.getByText('Placeholder · this story has no image yet')).toBeInTheDocument()
  })

  it('shows the story at a glance on the desk, with the real release time', () => {
    const scheduledAt = '2026-12-06T07:00:00.000Z'
    const { navigation: nav } = renderView(FolioDesk, 'desk', {
      article: { ...article, scheduledAt, status: 'scheduled' },
    })

    expect(screen.getByRole('link', { name: 'Begin a story' })).toHaveAttribute(
      'href',
      '/owner/design-lab/folio/stories/new',
    )
    expect(
      screen.getByRole('heading', { name: 'The quiet architecture of winter light' }),
    ).toBeInTheDocument()
    const release = within(screen.getByRole('complementary', { name: 'Next release' }))
    expect(
      release.getByText(
        new Date(scheduledAt).toLocaleTimeString(undefined, {
          hour: '2-digit',
          minute: '2-digit',
          timeZone: 'Europe/Stockholm',
        }),
      ),
    ).toBeInTheDocument()
    expect(release.getByText(/· Stockholm$/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Continue writing' }))
    expect(nav.showView).toHaveBeenCalledWith('write')
    fireEvent.click(
      within(screen.getByRole('navigation', { name: 'Folio views' })).getByRole('button', {
        name: 'Reader',
      }),
    )
    expect(nav.showView).toHaveBeenCalledWith('reader')
  })

  it('reads the current draft in Folio’s layout and says who can see it', () => {
    const { navigation: nav } = renderView(FolioReader, 'reader', {
      article: { ...article, status: 'published' },
    })

    expect(
      screen.getByRole('heading', { level: 2, name: 'The quiet architecture of winter light' }),
    ).toBeInTheDocument()
    expect(screen.getByText(article.dek)).toBeInTheDocument()
    expect(screen.getByText('Live on the site')).toBeInTheDocument()
    expect(screen.getByText(/This page shows your latest edits/)).toBeInTheDocument()
    expect(screen.getByText('At four in the afternoon, the room holds the sky.')).toBeVisible()
    // The lead image shows once, above the story, not again in the body.
    expect(screen.getAllByRole('img', { name: 'A quiet room with a wide window' })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Back to the editor' }))
    expect(nav.showView).toHaveBeenCalledWith('write')
  })

  it('tells a first scheduled publication from a scheduled update to a published story', () => {
    const scheduledAt = '2026-12-06T07:00:00.000Z'
    const day = new Date(scheduledAt).toLocaleDateString(undefined, {
      day: 'numeric',
      month: 'short',
      timeZone: 'Europe/Stockholm',
      weekday: 'long',
    })
    const time = new Date(scheduledAt).toLocaleTimeString(undefined, {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'Europe/Stockholm',
    })
    const scheduled: Article = {
      ...article,
      scheduledAt,
      scheduledRevisionId: 'revision-2',
      status: 'scheduled',
    }

    // Never published: readers see nothing until the release.
    renderView(FolioReader, 'reader', { article: scheduled })
    expect(screen.getByText('Scheduled')).toBeInTheDocument()
    expect(
      screen.getByText(
        `Readers see it from ${day} at ${time}. Until then, only you can see it. This page shows your latest edits.`,
      ),
    ).toBeInTheDocument()
    expect(screen.queryByText(/published version/)).toBeNull()
    cleanup()

    // Published before: the published version stays live until the update replaces it.
    renderView(FolioReader, 'reader', {
      article: {
        ...scheduled,
        publishedAt: '2026-12-01T08:30:00.000Z',
        publishedRevisionId: 'revision-1',
      },
    })
    expect(screen.getByText('Update scheduled')).toBeInTheDocument()
    expect(
      screen.getByText(
        `Readers get the scheduled update on ${day} at ${time}. Until then, the published version stays live, unless you took the story down. This page shows your latest edits.`,
      ),
    ).toBeInTheDocument()
    expect(screen.queryByText(/only you can see it/)).toBeNull()
  })

  it.each([
    ['desk', FolioDesk],
    ['write', FolioWrite],
    ['reader', FolioReader],
  ] as const)('passes axe structural checks in the %s view', async (view, View) => {
    const { container } = renderView(View, view, {
      recovery:
        view === 'write'
          ? {
              articleId: 'article-1',
              baseVersion: 2,
              dek: 'Recovered summary',
              document: { type: 'doc' },
              savedAt: '2026-12-01T09:30:00.000Z',
              title: 'Recovered title',
            }
          : null,
    })
    expect((await axe.run(container, axeOptions)).violations).toEqual([])
  })
})

// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ContentNode } from '@/server/content/document'
import type { Article, ArticleRevision } from '@/server/content/domain'
import type { OwnerStoryWorkspace } from '@/server/owner/workspace'

import { DesignLabStudio } from './studio'

// Like Next's app router, the router object is the same on every render.
const routing = vi.hoisted(() => ({ pathname: '', replace: vi.fn() }))
const router = vi.hoisted(() => ({ replace: routing.replace }))
vi.mock('next/navigation', () => ({
  usePathname: () => routing.pathname,
  useRouter: () => router,
}))

interface StubDocument {
  readonly content?: readonly { readonly content?: readonly { readonly text?: string }[] }[]
}

/**
 * TipTap needs a real layout engine, so an editable textarea stands in for the body editor. It
 * shows each block's text on its own line and sends its text back as a one-paragraph document,
 * which is how an owner's edit reaches the controller.
 */
const stubBody = vi.hoisted(() => ({
  document: (text: string) => ({
    content: [
      text ? { content: [{ text, type: 'text' }], type: 'paragraph' } : { type: 'paragraph' },
    ],
    type: 'doc',
  }),
  text: (document: StubDocument) =>
    (document.content ?? [])
      .map(({ content = [] }) => content.map(({ text = '' }) => text).join(''))
      .join('\n'),
}))
vi.mock('@/components/owner/structured-editor', () => ({
  StructuredEditor: ({
    onChange,
    value,
  }: {
    onChange: (document: unknown) => void
    value: StubDocument
  }) => (
    <textarea
      aria-label="Story body"
      onChange={(event) => onChange(stubBody.document(event.target.value))}
      value={stubBody.text(value)}
    />
  ),
}))
vi.mock('@/components/owner/media-library', () => ({
  MediaLibrary: () => <p>Media library</p>,
}))

interface RecordedRequest {
  readonly body: Record<string, unknown>
  readonly method: string
  readonly url: string
}

const requests: RecordedRequest[] = []
let serverArticle: Article
/** The body of the story's latest saved revision. */
let serverDocument: ContentNode

function revision(number: number, title: string, dek: string): ArticleRevision {
  return {
    articleId: 'article-1',
    createdAt: '2026-12-01T09:00:00.000Z',
    dek,
    document: {
      articleId: 'article-1',
      document: serverDocument,
      migrationProvenance: [],
      schemaVersion: 4,
      title,
    },
    id: `revision-${number}`,
    revisionNumber: number,
    title,
  }
}

function workspace(): OwnerStoryWorkspace {
  return {
    article: serverArticle,
    auditEvents: [],
    autosaves: [],
    currentRevision: revision(1, serverArticle.title, serverArticle.dek),
    revisions: [revision(1, serverArticle.title, serverArticle.dek)],
  }
}

const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
  const body = JSON.parse(String(init.body)) as Record<string, unknown>
  const method = init.method ?? 'GET'
  requests.push({ body, method, url })
  if (body.document !== undefined) serverDocument = body.document as ContentNode
  serverArticle = {
    ...serverArticle,
    dek: String(body.dek),
    title: String(body.title),
    version: method === 'POST' ? 1 : serverArticle.version + 1,
  }
  return Response.json({
    article: serverArticle,
    revision: revision(serverArticle.version + 1, serverArticle.title, serverArticle.dek),
  })
})

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
    for (let turn = 0; turn < 25; turn += 1) await vi.advanceTimersByTimeAsync(0)
  })
}

function labBar() {
  return within(screen.getByRole('region', { name: 'Design lab' }))
}

function renderStudio(directionId: string, initialWorkspace: OwnerStoryWorkspace | null) {
  routing.pathname = `/owner/design-lab/${directionId}/stories/${initialWorkspace ? 'article-1' : 'new'}`
  window.history.replaceState(null, '', routing.pathname)
  return render(
    <DesignLabStudio
      directionId={directionId}
      initialMedia={[]}
      initialWorkspace={initialWorkspace}
      timeZone="Europe/Stockholm"
    />,
  )
}

function stage(): HTMLElement {
  const element = document.querySelector<HTMLElement>('[data-design-lab-direction]')
  if (!element) throw new Error('The studio rendered no direction.')
  return element
}

/** A view no direction registers. Only prototype pollution could reach it. */
function InheritedView() {
  return <p>An inherited view</p>
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.setSystemTime(new Date('2026-12-01T10:00:00.000Z'))
  vi.stubGlobal('fetch', fetchMock)
  requests.length = 0
  routing.replace.mockReset()
  serverDocument = {
    content: [{ content: [{ text: 'Saved story text.', type: 'text' }], type: 'paragraph' }],
    type: 'doc',
  }
  serverArticle = {
    createdAt: '2026-12-01T09:00:00.000Z',
    currentDraftRevisionId: 'revision-1',
    deletedAt: null,
    dek: 'The saved summary of this story.',
    id: 'article-1',
    preDeleteStatus: null,
    publishedAt: null,
    publishedRevisionId: null,
    scheduledAt: null,
    scheduledRevisionId: null,
    slug: 'saved-story',
    status: 'draft',
    title: 'Saved story',
    updatedAt: '2026-12-01T09:00:00.000Z',
    version: 1,
  }
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  window.localStorage.clear()
})

describe('DesignLabStudio', () => {
  it('switches direction in place and carries the unsaved summary and body to one autosave', async () => {
    renderStudio('folio', workspace())
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Edit Saved story in Folio')
    expect(stage()).toHaveAttribute('data-design-lab-direction', 'folio')
    expect(screen.getByRole('textbox', { name: 'Story body' })).toHaveValue('Saved story text.')

    const summary = 'Typed in Folio, not saved yet, and still here in the control.'
    const body = 'A body rewritten in Folio, not saved yet, and still here in the control.'
    fireEvent.change(screen.getByRole('textbox', { name: 'Short summary' }), {
      target: { value: summary },
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'Story body' }), {
      target: { value: body },
    })
    await advance(500)
    fireEvent.click(labBar().getByRole('link', { name: 'Current workspace' }))
    await advance(0)

    // Both edits are on screen in the control at once, before any save.
    expect(stage()).toHaveAttribute('data-design-lab-direction', 'current-workspace')
    expect(window.location.pathname).toBe('/owner/design-lab/current-workspace/stories/article-1')
    expect(screen.getByRole('textbox', { name: 'Short summary' })).toHaveValue(summary)
    expect(screen.getByRole('textbox', { name: 'Story body' })).toHaveValue(body)
    expect(labBar().getByRole('link', { name: 'Current workspace' })).toHaveAttribute(
      'aria-current',
      'page',
    )
    expect(labBar().getByText('Now showing Current workspace.')).toBeInTheDocument()
    expect(requests).toEqual([])

    // The autosave scheduled by the Folio edits is the only save, and it carries both of them:
    // switching sends nothing.
    await advance(1_000)
    expect(requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
      'PATCH /api/owner/stories/article-1',
    ])
    expect(requests[0]!.body).toMatchObject({ dek: summary, expectedVersion: 1 })
    expect(requests[0]!.body.document).toEqual(stubBody.document(body))

    fireEvent.click(labBar().getByRole('link', { name: 'Folio' }))
    await advance(5_000)
    expect(stage()).toHaveAttribute('data-design-lab-direction', 'folio')
    expect(screen.getByRole('textbox', { name: 'Short summary' })).toHaveValue(summary)
    expect(screen.getByRole('textbox', { name: 'Story body' })).toHaveValue(body)
    expect(requests).toHaveLength(1)
    expect(routing.replace).not.toHaveBeenCalled()

    // A reload opens what that one save stored, and leaves no recovery copy to offer.
    cleanup()
    renderStudio('folio', workspace())
    expect(screen.getByRole('textbox', { name: 'Short summary' })).toHaveValue(summary)
    expect(screen.getByRole('textbox', { name: 'Story body' })).toHaveValue(body)
    expect(screen.queryByRole('alert')).toBeNull()
    await advance(5_000)
    expect(requests).toHaveLength(1)
  })

  it('opens a new story in whichever direction is showing when its first save returns', async () => {
    renderStudio('folio', null)
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('New story in Folio')

    fireEvent.change(screen.getByRole('textbox', { name: 'Story title' }), {
      target: { value: 'A story started in Folio' },
    })
    fireEvent.click(labBar().getByRole('button', { name: 'Previous direction: Current workspace' }))
    expect(window.location.pathname).toBe('/owner/design-lab/current-workspace/stories/new')
    expect(screen.getByRole('textbox', { name: 'Story title' })).toHaveValue(
      'A story started in Folio',
    )
    await advance(1_500)

    expect(requests.map(({ method }) => method)).toEqual(['POST'])
    expect(routing.replace).toHaveBeenCalledExactlyOnceWith(
      '/owner/design-lab/current-workspace/stories/article-1',
    )
  })

  it('shows the views a direction draws and falls back to writing where it has none', async () => {
    renderStudio('folio', workspace())
    const views = within(labBar().getByRole('group', { name: 'Folio views' }))
    expect(views.getAllByRole('button').map(({ textContent }) => textContent)).toEqual([
      'Desk',
      'Write',
      'Reader',
    ])
    expect(views.getByRole('button', { name: 'Write' })).toHaveAttribute('aria-pressed', 'true')

    fireEvent.click(views.getByRole('button', { name: 'Desk' }))
    expect(stage()).toHaveAttribute('data-design-lab-view', 'desk')
    expect(labBar().getByText('Desk view.')).toBeInTheDocument()

    // A view's own control unmounts with it, so focus moves to the view that replaces it.
    fireEvent.click(screen.getByRole('button', { name: 'Continue writing' }))
    await advance(0)
    expect(stage()).toHaveAttribute('data-design-lab-view', 'write')
    expect(stage()).toHaveFocus()

    fireEvent.click(views.getByRole('button', { name: 'Reader' }))
    fireEvent.click(labBar().getByRole('button', { name: 'Next direction: Current workspace' }))
    expect(stage()).toHaveAttribute('data-design-lab-view', 'write')
    expect(labBar().queryByRole('group', { name: /views$/ })).toBeNull()
    expect(requests).toEqual([])
  })

  it.each([
    ['desk', 'Desk'],
    ['reader', 'Reader'],
  ])(
    'falls back to write when a switch lands on a direction without the %s view, even an inherited one',
    (view, label) => {
      renderStudio('folio', workspace())
      fireEvent.click(
        within(labBar().getByRole('group', { name: 'Folio views' })).getByRole('button', {
          name: label,
        }),
      )
      expect(stage()).toHaveAttribute('data-design-lab-view', view)

      // Current workspace draws only write. While the switch renders, every object inherits the
      // requested view, as after prototype pollution.
      Object.defineProperty(Object.prototype, view, {
        configurable: true,
        value: InheritedView,
        writable: true,
      })
      try {
        fireEvent.click(labBar().getByRole('link', { name: 'Current workspace' }))
      } finally {
        delete (Object.prototype as Record<string, unknown>)[view]
      }

      expect(stage()).toHaveAttribute('data-design-lab-direction', 'current-workspace')
      expect(stage()).toHaveAttribute('data-design-lab-view', 'write')
      expect(screen.queryByText('An inherited view')).toBeNull()
      expect(screen.getByRole('textbox', { name: 'Story title' })).toHaveValue('Saved story')
      expect(labBar().queryByRole('group', { name: /views$/ })).toBeNull()
      expect(requests).toEqual([])
    },
  )

  it('opens the direction named by the URL when the browser restores a switched page', () => {
    routing.pathname = '/owner/design-lab/current-workspace/stories/article-1'
    render(
      <DesignLabStudio
        directionId="folio"
        initialMedia={[]}
        initialWorkspace={workspace()}
        timeZone="Europe/Stockholm"
      />,
    )
    expect(stage()).toHaveAttribute('data-design-lab-direction', 'current-workspace')
  })
})

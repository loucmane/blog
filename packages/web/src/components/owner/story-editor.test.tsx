// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Article, ArticleRevision } from '@/server/content/domain'
import type { OwnerStoryWorkspace } from '@/server/owner/workspace'

import { StoryEditor } from './story-editor'

const navigation = vi.hoisted(() => ({ replace: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => navigation }))
// TipTap needs a real layout engine; a textarea stands in for the body editor here.
vi.mock('./structured-editor', () => ({
  StructuredEditor: ({
    disabled,
    onChange,
    value,
  }: {
    disabled?: boolean
    onChange: (value: unknown) => void
    value: unknown
  }) => (
    <textarea
      aria-label="Story body"
      disabled={disabled}
      onChange={(event) => onChange(JSON.parse(event.target.value))}
      value={JSON.stringify(value)}
    />
  ),
}))

interface RecordedRequest {
  readonly body: Record<string, unknown> | undefined
  readonly method: string
  readonly url: string
}

const requests: RecordedRequest[] = []
let serverArticle: Article
let serverRevisions: ArticleRevision[]
let dropNextAction = false
let uuid = 0

function revision(number: number, title: string, dek: string): ArticleRevision {
  return {
    articleId: 'article-1',
    createdAt: '2026-12-01T09:00:00.000Z',
    dek,
    document: {
      articleId: 'article-1',
      document: {
        content: [{ content: [{ text: 'Saved story text.', type: 'text' }], type: 'paragraph' }],
        type: 'doc',
      },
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
    currentRevision: serverRevisions[0]!,
    revisions: [...serverRevisions],
  }
}

function saveOnServer(body: Record<string, unknown>) {
  const next = revision(serverRevisions.length + 1, String(body.title), String(body.dek))
  serverRevisions = [next, ...serverRevisions]
  serverArticle = {
    ...serverArticle,
    currentDraftRevisionId: next.id,
    dek: String(body.dek),
    title: String(body.title),
    version: serverArticle.version + 1,
  }
  return Response.json({ article: serverArticle, revision: next })
}

const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
  const method = init.method ?? 'GET'
  const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
  requests.push({ body, method, url })
  if (method === 'POST' && url === '/api/owner/stories') {
    serverArticle = { ...serverArticle, version: 0 }
    return saveOnServer(body)
  }
  if (method === 'PATCH') return saveOnServer(body)
  if (method === 'POST' && url.endsWith('/actions')) {
    if (dropNextAction) {
      dropNextAction = false
      throw new TypeError('Failed to fetch')
    }
    const { action } = body as { action: string }
    if (action === 'restore-revision') {
      const restored = serverRevisions.find(({ id }) => id === body.revisionId)!
      return saveOnServer({ dek: restored.dek, title: restored.title })
    }
    serverArticle = {
      ...serverArticle,
      deletedAt: action === 'delete' ? '2026-12-01T10:00:00.000Z' : null,
      scheduledAt: action === 'schedule' ? '2026-12-02T08:00:00.000Z' : null,
      status:
        action === 'publish'
          ? 'published'
          : action === 'schedule'
            ? 'scheduled'
            : action === 'unpublish' || action === 'cancel-schedule'
              ? 'unpublished'
              : serverArticle.status,
      version: serverArticle.version + 1,
    }
    return Response.json(action === 'publish' ? serverArticle : { article: serverArticle })
  }
  throw new Error(`Unexpected request: ${method} ${url}`)
})

async function settle(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
    for (let turn = 0; turn < 25; turn += 1) await vi.advanceTimersByTimeAsync(0)
  })
}

async function click(name: string) {
  fireEvent.click(screen.getByRole('button', { name }))
  await settle()
}

function change(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label, { exact: true }), { target: { value } })
}

/** The editor's save status; the media library announces uploads in a status of its own. */
function saveStatus(): HTMLElement {
  const status = screen
    .getAllByRole('status')
    .find((element) => element.hasAttribute('data-save-state'))
  if (!status) throw new Error('The editor has no save status.')
  return status
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.setSystemTime(new Date('2026-12-01T10:00:00.000Z'))
  vi.stubGlobal('fetch', fetchMock)
  vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(
    () => `00000000-0000-4000-8000-${String(++uuid).padStart(12, '0')}` as const,
  )
  requests.length = 0
  dropNextAction = false
  navigation.replace.mockReset()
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
  serverRevisions = [revision(1, 'Saved story', 'The saved summary of this story.')]
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  window.localStorage.clear()
})

describe('StoryEditor', () => {
  it('labels every writing, status, and publishing control', () => {
    render(
      <StoryEditor initialMedia={[]} initialWorkspace={workspace()} timeZone="Europe/Stockholm" />,
    )

    expect(screen.getByLabelText('Story title', { exact: true })).toHaveValue('Saved story')
    expect(screen.getByLabelText('Short summary')).toHaveValue('The saved summary of this story.')
    expect(screen.getByRole('textbox', { name: 'Story body' })).toBeEnabled()
    expect(saveStatus()).toHaveTextContent('Your work saves automatically.')
    for (const name of ['Save now', 'Preview', 'Publish now', 'Move to deleted stories']) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument()
    }
    expect(screen.getByLabelText('Schedule for')).toHaveAttribute('type', 'datetime-local')
    expect(screen.getByText('Time zone: Europe/Stockholm')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Revision history' })).toBeInTheDocument()
  })

  it('saves before each lifecycle action and sends them in the order the owner chose', async () => {
    render(
      <StoryEditor initialMedia={[]} initialWorkspace={workspace()} timeZone="Europe/Stockholm" />,
    )

    change('Short summary', 'A summary edited just before publishing.')
    await click('Publish now')
    expect(screen.getByText('published', { exact: true })).toBeInTheDocument()
    await click('Unpublish')
    change('Reason for the editorial record', 'Needs a correction.')
    await click('Unpublish story')
    change('Schedule for', '2026-12-02T09:00')
    await click('Schedule publication')
    await click('Cancel scheduled publication')
    fireEvent.click(screen.getAllByRole('button', { name: 'Restore as draft' })[0]!)
    await settle()
    change('To delete, type the story title', 'Saved story')
    await click('Move to deleted stories')
    await click('Restore story')

    expect(
      requests.map(({ body, method }) => `${method} ${String(body?.action ?? 'save')}`),
    ).toEqual([
      'PATCH save',
      'POST publish',
      'POST unpublish',
      'POST schedule',
      'POST cancel-schedule',
      'POST restore-revision',
      'POST delete',
      'POST restore',
    ])
    expect(requests[1]!.body).toMatchObject({ expectedVersion: 2, revisionId: 'revision-2' })
    expect(requests[2]!.body).toMatchObject({ reason: 'Needs a correction.' })
    expect(requests[3]!.body).toMatchObject({
      localDateTime: '2026-12-02T09:00',
      timeZone: 'Europe/Stockholm',
    })
    expect(saveStatus()).toHaveTextContent('Story restored to your workspace.')
  })

  it('replays a publish whose response was lost with the same idempotency key', async () => {
    render(
      <StoryEditor initialMedia={[]} initialWorkspace={workspace()} timeZone="Europe/Stockholm" />,
    )

    dropNextAction = true
    await click('Publish now')
    expect(screen.getByRole('button', { name: 'Publish now' })).toBeEnabled()
    await click('Publish now')

    const keys = requests.map(({ body }) => body?.idempotencyKey)
    expect(keys).toHaveLength(2)
    expect(keys[1]).toBe(keys[0])
    expect(saveStatus()).toHaveTextContent('Published.')
  })

  it('passes openCreatedStory to the controller instead of opening the workspace page', async () => {
    const openCreatedStory = vi.fn()
    render(
      <StoryEditor
        initialMedia={[]}
        initialWorkspace={null}
        openCreatedStory={openCreatedStory}
        timeZone="Europe/Stockholm"
      />,
    )

    change('Story title', 'A story that opens elsewhere')
    await settle(1_500)

    expect(requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
      'POST /api/owner/stories',
    ])
    expect(openCreatedStory).toHaveBeenCalledExactlyOnceWith('article-1')
    expect(navigation.replace).not.toHaveBeenCalled()
  })
})

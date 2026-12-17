// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Article, ArticleRevision } from '@/server/content/domain'
import type { OwnerStoryWorkspace } from '@/server/owner/workspace'

import { useStoryEditor, type UseStoryEditorOptions } from './use-story-editor'

const navigation = vi.hoisted(() => ({ replace: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => navigation }))

interface RecordedRequest {
  readonly body: Record<string, unknown> | undefined
  readonly cache: RequestCache | undefined
  readonly method: string
  readonly url: string
}

type Responder = (request: RecordedRequest) => Promise<Response> | Response

const recoveryKey = 'magazine-owner-recovery:v1:article-1'
const newStoryRecoveryKey = 'magazine-owner-recovery:v1:new-story'
const requests: RecordedRequest[] = []
/** Answers for the next requests, in order. Without one, the fake server answers. */
const scripted: Responder[] = []
let serverArticle: Article
let serverRevisions: ArticleRevision[]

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

function resetServer() {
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
    updatedAt: new Date(Date.now()).toISOString(),
    version: serverArticle.version + 1,
  }
  return Response.json({ article: serverArticle, revision: next })
}

function fakeServer(request: RecordedRequest): Response {
  const { body, method, url } = request
  if (method === 'POST' && url === '/api/owner/stories') {
    serverArticle = { ...serverArticle, version: 0 }
    return saveOnServer(body!)
  }
  if (method === 'PATCH') {
    if (body!.expectedVersion !== serverArticle.version) {
      return Response.json({ conflict: true, error: 'Version conflict' }, { status: 409 })
    }
    return saveOnServer(body!)
  }
  if (method === 'GET') return Response.json(workspace())
  throw new Error(`Unexpected request: ${method} ${url}`)
}

const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
  const request: RecordedRequest = {
    body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    cache: init.cache,
    method: init.method ?? 'GET',
    url,
  }
  requests.push(request)
  const respond = scripted.shift() ?? fakeServer
  return respond(request)
})

function deferred() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

/** Runs timers due within `ms`, then lets every pending response and re-render finish. */
async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
    for (let turn = 0; turn < 25; turn += 1) await vi.advanceTimersByTimeAsync(0)
  })
}

function renderEditor(options: Partial<UseStoryEditorOptions> = {}) {
  return renderHook((props: Partial<UseStoryEditorOptions>) =>
    useStoryEditor({
      initialMedia: [],
      initialWorkspace: workspace(),
      timeZone: 'Europe/Stockholm',
      ...options,
      ...props,
    }),
  )
}

let uuid = 0

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.setSystemTime(new Date('2026-12-01T10:00:00.000Z'))
  vi.stubGlobal('fetch', fetchMock)
  vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(
    () => `00000000-0000-4000-8000-${String(++uuid).padStart(12, '0')}` as const,
  )
  requests.length = 0
  scripted.length = 0
  navigation.replace.mockReset()
  resetServer()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  window.localStorage.clear()
})

describe('useStoryEditor', () => {
  it('debounces autosave and keeps one save in flight, then saves newer edits on top', async () => {
    const { result } = renderEditor({ initialWorkspace: null })

    act(() => result.current.actions.changeTitle('A'))
    await advance(1_000)
    act(() => result.current.actions.changeTitle('A new story'))
    await advance(1_499)
    expect(requests).toEqual([])

    const firstSave = deferred()
    scripted.push(async (request) => {
      await firstSave.promise
      return fakeServer(request)
    })
    await advance(1)
    expect(requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
      'POST /api/owner/stories',
    ])
    expect(requests[0]!.body).toMatchObject({ dek: '', title: 'A new story' })
    expect(requests[0]!.body).not.toHaveProperty('expectedVersion')
    expect(result.current.state.saveState).toBe('saving')

    // Edits while the first save is in flight wait for it instead of sending a second request.
    act(() => result.current.actions.changeDek('Written while the first save was in flight.'))
    await advance(1_500)
    expect(requests).toHaveLength(1)

    firstSave.release()
    await advance(0)
    expect(requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
      'POST /api/owner/stories',
      'PATCH /api/owner/stories/article-1',
    ])
    expect(requests[1]!.body).toMatchObject({
      dek: 'Written while the first save was in flight.',
      expectedVersion: 1,
      title: 'A new story',
    })
    expect(requests[1]!.body!.idempotencyKey).not.toBe(requests[0]!.body!.idempotencyKey)
    expect(result.current.state.saveState).toBe('saved')
    expect(result.current.state.article).toMatchObject({ id: 'article-1', version: 2 })
    expect(window.localStorage.getItem(recoveryKey)).toBeNull()
    expect(window.localStorage.getItem(newStoryRecoveryKey)).toBeNull()
    expect(navigation.replace).toHaveBeenCalledExactlyOnceWith('/owner/stories/article-1')
  })

  it.each(['error', 'offline'] as const)(
    'offers edits made during creation on reload when the follow-up save is %s',
    async (saveState) => {
      const openCreatedStory = vi.fn(() => ({
        newStory: window.localStorage.getItem(newStoryRecoveryKey),
        story: window.localStorage.getItem(recoveryKey),
      }))
      const first = renderEditor({ initialWorkspace: null, openCreatedStory })
      const firstSave = deferred()
      scripted.push(async (request) => {
        await firstSave.promise
        return fakeServer(request)
      })
      act(() => first.result.current.actions.changeTitle('Title sent to the server'))
      await advance(1_500)

      const document = {
        content: [{ content: [{ text: 'Unsaved body text.', type: 'text' }], type: 'paragraph' }],
        type: 'doc',
      }
      act(() => {
        first.result.current.actions.changeTitle('Edited title')
        first.result.current.actions.changeDek('Edited summary')
        first.result.current.actions.changeDocument(document)
      })
      await advance(100)
      if (saveState === 'error') {
        scripted.push(() => Response.json({ error: 'Save failed' }, { status: 500 }))
      } else {
        vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
      }
      firstSave.release()
      await advance(1)

      expect(requests.map(({ method }) => method)).toEqual(
        saveState === 'error' ? ['POST', 'PATCH'] : ['POST'],
      )
      expect(first.result.current.state.saveState).toBe(saveState)
      expect(first.result.current.state.recovery).toBeNull()
      expect(openCreatedStory).toHaveBeenCalledExactlyOnceWith('article-1')
      const atNavigation = openCreatedStory.mock.results[0]!.value!
      expect(atNavigation.newStory).toBeNull()
      const edits = {
        articleId: 'article-1',
        baseVersion: 1,
        dek: 'Edited summary',
        document,
        title: 'Edited title',
      }
      expect(JSON.parse(atNavigation.story ?? '{}')).toMatchObject(edits)
      expect(window.localStorage.getItem(recoveryKey)).toBe(atNavigation.story)

      first.unmount()
      const reloaded = renderEditor()
      expect(reloaded.result.current.state.title).toBe('Title sent to the server')
      expect(reloaded.result.current.state.recovery).toMatchObject(edits)
      expect(renderEditor({ initialWorkspace: null }).result.current.state.recovery).toBeNull()
    },
  )

  it('keeps the new-story recovery copy when creation fails', async () => {
    const first = renderEditor({ initialWorkspace: null })
    scripted.push(() => Response.json({ error: 'Create failed' }, { status: 500 }))
    const title = 'A draft that has not been created yet'
    act(() => first.result.current.actions.changeTitle(title))
    await advance(1_500)

    expect(requests.map(({ method }) => method)).toEqual(['POST'])
    expect(first.result.current.state.saveState).toBe('error')
    expect(first.result.current.state.article).toBeNull()
    expect(window.localStorage.getItem(recoveryKey)).toBeNull()
    expect(navigation.replace).not.toHaveBeenCalled()

    first.unmount()
    const reloaded = renderEditor({ initialWorkspace: null })
    expect(reloaded.result.current.state.recovery).toMatchObject({ articleId: 'new-story', title })
  })

  it('replays a save whose response was lost with the same idempotency key', async () => {
    const { result } = renderEditor()

    act(() => result.current.actions.changeDek('A summary whose save response never arrives.'))
    scripted.push(() => Promise.reject(new TypeError('Failed to fetch')))
    await advance(1_500)
    expect(result.current.state.saveState).toBe('error')
    expect(result.current.state.message).toBe('Failed to fetch')
    expect(window.localStorage.getItem(recoveryKey)).toContain(
      'A summary whose save response never arrives.',
    )

    await act(() => result.current.actions.saveNow())
    await advance(0)
    expect(requests).toHaveLength(2)
    expect(requests[1]!.body).toEqual(requests[0]!.body)
    expect(result.current.state.saveState).toBe('saved')

    act(() => result.current.actions.changeDek('A newer summary is a new request.'))
    await advance(1_500)
    expect(requests).toHaveLength(3)
    expect(requests[2]!.body!.idempotencyKey).not.toBe(requests[0]!.body!.idempotencyKey)
  })

  it('keeps an offline edit on this device, offers it after a reload, and saves it once online', async () => {
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    const first = renderEditor()
    await act(async () => {
      window.dispatchEvent(new Event('offline'))
    })
    expect(first.result.current.state.saveState).toBe('offline')

    act(() => first.result.current.actions.changeTitle('Written on the train'))
    await advance(1_500)
    expect(requests).toEqual([])
    expect(first.result.current.state.saveState).toBe('offline')
    expect(first.result.current.state.message).toMatch(/offline/)
    expect(JSON.parse(window.localStorage.getItem(recoveryKey) ?? '{}')).toMatchObject({
      articleId: 'article-1',
      baseVersion: 1,
      title: 'Written on the train',
    })

    first.unmount()
    vi.setSystemTime(new Date('2026-12-01T10:05:00.000Z'))
    const reloaded = renderEditor()
    await advance(0)
    expect(reloaded.result.current.state.title).toBe('Saved story')
    expect(reloaded.result.current.state.recovery).toMatchObject({ title: 'Written on the train' })

    act(() => reloaded.result.current.actions.openRecovery())
    expect(reloaded.result.current.state.title).toBe('Written on the train')
    expect(reloaded.result.current.state.recovery).toBeNull()
    expect(reloaded.result.current.state.message).toBe(
      'Recovery copy opened. Review it, then save when ready.',
    )

    onLine.mockReturnValue(true)
    await act(async () => {
      window.dispatchEvent(new Event('online'))
    })
    await advance(0)
    expect(requests.map(({ method }) => method)).toEqual(['PATCH'])
    expect(requests[0]!.body).toMatchObject({ expectedVersion: 1, title: 'Written on the train' })
    expect(reloaded.result.current.state.saveState).toBe('saved')
  })

  it('stops on a version conflict, then saves the owner copy on top or opens the newest one', async () => {
    const { result } = renderEditor()
    serverArticle = { ...serverArticle, title: 'Saved in another window', version: 3 }

    act(() => result.current.actions.changeTitle('My local title'))
    await advance(1_500)
    expect(result.current.state.saveState).toBe('conflict')
    expect(result.current.state.message).toBe(
      'This story changed in another window. Your version is still safe on this device.',
    )

    await act(() => result.current.actions.resolveConflict(true))
    await advance(0)
    expect(requests.map(({ cache, method }) => `${method} ${cache ?? ''}`)).toEqual([
      'PATCH ',
      'GET no-store',
      'PATCH ',
    ])
    expect(requests[2]!.body).toMatchObject({ expectedVersion: 3, title: 'My local title' })
    expect(result.current.state.saveState).toBe('saved')
    expect(result.current.state.title).toBe('My local title')

    serverArticle = { ...serverArticle, title: 'Saved again elsewhere', version: 7 }
    act(() => result.current.actions.changeTitle('Another local title'))
    await advance(1_500)
    expect(result.current.state.saveState).toBe('conflict')
    await act(() => result.current.actions.resolveConflict(false))
    await advance(1_500)
    expect(requests.map(({ method }) => method)).toEqual(['PATCH', 'GET', 'PATCH', 'PATCH', 'GET'])
    expect(result.current.state.title).toBe('Saved again elsewhere')
    expect(result.current.state.article).toMatchObject({ version: 7 })
    expect(result.current.state.saveState).toBe('saved')
    expect(window.localStorage.getItem(recoveryKey)).toBeNull()
  })

  it('opens a new story at its own page by default, or wherever openCreatedStory sends it', async () => {
    const workspacePage = renderEditor({ initialWorkspace: null })
    act(() => workspacePage.result.current.actions.changeTitle('A story for the workspace'))
    await advance(1_500)
    expect(navigation.replace).toHaveBeenCalledExactlyOnceWith('/owner/stories/article-1')
    workspacePage.unmount()

    navigation.replace.mockReset()
    resetServer()
    requests.length = 0
    const first = vi.fn()
    const latest = vi.fn()
    const lab = renderEditor({ initialWorkspace: null, openCreatedStory: first })
    act(() => lab.result.current.actions.changeTitle('A story for the lab'))
    const save = deferred()
    scripted.push(async (request) => {
      await save.promise
      return fakeServer(request)
    })
    await advance(1_500)
    // A caller may pass a new function on every render: the latest one opens the story.
    lab.rerender({ openCreatedStory: latest })
    save.release()
    await advance(0)
    expect(first).not.toHaveBeenCalled()
    expect(latest).toHaveBeenCalledExactlyOnceWith('article-1')
    expect(navigation.replace).not.toHaveBeenCalled()

    // Later saves are updates, so nothing navigates again.
    act(() => lab.result.current.actions.changeDek('A summary added after the first save.'))
    await advance(1_500)
    expect(requests.map(({ method }) => method)).toEqual(['POST', 'PATCH'])
    expect(latest).toHaveBeenCalledOnce()
  })

  it('does not restart autosave when it receives a new openCreatedStory on every render', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    const { rerender, result } = renderEditor({ openCreatedStory: () => {} })
    act(() => result.current.actions.changeDek('One edit, saved once.'))
    expect(setItem).toHaveBeenCalledOnce()
    for (let render = 0; render < 5; render += 1) {
      rerender({ openCreatedStory: () => {} })
      await advance(400)
    }
    expect(setItem).toHaveBeenCalledOnce()
    expect(requests.map(({ method }) => method)).toEqual(['PATCH'])
    await advance(5_000)
    expect(requests).toHaveLength(1)
    expect(result.current.state.saveState).toBe('saved')
  })
})

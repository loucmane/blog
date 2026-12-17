'use client'

import type { JSONContent } from '@tiptap/core'
import { useRouter } from 'next/navigation'
import { useCallback, useEffect, useRef, useState } from 'react'

import type { Article, ArticleRevision, MediaAsset } from '@/server/content/domain'
import type { ContentNode } from '@/server/content/document'
import { emptyEditorDocument } from '@/server/owner/document'
import {
  ownerRecoveryKey,
  parseOwnerRecovery,
  recoveryIsNewer,
  serializeOwnerRecovery,
  type OwnerRecoveryDraft,
} from '@/server/owner/recovery'
import type { OwnerStoryWorkspace } from '@/server/owner/workspace'

/*
 * The owner story editor controller. It owns the story's state and every request the editor makes:
 * debounced autosave with one request in flight at a time, the local recovery copy, offline
 * retries, version conflicts, media, preview, revision restore, and publication. Presentations,
 * StoryEditor and the design-lab directions, render its state and call its actions; they never
 * fetch, persist, or decide publication state themselves.
 */

export type StorySaveState = 'conflict' | 'error' | 'idle' | 'offline' | 'saved' | 'saving'
export type StoryLifecycleAction =
  'cancel-schedule' | 'delete' | 'publish' | 'restore' | 'schedule' | 'unpublish'

export interface UseStoryEditorOptions {
  readonly initialMedia: readonly MediaAsset[]
  readonly initialWorkspace: OwnerStoryWorkspace | null
  /**
   * Opens the story once its first save has created it. Without it, the editor replaces the URL
   * with the story's own page, `/owner/stories/<id>`. The latest function is used, so a caller may
   * pass a new one on every render without restarting autosave.
   */
  readonly openCreatedStory?: ((articleId: string) => void) | undefined
  readonly timeZone: string
}

/** What a presentation reads. Only the controller's actions change it. */
export interface StoryEditorState {
  /** The outcome of the last lifecycle, preview, or restore action; shown instead of `message`. */
  readonly actionMessage: string | null
  /** The saved story, or null until the first save creates it. */
  readonly article: Article | null
  /** The owner has asked to unpublish and is giving a reason. */
  readonly confirmingUnpublish: boolean
  readonly currentRevisionId: string | null
  /** The story is in deleted stories and can only be restored. */
  readonly deleted: boolean
  /** What the owner has typed to confirm deletion. It must equal the saved title. */
  readonly deleteConfirmation: string
  readonly dek: string
  readonly document: JSONContent
  readonly isLifecyclePending: boolean
  readonly isPreviewPending: boolean
  readonly isRestoringRevision: boolean
  readonly media: readonly MediaAsset[]
  /** The save status in plain language. */
  readonly message: string
  /** A lifecycle action, preview, or restore is running, so every owner control is disabled. */
  readonly ownerControlsDisabled: boolean
  /** A local copy newer than the saved story, offered until the owner opens or discards it. */
  readonly recovery: OwnerRecoveryDraft | null
  /** Newest first. */
  readonly revisions: readonly ArticleRevision[]
  readonly saveState: StorySaveState
  /** The `datetime-local` value for scheduling, in `timeZone`. */
  readonly scheduleAt: string
  readonly timeZone: string
  readonly title: string
  readonly unpublishReason: string
}

/** The only ways a presentation changes the story. */
export interface StoryEditorActions {
  /** Adds an uploaded asset to the media the editor can insert. */
  readonly addMedia: (asset: MediaAsset) => void
  /** Closes the unpublish confirmation and clears its reason. */
  readonly cancelUnpublish: () => void
  readonly changeDeleteConfirmation: (value: string) => void
  readonly changeDek: (dek: string) => void
  readonly changeDocument: (document: JSONContent) => void
  readonly changeScheduleAt: (value: string) => void
  readonly changeTitle: (title: string) => void
  readonly changeUnpublishReason: (value: string) => void
  /** Keeps the server copy: forgets the offered recovery copy. */
  readonly discardRecovery: () => void
  /** Saves the latest draft first, except to restore a deleted story, then runs the action. */
  readonly lifecycle: (action: StoryLifecycleAction) => Promise<void>
  /** Saves the latest draft, then opens its private preview in a new window. */
  readonly openPreview: () => Promise<void>
  /** Opens the offered recovery copy in the editor, ready to save. */
  readonly openRecovery: () => void
  /** Asks for a reason before unpublishing. */
  readonly requestUnpublish: () => void
  /** Reloads the newest saved story, then saves the owner's copy over it or opens the newest one. */
  readonly resolveConflict: (keepLocal: boolean) => Promise<void>
  /** Saves the latest draft, then restores an earlier revision as a new draft. */
  readonly restoreRevision: (revisionId: string) => Promise<void>
  readonly saveNow: () => Promise<void>
}

export interface StoryEditorController {
  readonly actions: StoryEditorActions
  readonly state: StoryEditorState
}

interface DraftSnapshot {
  readonly article: Article | null
  readonly dek: string
  readonly document: JSONContent
  readonly revisionId: string | null
  readonly title: string
}

interface MutationResult {
  readonly article: Article
  readonly revision?: ArticleRevision
}

function mutationKey(): string {
  return globalThis.crypto.randomUUID()
}

function editorJson(document: ContentNode): JSONContent {
  return structuredClone(document) as JSONContent
}

function storeRecoveryCopy(snapshot: DraftSnapshot, savedAt = new Date().toISOString()) {
  const recoveryDraft: OwnerRecoveryDraft = {
    articleId: snapshot.article?.id ?? 'new-story',
    baseVersion: snapshot.article?.version ?? 1,
    dek: snapshot.dek,
    document: snapshot.document,
    savedAt,
    title: snapshot.title,
  }
  window.localStorage.setItem(
    ownerRecoveryKey(recoveryDraft.articleId),
    serializeOwnerRecovery(recoveryDraft),
  )
}

async function responseJson(response: Response): Promise<Record<string, unknown>> {
  const result = (await response.json()) as Record<string, unknown>
  if (!response.ok) {
    throw Object.assign(new Error(String(result.error ?? 'The request could not be completed.')), {
      conflict: result.conflict,
      status: response.status,
    })
  }
  return result
}

export function useStoryEditor({
  initialMedia,
  initialWorkspace,
  openCreatedStory,
  timeZone,
}: UseStoryEditorOptions): StoryEditorController {
  const router = useRouter()
  const [article, setArticle] = useState(initialWorkspace?.article ?? null)
  const [actionMessage, setActionMessage] = useState<string | null>(null)
  const [currentRevisionId, setCurrentRevisionId] = useState(
    initialWorkspace?.currentRevision.id ?? null,
  )
  const [dek, setDek] = useState(initialWorkspace?.article.dek ?? '')
  const [document, setDocument] = useState<JSONContent>(
    editorJson(initialWorkspace?.currentRevision.document.document ?? emptyEditorDocument()),
  )
  const [media, setMedia] = useState<readonly MediaAsset[]>(initialMedia)
  const [message, setMessage] = useState('Your work saves automatically.')
  const [recovery, setRecovery] = useState<OwnerRecoveryDraft | null>(null)
  const [revisions, setRevisions] = useState<readonly ArticleRevision[]>(
    initialWorkspace?.revisions ?? [],
  )
  const [saveState, setSaveState] = useState<StorySaveState>('idle')
  const [scheduleAt, setScheduleAt] = useState('')
  const [title, setTitle] = useState(initialWorkspace?.article.title ?? '')
  const [deleteConfirmation, setDeleteConfirmation] = useState('')
  const [confirmingUnpublish, setConfirmingUnpublish] = useState(false)
  const [unpublishReason, setUnpublishReason] = useState('')
  const [isLifecyclePending, setIsLifecyclePending] = useState(false)
  const [isPreviewPending, setIsPreviewPending] = useState(false)
  const [isRestoringRevision, setIsRestoringRevision] = useState(false)
  const dirtyGenerationRef = useRef(0)
  const initialRenderRef = useRef(true)
  const inFlightRef = useRef<Promise<MutationResult | null> | null>(null)
  const persistedGenerationRef = useRef(0)
  const latestRef = useRef<DraftSnapshot>({
    article: initialWorkspace?.article ?? null,
    dek: initialWorkspace?.article.dek ?? '',
    document: editorJson(
      initialWorkspace?.currentRevision.document.document ?? emptyEditorDocument(),
    ),
    revisionId: initialWorkspace?.currentRevision.id ?? null,
    title: initialWorkspace?.article.title ?? '',
  })
  const requestIdentityRef = useRef<{ fingerprint: string; key: string } | null>(null)
  const actionRequestIdentityRef = useRef<{ fingerprint: string; key: string } | null>(null)
  const restoreRequestIdentityRef = useRef<{ fingerprint: string; key: string } | null>(null)
  const lifecycleInProgressRef = useRef(false)
  const previewInProgressRef = useRef(false)
  const restoreActionInProgressRef = useRef(false)
  const restoreInProgressRef = useRef(false)
  const suppressAutosaveRef = useRef(false)
  // Read when the first save returns, so a new function each render never changes persistDraft.
  const openCreatedStoryRef = useRef(openCreatedStory)
  const isNewStoryPage = initialWorkspace === null

  latestRef.current = { article, dek, document, revisionId: currentRevisionId, title }
  openCreatedStoryRef.current = openCreatedStory

  const markChanged = useCallback(() => {
    setActionMessage(null)
    dirtyGenerationRef.current += 1
  }, [])

  useEffect(() => {
    // The creating editor already has the edits it stored for the story page.
    if (article && isNewStoryPage) return
    const key = ownerRecoveryKey(article?.id ?? 'new-story')
    const candidate = parseOwnerRecovery(window.localStorage.getItem(key))
    if (
      candidate &&
      (!article ||
        recoveryIsNewer(candidate, article.updatedAt) ||
        candidate.baseVersion > article.version)
    ) {
      setRecovery(candidate)
    }
  }, [article, isNewStoryPage])

  const persistDraft = useCallback(async (): Promise<MutationResult | null> => {
    if (restoreInProgressRef.current) return null
    if (inFlightRef.current) return inFlightRef.current
    const snapshot = latestRef.current
    if (!snapshot.title.trim()) {
      setSaveState('error')
      setMessage('Add a title before saving this story to the magazine.')
      return null
    }
    if (snapshot.article && persistedGenerationRef.current >= dirtyGenerationRef.current) {
      setSaveState('saved')
      setMessage('All changes are saved.')
      return { article: snapshot.article }
    }
    if (!navigator.onLine) {
      setSaveState('offline')
      setMessage('You are offline. This draft is safe on this device and will retry when online.')
      return null
    }
    const generation = dirtyGenerationRef.current
    const fingerprint = JSON.stringify({
      articleId: snapshot.article?.id ?? null,
      dek: snapshot.dek,
      document: snapshot.document,
      title: snapshot.title,
      version: snapshot.article?.version ?? null,
    })
    if (requestIdentityRef.current?.fingerprint !== fingerprint) {
      requestIdentityRef.current = { fingerprint, key: mutationKey() }
    }
    const request = (async () => {
      setSaveState('saving')
      setMessage('Saving…')
      const response = await fetch(
        snapshot.article ? `/api/owner/stories/${snapshot.article.id}` : '/api/owner/stories',
        {
          body: JSON.stringify({
            dek: snapshot.dek,
            document: snapshot.document,
            ...(snapshot.article ? { expectedVersion: snapshot.article.version } : {}),
            idempotencyKey: requestIdentityRef.current!.key,
            title: snapshot.title,
          }),
          headers: { 'content-type': 'application/json' },
          method: snapshot.article ? 'PATCH' : 'POST',
        },
      )
      const result = (await responseJson(response)) as unknown as MutationResult
      persistedGenerationRef.current = Math.max(persistedGenerationRef.current, generation)
      latestRef.current = {
        ...latestRef.current,
        article: result.article,
        revisionId: result.revision?.id ?? latestRef.current.revisionId,
      }
      setArticle(result.article)
      if (result.revision) {
        setCurrentRevisionId(result.revision.id)
        setRevisions((current) => [
          result.revision!,
          ...current.filter(({ id }) => id !== result.revision!.id),
        ])
      }
      requestIdentityRef.current = null
      const hasNewerEdits = generation !== dirtyGenerationRef.current
      if (!hasNewerEdits) {
        window.localStorage.removeItem(ownerRecoveryKey(result.article.id))
        setSaveState('saved')
        setMessage(
          `Saved ${new Date(result.article.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`,
        )
      }
      if (!snapshot.article) {
        try {
          if (hasNewerEdits) {
            // A reload must see these edits as newer than the newly created server draft.
            const savedAt = Math.max(Date.now(), Date.parse(result.article.updatedAt) + 1)
            storeRecoveryCopy(latestRef.current, new Date(savedAt).toISOString())
          }
          window.localStorage.removeItem(ownerRecoveryKey('new-story'))
          setRecovery(null)
        } catch {
          setMessage(
            'This browser could not store a recovery copy. Keep this tab open while saving.',
          )
        }
        const openStory = openCreatedStoryRef.current
        if (openStory) openStory(result.article.id)
        else router.replace(`/owner/stories/${result.article.id}`)
      }
      return result
    })()
      .catch((error: unknown) => {
        const conflict =
          typeof error === 'object' && error !== null && 'status' in error && error.status === 409
        setSaveState(conflict ? 'conflict' : navigator.onLine ? 'error' : 'offline')
        setMessage(
          conflict
            ? 'This story changed in another window. Your version is still safe on this device.'
            : error instanceof Error
              ? error.message
              : 'The story could not be saved. Your local recovery copy is still safe.',
        )
        return null
      })
      .finally(() => {
        inFlightRef.current = null
        if (generation !== dirtyGenerationRef.current) {
          window.setTimeout(() => void persistDraft(), 0)
        }
      })
    inFlightRef.current = request
    return request
  }, [router])

  const persistDraftThroughGeneration = useCallback(
    async (generation: number): Promise<MutationResult | null> => {
      let result = await persistDraft()
      while (result && persistedGenerationRef.current < generation) {
        result = await persistDraft()
      }
      return result
    },
    [persistDraft],
  )

  useEffect(() => {
    if (initialRenderRef.current) {
      initialRenderRef.current = false
      return
    }
    if (suppressAutosaveRef.current) {
      suppressAutosaveRef.current = false
      return
    }
    try {
      storeRecoveryCopy(latestRef.current)
    } catch {
      setMessage('This browser could not store a recovery copy. Keep this tab open while saving.')
    }
    const timer = window.setTimeout(() => void persistDraft(), 1_500)
    return () => window.clearTimeout(timer)
  }, [dek, document, persistDraft, title])

  useEffect(() => {
    function online() {
      setActionMessage(null)
      setMessage('Connection restored. Saving your latest changes…')
      void persistDraft()
    }
    function offline() {
      setActionMessage(null)
      setSaveState('offline')
      setMessage('You are offline. This draft is safe on this device.')
    }
    window.addEventListener('online', online)
    window.addEventListener('offline', offline)
    return () => {
      window.removeEventListener('online', online)
      window.removeEventListener('offline', offline)
    }
  }, [persistDraft])

  async function lifecycle(action: StoryLifecycleAction) {
    if (
      lifecycleInProgressRef.current ||
      previewInProgressRef.current ||
      restoreActionInProgressRef.current
    ) {
      return
    }
    lifecycleInProgressRef.current = true
    setIsLifecyclePending(true)
    setActionMessage(
      action === 'schedule'
        ? 'Scheduling…'
        : action === 'publish'
          ? 'Publishing…'
          : 'Updating publication status…',
    )
    try {
      const requiresCurrentDraft = action !== 'restore'
      let saved: MutationResult | null = null
      if (requiresCurrentDraft) {
        let generation = dirtyGenerationRef.current
        saved = await persistDraftThroughGeneration(generation)
        while (saved && generation !== dirtyGenerationRef.current) {
          generation = dirtyGenerationRef.current
          saved = await persistDraftThroughGeneration(generation)
        }
        if (!saved) {
          setActionMessage(
            'Save the latest draft successfully before changing its publication status.',
          )
          return
        }
      }
      const current = saved?.article ?? latestRef.current.article
      const revisionId = saved?.revision?.id ?? latestRef.current.revisionId
      if (!current || !revisionId) return
      const requestInput = {
        action,
        expectedVersion: current.version,
        ...(action === 'publish' || action === 'schedule' ? { revisionId } : {}),
        ...(action === 'schedule' ? { localDateTime: scheduleAt, timeZone } : {}),
        ...(action === 'unpublish' ? { reason: unpublishReason.trim() } : {}),
      }
      const fingerprint = JSON.stringify({ articleId: current.id, ...requestInput })
      if (actionRequestIdentityRef.current?.fingerprint !== fingerprint) {
        actionRequestIdentityRef.current = { fingerprint, key: mutationKey() }
      }
      const response = await fetch(`/api/owner/stories/${current.id}/actions`, {
        body: JSON.stringify({
          ...requestInput,
          idempotencyKey: actionRequestIdentityRef.current.key,
        }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      })
      const result = await responseJson(response)
      actionRequestIdentityRef.current = null
      const nextArticle = ('article' in result ? result.article : result) as Article
      setArticle(nextArticle)
      setSaveState('saved')
      setActionMessage(
        action === 'publish'
          ? 'Published. Readers can now see this version.'
          : action === 'schedule'
            ? `Scheduled for ${new Date(nextArticle.scheduledAt!).toLocaleString(undefined, {
                timeZone,
              })} (${timeZone}).`
            : action === 'cancel-schedule'
              ? 'Scheduled publication cancelled. The current reader version is unchanged.'
              : action === 'unpublish'
                ? 'Unpublished. The story remains safe in your workspace.'
                : action === 'delete'
                  ? 'Moved to deleted stories. You can restore it.'
                  : 'Story restored to your workspace.',
      )
      setDeleteConfirmation('')
      if (action === 'unpublish') {
        setConfirmingUnpublish(false)
        setUnpublishReason('')
      }
    } catch (error) {
      setSaveState('error')
      setActionMessage(
        error instanceof Error ? error.message : 'The publication status did not change.',
      )
    } finally {
      lifecycleInProgressRef.current = false
      setIsLifecyclePending(false)
    }
  }

  async function openPreview() {
    if (
      lifecycleInProgressRef.current ||
      previewInProgressRef.current ||
      restoreActionInProgressRef.current
    ) {
      return
    }
    const previewWindow = window.open('about:blank', '_blank')
    if (!previewWindow) {
      setActionMessage('Your browser blocked the preview window. Allow pop-ups, then try again.')
      return
    }
    previewWindow.opener = null
    previewInProgressRef.current = true
    setIsPreviewPending(true)
    setActionMessage('Saving your latest changes for preview…')
    try {
      let generation = dirtyGenerationRef.current
      let saved = await persistDraftThroughGeneration(generation)
      while (saved && generation !== dirtyGenerationRef.current) {
        generation = dirtyGenerationRef.current
        saved = await persistDraftThroughGeneration(generation)
      }
      const current = saved?.article ?? latestRef.current.article
      if (!saved || !current) {
        previewWindow.close()
        setActionMessage('Save the latest draft successfully before opening preview.')
        return
      }
      previewWindow.location.replace(
        new URL(`/owner/stories/${current.id}/preview`, window.location.origin).toString(),
      )
      setActionMessage('Preview opened with your latest saved changes.')
    } catch (error) {
      previewWindow.close()
      setActionMessage(error instanceof Error ? error.message : 'The preview could not be opened.')
    } finally {
      previewInProgressRef.current = false
      setIsPreviewPending(false)
    }
  }

  async function restoreRevision(revisionId: string) {
    if (
      lifecycleInProgressRef.current ||
      previewInProgressRef.current ||
      restoreActionInProgressRef.current
    ) {
      return
    }
    restoreActionInProgressRef.current = true
    setIsRestoringRevision(true)
    setActionMessage('Restoring revision…')
    try {
      let generation = dirtyGenerationRef.current
      let saved = await persistDraftThroughGeneration(generation)
      while (saved && generation !== dirtyGenerationRef.current) {
        generation = dirtyGenerationRef.current
        saved = await persistDraftThroughGeneration(generation)
      }
      if (!saved) {
        setActionMessage('Save the latest draft successfully before restoring a revision.')
        return
      }
      const current = saved.article ?? latestRef.current.article
      if (!current) return
      const restoreGeneration = dirtyGenerationRef.current
      restoreInProgressRef.current = true
      const requestInput = {
        action: 'restore-revision' as const,
        expectedVersion: current.version,
        revisionId,
      }
      const fingerprint = JSON.stringify({ articleId: current.id, ...requestInput })
      if (restoreRequestIdentityRef.current?.fingerprint !== fingerprint) {
        restoreRequestIdentityRef.current = { fingerprint, key: mutationKey() }
      }
      const response = await fetch(`/api/owner/stories/${current.id}/actions`, {
        body: JSON.stringify({
          ...requestInput,
          idempotencyKey: restoreRequestIdentityRef.current.key,
        }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      })
      const result = (await responseJson(response)) as unknown as MutationResult
      restoreRequestIdentityRef.current = null
      setArticle(result.article)
      if (result.revision) {
        const editsDuringRestore = dirtyGenerationRef.current !== restoreGeneration
        setCurrentRevisionId(result.revision.id)
        setRevisions((currentRevisions) => [result.revision!, ...currentRevisions])
        if (editsDuringRestore) {
          latestRef.current = {
            ...latestRef.current,
            article: result.article,
            revisionId: result.revision.id,
          }
          restoreInProgressRef.current = false
          const resaved = await persistDraftThroughGeneration(dirtyGenerationRef.current)
          setActionMessage(
            resaved
              ? 'Revision restored. Edits made during recovery were saved as the latest draft.'
              : 'Revision restored, but newer edits remain safe on this device and still need saving.',
          )
          return
        }
        const nextDocument = editorJson(result.revision.document.document)
        const nextTitle = result.revision.title ?? result.revision.document.title
        const nextDek = result.revision.dek ?? latestRef.current.dek
        suppressAutosaveRef.current = true
        persistedGenerationRef.current = dirtyGenerationRef.current
        latestRef.current = {
          article: result.article,
          dek: nextDek,
          document: nextDocument,
          revisionId: result.revision.id,
          title: nextTitle,
        }
        setDocument(nextDocument)
        setTitle(nextTitle)
        setDek(nextDek)
      }
      setActionMessage('Revision restored as a new draft. The newer history is still available.')
    } catch (error) {
      setActionMessage(
        error instanceof Error ? error.message : 'That revision could not be restored.',
      )
    } finally {
      restoreActionInProgressRef.current = false
      restoreInProgressRef.current = false
      setIsRestoringRevision(false)
    }
  }

  async function resolveConflict(keepLocal: boolean) {
    setActionMessage(null)
    const current = latestRef.current.article
    if (!current) return
    setMessage('Loading the newest saved version…')
    try {
      const response = await fetch(`/api/owner/stories/${current.id}`, { cache: 'no-store' })
      const workspace = (await responseJson(response)) as unknown as OwnerStoryWorkspace
      setArticle(workspace.article)
      setCurrentRevisionId(workspace.currentRevision.id)
      setRevisions(workspace.revisions)
      latestRef.current = {
        ...latestRef.current,
        article: workspace.article,
        revisionId: workspace.currentRevision.id,
      }
      if (!keepLocal) {
        suppressAutosaveRef.current = true
        persistedGenerationRef.current = dirtyGenerationRef.current
        setTitle(workspace.article.title)
        setDek(workspace.article.dek)
        setDocument(editorJson(workspace.currentRevision.document.document))
        latestRef.current = {
          article: workspace.article,
          dek: workspace.article.dek,
          document: editorJson(workspace.currentRevision.document.document),
          revisionId: workspace.currentRevision.id,
          title: workspace.article.title,
        }
        window.localStorage.removeItem(ownerRecoveryKey(current.id))
        setSaveState('saved')
        setMessage('The newest server copy is open. Your older revisions remain available.')
        return
      }
      markChanged()
      setSaveState('idle')
      setMessage('Your copy is ready to save on top of the newest version.')
      window.setTimeout(() => void persistDraft(), 0)
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'The newest version could not be loaded.')
    }
  }

  function recoverLocalDraft() {
    if (!recovery) return
    setActionMessage(null)
    setTitle(recovery.title)
    setDek(recovery.dek)
    setDocument(recovery.document as JSONContent)
    markChanged()
    setRecovery(null)
    setMessage('Recovery copy opened. Review it, then save when ready.')
  }

  const deleted = article?.deletedAt !== null && article?.deletedAt !== undefined
  const ownerControlsDisabled = isLifecyclePending || isPreviewPending || isRestoringRevision

  return {
    actions: {
      addMedia: (asset) => setMedia((current) => [asset, ...current]),
      cancelUnpublish: () => {
        setConfirmingUnpublish(false)
        setUnpublishReason('')
      },
      changeDeleteConfirmation: setDeleteConfirmation,
      changeDek: (nextDek) => {
        setDek(nextDek)
        markChanged()
      },
      changeDocument: (nextDocument) => {
        setDocument(nextDocument)
        markChanged()
      },
      changeScheduleAt: setScheduleAt,
      changeTitle: (nextTitle) => {
        setTitle(nextTitle)
        markChanged()
      },
      changeUnpublishReason: setUnpublishReason,
      discardRecovery: () => {
        if (!recovery) return
        window.localStorage.removeItem(ownerRecoveryKey(recovery.articleId))
        setRecovery(null)
      },
      lifecycle,
      openPreview,
      openRecovery: recoverLocalDraft,
      requestUnpublish: () => {
        setActionMessage(null)
        setConfirmingUnpublish(true)
      },
      resolveConflict,
      restoreRevision,
      saveNow: async () => {
        setActionMessage(null)
        await persistDraft()
      },
    },
    state: {
      actionMessage,
      article,
      confirmingUnpublish,
      currentRevisionId,
      deleted,
      deleteConfirmation,
      dek,
      document,
      isLifecyclePending,
      isPreviewPending,
      isRestoringRevision,
      media,
      message,
      ownerControlsDisabled,
      recovery,
      revisions,
      saveState,
      scheduleAt,
      timeZone,
      title,
      unpublishReason,
    },
  }
}

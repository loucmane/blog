'use client'

import type { MediaAsset } from '@/server/content/domain'
import type { OwnerStoryWorkspace } from '@/server/owner/workspace'

import { MediaLibrary } from './media-library'
import { StructuredEditor } from './structured-editor'
import {
  useStoryEditor,
  type StoryEditorActions,
  type StoryEditorState,
  type UseStoryEditorOptions,
} from './use-story-editor'

interface StoryEditorProps {
  readonly initialMedia: readonly MediaAsset[]
  readonly initialWorkspace: OwnerStoryWorkspace | null
  /** See `UseStoryEditorOptions.openCreatedStory`. */
  readonly openCreatedStory?: UseStoryEditorOptions['openCreatedStory']
  readonly timeZone: string
}

export interface StoryEditorWorkspaceProps {
  readonly actions: StoryEditorActions
  readonly state: StoryEditorState
}

/** The owner workspace's editor layout. It renders the controller's state and calls its actions. */
export function StoryEditorWorkspace({ actions, state }: StoryEditorWorkspaceProps) {
  const {
    actionMessage,
    article,
    confirmingUnpublish,
    currentRevisionId,
    deleteConfirmation,
    deleted,
    dek,
    document,
    isPreviewPending,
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
  } = state

  return (
    <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_22rem]">
      <div className="min-w-0 space-y-5">
        {recovery ? (
          <section className="rounded-xl border-2 border-primary bg-accent p-4" role="alert">
            <h2 className="font-semibold">A newer recovery copy is available</h2>
            <p className="mt-1 text-sm">
              It was saved on this device at {new Date(recovery.savedAt).toLocaleString()}.
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-foreground"
                disabled={ownerControlsDisabled}
                onClick={actions.openRecovery}
                type="button"
              >
                Open recovery copy
              </button>
              <button
                className="min-h-11 rounded-md border border-border bg-card px-4"
                disabled={ownerControlsDisabled}
                onClick={actions.discardRecovery}
                type="button"
              >
                Keep server copy
              </button>
            </div>
          </section>
        ) : null}

        <div className="rounded-xl border border-border bg-card p-5">
          <label className="grid gap-2" htmlFor="story-title">
            <span className="text-sm font-semibold">Story title</span>
            <input
              className="min-h-14 rounded-md border border-input bg-background px-4 font-serif text-2xl"
              disabled={ownerControlsDisabled}
              id="story-title"
              maxLength={300}
              onChange={(event) => actions.changeTitle(event.target.value)}
              placeholder="A clear, inviting headline"
              value={title}
            />
          </label>
          <label className="mt-4 grid gap-2" htmlFor="story-summary">
            <span className="text-sm font-semibold">Short summary</span>
            <textarea
              className="min-h-24 rounded-md border border-input bg-background p-4"
              disabled={ownerControlsDisabled}
              id="story-summary"
              maxLength={2_000}
              onChange={(event) => actions.changeDek(event.target.value)}
              placeholder="Tell readers what this story is about."
              value={dek}
            />
          </label>
        </div>

        <StructuredEditor
          disabled={ownerControlsDisabled}
          media={media}
          onChange={actions.changeDocument}
          value={document}
        />
      </div>

      <aside className="space-y-5">
        <section className="sticky top-4 rounded-xl border border-border bg-card p-5 shadow-sm">
          <div className="flex items-center justify-between gap-3">
            <h2 className="font-semibold">Story status</h2>
            <span className="rounded-full bg-muted px-3 py-1 text-xs font-semibold uppercase tracking-wide">
              {deleted ? 'deleted' : (article?.status ?? 'new draft')}
            </span>
          </div>
          <p
            aria-live="polite"
            className="mt-3 min-h-10 text-sm text-muted-foreground"
            data-save-state={saveState}
            role="status"
          >
            {actionMessage ?? message}
          </p>
          {saveState === 'conflict' ? (
            <div className="mt-3 grid gap-2 rounded-lg bg-accent p-3">
              <button
                className="min-h-11 rounded-md bg-primary px-3 font-semibold text-primary-foreground"
                disabled={ownerControlsDisabled}
                onClick={() => void actions.resolveConflict(true)}
                type="button"
              >
                Keep my copy and save again
              </button>
              <button
                className="min-h-11 rounded-md border border-border bg-card px-3 font-semibold"
                disabled={ownerControlsDisabled}
                onClick={() => void actions.resolveConflict(false)}
                type="button"
              >
                Open the newest server copy
              </button>
            </div>
          ) : null}
          <button
            className="mt-3 min-h-11 w-full rounded-md border border-border bg-background px-4 font-semibold"
            disabled={ownerControlsDisabled}
            onClick={() => void actions.saveNow()}
            type="button"
          >
            Save now
          </button>
          {article && !deleted ? (
            <button
              className="mt-2 min-h-11 w-full rounded-md border border-border px-4 font-semibold"
              disabled={ownerControlsDisabled}
              onClick={() => void actions.openPreview()}
              type="button"
            >
              {isPreviewPending ? 'Preparing preview…' : 'Preview'}
            </button>
          ) : null}

          {article && !deleted ? (
            <div className="mt-5 space-y-3 border-t border-border pt-5">
              <button
                className="min-h-11 w-full rounded-md bg-primary px-4 font-semibold text-primary-foreground"
                disabled={ownerControlsDisabled}
                onClick={() => void actions.lifecycle('publish')}
                type="button"
              >
                {article.status === 'published' ? 'Publish latest changes' : 'Publish now'}
              </button>
              <label className="grid gap-1 text-sm" htmlFor="schedule-at">
                Schedule for
                <input
                  className="min-h-11 rounded-md border border-input bg-background px-3"
                  disabled={ownerControlsDisabled}
                  id="schedule-at"
                  onChange={(event) => actions.changeScheduleAt(event.target.value)}
                  type="datetime-local"
                  value={scheduleAt}
                />
              </label>
              <p className="text-xs text-muted-foreground">Time zone: {timeZone}</p>
              <button
                className="min-h-11 w-full rounded-md border border-border bg-background px-4 font-semibold"
                disabled={ownerControlsDisabled || !scheduleAt}
                onClick={() => void actions.lifecycle('schedule')}
                type="button"
              >
                Schedule publication
              </button>
              {article.status === 'published' || article.status === 'scheduled' ? (
                confirmingUnpublish ? (
                  <div
                    aria-labelledby="unpublish-title"
                    className="grid gap-3 rounded-lg border border-destructive/50 bg-destructive/5 p-3"
                    role="group"
                  >
                    <p className="font-semibold" id="unpublish-title">
                      Unpublish this story?
                    </p>
                    <p className="text-sm text-muted-foreground">
                      Readers will lose access immediately, and any scheduled publication will be
                      cancelled. The story and its revision history stay safe here.
                    </p>
                    <label className="grid gap-1 text-sm" htmlFor="unpublish-reason">
                      Reason for the editorial record
                      <textarea
                        className="min-h-24 rounded-md border border-input bg-background p-3"
                        disabled={ownerControlsDisabled}
                        id="unpublish-reason"
                        maxLength={1_000}
                        onChange={(event) => actions.changeUnpublishReason(event.target.value)}
                        placeholder="For example: Needs a factual correction"
                        value={unpublishReason}
                      />
                    </label>
                    <button
                      className="min-h-11 rounded-md bg-destructive px-4 font-semibold text-destructive-foreground disabled:opacity-50"
                      disabled={ownerControlsDisabled || !unpublishReason.trim()}
                      onClick={() => void actions.lifecycle('unpublish')}
                      type="button"
                    >
                      Unpublish story
                    </button>
                    <button
                      className="min-h-11 rounded-md border border-border bg-background px-4 font-semibold"
                      disabled={ownerControlsDisabled}
                      onClick={actions.cancelUnpublish}
                      type="button"
                    >
                      Keep current status
                    </button>
                  </div>
                ) : (
                  <button
                    className="min-h-11 w-full rounded-md border border-border bg-background px-4 font-semibold"
                    disabled={ownerControlsDisabled}
                    onClick={actions.requestUnpublish}
                    type="button"
                  >
                    Unpublish
                  </button>
                )
              ) : null}
              {article.status === 'scheduled' ? (
                <button
                  className="min-h-11 w-full rounded-md border border-border bg-background px-4 font-semibold"
                  disabled={ownerControlsDisabled}
                  onClick={() => void actions.lifecycle('cancel-schedule')}
                  type="button"
                >
                  Cancel scheduled publication
                </button>
              ) : null}
            </div>
          ) : null}

          {article ? (
            <div className="mt-5 border-t border-border pt-5">
              {deleted ? (
                <button
                  className="min-h-11 w-full rounded-md bg-primary px-4 font-semibold text-primary-foreground"
                  disabled={ownerControlsDisabled}
                  onClick={() => void actions.lifecycle('restore')}
                  type="button"
                >
                  Restore story
                </button>
              ) : (
                <>
                  <label className="grid gap-1 text-sm" htmlFor="confirm-delete">
                    To delete, type the story title
                    <input
                      className="min-h-11 rounded-md border border-input bg-background px-3"
                      disabled={ownerControlsDisabled}
                      id="confirm-delete"
                      onChange={(event) => actions.changeDeleteConfirmation(event.target.value)}
                      value={deleteConfirmation}
                    />
                  </label>
                  <button
                    className="mt-2 min-h-11 w-full rounded-md bg-destructive px-4 font-semibold text-destructive-foreground disabled:opacity-50"
                    disabled={ownerControlsDisabled || deleteConfirmation !== article.title}
                    onClick={() => void actions.lifecycle('delete')}
                    type="button"
                  >
                    Move to deleted stories
                  </button>
                </>
              )}
            </div>
          ) : null}
        </section>

        <MediaLibrary disabled={ownerControlsDisabled} media={media} onAdded={actions.addMedia} />

        {revisions.length > 0 ? (
          <section
            aria-labelledby="revision-title"
            className="rounded-xl border border-border bg-card p-5"
          >
            <h2 className="font-semibold" id="revision-title">
              Revision history
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Restoring creates a new draft. Nothing is erased.
            </p>
            <ol className="mt-3 space-y-2">
              {revisions.slice(0, 12).map((revision) => (
                <li className="rounded-md bg-muted p-3 text-sm" key={revision.id}>
                  <p>Revision {revision.revisionNumber}</p>
                  {revision.title ? <p className="font-semibold">{revision.title}</p> : null}
                  {revision.dek ? (
                    <p className="line-clamp-2 text-muted-foreground">{revision.dek}</p>
                  ) : null}
                  <p className="text-muted-foreground">
                    {new Date(revision.createdAt).toLocaleString()}
                  </p>
                  {revision.id !== currentRevisionId ? (
                    <button
                      className="mt-2 min-h-11 rounded-md border border-border bg-card px-3 font-semibold"
                      disabled={ownerControlsDisabled}
                      onClick={() => void actions.restoreRevision(revision.id)}
                      type="button"
                    >
                      Restore as draft
                    </button>
                  ) : (
                    <span className="mt-2 block font-semibold">Current draft</span>
                  )}
                </li>
              ))}
            </ol>
          </section>
        ) : null}
      </aside>
    </div>
  )
}

/** The owner's story editor: the shared controller with the workspace layout. */
export function StoryEditor({
  initialMedia,
  initialWorkspace,
  openCreatedStory,
  timeZone,
}: StoryEditorProps) {
  const { actions, state } = useStoryEditor({
    initialMedia,
    initialWorkspace,
    openCreatedStory,
    timeZone,
  })
  return <StoryEditorWorkspace actions={actions} state={state} />
}

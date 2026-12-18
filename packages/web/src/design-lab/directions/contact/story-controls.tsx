'use client'

import type { JSONContent } from '@tiptap/core'
import Image from 'next/image'
import { useId } from 'react'

import { ContentRenderer } from '@/components/owner/content-renderer'
import { MediaLibrary } from '@/components/owner/media-library'
import { StructuredEditor } from '@/components/owner/structured-editor'
import type { ContentNode } from '@/server/content/document'

import type { DesignLabViewProps } from '../../types'
import {
  scheduledRelease,
  statusMessage,
  storyStatus,
  withoutNode,
  type LeadImage,
  type ReadinessCheck,
} from '../../view-helpers'

import styles from './story-controls.module.css'

type StoryProps = Pick<DesignLabViewProps, 'actions' | 'state'>

export function DraftStatus({ state }: Pick<StoryProps, 'state'>) {
  return (
    <p className={styles.saveStatus} data-save-state={state.saveState} role="status">
      {statusMessage(state)}
    </p>
  )
}

export function StoryFrame({
  className,
  decorative = false,
  image,
  sizes,
}: {
  readonly className: string | undefined
  readonly decorative?: boolean
  readonly image: LeadImage | null
  readonly sizes: string
}) {
  return (
    <div className={className}>
      <Image
        alt={decorative ? '' : (image?.alt ?? '')}
        className={styles.frameImage}
        fill
        sizes={sizes}
        src={image?.src ?? '/design-lab/winter-room.svg'}
        unoptimized
      />
      {!image && !decorative ? (
        <span className={styles.placeholder}>Placeholder · this story has no image yet</span>
      ) : null}
    </div>
  )
}

function DraftNotices({ actions, state }: StoryProps) {
  const disabled = state.ownerControlsDisabled
  return (
    <>
      {state.recovery ? (
        <section className={styles.notice} role="alert">
          <h2>A newer recovery copy is available</h2>
          <div className={styles.noticeActions}>
            <button disabled={disabled} onClick={actions.openRecovery} type="button">
              Open recovery copy
            </button>
            <button disabled={disabled} onClick={actions.discardRecovery} type="button">
              Keep server copy
            </button>
          </div>
        </section>
      ) : null}
      {state.saveState === 'conflict' ? (
        <section aria-label="Choose a copy" className={styles.notice}>
          <p>This story changed in another window. Choose which copy to keep.</p>
          <div className={styles.noticeActions}>
            <button
              disabled={disabled}
              onClick={() => void actions.resolveConflict(true)}
              type="button"
            >
              Keep my copy and save again
            </button>
            <button
              disabled={disabled}
              onClick={() => void actions.resolveConflict(false)}
              type="button"
            >
              Open the newest server copy
            </button>
          </div>
        </section>
      ) : null}
    </>
  )
}

export function Manuscript({
  actions,
  image,
  mediaId,
  state,
}: StoryProps & { readonly image: LeadImage | null; readonly mediaId: string }) {
  const titleId = useId()
  const summaryId = useId()
  const disabled = state.ownerControlsDisabled

  return (
    <>
      <DraftNotices actions={actions} state={state} />
      <label className="sr-only" htmlFor={titleId}>
        Story title
      </label>
      <textarea
        className={styles.title}
        disabled={disabled}
        id={titleId}
        maxLength={300}
        onChange={(event) => actions.changeTitle(event.target.value.replace(/[\r\n]+/g, ' '))}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.preventDefault()
        }}
        placeholder="A clear, inviting headline"
        rows={2}
        value={state.title}
      />
      <label className="sr-only" htmlFor={summaryId}>
        Short summary
      </label>
      <textarea
        className={styles.summary}
        disabled={disabled}
        id={summaryId}
        maxLength={2_000}
        onChange={(event) => actions.changeDek(event.target.value)}
        placeholder="Tell readers what this story is about."
        rows={2}
        value={state.dek}
      />
      <figure className={styles.manuscriptFigure}>
        <StoryFrame
          className={styles.manuscriptImage}
          image={image}
          sizes="(min-width: 64rem) 55vw, 100vw"
        />
        <figcaption className={styles.caption}>
          {image ? [image.caption, image.credit].filter(Boolean).join(' · ') || 'Lead image' : null}
          {!state.deleted ? <a href={`#${mediaId}`}>Media library</a> : null}
        </figcaption>
      </figure>
      <div className={styles.body}>
        <StructuredEditor
          disabled={disabled}
          media={state.media}
          onChange={actions.changeDocument}
          value={state.document}
        />
      </div>
    </>
  )
}

export function PublicationChecklist({ checks }: { readonly checks: readonly ReadinessCheck[] }) {
  return (
    <ul aria-label="Before you publish" className={styles.checklist}>
      {checks.map((check) => (
        <li key={check.id}>
          <span>{check.label}</span>
          <strong>{check.ready ? 'Done' : 'Needs you'}</strong>
        </li>
      ))}
    </ul>
  )
}

function UnpublishControls({ actions, state }: StoryProps) {
  const reasonId = useId()
  const disabled = state.ownerControlsDisabled
  if (!state.confirmingUnpublish) {
    return (
      <button disabled={disabled} onClick={actions.requestUnpublish} type="button">
        Unpublish
      </button>
    )
  }
  return (
    <div aria-label="Unpublish this story?" className={styles.confirm} role="group">
      <p>Readers will lose access immediately, and any scheduled publication will be cancelled.</p>
      <label htmlFor={reasonId}>Reason for the editorial record</label>
      <textarea
        disabled={disabled}
        id={reasonId}
        maxLength={1_000}
        onChange={(event) => actions.changeUnpublishReason(event.target.value)}
        value={state.unpublishReason}
      />
      <button
        disabled={disabled || !state.unpublishReason.trim()}
        onClick={() => void actions.lifecycle('unpublish')}
        type="button"
      >
        Unpublish story
      </button>
      <button disabled={disabled} onClick={actions.cancelUnpublish} type="button">
        Keep current status
      </button>
    </div>
  )
}

function StoryHistory({ actions, state }: StoryProps) {
  const deleteId = useId()
  const disabled = state.ownerControlsDisabled
  return (
    <details className={styles.history}>
      <summary>History and deletion</summary>
      {state.revisions.length > 0 ? (
        <ol aria-label="Revision history">
          {state.revisions.slice(0, 12).map((revision) => (
            <li key={revision.id}>
              <span>
                Revision {revision.revisionNumber} · {new Date(revision.createdAt).toLocaleString()}
              </span>
              {revision.title ? <strong>{revision.title}</strong> : null}
              {revision.id === state.currentRevisionId ? (
                <span>Current draft</span>
              ) : (
                <button
                  disabled={disabled}
                  onClick={() => void actions.restoreRevision(revision.id)}
                  type="button"
                >
                  Restore as draft
                </button>
              )}
            </li>
          ))}
        </ol>
      ) : null}
      <label htmlFor={deleteId}>To delete, type the story title</label>
      <input
        disabled={disabled}
        id={deleteId}
        onChange={(event) => actions.changeDeleteConfirmation(event.target.value)}
        value={state.deleteConfirmation}
      />
      <button
        disabled={disabled || state.deleteConfirmation !== state.article?.title}
        onClick={() => void actions.lifecycle('delete')}
        type="button"
      >
        Move to deleted stories
      </button>
    </details>
  )
}

export function PublicationActions({ actions, state }: StoryProps) {
  const scheduleId = useId()
  const { article, ownerControlsDisabled: disabled } = state

  if (state.deleted) {
    return (
      <div className={styles.controls}>
        <button
          className={styles.primary}
          disabled={disabled}
          onClick={() => void actions.lifecycle('restore')}
          type="button"
        >
          Restore story
        </button>
      </div>
    )
  }

  return (
    <div className={styles.controls}>
      <button disabled={disabled} onClick={() => void actions.saveNow()} type="button">
        Save now
      </button>
      {article ? (
        <>
          <button disabled={disabled} onClick={() => void actions.openPreview()} type="button">
            {state.isPreviewPending ? 'Preparing preview…' : 'Open private preview'}
          </button>
          <button
            className={styles.primary}
            disabled={disabled}
            onClick={() => void actions.lifecycle('publish')}
            type="button"
          >
            {article.status === 'published' ? 'Publish latest changes' : 'Publish now'}
          </button>
          <div className={styles.schedule}>
            <label htmlFor={scheduleId}>Schedule for</label>
            <input
              disabled={disabled}
              id={scheduleId}
              onChange={(event) => actions.changeScheduleAt(event.target.value)}
              type="datetime-local"
              value={state.scheduleAt}
            />
            <p>Time zone · {state.timeZone}</p>
          </div>
          <button
            disabled={disabled || !state.scheduleAt}
            onClick={() => void actions.lifecycle('schedule')}
            type="button"
          >
            Schedule publication
          </button>
          {article.status === 'scheduled' ? (
            <button
              disabled={disabled}
              onClick={() => void actions.lifecycle('cancel-schedule')}
              type="button"
            >
              Cancel scheduled publication
            </button>
          ) : null}
          {article.status === 'scheduled' || article.status === 'published' ? (
            <UnpublishControls actions={actions} state={state} />
          ) : null}
          <StoryHistory actions={actions} state={state} />
        </>
      ) : (
        <p>Save a draft to preview or publish it.</p>
      )}
    </div>
  )
}

export function StoryMedia({ actions, id, state }: StoryProps & { readonly id: string }) {
  if (state.deleted) return null
  return (
    <div className={styles.media} id={id} tabIndex={-1}>
      <MediaLibrary
        disabled={state.ownerControlsDisabled}
        media={state.media}
        onAdded={actions.addMedia}
      />
    </div>
  )
}

export function ReaderStatus({ state }: Pick<StoryProps, 'state'>) {
  const release = scheduledRelease(state)
  return (
    <p className={styles.readerNotice}>
      <strong>{storyStatus(state)}</strong>
      <span>This private preview shows your latest edits.</span>
      {release ? (
        <span>
          Scheduled for {release.day} at {release.time} ({release.place}).
        </span>
      ) : null}
    </p>
  )
}

export function ReaderBody({
  document,
  image,
}: {
  readonly document: JSONContent
  readonly image: LeadImage | null
}) {
  const body = image ? withoutNode(document, image.node) : document
  return (
    <div className={styles.readerBody}>
      <ContentRenderer document={body as unknown as ContentNode} />
    </div>
  )
}

import type { Client, ClientConfig, Pool, PoolClient, QueryResultRow } from 'pg'

import type {
  Article,
  ArticleRevision,
  ArticleTaxonomy,
  AuditEvent,
  AuthorProfile,
  DraftAutosave,
  IdempotencyRecord,
  MediaAsset,
  MediaRendition,
  OutboxEvent,
  PublicationJob,
  PublicationSettings,
  ReusableBlock,
  ReusableBlockRevision,
  SlugRedirect,
  TaxonomyTerm,
} from '../content/domain'
import { parseMigratedContentDocument } from '../content/document'
import { ContentConflictError, DuplicateSlugError } from '../content/errors'
import type { ContentRepository, ContentTransaction, ExclusiveWorkLimits } from '../content/ports'
import { ExclusivePostgresSession, type PostgresQueries } from './exclusive-postgres-session'

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function nullableIso(value: Date | string | null): string | null {
  return value === null ? null : iso(value)
}

interface ArticleRow extends QueryResultRow {
  created_at: Date | string
  current_draft_revision_id: string
  dek: string
  deleted_at: Date | string | null
  id: string
  pre_delete_status: Article['preDeleteStatus']
  published_at: Date | string | null
  published_revision_id: string | null
  scheduled_at: Date | string | null
  scheduled_revision_id: string | null
  slug: string
  status: Article['status']
  title: string
  updated_at: Date | string
  version: number
}

interface RevisionRow extends QueryResultRow {
  article_id: string
  created_at: Date | string
  dek: string | null
  document: ArticleRevision['document']
  id: string
  revision_number: number
  title: string | null
}

interface AutosaveRow extends QueryResultRow {
  article_id: string
  article_version: number
  created_at: Date | string
  id: string
  idempotency_key: string
  revision_id: string
}

interface RedirectRow extends QueryResultRow {
  article_id: string
  created_at: Date | string
  from_slug: string
  id: string
  to_slug: string
}

interface PublicationJobRow extends QueryResultRow {
  article_id: string
  attempt: number
  claimed_by: string | null
  created_at: Date | string
  id: string
  idempotency_key: string
  lease_until: Date | string | null
  previous_status: PublicationJob['previousStatus']
  revision_id: string
  run_at: Date | string
  status: PublicationJob['status']
  time_zone: string
  updated_at: Date | string
}

export interface OutboxRow extends QueryResultRow {
  aggregate_id: string
  attempts: number
  created_at: Date | string
  id: string
  last_error: string | null
  payload: Readonly<Record<string, unknown>>
  status: OutboxEvent['status']
  type: string
  updated_at: Date | string
}

interface AuditRow extends QueryResultRow {
  action: string
  actor_id: string | null
  article_id: string
  created_at: Date | string
  id: string
  metadata: AuditEvent['metadata']
}

interface MediaAssetRow extends QueryResultRow {
  alt: string
  animated: boolean | null
  bytes: number | string
  caption: string
  content_type: string
  created_at: Date | string
  credit_name: string
  credit_url: string | null
  focal_x: number
  focal_y: number
  height: number | null
  id: string
  original_key: string
  original_sha256: string
  updated_at: Date | string
  width: number | null
}

interface MediaRenditionRow extends QueryResultRow {
  bytes: number | string
  content_type: string
  created_at: Date | string
  height: number
  id: string
  media_id: string
  object_key: string
  sha256: string
  width: number
}

interface AuthorRow extends QueryResultRow {
  bio: string
  created_at: Date | string
  display_name: string
  id: string
  slug: string
  updated_at: Date | string
}

interface TaxonomyRow extends QueryResultRow {
  created_at: Date | string
  id: string
  kind: TaxonomyTerm['kind']
  name: string
  slug: string
  updated_at: Date | string
}

interface ReusableBlockRow extends QueryResultRow {
  created_at: Date | string
  current_revision_id: string
  id: string
  kind: string
  name: string
  updated_at: Date | string
  version: number
}

interface ReusableBlockRevisionRow extends QueryResultRow {
  block_id: string
  created_at: Date | string
  document: ReusableBlockRevision['document']
  id: string
  revision_number: number
}

function mapArticle(row: ArticleRow): Article {
  return {
    createdAt: iso(row.created_at),
    currentDraftRevisionId: row.current_draft_revision_id,
    deletedAt: nullableIso(row.deleted_at),
    dek: row.dek,
    id: row.id,
    preDeleteStatus: row.pre_delete_status,
    publishedAt: nullableIso(row.published_at),
    publishedRevisionId: row.published_revision_id,
    scheduledAt: nullableIso(row.scheduled_at),
    scheduledRevisionId: row.scheduled_revision_id,
    slug: row.slug,
    status: row.status,
    title: row.title,
    updatedAt: iso(row.updated_at),
    version: row.version,
  }
}

function mapRevision(row: RevisionRow): ArticleRevision {
  return {
    articleId: row.article_id,
    createdAt: iso(row.created_at),
    ...(row.dek === null ? {} : { dek: row.dek }),
    document: parseMigratedContentDocument(row.document),
    id: row.id,
    revisionNumber: row.revision_number,
    ...(row.title === null ? {} : { title: row.title }),
  }
}

function mapAutosave(row: AutosaveRow): DraftAutosave {
  return {
    articleId: row.article_id,
    articleVersion: row.article_version,
    createdAt: iso(row.created_at),
    id: row.id,
    idempotencyKey: row.idempotency_key,
    revisionId: row.revision_id,
  }
}

function mapJob(row: PublicationJobRow): PublicationJob {
  return {
    articleId: row.article_id,
    attempt: row.attempt,
    claimedBy: row.claimed_by,
    createdAt: iso(row.created_at),
    id: row.id,
    idempotencyKey: row.idempotency_key,
    leaseUntil: nullableIso(row.lease_until),
    previousStatus: row.previous_status,
    revisionId: row.revision_id,
    runAt: iso(row.run_at),
    status: row.status,
    timeZone: row.time_zone,
    updatedAt: iso(row.updated_at),
  }
}

/** The stored event, without the retry state of migration 0007, which only the outbox store reads. */
export function mapOutbox(row: OutboxRow): OutboxEvent {
  return {
    aggregateId: row.aggregate_id,
    attempts: row.attempts,
    createdAt: iso(row.created_at),
    id: row.id,
    lastError: row.last_error,
    payload: row.payload,
    status: row.status,
    type: row.type,
    updatedAt: iso(row.updated_at),
  }
}

function mapAuthor(row: AuthorRow): AuthorProfile {
  return {
    bio: row.bio,
    createdAt: iso(row.created_at),
    displayName: row.display_name,
    id: row.id,
    slug: row.slug,
    updatedAt: iso(row.updated_at),
  }
}

function mapMediaAsset(row: MediaAssetRow): MediaAsset {
  return {
    alt: row.alt,
    animated: row.animated,
    bytes: Number(row.bytes),
    caption: row.caption,
    contentType: row.content_type,
    createdAt: iso(row.created_at),
    creditName: row.credit_name,
    creditUrl: row.credit_url,
    focalX: row.focal_x,
    focalY: row.focal_y,
    height: row.height,
    id: row.id,
    originalKey: row.original_key,
    originalSha256: row.original_sha256,
    updatedAt: iso(row.updated_at),
    width: row.width,
  }
}

function mapMediaRendition(row: MediaRenditionRow): MediaRendition {
  return {
    bytes: Number(row.bytes),
    contentType: row.content_type,
    createdAt: iso(row.created_at),
    height: row.height,
    id: row.id,
    mediaId: row.media_id,
    objectKey: row.object_key,
    sha256: row.sha256,
    width: row.width,
  }
}

function postgresCode(error: unknown): string | null {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code)
    : null
}

class PostgresContentTransaction implements ContentTransaction {
  publicationChanged = false

  constructor(private readonly client: PostgresQueries) {}

  async claimDuePublicationJob(input: {
    leaseUntil: string
    now: string
    workerId: string
  }): Promise<PublicationJob | null> {
    const result = await this.client.query<PublicationJobRow>(
      `WITH candidate AS (
        SELECT id
        FROM publishing_jobs
        WHERE run_at <= $1
          AND (
            status = 'pending'
            OR (status = 'claimed' AND lease_until <= $1)
          )
        ORDER BY run_at, id
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      UPDATE publishing_jobs AS job
      SET status = 'claimed',
          claimed_by = $2,
          lease_until = $3,
          attempt = job.attempt + 1,
          updated_at = $1
      FROM candidate
      WHERE job.id = candidate.id
      RETURNING job.*`,
      [input.now, input.workerId, input.leaseUntil],
    )
    return result.rows[0] ? mapJob(result.rows[0]) : null
  }

  async getArticle(id: string): Promise<Article | null> {
    const result = await this.client.query<ArticleRow>('SELECT * FROM articles WHERE id = $1', [id])
    return result.rows[0] ? mapArticle(result.rows[0]) : null
  }

  async getArticleForUpdate(id: string): Promise<Article | null> {
    const result = await this.client.query<ArticleRow>(
      'SELECT * FROM articles WHERE id = $1 FOR UPDATE',
      [id],
    )
    return result.rows[0] ? mapArticle(result.rows[0]) : null
  }

  async getArticleBySlug(slug: string): Promise<Article | null> {
    const result = await this.client.query<ArticleRow>(
      'SELECT * FROM articles WHERE slug = $1 AND deleted_at IS NULL',
      [slug],
    )
    return result.rows[0] ? mapArticle(result.rows[0]) : null
  }

  async getAuthorBySlug(slug: string): Promise<AuthorProfile | null> {
    const result = await this.client.query<AuthorRow>('SELECT * FROM authors WHERE slug = $1', [
      slug,
    ])
    return result.rows[0] ? mapAuthor(result.rows[0]) : null
  }

  async getIdempotency(operation: string, key: string): Promise<IdempotencyRecord | null> {
    const result = await this.client.query<
      QueryResultRow & {
        created_at: Date | string
        key: string
        operation: string
        result: unknown
      }
    >('SELECT * FROM idempotency_records WHERE operation = $1 AND key = $2', [operation, key])
    const row = result.rows[0]
    return row
      ? {
          createdAt: iso(row.created_at),
          key: row.key,
          operation: row.operation,
          result: row.result,
        }
      : null
  }

  async lockIdempotency(operation: string, key: string): Promise<void> {
    await this.client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [
      operation,
      key,
    ])
  }

  async getMediaAsset(id: string): Promise<MediaAsset | null> {
    const result = await this.client.query<MediaAssetRow>(
      'SELECT * FROM media_assets WHERE id = $1',
      [id],
    )
    return result.rows[0] ? mapMediaAsset(result.rows[0]) : null
  }

  async getOutboxEvent(id: string): Promise<OutboxEvent | null> {
    const result = await this.client.query<OutboxRow>('SELECT * FROM outbox_events WHERE id = $1', [
      id,
    ])
    return result.rows[0] ? mapOutbox(result.rows[0]) : null
  }

  async getPublicationJob(id: string): Promise<PublicationJob | null> {
    const result = await this.client.query<PublicationJobRow>(
      'SELECT * FROM publishing_jobs WHERE id = $1',
      [id],
    )
    return result.rows[0] ? mapJob(result.rows[0]) : null
  }

  async getPublicationJobForUpdate(id: string): Promise<PublicationJob | null> {
    const result = await this.client.query<PublicationJobRow>(
      'SELECT * FROM publishing_jobs WHERE id = $1 FOR UPDATE',
      [id],
    )
    return result.rows[0] ? mapJob(result.rows[0]) : null
  }

  async getPublicationSettings(): Promise<PublicationSettings | null> {
    const result = await this.client.query<
      QueryResultRow & {
        created_at: Date | string
        default_locale: string
        id: string
        owner_time_zone: string
        updated_at: Date | string
        version: number
      }
    >('SELECT * FROM publication_settings ORDER BY id LIMIT 1')
    const row = result.rows[0]
    return row
      ? {
          createdAt: iso(row.created_at),
          defaultLocale: row.default_locale,
          id: row.id,
          ownerTimeZone: row.owner_time_zone,
          updatedAt: iso(row.updated_at),
          version: row.version,
        }
      : null
  }

  async getRevision(id: string): Promise<ArticleRevision | null> {
    const result = await this.client.query<RevisionRow>(
      'SELECT * FROM article_revisions WHERE id = $1',
      [id],
    )
    return result.rows[0] ? mapRevision(result.rows[0]) : null
  }

  async listArticleAuthors(articleId: string): Promise<readonly AuthorProfile[]> {
    return (
      await this.client.query<AuthorRow>(
        `SELECT authors.* FROM article_authors
         INNER JOIN authors ON authors.id = article_authors.author_id
         WHERE article_authors.article_id = $1
         ORDER BY article_authors.position`,
        [articleId],
      )
    ).rows.map(mapAuthor)
  }

  async listArticles(): Promise<readonly Article[]> {
    return (await this.client.query<ArticleRow>('SELECT * FROM articles ORDER BY id')).rows.map(
      mapArticle,
    )
  }

  async listArticleTaxonomies(): Promise<readonly ArticleTaxonomy[]> {
    return (
      await this.client.query<
        QueryResultRow & { article_id: string; position: number; taxonomy_id: string }
      >('SELECT * FROM article_taxonomies ORDER BY article_id, position, taxonomy_id')
    ).rows.map((row) => ({
      articleId: row.article_id,
      position: row.position,
      taxonomyId: row.taxonomy_id,
    }))
  }

  async listAuditEvents(articleId?: string): Promise<readonly AuditEvent[]> {
    const result = await this.client.query<AuditRow>(
      articleId
        ? 'SELECT * FROM audit_events WHERE article_id = $1 ORDER BY created_at, id'
        : 'SELECT * FROM audit_events ORDER BY created_at, id',
      articleId ? [articleId] : [],
    )
    return result.rows.map((row) => ({
      action: row.action,
      actorId: row.actor_id,
      articleId: row.article_id,
      createdAt: iso(row.created_at),
      id: row.id,
      metadata: row.metadata,
    }))
  }

  async listAuthorArticles(authorId: string): Promise<readonly Article[]> {
    return (
      await this.client.query<ArticleRow>(
        `SELECT articles.* FROM article_authors
         INNER JOIN articles ON articles.id = article_authors.article_id
         WHERE article_authors.author_id = $1
         ORDER BY articles.id`,
        [authorId],
      )
    ).rows.map(mapArticle)
  }

  async listAuthors(): Promise<readonly AuthorProfile[]> {
    return (await this.client.query<AuthorRow>('SELECT * FROM authors ORDER BY id')).rows.map(
      mapAuthor,
    )
  }

  async listAutosaves(articleId: string): Promise<readonly DraftAutosave[]> {
    return (
      await this.client.query<AutosaveRow>(
        'SELECT * FROM article_autosaves WHERE article_id = $1 ORDER BY created_at, id',
        [articleId],
      )
    ).rows.map(mapAutosave)
  }

  async listMediaAssets(): Promise<readonly MediaAsset[]> {
    return (
      await this.client.query<MediaAssetRow>('SELECT * FROM media_assets ORDER BY id')
    ).rows.map(mapMediaAsset)
  }

  async listMediaRenditions(): Promise<readonly MediaRendition[]> {
    return (
      await this.client.query<MediaRenditionRow>('SELECT * FROM media_renditions ORDER BY id')
    ).rows.map(mapMediaRendition)
  }

  async listOutboxEvents(articleId?: string): Promise<readonly OutboxEvent[]> {
    const result = await this.client.query<OutboxRow>(
      articleId
        ? 'SELECT * FROM outbox_events WHERE aggregate_id = $1 ORDER BY created_at, id'
        : 'SELECT * FROM outbox_events ORDER BY created_at, id',
      articleId ? [articleId] : [],
    )
    return result.rows.map(mapOutbox)
  }

  async listPublicationJobs(articleId?: string): Promise<readonly PublicationJob[]> {
    const result = await this.client.query<PublicationJobRow>(
      articleId
        ? 'SELECT * FROM publishing_jobs WHERE article_id = $1 ORDER BY created_at, id'
        : 'SELECT * FROM publishing_jobs ORDER BY created_at, id',
      articleId ? [articleId] : [],
    )
    return result.rows.map(mapJob)
  }

  async listRedirects(articleId?: string): Promise<readonly SlugRedirect[]> {
    const result = await this.client.query<RedirectRow>(
      articleId
        ? 'SELECT * FROM slug_redirects WHERE article_id = $1 ORDER BY created_at, id'
        : 'SELECT * FROM slug_redirects ORDER BY created_at, id',
      articleId ? [articleId] : [],
    )
    return result.rows.map((row) => ({
      articleId: row.article_id,
      createdAt: iso(row.created_at),
      fromSlug: row.from_slug,
      id: row.id,
      toSlug: row.to_slug,
    }))
  }

  async listReusableBlockRevisions(): Promise<readonly ReusableBlockRevision[]> {
    return (
      await this.client.query<ReusableBlockRevisionRow>(
        'SELECT * FROM reusable_block_revisions ORDER BY block_id, revision_number',
      )
    ).rows.map((row) => ({
      blockId: row.block_id,
      createdAt: iso(row.created_at),
      document: parseMigratedContentDocument(row.document),
      id: row.id,
      revisionNumber: row.revision_number,
    }))
  }

  async listReusableBlocks(): Promise<readonly ReusableBlock[]> {
    return (
      await this.client.query<ReusableBlockRow>('SELECT * FROM reusable_blocks ORDER BY id')
    ).rows.map((row) => ({
      createdAt: iso(row.created_at),
      currentRevisionId: row.current_revision_id,
      id: row.id,
      kind: row.kind,
      name: row.name,
      updatedAt: iso(row.updated_at),
      version: row.version,
    }))
  }

  async listRevisions(articleId?: string): Promise<readonly ArticleRevision[]> {
    const result = await this.client.query<RevisionRow>(
      articleId
        ? 'SELECT * FROM article_revisions WHERE article_id = $1 ORDER BY revision_number'
        : 'SELECT * FROM article_revisions ORDER BY article_id, revision_number',
      articleId ? [articleId] : [],
    )
    return result.rows.map(mapRevision)
  }

  async listTaxonomyTerms(): Promise<readonly TaxonomyTerm[]> {
    return (
      await this.client.query<TaxonomyRow>('SELECT * FROM taxonomies ORDER BY kind, slug')
    ).rows.map((row) => ({
      createdAt: iso(row.created_at),
      id: row.id,
      kind: row.kind,
      name: row.name,
      slug: row.slug,
      updatedAt: iso(row.updated_at),
    }))
  }

  recordPublicationChange(): void {
    this.publicationChanged = true
  }

  async saveArticle(article: Article, expectedVersion: number | null): Promise<void> {
    try {
      if (expectedVersion === null) {
        await this.client.query(
          `INSERT INTO articles (
            id, slug, title, dek, status, current_draft_revision_id,
            published_revision_id, scheduled_revision_id, version, scheduled_at,
            published_at, deleted_at, pre_delete_status, created_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
          [
            article.id,
            article.slug,
            article.title,
            article.dek,
            article.status,
            article.currentDraftRevisionId,
            article.publishedRevisionId,
            article.scheduledRevisionId,
            article.version,
            article.scheduledAt,
            article.publishedAt,
            article.deletedAt,
            article.preDeleteStatus,
            article.createdAt,
            article.updatedAt,
          ],
        )
        return
      }
      const result = await this.client.query(
        `UPDATE articles SET
          slug = $2, title = $3, dek = $4, status = $5,
          current_draft_revision_id = $6, published_revision_id = $7,
          scheduled_revision_id = $8, version = $9, scheduled_at = $10,
          published_at = $11, deleted_at = $12, pre_delete_status = $13,
          updated_at = $14
        WHERE id = $1 AND version = $15`,
        [
          article.id,
          article.slug,
          article.title,
          article.dek,
          article.status,
          article.currentDraftRevisionId,
          article.publishedRevisionId,
          article.scheduledRevisionId,
          article.version,
          article.scheduledAt,
          article.publishedAt,
          article.deletedAt,
          article.preDeleteStatus,
          article.updatedAt,
          expectedVersion,
        ],
      )
      if (result.rowCount === 0) {
        const current = await this.getArticle(article.id)
        throw new ContentConflictError({ currentArticle: current ?? article })
      }
    } catch (error) {
      if (postgresCode(error) === '23505') throw new DuplicateSlugError(article.slug)
      throw error
    }
  }

  async saveArticleTaxonomy(link: ArticleTaxonomy): Promise<void> {
    await this.client.query(
      'INSERT INTO article_taxonomies (article_id, taxonomy_id, position) VALUES ($1, $2, $3)',
      [link.articleId, link.taxonomyId, link.position],
    )
  }

  async saveAuditEvent(event: AuditEvent): Promise<void> {
    await this.client.query(
      'INSERT INTO audit_events (id, article_id, actor_id, action, metadata, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [event.id, event.articleId, event.actorId, event.action, event.metadata, event.createdAt],
    )
  }

  async saveAuthor(author: AuthorProfile): Promise<void> {
    await this.client.query(
      'INSERT INTO authors (id, slug, display_name, bio, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [author.id, author.slug, author.displayName, author.bio, author.createdAt, author.updatedAt],
    )
  }

  async saveAutosave(autosave: DraftAutosave): Promise<void> {
    await this.client.query(
      'INSERT INTO article_autosaves (id, article_id, revision_id, article_version, idempotency_key, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [
        autosave.id,
        autosave.articleId,
        autosave.revisionId,
        autosave.articleVersion,
        autosave.idempotencyKey,
        autosave.createdAt,
      ],
    )
  }

  async saveIdempotency(record: IdempotencyRecord): Promise<void> {
    await this.client.query(
      'INSERT INTO idempotency_records (operation, key, result, created_at) VALUES ($1, $2, $3, $4)',
      [record.operation, record.key, record.result, record.createdAt],
    )
  }

  async saveMediaAsset(asset: MediaAsset): Promise<void> {
    const result = await this.client.query(
      `INSERT INTO media_assets (
        id, original_key, original_sha256, bytes, content_type, width, height,
        alt, caption, credit_name, credit_url, focal_x, focal_y, created_at, updated_at, animated
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
      ON CONFLICT (id) DO UPDATE SET
        alt = EXCLUDED.alt, caption = EXCLUDED.caption, credit_name = EXCLUDED.credit_name,
        credit_url = EXCLUDED.credit_url, focal_x = EXCLUDED.focal_x,
        focal_y = EXCLUDED.focal_y, updated_at = EXCLUDED.updated_at
      WHERE media_assets.original_key = EXCLUDED.original_key
        AND media_assets.original_sha256 = EXCLUDED.original_sha256
        AND media_assets.bytes = EXCLUDED.bytes
        AND media_assets.content_type = EXCLUDED.content_type`,
      [
        asset.id,
        asset.originalKey,
        asset.originalSha256,
        asset.bytes,
        asset.contentType,
        asset.width,
        asset.height,
        asset.alt,
        asset.caption,
        asset.creditName,
        asset.creditUrl,
        asset.focalX,
        asset.focalY,
        asset.createdAt,
        asset.updatedAt,
        asset.animated,
      ],
    )
    if (result.rowCount === 0) throw new Error(`Media original ${asset.id} is immutable.`)
  }

  async createMediaAssetIfAbsent(asset: MediaAsset): Promise<boolean> {
    const result = await this.client.query(
      `INSERT INTO media_assets (
        id, original_key, original_sha256, bytes, content_type, width, height,
        alt, caption, credit_name, credit_url, focal_x, focal_y, created_at, updated_at, animated
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
      ON CONFLICT (id) DO NOTHING`,
      [
        asset.id,
        asset.originalKey,
        asset.originalSha256,
        asset.bytes,
        asset.contentType,
        asset.width,
        asset.height,
        asset.alt,
        asset.caption,
        asset.creditName,
        asset.creditUrl,
        asset.focalX,
        asset.focalY,
        asset.createdAt,
        asset.updatedAt,
        asset.animated,
      ],
    )
    return result.rowCount === 1
  }

  async saveMediaRendition(rendition: MediaRendition): Promise<void> {
    await this.client.query(
      `INSERT INTO media_renditions
        (id, media_id, object_key, sha256, bytes, content_type, width, height, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        rendition.id,
        rendition.mediaId,
        rendition.objectKey,
        rendition.sha256,
        rendition.bytes,
        rendition.contentType,
        rendition.width,
        rendition.height,
        rendition.createdAt,
      ],
    )
  }

  async saveOutboxEvent(event: OutboxEvent): Promise<void> {
    await this.client.query(
      `INSERT INTO outbox_events
        (id, aggregate_id, type, payload, status, attempts, last_error, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (id) DO UPDATE SET
        status = EXCLUDED.status, attempts = EXCLUDED.attempts,
        last_error = EXCLUDED.last_error, updated_at = EXCLUDED.updated_at`,
      [
        event.id,
        event.aggregateId,
        event.type,
        event.payload,
        event.status,
        event.attempts,
        event.lastError,
        event.createdAt,
        event.updatedAt,
      ],
    )
  }

  async savePublicationJob(job: PublicationJob): Promise<void> {
    await this.client.query(
      `INSERT INTO publishing_jobs
        (id, article_id, revision_id, run_at, status, idempotency_key, attempt,
         claimed_by, lease_until, previous_status, time_zone, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       ON CONFLICT (id) DO UPDATE SET
         status = EXCLUDED.status, attempt = EXCLUDED.attempt,
         claimed_by = EXCLUDED.claimed_by, lease_until = EXCLUDED.lease_until,
         updated_at = EXCLUDED.updated_at`,
      [
        job.id,
        job.articleId,
        job.revisionId,
        job.runAt,
        job.status,
        job.idempotencyKey,
        job.attempt,
        job.claimedBy,
        job.leaseUntil,
        job.previousStatus,
        job.timeZone,
        job.createdAt,
        job.updatedAt,
      ],
    )
  }

  async savePublicationSettings(settings: PublicationSettings): Promise<void> {
    await this.client.query(
      `INSERT INTO publication_settings
        (id, owner_time_zone, default_locale, version, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO UPDATE SET
         owner_time_zone = EXCLUDED.owner_time_zone,
         default_locale = EXCLUDED.default_locale,
         version = EXCLUDED.version,
         updated_at = EXCLUDED.updated_at`,
      [
        settings.id,
        settings.ownerTimeZone,
        settings.defaultLocale,
        settings.version,
        settings.createdAt,
        settings.updatedAt,
      ],
    )
  }

  async saveRedirect(redirect: SlugRedirect): Promise<void> {
    await this.client.query(
      'INSERT INTO slug_redirects (id, article_id, from_slug, to_slug, created_at) VALUES ($1, $2, $3, $4, $5)',
      [redirect.id, redirect.articleId, redirect.fromSlug, redirect.toSlug, redirect.createdAt],
    )
  }

  async saveReusableBlock(block: ReusableBlock): Promise<void> {
    await this.client.query(
      `INSERT INTO reusable_blocks
        (id, name, kind, current_revision_id, version, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        block.id,
        block.name,
        block.kind,
        block.currentRevisionId,
        block.version,
        block.createdAt,
        block.updatedAt,
      ],
    )
  }

  async saveReusableBlockRevision(revision: ReusableBlockRevision): Promise<void> {
    await this.client.query(
      `INSERT INTO reusable_block_revisions
        (id, block_id, revision_number, document_schema_version, document, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        revision.id,
        revision.blockId,
        revision.revisionNumber,
        revision.document.schemaVersion,
        revision.document,
        revision.createdAt,
      ],
    )
  }

  async saveRevision(revision: ArticleRevision): Promise<void> {
    await this.client.query(
      `INSERT INTO article_revisions
        (id, article_id, revision_number, document_schema_version, document, title, dek, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        revision.id,
        revision.articleId,
        revision.revisionNumber,
        revision.document.schemaVersion,
        revision.document,
        revision.title ?? null,
        revision.dek ?? null,
        revision.createdAt,
      ],
    )
  }

  async saveTaxonomyTerm(term: TaxonomyTerm): Promise<void> {
    await this.client.query(
      'INSERT INTO taxonomies (id, kind, slug, name, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [term.id, term.kind, term.slug, term.name, term.createdAt, term.updatedAt],
    )
  }

  async setArticleAuthors(articleId: string, authorIds: readonly string[]): Promise<void> {
    await this.client.query('DELETE FROM article_authors WHERE article_id = $1', [articleId])
    for (const [position, authorId] of authorIds.entries()) {
      await this.client.query(
        'INSERT INTO article_authors (article_id, author_id, position) VALUES ($1, $2, $3)',
        [articleId, authorId, position],
      )
    }
  }
}

const missingPublicationVersion =
  'The publication version is missing. Apply the content migrations.'

/**
 * What limits each transaction of a repository from `withTransactionLimits`: for a caller that
 * must not hold a pooled connection past a deadline of its own, such as a health probe.
 */
export interface TransactionLimits {
  /**
   * When it aborts, a transaction still waiting for its connection or still running rejects at
   * once with its reason.
   */
  readonly signal: AbortSignal
  /**
   * How long PostgreSQL lets each statement of a transaction run, waiting for a lock included,
   * before it cancels the statement: a whole number of milliseconds above 0.
   */
  readonly statementTimeoutMs: number
}

/** PostgreSQL's query_canceled, which ends a statement that ran past its statement_timeout. */
const queryCanceled = '57014'

/** Why a limited transaction gave up: named as the reason of an `AbortSignal.timeout` signal is. */
function statementTimedOut(): DOMException {
  return new DOMException(
    'PostgreSQL cancelled a statement that ran past its time limit.',
    'TimeoutError',
  )
}

/**
 * Settles as `work` does, unless `signal`, which has not aborted yet, aborts first: it then
 * rejects with the abort reason at once, and whatever `work` still delivers is dropped.
 */
function unlessAborted<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}

/** A limited transaction waiting for its pool's one connection request. */
interface Waiter {
  readonly accept: (connection: PoolClient) => void
  readonly refuse: (error: unknown) => void
}

/**
 * Per pool: the limited transactions that wait for a connection, oldest first, and whether one is
 * requested.
 */
interface Checkout {
  requested: boolean
  readonly waiters: Waiter[]
}

const checkouts = new WeakMap<Pool, Checkout>()

/**
 * Asks `pool` for one connection, for the oldest limited transaction still waiting, and then for
 * another while some still wait. A connection that no transaction waits for any more goes back to
 * the pool unused. A failed request fails every transaction that waited for it; the next one asks
 * again.
 */
function requestConnection(pool: Pool, checkout: Checkout): void {
  checkout.requested = true
  new Promise<PoolClient>((resolve) => resolve(pool.connect())).then(
    (connection) => {
      checkout.requested = false
      const waiter = checkout.waiters.shift()
      if (waiter === undefined) connection.release()
      else waiter.accept(connection)
      // Code that runs before `release()` returns, such as a pg-pool `release` listener, may start
      // a limited transaction: it finds no request and asks for its own, so ask for no other.
      if (checkout.waiters.length > 0 && !checkout.requested) requestConnection(pool, checkout)
    },
    (error: unknown) => {
      checkout.requested = false
      for (const waiter of checkout.waiters.splice(0)) waiter.refuse(error)
    },
  )
}

/**
 * A pooled connection for one limited transaction, unless `signal` aborts first: it then rejects
 * with the abort reason at once, whether or not the pool has granted anything. pg-pool cannot
 * withdraw a connection request it has queued, and the application's pool sets no time limit on
 * one, so limited transactions keep at most one request per pool, shared by every limited
 * repository on that pool, as the operation runs store does for its reads
 * (`postgres-operation-runs.ts`). A transaction that finds a request waits for it and never adds
 * another, so however many give up on a pool that has nothing to hand out, that pool holds one
 * waiting request for them. When the pool frees, the connection goes to the oldest transaction
 * still waiting, or back to the pool unused.
 */
function pooledConnection(pool: Pool, signal: AbortSignal): Promise<PoolClient> {
  if (signal.aborted) return Promise.reject(signal.reason)
  const checkout = checkouts.get(pool) ?? { requested: false, waiters: [] }
  checkouts.set(pool, checkout)
  return new Promise((resolve, reject) => {
    const waiter: Waiter = {
      accept: (connection) => {
        signal.removeEventListener('abort', leave)
        resolve(connection)
      },
      refuse: (error) => {
        signal.removeEventListener('abort', leave)
        reject(error)
      },
    }
    function leave() {
      const index = checkout.waiters.indexOf(waiter)
      if (index !== -1) checkout.waiters.splice(index, 1)
      reject(signal.reason)
    }
    signal.addEventListener('abort', leave, { once: true })
    checkout.waiters.push(waiter)
    if (!checkout.requested) requestConnection(pool, checkout)
  })
}

export class PostgresContentRepository implements ContentRepository {
  private lockedClient: ExclusivePostgresSession | undefined
  private limits: TransactionLimits | undefined

  constructor(
    private readonly pool: Pool,
    private readonly createExclusiveClient?: (configuration: ClientConfig) => Client,
  ) {}

  /**
   * This repository on the same pool, with each of its transactions limited by `limits`; this
   * repository's own transactions are unchanged. A limited transaction runs as `transaction` does,
   * on a pooled connection of its own, and first sets its own `statement_timeout` with SET LOCAL,
   * which ends with the transaction, so the connection keeps its own setting. PostgreSQL cancels a
   * statement that runs longer, one waiting for a lock included, and the transaction then rejects
   * with a `TimeoutError`. Its connection comes through the pool's one request for limited
   * transactions (`pooledConnection`), so transactions that give up while the pool has nothing to
   * hand out leave one request waiting between them, not one each. When `limits.signal` aborts, a
   * transaction still waiting for its connection or still running rejects at once with the abort
   * reason, and a connection that comes only after that goes back to the pool unused. A
   * transaction that fails or is given up closes its connection rather than handing it back, since
   * a statement may still be running on it, and PostgreSQL rolls the transaction back. Only
   * transactions are limited: `readPublicationVersion` reads as this repository's does.
   */
  withTransactionLimits(limits: TransactionLimits): PostgresContentRepository {
    // Work under an exclusive lock runs on the lock's own session, with limits of its own.
    if (this.lockedClient) throw new Error('Exclusive repository work cannot take other limits.')
    if (!Number.isSafeInteger(limits.statementTimeoutMs) || limits.statementTimeoutMs <= 0) {
      throw new RangeError('A statement time limit is a whole number of milliseconds above 0.')
    }
    const repository = new PostgresContentRepository(this.pool, this.createExclusiveClient)
    repository.limits = limits
    return repository
  }

  async tryExclusive<T>(
    key: string,
    work: (repository: ContentRepository) => Promise<T>,
    limits?: ExclusiveWorkLimits,
  ): Promise<{ acquired: false } | { acquired: true; value: T }> {
    // Never re-enter a session lock: PostgreSQL would grant it twice on the same session.
    if (this.lockedClient) throw new Error('Exclusive repository work cannot be nested.')
    const client = await ExclusivePostgresSession.connect(
      this.pool.options,
      limits,
      this.createExclusiveClient,
    )
    let acquired = false
    try {
      await client.configure()
      const result = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired',
        [key],
      )
      if (!result.rows[0]?.acquired) return { acquired: false }
      acquired = true
      const repository = new PostgresContentRepository(this.pool)
      repository.lockedClient = client
      const value = await work(repository)
      client.check()
      return { acquired: true, value }
    } finally {
      try {
        if (acquired) {
          await client.cleanup('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key])
        }
      } finally {
        // End this standalone client even if unlocking fails. All seed SQL uses
        // the same session, so connection loss cannot continue on a new connection.
        await client.close()
      }
    }
  }

  async readPublicationVersion(): Promise<number> {
    const client: PostgresQueries = this.lockedClient ?? this.pool
    const result = await client.query<QueryResultRow & { version: string }>(
      'SELECT version FROM content_publication_state WHERE id = 1',
    )
    const version = Number(result.rows[0]?.version)
    if (!Number.isSafeInteger(version) || version < 0) throw new Error(missingPublicationVersion)
    return version
  }

  async transaction<T>(work: (transaction: ContentTransaction) => Promise<T>): Promise<T> {
    return this.transactionOnConnection((transaction) => work(transaction))
  }

  /**
   * Runs `work` in one transaction, exactly as `transaction` does, and also hands it the
   * transaction's connection, for statements outside the content port that must commit or roll
   * back with it: the outbox store claims and schedules events this way.
   */
  async transactionOnConnection<T>(
    work: (transaction: ContentTransaction, connection: PostgresQueries) => Promise<T>,
  ): Promise<T> {
    if (this.limits) return this.limitedTransaction(this.limits, work)
    const pooledClient = this.lockedClient ? undefined : await this.pool.connect()
    const client: PostgresQueries = this.lockedClient ?? pooledClient!
    try {
      // Refresh server-side limits against the remaining run time before each transaction.
      await this.lockedClient?.configure()
      return await this.inTransaction(client, work)
    } catch (error) {
      if (this.lockedClient) await this.lockedClient.cleanup('ROLLBACK')
      else await client.query('ROLLBACK')
      throw error
    } finally {
      pooledClient?.release()
    }
  }

  /** `transactionOnConnection` within `limits`, as `withTransactionLimits` describes. */
  private async limitedTransaction<T>(
    { signal, statementTimeoutMs }: TransactionLimits,
    work: (transaction: ContentTransaction, connection: PostgresQueries) => Promise<T>,
  ): Promise<T> {
    const connection = await pooledConnection(this.pool, signal)
    if (signal.aborted) {
      // Given up just as its connection came: hand it back without a statement.
      connection.release()
      signal.throwIfAborted()
    }
    let result: T
    try {
      result = await unlessAborted(signal, this.inTransaction(connection, work, statementTimeoutMs))
    } catch (error) {
      // A statement may still be running: close the connection, which ends the transaction.
      connection.release(true)
      throw postgresCode(error) === queryCanceled ? statementTimedOut() : error
    }
    connection.release()
    return result
  }

  /**
   * Runs `work` in one transaction on `client`, from BEGIN to COMMIT. With `statementTimeoutMs`,
   * PostgreSQL cancels any statement of the transaction that runs longer. A failure is left to the
   * caller, whose connection it is.
   */
  private async inTransaction<T>(
    client: PostgresQueries,
    work: (transaction: ContentTransaction, connection: PostgresQueries) => Promise<T>,
    statementTimeoutMs?: number,
  ): Promise<T> {
    await client.query('BEGIN')
    if (statementTimeoutMs !== undefined) {
      // SET LOCAL ends with the transaction: the connection keeps its own setting.
      await client.query(`SET LOCAL statement_timeout = '${statementTimeoutMs}ms'`)
    }
    await client.query('SET CONSTRAINTS ALL DEFERRED')
    const transaction = new PostgresContentTransaction(client)
    const result = await work(transaction, client)
    if (transaction.publicationChanged) {
      // Run last, so the counter's row lock comes after every other lock this change needs and
      // is held only until the commit.
      const advanced = await client.query(
        'UPDATE content_publication_state SET version = version + 1 WHERE id = 1',
      )
      if (advanced.rowCount !== 1) throw new Error(missingPublicationVersion)
    }
    // Publication bookkeeping can wait on a row lock AFTER the callback's deadline check.
    this.lockedClient?.check()
    await client.query('COMMIT')
    return result
  }
}

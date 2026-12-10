/**
 * The wire format of description rows on a backend that keeps a row's summary fields beside its identity fields:
 * what such a row becomes in the repository, and the bodies sent to store and to update one.
 */

import type { DescriptionStoredRow } from '@root/middleware/shared/ports/device-description-repository'
import type { ESIRepositorySummary } from '@root/middleware/shared/ports/esi-repository-mechanisms'
import type { GsdmlRepositorySummary } from '@root/middleware/shared/ports/gsdml-repository-mechanisms'

/** A row as the backend sends it: identity fields beside the summary fields. */
export type EdgeDescriptionRow<S> = Omit<DescriptionStoredRow<S>, 'summary'> & S

/** The repository row of an ESI row of the backend. */
export function esiRowFromEdge({
  id,
  filename,
  loadedAt,
  contentHash,
  summaryVersion,
  ...summary
}: EdgeDescriptionRow<ESIRepositorySummary>): DescriptionStoredRow<ESIRepositorySummary> {
  return { id, filename, loadedAt, contentHash, summaryVersion, summary }
}

/** The repository row of a GSDML row of the backend. */
export function gsdmlRowFromEdge({
  id,
  filename,
  loadedAt,
  contentHash,
  summaryVersion,
  ...summary
}: EdgeDescriptionRow<GsdmlRepositorySummary>): DescriptionStoredRow<GsdmlRepositorySummary> {
  return { id, filename, loadedAt, contentHash, summaryVersion, summary }
}

/** The body that stores a row with its XML. */
export function descriptionUploadBody<S>(row: DescriptionStoredRow<S>, xml: string) {
  return {
    filename: row.filename,
    content: xml,
    contentHash: row.contentHash,
    summaryVersion: row.summaryVersion,
    summary: row.summary,
  }
}

/** The body that replaces a row's summary. */
export function descriptionUpdateBody<S>(row: DescriptionStoredRow<S>) {
  return { contentHash: row.contentHash, summaryVersion: row.summaryVersion, summary: row.summary }
}

/** The stored item of an upload reply; throws when the reply has another shape (a proxy's page, a dropped body). */
export function uploadedDescriptionRow<S>(body: unknown): EdgeDescriptionRow<S> {
  const data: unknown = typeof body === 'object' && body !== null && 'data' in body ? body.data : null
  const item: unknown = typeof data === 'object' && data !== null && 'item' in data ? data.item : null
  if (!isEdgeRow<S>(item)) throw new Error('Upload returned an unexpected response shape')
  return item
}

function isEdgeRow<S>(value: unknown): value is EdgeDescriptionRow<S> {
  return typeof value === 'object' && value !== null && 'id' in value && typeof value.id === 'string'
}

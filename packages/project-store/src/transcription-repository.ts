import type { DatabaseSync, StatementSync } from "node:sqlite";

/*
 * Storage for transcription consents, first-transfer records, and transcription
 * operations (migration 6). Rows hold validated JSON produced by the local service.
 */

export interface ConsentRecordRow {
  readonly consentId: string;
  readonly projectId: string;
  readonly consentJson: string;
  readonly usedByTranscriptionId: string | null;
}

export interface TranscriptionRecordRow {
  readonly transcriptionId: string;
  readonly projectId: string;
  readonly status: string;
  readonly transcriptionJson: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

const ACTIVE = "('queued', 'extracting_audio', 'transcribing')";

export class TranscriptionRepository {
  readonly #database: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();

  public constructor(database: DatabaseSync) {
    this.#database = database;
  }

  #sql(sql: string): StatementSync {
    let statement = this.#statements.get(sql);
    if (statement === undefined) {
      statement = this.#database.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }

  public insertConsent(row: ConsentRecordRow, createdAt: string): void {
    this.#sql(
      `INSERT INTO transcription_consents
         (consent_id, project_id, consent_json, used_by_transcription_id, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(row.consentId, row.projectId, row.consentJson, row.usedByTranscriptionId, createdAt);
  }

  public getConsent(projectId: string, consentId: string): ConsentRecordRow | undefined {
    const row = this.#sql(
      `SELECT consent_id, project_id, consent_json, used_by_transcription_id
       FROM transcription_consents WHERE project_id = ? AND consent_id = ?`,
    ).get(projectId, consentId) as
      | {
          consent_id: string;
          project_id: string;
          consent_json: string;
          used_by_transcription_id: string | null;
        }
      | undefined;
    return row === undefined
      ? undefined
      : {
          consentId: row.consent_id,
          projectId: row.project_id,
          consentJson: row.consent_json,
          usedByTranscriptionId: row.used_by_transcription_id,
        };
  }

  /** Marks a consent used. Returns false when it was already used. */
  public useConsent(consentId: string, transcriptionId: string, consentJson: string): boolean {
    const result = this.#sql(
      `UPDATE transcription_consents SET used_by_transcription_id = ?, consent_json = ?
       WHERE consent_id = ? AND used_by_transcription_id IS NULL`,
    ).run(transcriptionId, consentJson, consentId);
    return Number(result.changes) === 1;
  }

  public hasTransferred(projectId: string, destinationId: string): boolean {
    return (
      this.#sql(
        `SELECT 1 FROM external_transfers
         WHERE project_id = ? AND destination_kind = 'transcription_provider' AND destination_id = ?`,
      ).get(projectId, destinationId) !== undefined
    );
  }

  public recordTransfer(projectId: string, destinationId: string, at: string): void {
    this.#sql(
      `INSERT OR IGNORE INTO external_transfers
         (project_id, destination_kind, destination_id, first_transfer_at)
       VALUES (?, 'transcription_provider', ?, ?)`,
    ).run(projectId, destinationId, at);
  }

  public insertTranscription(row: TranscriptionRecordRow): void {
    this.#sql(
      `INSERT INTO transcriptions
         (transcription_id, project_id, status, transcription_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      row.transcriptionId,
      row.projectId,
      row.status,
      row.transcriptionJson,
      row.createdAt,
      row.updatedAt,
    );
  }

  public updateTranscription(row: TranscriptionRecordRow): void {
    this.#sql(
      `UPDATE transcriptions SET status = ?, transcription_json = ?, updated_at = ?
       WHERE transcription_id = ?`,
    ).run(row.status, row.transcriptionJson, row.updatedAt, row.transcriptionId);
  }

  public getTranscription(
    projectId: string,
    transcriptionId: string,
  ): TranscriptionRecordRow | undefined {
    const row = this.#sql(
      `SELECT transcription_id, project_id, status, transcription_json, created_at, updated_at
       FROM transcriptions WHERE project_id = ? AND transcription_id = ?`,
    ).get(projectId, transcriptionId) as RawTranscriptionRow | undefined;
    return row === undefined ? undefined : toRecord(row);
  }

  public listTranscriptions(projectId: string): TranscriptionRecordRow[] {
    return (
      this.#sql(
        `SELECT transcription_id, project_id, status, transcription_json, created_at, updated_at
         FROM transcriptions WHERE project_id = ? ORDER BY created_at, rowid`,
      ).all(projectId) as unknown as RawTranscriptionRow[]
    ).map(toRecord);
  }

  /** Transcriptions not yet finished, across all projects. */
  public listActive(): TranscriptionRecordRow[] {
    return (
      this.#sql(
        `SELECT transcription_id, project_id, status, transcription_json, created_at, updated_at
         FROM transcriptions WHERE status IN ${ACTIVE} ORDER BY created_at, rowid`,
      ).all() as unknown as RawTranscriptionRow[]
    ).map(toRecord);
  }

  public hasActiveForAsset(projectId: string, assetId: string): boolean {
    return (
      this.#sql(
        `SELECT 1 FROM transcriptions
         WHERE project_id = ? AND status IN ${ACTIVE}
           AND json_extract(transcription_json, '$.assetId') = ?`,
      ).get(projectId, assetId) !== undefined
    );
  }
}

interface RawTranscriptionRow {
  transcription_id: string;
  project_id: string;
  status: string;
  transcription_json: string;
  created_at: string;
  updated_at: string;
}

function toRecord(row: RawTranscriptionRow): TranscriptionRecordRow {
  return {
    transcriptionId: row.transcription_id,
    projectId: row.project_id,
    status: row.status,
    transcriptionJson: row.transcription_json,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

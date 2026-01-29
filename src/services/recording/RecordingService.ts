/**
 * Recording Service
 * Handles download, storage, and processing of call recordings
 */

import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  CanonicalRecording,
  VoIPProvider,
  RecordingStatus,
} from '../../models/canonical';
import { ZoomPhoneAdapter } from '../../adapters/voip/zoom/ZoomPhoneAdapter';
import { GoToConnectAdapter } from '../../adapters/voip/goto/GoToConnectAdapter';
import { logger } from '../../config/logger';
import { v4 as uuidv4 } from 'uuid';
import { Pool } from 'pg';

// ============================================
// Types
// ============================================

export interface RecordingServiceConfig {
  s3Bucket: string;
  s3Region?: string;
  s3KeyPrefix?: string;
  databaseUrl: string;
  presignedUrlExpirySeconds?: number;
}

interface RecordingDownloadResult {
  buffer: Buffer;
  contentType: string;
  fileName: string;
  durationSeconds?: number;
  fileSizeBytes?: number;
}

// ============================================
// Service
// ============================================

export class RecordingService {
  private s3Client: S3Client;
  private db: Pool;
  private config: Required<Omit<RecordingServiceConfig, 'databaseUrl'>> & { databaseUrl: string };

  // VoIP adapters per tenant
  private zoomAdapters: Map<string, ZoomPhoneAdapter> = new Map();
  private gotoAdapters: Map<string, GoToConnectAdapter> = new Map();

  constructor(config: RecordingServiceConfig) {
    this.config = {
      s3Region: 'us-east-1',
      s3KeyPrefix: 'recordings',
      presignedUrlExpirySeconds: 3600,
      ...config,
    };

    this.s3Client = new S3Client({ region: this.config.s3Region });
    this.db = new Pool({ connectionString: config.databaseUrl });
  }

  // ============================================
  // Adapter Registration
  // ============================================

  registerZoomAdapter(tenantId: string, adapter: ZoomPhoneAdapter): void {
    this.zoomAdapters.set(tenantId, adapter);
  }

  registerGoToAdapter(tenantId: string, adapter: GoToConnectAdapter): void {
    this.gotoAdapters.set(tenantId, adapter);
  }

  // ============================================
  // Recording Processing
  // ============================================

  async processRecordingAvailable(
    tenantId: string,
    provider: VoIPProvider,
    callEventId: string,
    recordingId: string
  ): Promise<CanonicalRecording> {
    logger.info('Processing recording', {
      tenantId,
      provider,
      callEventId,
      recordingId,
    });

    // Create recording record
    const recording = await this.createRecordingRecord(
      tenantId,
      provider,
      callEventId,
      recordingId
    );

    try {
      // Update status to downloading
      await this.updateRecordingStatus(recording.id, 'downloading');

      // Download from VoIP provider
      const downloadResult = await this.downloadFromProvider(
        tenantId,
        provider,
        recordingId
      );

      // Store in S3
      const storagePath = await this.storeInS3(
        tenantId,
        recording.id,
        downloadResult
      );

      // Update recording record
      await this.updateRecordingRecord(recording.id, {
        storagePath,
        durationSeconds: downloadResult.durationSeconds || 0,
        fileSizeBytes: downloadResult.fileSizeBytes || downloadResult.buffer.length,
        mimeType: downloadResult.contentType,
        status: 'downloaded',
        downloadedAt: new Date(),
      });

      logger.info('Recording stored', {
        tenantId,
        recordingId: recording.id,
        storagePath,
        sizeBytes: downloadResult.buffer.length,
      });

      return {
        ...recording,
        storagePath,
        durationSeconds: downloadResult.durationSeconds || 0,
        fileSizeBytes: downloadResult.buffer.length,
        mimeType: downloadResult.contentType,
        status: 'downloaded',
        downloadedAt: new Date(),
      };
    } catch (error) {
      logger.error('Recording processing failed', {
        tenantId,
        recordingId: recording.id,
        error: error instanceof Error ? error.message : 'Unknown error',
      });

      await this.updateRecordingStatus(recording.id, 'failed');
      throw error;
    }
  }

  // ============================================
  // Download from Provider
  // ============================================

  private async downloadFromProvider(
    tenantId: string,
    provider: VoIPProvider,
    recordingId: string
  ): Promise<RecordingDownloadResult> {
    if (provider === 'zoom') {
      return this.downloadFromZoom(tenantId, recordingId);
    } else if (provider === 'goto') {
      return this.downloadFromGoTo(tenantId, recordingId);
    }

    throw new Error(`Unsupported provider: ${provider}`);
  }

  private async downloadFromZoom(
    tenantId: string,
    recordingId: string
  ): Promise<RecordingDownloadResult> {
    const adapter = this.zoomAdapters.get(tenantId);
    if (!adapter) {
      throw new Error(`No Zoom adapter for tenant ${tenantId}`);
    }

    // Get metadata
    const metadata = await adapter.getRecordingMetadata(recordingId);

    // Download file
    const result = await adapter.downloadRecording(recordingId);

    return {
      buffer: result.buffer,
      contentType: result.contentType,
      fileName: result.fileName,
      durationSeconds: metadata.duration,
      fileSizeBytes: metadata.fileSize,
    };
  }

  private async downloadFromGoTo(
    tenantId: string,
    recordingId: string
  ): Promise<RecordingDownloadResult> {
    const adapter = this.gotoAdapters.get(tenantId);
    if (!adapter) {
      throw new Error(`No GoTo adapter for tenant ${tenantId}`);
    }

    // Download file
    const result = await adapter.downloadRecording(recordingId);

    return {
      buffer: result.buffer,
      contentType: result.contentType,
      fileName: result.fileName,
    };
  }

  // ============================================
  // S3 Storage
  // ============================================

  private async storeInS3(
    tenantId: string,
    recordingId: string,
    data: RecordingDownloadResult
  ): Promise<string> {
    const key = `${this.config.s3KeyPrefix}/${tenantId}/${recordingId}/${data.fileName}`;

    await this.s3Client.send(
      new PutObjectCommand({
        Bucket: this.config.s3Bucket,
        Key: key,
        Body: data.buffer,
        ContentType: data.contentType,
        ServerSideEncryption: 'aws:kms',
        Metadata: {
          tenantId,
          recordingId,
          originalFileName: data.fileName,
        },
      })
    );

    return key;
  }

  async getRecordingUrl(
    tenantId: string,
    recordingId: string
  ): Promise<string | null> {
    const recording = await this.getRecording(recordingId);
    if (!recording || recording.storagePath === '') {
      return null;
    }

    // Verify tenant access
    const recordingTenant = await this.getRecordingTenant(recordingId);
    if (recordingTenant !== tenantId) {
      logger.warn('Unauthorized recording access attempt', {
        tenantId,
        recordingId,
        ownerTenant: recordingTenant,
      });
      return null;
    }

    const command = new GetObjectCommand({
      Bucket: this.config.s3Bucket,
      Key: recording.storagePath,
    });

    return getSignedUrl(this.s3Client, command, {
      expiresIn: this.config.presignedUrlExpirySeconds,
    });
  }

  async downloadRecording(
    tenantId: string,
    recordingId: string
  ): Promise<Buffer | null> {
    const recording = await this.getRecording(recordingId);
    if (!recording || recording.storagePath === '') {
      return null;
    }

    // Verify tenant access
    const recordingTenant = await this.getRecordingTenant(recordingId);
    if (recordingTenant !== tenantId) {
      return null;
    }

    const response = await this.s3Client.send(
      new GetObjectCommand({
        Bucket: this.config.s3Bucket,
        Key: recording.storagePath,
      })
    );

    const chunks: Uint8Array[] = [];
    for await (const chunk of response.Body as AsyncIterable<Uint8Array>) {
      chunks.push(chunk);
    }

    return Buffer.concat(chunks);
  }

  // ============================================
  // Database Operations
  // ============================================

  private async createRecordingRecord(
    tenantId: string,
    provider: VoIPProvider,
    callEventId: string,
    providerRecordingId: string
  ): Promise<CanonicalRecording> {
    const id = uuidv4();

    await this.db.query(
      `INSERT INTO recordings (
        id, tenant_id, provider, provider_id, call_event_id,
        storage_provider, storage_path, duration_seconds, file_size_bytes,
        mime_type, status, recorded_at, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        id,
        tenantId,
        provider,
        providerRecordingId,
        callEventId,
        's3',
        '',
        0,
        0,
        'audio/mpeg',
        'pending',
        new Date(),
        new Date(),
      ]
    );

    return {
      id,
      provider,
      providerId: providerRecordingId,
      callEventId,
      storageProvider: 's3',
      storagePath: '',
      durationSeconds: 0,
      fileSizeBytes: 0,
      mimeType: 'audio/mpeg',
      status: 'pending',
      recordedAt: new Date(),
    };
  }

  private async updateRecordingRecord(
    id: string,
    updates: Partial<CanonicalRecording>
  ): Promise<void> {
    const fields: string[] = [];
    const values: unknown[] = [];
    let paramIndex = 1;

    if (updates.storagePath !== undefined) {
      fields.push(`storage_path = $${paramIndex++}`);
      values.push(updates.storagePath);
    }
    if (updates.durationSeconds !== undefined) {
      fields.push(`duration_seconds = $${paramIndex++}`);
      values.push(updates.durationSeconds);
    }
    if (updates.fileSizeBytes !== undefined) {
      fields.push(`file_size_bytes = $${paramIndex++}`);
      values.push(updates.fileSizeBytes);
    }
    if (updates.mimeType !== undefined) {
      fields.push(`mime_type = $${paramIndex++}`);
      values.push(updates.mimeType);
    }
    if (updates.status !== undefined) {
      fields.push(`status = $${paramIndex++}`);
      values.push(updates.status);
    }
    if (updates.downloadedAt !== undefined) {
      fields.push(`downloaded_at = $${paramIndex++}`);
      values.push(updates.downloadedAt);
    }
    if (updates.processedAt !== undefined) {
      fields.push(`processed_at = $${paramIndex++}`);
      values.push(updates.processedAt);
    }
    if (updates.transcriptionId !== undefined) {
      fields.push(`transcription_id = $${paramIndex++}`);
      values.push(updates.transcriptionId);
    }

    fields.push(`updated_at = $${paramIndex++}`);
    values.push(new Date());

    values.push(id);

    await this.db.query(
      `UPDATE recordings SET ${fields.join(', ')} WHERE id = $${paramIndex}`,
      values
    );
  }

  private async updateRecordingStatus(
    id: string,
    status: RecordingStatus
  ): Promise<void> {
    await this.db.query(
      'UPDATE recordings SET status = $1, updated_at = $2 WHERE id = $3',
      [status, new Date(), id]
    );
  }

  async getRecording(id: string): Promise<CanonicalRecording | null> {
    const result = await this.db.query(
      `SELECT * FROM recordings WHERE id = $1`,
      [id]
    );

    if (result.rows.length === 0) return null;

    const row = result.rows[0];
    return {
      id: row.id,
      provider: row.provider,
      providerId: row.provider_id,
      callEventId: row.call_event_id,
      storageProvider: row.storage_provider,
      storagePath: row.storage_path,
      durationSeconds: row.duration_seconds,
      fileSizeBytes: row.file_size_bytes,
      mimeType: row.mime_type,
      status: row.status,
      transcriptionId: row.transcription_id,
      recordedAt: row.recorded_at,
      downloadedAt: row.downloaded_at,
      processedAt: row.processed_at,
    };
  }

  private async getRecordingTenant(recordingId: string): Promise<string | null> {
    const result = await this.db.query(
      'SELECT tenant_id FROM recordings WHERE id = $1',
      [recordingId]
    );

    return result.rows[0]?.tenant_id || null;
  }

  async getRecordingsByCall(callEventId: string): Promise<CanonicalRecording[]> {
    const result = await this.db.query(
      'SELECT * FROM recordings WHERE call_event_id = $1 ORDER BY recorded_at',
      [callEventId]
    );

    return result.rows.map((row) => ({
      id: row.id,
      provider: row.provider,
      providerId: row.provider_id,
      callEventId: row.call_event_id,
      storageProvider: row.storage_provider,
      storagePath: row.storage_path,
      durationSeconds: row.duration_seconds,
      fileSizeBytes: row.file_size_bytes,
      mimeType: row.mime_type,
      status: row.status,
      transcriptionId: row.transcription_id,
      recordedAt: row.recorded_at,
      downloadedAt: row.downloaded_at,
      processedAt: row.processed_at,
    }));
  }

  // ============================================
  // Cleanup
  // ============================================

  async shutdown(): Promise<void> {
    await this.db.end();
  }
}

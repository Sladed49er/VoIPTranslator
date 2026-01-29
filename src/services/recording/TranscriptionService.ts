/**
 * Transcription Service
 * Handles fetching and processing transcriptions from VoIP providers
 */

import {
  CanonicalTranscription,
  CanonicalRecording,
  VoIPProvider,
  TranscriptionStatus,
  AMSActivityNote,
} from '../../models/canonical';
import { ZoomPhoneAdapter } from '../../adapters/voip/zoom/ZoomPhoneAdapter';
import { GoToConnectAdapter } from '../../adapters/voip/goto/GoToConnectAdapter';
import { AppliedEpicAdapter } from '../../adapters/ams/epic/AppliedEpicAdapter';
import { HawksoftAdapter } from '../../adapters/ams/hawksoft/HawksoftAdapter';
import { logger } from '../../config/logger';
import { v4 as uuidv4 } from 'uuid';
import { Pool } from 'pg';

// ============================================
// Types
// ============================================

export interface TranscriptionServiceConfig {
  databaseUrl: string;
  maxRetries?: number;
  retryDelayMs?: number;
}

interface AMSAdapters {
  appliedEpic?: AppliedEpicAdapter;
  hawksoft?: HawksoftAdapter;
}

// ============================================
// Service
// ============================================

export class TranscriptionService {
  private db: Pool;
  private maxRetries: number;
  private retryDelayMs: number;

  // VoIP adapters per tenant
  private zoomAdapters: Map<string, ZoomPhoneAdapter> = new Map();
  private gotoAdapters: Map<string, GoToConnectAdapter> = new Map();

  // AMS adapters per tenant
  private amsAdapters: Map<string, AMSAdapters> = new Map();

  constructor(config: TranscriptionServiceConfig) {
    this.db = new Pool({ connectionString: config.databaseUrl });
    this.maxRetries = config.maxRetries || 3;
    this.retryDelayMs = config.retryDelayMs || 5000;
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

  registerAMSAdapters(tenantId: string, adapters: AMSAdapters): void {
    this.amsAdapters.set(tenantId, adapters);
  }

  // ============================================
  // Transcription Processing
  // ============================================

  async processTranscription(
    tenantId: string,
    recording: CanonicalRecording
  ): Promise<CanonicalTranscription | null> {
    logger.info('Processing transcription', {
      tenantId,
      recordingId: recording.id,
      provider: recording.provider,
    });

    // Create transcription record
    const transcription = await this.createTranscriptionRecord(
      tenantId,
      recording.id,
      recording.provider,
      recording.providerId
    );

    try {
      await this.updateTranscriptionStatus(transcription.id, 'processing');

      // Fetch from VoIP provider (with retries)
      const providerTranscription = await this.fetchFromProviderWithRetry(
        tenantId,
        recording.provider,
        recording.providerId
      );

      if (!providerTranscription) {
        logger.info('Transcription not available', {
          tenantId,
          recordingId: recording.id,
        });
        await this.updateTranscriptionStatus(transcription.id, 'failed');
        return null;
      }

      // Update transcription record
      await this.updateTranscriptionRecord(transcription.id, {
        text: providerTranscription.text,
        segments: providerTranscription.segments,
        language: providerTranscription.language,
        confidence: providerTranscription.confidence,
        status: 'completed',
        processedAt: new Date(),
      });

      logger.info('Transcription processed', {
        tenantId,
        recordingId: recording.id,
        transcriptionId: transcription.id,
        textLength: providerTranscription.text.length,
      });

      return {
        ...transcription,
        ...providerTranscription,
        status: 'completed',
        processedAt: new Date(),
      };
    } catch (error) {
      logger.error('Transcription processing failed', {
        tenantId,
        recordingId: recording.id,
        error: error instanceof Error ? error.message : 'Unknown error',
      });

      await this.updateTranscriptionStatus(transcription.id, 'failed');
      throw error;
    }
  }

  // ============================================
  // Fetch from Provider
  // ============================================

  private async fetchFromProviderWithRetry(
    tenantId: string,
    provider: VoIPProvider,
    recordingId: string
  ): Promise<CanonicalTranscription | null> {
    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      try {
        const result = await this.fetchFromProvider(tenantId, provider, recordingId);
        if (result) return result;

        // Transcription not ready yet
        if (attempt < this.maxRetries) {
          logger.debug('Transcription not ready, retrying', {
            tenantId,
            recordingId,
            attempt,
          });
          await this.sleep(this.retryDelayMs * attempt);
        }
      } catch (error) {
        logger.warn('Transcription fetch failed', {
          tenantId,
          recordingId,
          attempt,
          error: error instanceof Error ? error.message : 'Unknown error',
        });

        if (attempt === this.maxRetries) {
          throw error;
        }
        await this.sleep(this.retryDelayMs * attempt);
      }
    }

    return null;
  }

  private async fetchFromProvider(
    tenantId: string,
    provider: VoIPProvider,
    recordingId: string
  ): Promise<CanonicalTranscription | null> {
    if (provider === 'zoom') {
      const adapter = this.zoomAdapters.get(tenantId);
      if (!adapter) {
        throw new Error(`No Zoom adapter for tenant ${tenantId}`);
      }
      return adapter.getTranscription(recordingId);
    } else if (provider === 'goto') {
      const adapter = this.gotoAdapters.get(tenantId);
      if (!adapter) {
        throw new Error(`No GoTo adapter for tenant ${tenantId}`);
      }
      return adapter.getTranscription(recordingId);
    }

    throw new Error(`Unsupported provider: ${provider}`);
  }

  // ============================================
  // AMS Write-back
  // ============================================

  async attachTranscriptionToAMS(
    tenantId: string,
    transcription: CanonicalTranscription,
    contactId: string,
    amsProvider: 'applied_epic' | 'hawksoft',
    options: {
      includeFullText?: boolean;
      activityNoteId?: string;
    } = {}
  ): Promise<string | null> {
    const adapters = this.amsAdapters.get(tenantId);
    if (!adapters) {
      logger.warn('No AMS adapters for tenant', { tenantId });
      return null;
    }

    const adapter =
      amsProvider === 'applied_epic' ? adapters.appliedEpic : adapters.hawksoft;

    if (!adapter) {
      logger.warn('AMS adapter not configured', { tenantId, amsProvider });
      return null;
    }

    // Create activity note with transcription
    const note: AMSActivityNote = {
      contactId,
      type: 'call',
      subject: 'Call Transcription',
      body: this.formatTranscriptionForNote(transcription, options.includeFullText),
      activityDate: transcription.processedAt || new Date(),
    };

    try {
      let noteId: string;

      if (amsProvider === 'applied_epic') {
        noteId = await (adapter as AppliedEpicAdapter).createActivityNote(
          contactId,
          note
        );
      } else {
        noteId = await (adapter as HawksoftAdapter).createLogNote(contactId, note);
      }

      logger.info('Transcription attached to AMS', {
        tenantId,
        amsProvider,
        contactId,
        noteId,
      });

      return noteId;
    } catch (error) {
      logger.error('Failed to attach transcription to AMS', {
        tenantId,
        amsProvider,
        contactId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      return null;
    }
  }

  private formatTranscriptionForNote(
    transcription: CanonicalTranscription,
    includeFullText: boolean = true
  ): string {
    const lines: string[] = [
      `Language: ${transcription.language}`,
      transcription.confidence
        ? `Confidence: ${(transcription.confidence * 100).toFixed(1)}%`
        : '',
      '',
    ];

    if (includeFullText) {
      if (transcription.segments && transcription.segments.length > 0) {
        // Format with speaker labels if available
        for (const segment of transcription.segments) {
          const timestamp = this.formatTimestamp(segment.startTime);
          const speaker = segment.speaker ? `[${segment.speaker}]` : '';
          lines.push(`${timestamp} ${speaker} ${segment.text}`.trim());
        }
      } else {
        lines.push(transcription.text);
      }
    } else {
      // Just summary
      const wordCount = transcription.text.split(/\s+/).length;
      lines.push(`Transcription contains ${wordCount} words.`);
      lines.push('Full transcription available in recording system.');
    }

    return lines.filter(Boolean).join('\n');
  }

  private formatTimestamp(seconds: number): string {
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `[${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}]`;
  }

  // ============================================
  // Database Operations
  // ============================================

  private async createTranscriptionRecord(
    tenantId: string,
    recordingId: string,
    provider: VoIPProvider,
    providerId: string
  ): Promise<CanonicalTranscription> {
    const id = uuidv4();

    await this.db.query(
      `INSERT INTO transcriptions (
        id, tenant_id, recording_id, provider, provider_id,
        text, language, status, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, tenantId, recordingId, provider, providerId, '', 'en', 'pending', new Date()]
    );

    return {
      id,
      recordingId,
      provider,
      providerId,
      text: '',
      language: 'en',
      status: 'pending',
    };
  }

  private async updateTranscriptionRecord(
    id: string,
    updates: Partial<CanonicalTranscription>
  ): Promise<void> {
    const fields: string[] = [];
    const values: unknown[] = [];
    let paramIndex = 1;

    if (updates.text !== undefined) {
      fields.push(`text = $${paramIndex++}`);
      values.push(updates.text);
    }
    if (updates.segments !== undefined) {
      fields.push(`segments = $${paramIndex++}`);
      values.push(JSON.stringify(updates.segments));
    }
    if (updates.language !== undefined) {
      fields.push(`language = $${paramIndex++}`);
      values.push(updates.language);
    }
    if (updates.confidence !== undefined) {
      fields.push(`confidence = $${paramIndex++}`);
      values.push(updates.confidence);
    }
    if (updates.status !== undefined) {
      fields.push(`status = $${paramIndex++}`);
      values.push(updates.status);
    }
    if (updates.processedAt !== undefined) {
      fields.push(`processed_at = $${paramIndex++}`);
      values.push(updates.processedAt);
    }

    fields.push(`updated_at = $${paramIndex++}`);
    values.push(new Date());

    values.push(id);

    await this.db.query(
      `UPDATE transcriptions SET ${fields.join(', ')} WHERE id = $${paramIndex}`,
      values
    );
  }

  private async updateTranscriptionStatus(
    id: string,
    status: TranscriptionStatus
  ): Promise<void> {
    await this.db.query(
      'UPDATE transcriptions SET status = $1, updated_at = $2 WHERE id = $3',
      [status, new Date(), id]
    );
  }

  async getTranscription(id: string): Promise<CanonicalTranscription | null> {
    const result = await this.db.query(
      'SELECT * FROM transcriptions WHERE id = $1',
      [id]
    );

    if (result.rows.length === 0) return null;

    const row = result.rows[0];
    return {
      id: row.id,
      recordingId: row.recording_id,
      provider: row.provider,
      providerId: row.provider_id,
      text: row.text,
      segments: row.segments ? JSON.parse(row.segments) : undefined,
      language: row.language,
      confidence: row.confidence,
      status: row.status,
      processedAt: row.processed_at,
    };
  }

  async getTranscriptionByRecording(
    recordingId: string
  ): Promise<CanonicalTranscription | null> {
    const result = await this.db.query(
      'SELECT * FROM transcriptions WHERE recording_id = $1',
      [recordingId]
    );

    if (result.rows.length === 0) return null;

    const row = result.rows[0];
    return {
      id: row.id,
      recordingId: row.recording_id,
      provider: row.provider,
      providerId: row.provider_id,
      text: row.text,
      segments: row.segments ? JSON.parse(row.segments) : undefined,
      language: row.language,
      confidence: row.confidence,
      status: row.status,
      processedAt: row.processed_at,
    };
  }

  // ============================================
  // Utilities
  // ============================================

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // ============================================
  // Cleanup
  // ============================================

  async shutdown(): Promise<void> {
    await this.db.end();
  }
}

/**
 * Webhook Ingestion Service
 * Validates, normalizes, and publishes webhook events from VoIP providers
 */

import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { ZoomPhoneAdapter } from '../../adapters/voip/zoom/ZoomPhoneAdapter';
import { GoToConnectAdapter } from '../../adapters/voip/goto/GoToConnectAdapter';
import {
  MiddlewareEvent,
  CallEvent,
  RecordingEvent,
  SMSEvent,
  VoIPProvider,
  CanonicalCallEvent,
  CanonicalSMSMessage,
} from '../../models/canonical';
import { logger } from '../../config/logger';
import { v4 as uuidv4 } from 'uuid';
import Redis from 'ioredis';

// ============================================
// Types
// ============================================

export interface WebhookIngestionConfig {
  sqsQueueUrl: string;
  redisUrl: string;
  region?: string;
}

export interface WebhookRequest {
  provider: VoIPProvider;
  tenantId: string;
  rawBody: string;
  headers: Record<string, string>;
}

export interface WebhookResponse {
  success: boolean;
  statusCode: number;
  body?: unknown;
  error?: string;
}

// ============================================
// Service
// ============================================

export class WebhookIngestionService {
  private sqsClient: SQSClient;
  private redis: Redis;
  private queueUrl: string;

  // Adapter instances per tenant
  private zoomAdapters: Map<string, ZoomPhoneAdapter> = new Map();
  private gotoAdapters: Map<string, GoToConnectAdapter> = new Map();

  // Deduplication window
  private deduplicationWindowSeconds = 300; // 5 minutes

  constructor(config: WebhookIngestionConfig) {
    this.sqsClient = new SQSClient({ region: config.region || 'us-east-1' });
    this.redis = new Redis(config.redisUrl);
    this.queueUrl = config.sqsQueueUrl;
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
  // Webhook Processing
  // ============================================

  async processWebhook(request: WebhookRequest): Promise<WebhookResponse> {
    const { provider, tenantId, rawBody, headers } = request;

    logger.info('Processing webhook', { provider, tenantId });

    try {
      // Check for duplicate
      const isDuplicate = await this.checkDuplicate(rawBody);
      if (isDuplicate) {
        logger.info('Duplicate webhook ignored', { provider, tenantId });
        return { success: true, statusCode: 200, body: { status: 'duplicate' } };
      }

      // Process based on provider
      if (provider === 'zoom') {
        return this.processZoomWebhook(tenantId, rawBody, headers);
      } else if (provider === 'goto') {
        return this.processGoToWebhook(tenantId, rawBody, headers);
      }

      return {
        success: false,
        statusCode: 400,
        error: `Unsupported provider: ${provider}`,
      };
    } catch (error) {
      logger.error('Webhook processing error', { provider, tenantId, error });
      return {
        success: false,
        statusCode: 500,
        error: error instanceof Error ? error.message : 'Internal error',
      };
    }
  }

  // ============================================
  // Zoom Webhook Processing
  // ============================================

  private async processZoomWebhook(
    tenantId: string,
    rawBody: string,
    headers: Record<string, string>
  ): Promise<WebhookResponse> {
    const adapter = this.zoomAdapters.get(tenantId);
    if (!adapter) {
      logger.warn('No Zoom adapter found for tenant', { tenantId });
      return { success: false, statusCode: 404, error: 'Tenant not configured' };
    }

    const result = await adapter.processWebhook(rawBody, {
      'x-zm-signature': headers['x-zm-signature'],
      'x-zm-request-timestamp': headers['x-zm-request-timestamp'],
    });

    if (!result.isValid) {
      logger.warn('Invalid Zoom webhook signature', { tenantId });
      return { success: false, statusCode: 401, error: 'Invalid signature' };
    }

    // Handle URL validation challenge
    if (result.isChallenge && result.challengeResponse) {
      return {
        success: true,
        statusCode: 200,
        body: result.challengeResponse,
      };
    }

    // Publish events
    if (result.callEvent) {
      await this.publishCallEvent(tenantId, result.callEvent);
    }

    if (result.smsEvent) {
      await this.publishSMSEvent(tenantId, result.smsEvent);
    }

    if (result.recordingAvailable) {
      await this.publishRecordingAvailableEvent(
        tenantId,
        'zoom',
        result.recordingAvailable.callId,
        result.recordingAvailable.recordingId
      );
    }

    // Mark as processed for deduplication
    await this.markProcessed(rawBody);

    return { success: true, statusCode: 200, body: { status: 'processed' } };
  }

  // ============================================
  // GoTo Webhook Processing
  // ============================================

  private async processGoToWebhook(
    tenantId: string,
    rawBody: string,
    _headers: Record<string, string>
  ): Promise<WebhookResponse> {
    const adapter = this.gotoAdapters.get(tenantId);
    if (!adapter) {
      logger.warn('No GoTo adapter found for tenant', { tenantId });
      return { success: false, statusCode: 404, error: 'Tenant not configured' };
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return { success: false, statusCode: 400, error: 'Invalid JSON' };
    }

    // Process call event
    const callEvent = adapter.processCallEventWebhook(
      payload as Parameters<typeof adapter.processCallEventWebhook>[0]
    );

    await this.publishCallEvent(tenantId, callEvent);

    // Mark as processed
    await this.markProcessed(rawBody);

    return { success: true, statusCode: 200, body: { status: 'processed' } };
  }

  // ============================================
  // Event Publishing
  // ============================================

  private async publishCallEvent(
    tenantId: string,
    callEvent: CanonicalCallEvent
  ): Promise<void> {
    const eventType = this.mapCallStatusToEventType(callEvent.status);

    const event: CallEvent = {
      id: uuidv4(),
      type: eventType,
      tenantId,
      timestamp: new Date(),
      payload: callEvent,
    };

    await this.publishToQueue(event);

    logger.info('Published call event', {
      tenantId,
      callId: callEvent.id,
      eventType,
    });
  }

  private async publishSMSEvent(
    tenantId: string,
    smsEvent: CanonicalSMSMessage
  ): Promise<void> {
    const eventType = smsEvent.direction === 'inbound' ? 'sms.received' : 'sms.sent';

    const event: SMSEvent = {
      id: uuidv4(),
      type: eventType,
      tenantId,
      timestamp: new Date(),
      payload: smsEvent,
    };

    await this.publishToQueue(event);

    logger.info('Published SMS event', {
      tenantId,
      smsId: smsEvent.id,
      eventType,
    });
  }

  private async publishRecordingAvailableEvent(
    tenantId: string,
    provider: VoIPProvider,
    callId: string,
    recordingId: string
  ): Promise<void> {
    const event: RecordingEvent = {
      id: uuidv4(),
      type: 'recording.available',
      tenantId,
      timestamp: new Date(),
      payload: {
        id: uuidv4(),
        provider,
        providerId: recordingId,
        callEventId: callId,
        storageProvider: 's3',
        storagePath: '',
        durationSeconds: 0,
        fileSizeBytes: 0,
        mimeType: 'audio/mpeg',
        status: 'pending',
        recordedAt: new Date(),
      },
    };

    await this.publishToQueue(event);

    logger.info('Published recording available event', {
      tenantId,
      callId,
      recordingId,
    });
  }

  private async publishToQueue(event: MiddlewareEvent): Promise<void> {
    await this.sqsClient.send(
      new SendMessageCommand({
        QueueUrl: this.queueUrl,
        MessageBody: JSON.stringify(event),
        MessageGroupId: event.tenantId,
        MessageDeduplicationId: event.id,
        MessageAttributes: {
          eventType: {
            DataType: 'String',
            StringValue: event.type,
          },
          tenantId: {
            DataType: 'String',
            StringValue: event.tenantId,
          },
        },
      })
    );
  }

  // ============================================
  // Deduplication
  // ============================================

  private async checkDuplicate(rawBody: string): Promise<boolean> {
    const hash = this.hashBody(rawBody);
    const key = `webhook:dedup:${hash}`;

    const exists = await this.redis.exists(key);
    return exists === 1;
  }

  private async markProcessed(rawBody: string): Promise<void> {
    const hash = this.hashBody(rawBody);
    const key = `webhook:dedup:${hash}`;

    await this.redis.setex(key, this.deduplicationWindowSeconds, '1');
  }

  private hashBody(body: string): string {
    const crypto = require('crypto');
    return crypto.createHash('sha256').update(body).digest('hex');
  }

  // ============================================
  // Helpers
  // ============================================

  private mapCallStatusToEventType(
    status: CanonicalCallEvent['status']
  ): CallEvent['type'] {
    const mapping: Record<CanonicalCallEvent['status'], CallEvent['type']> = {
      ringing: 'call.ringing',
      in_progress: 'call.answered',
      completed: 'call.ended',
      missed: 'call.missed',
      voicemail: 'call.ended',
      cancelled: 'call.ended',
      failed: 'call.ended',
    };
    return mapping[status] || 'call.started';
  }

  // ============================================
  // Cleanup
  // ============================================

  async shutdown(): Promise<void> {
    await this.redis.quit();
  }
}

/**
 * SMS Service
 * Handles bidirectional SMS routing, contact matching, and AMS logging
 */

import Redis from 'ioredis';
import {
  CanonicalSMSMessage,
  VoIPProvider,
  AMSActivityNote,
  AMSProvider,
} from '../../models/canonical';
import { ZoomPhoneAdapter } from '../../adapters/voip/zoom/ZoomPhoneAdapter';
import { GoToConnectAdapter } from '../../adapters/voip/goto/GoToConnectAdapter';
import { AppliedEpicAdapter } from '../../adapters/ams/epic/AppliedEpicAdapter';
import { HawksoftAdapter } from '../../adapters/ams/hawksoft/HawksoftAdapter';
import { CTIService } from '../cti/CTIService';
import { phoneNormalizer } from '../../core/normalization/PhoneNormalizer';
import { logger } from '../../config/logger';
import { v4 as uuidv4 } from 'uuid';
import { Pool } from 'pg';

// ============================================
// Types
// ============================================

export interface SMSServiceConfig {
  databaseUrl: string;
  redisUrl: string;
}

interface AMSAdapters {
  appliedEpic?: AppliedEpicAdapter;
  hawksoft?: HawksoftAdapter;
}

interface TenantSMSConfig {
  provider: VoIPProvider;
  agencyNumber?: string;
  autoLogToAms: boolean;
  primaryAms?: AMSProvider;
}

// ============================================
// Service
// ============================================

export class SMSService {
  private db: Pool;
  private redis: Redis;
  private ctiService: CTIService;

  // VoIP adapters per tenant
  private zoomAdapters: Map<string, ZoomPhoneAdapter> = new Map();
  private gotoAdapters: Map<string, GoToConnectAdapter> = new Map();

  // AMS adapters per tenant
  private amsAdapters: Map<string, AMSAdapters> = new Map();

  // Tenant configurations
  private tenantConfigs: Map<string, TenantSMSConfig> = new Map();

  constructor(config: SMSServiceConfig, ctiService: CTIService) {
    this.db = new Pool({ connectionString: config.databaseUrl });
    this.redis = new Redis(config.redisUrl);
    this.ctiService = ctiService;
  }

  // ============================================
  // Configuration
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

  setTenantConfig(tenantId: string, config: TenantSMSConfig): void {
    this.tenantConfigs.set(tenantId, config);
  }

  // ============================================
  // Inbound SMS Processing
  // ============================================

  async processInboundSMS(
    tenantId: string,
    smsMessage: CanonicalSMSMessage
  ): Promise<void> {
    logger.info('Processing inbound SMS', {
      tenantId,
      smsId: smsMessage.id,
      from: smsMessage.fromNumber,
    });

    // Store message
    await this.storeSMSMessage(tenantId, smsMessage);

    // Look up contact
    const lookupResult = await this.ctiService.lookupContact(
      tenantId,
      smsMessage.fromNumber
    );

    if (lookupResult.found && lookupResult.contacts.length > 0) {
      const contact = lookupResult.contacts[0];
      smsMessage.matchedContactId = contact.sourceId;
      smsMessage.matchedContactSource = contact.sourceSystem;

      // Update message with contact info
      await this.updateSMSContact(
        smsMessage.id,
        contact.sourceId,
        contact.sourceSystem
      );

      // Auto-log to AMS if enabled
      const config = this.tenantConfigs.get(tenantId);
      if (config?.autoLogToAms && config.primaryAms) {
        await this.logSMSToAMS(
          tenantId,
          smsMessage,
          contact.sourceId,
          config.primaryAms
        );
      }
    }

    // Publish notification for real-time UI updates
    await this.publishSMSNotification(tenantId, smsMessage);
  }

  // ============================================
  // Outbound SMS
  // ============================================

  async sendSMS(
    tenantId: string,
    to: string,
    message: string,
    options: {
      agentId?: string;
      contactId?: string;
      contactSource?: AMSProvider;
    } = {}
  ): Promise<CanonicalSMSMessage> {
    const config = this.tenantConfigs.get(tenantId);
    if (!config) {
      throw new Error(`No SMS config for tenant ${tenantId}`);
    }

    const normalizedTo = phoneNormalizer.normalizeOrThrow(to);

    let smsMessage: CanonicalSMSMessage;

    if (config.provider === 'zoom') {
      smsMessage = await this.sendViaZoom(tenantId, normalizedTo, message, options.agentId);
    } else if (config.provider === 'goto') {
      smsMessage = await this.sendViaGoTo(
        tenantId,
        normalizedTo,
        message,
        config.agencyNumber
      );
    } else {
      throw new Error(`Unsupported SMS provider: ${config.provider}`);
    }

    // Set contact info if provided
    if (options.contactId && options.contactSource) {
      smsMessage.matchedContactId = options.contactId;
      smsMessage.matchedContactSource = options.contactSource;
    }

    smsMessage.agentId = options.agentId;

    // Store message
    await this.storeSMSMessage(tenantId, smsMessage);

    // Auto-log to AMS if enabled and contact is known
    if (
      config.autoLogToAms &&
      config.primaryAms &&
      options.contactId &&
      options.contactSource
    ) {
      await this.logSMSToAMS(
        tenantId,
        smsMessage,
        options.contactId,
        config.primaryAms
      );
    }

    logger.info('SMS sent', {
      tenantId,
      smsId: smsMessage.id,
      to: normalizedTo,
    });

    return smsMessage;
  }

  private async sendViaZoom(
    tenantId: string,
    to: string,
    message: string,
    agentId?: string
  ): Promise<CanonicalSMSMessage> {
    const adapter = this.zoomAdapters.get(tenantId);
    if (!adapter) {
      throw new Error(`No Zoom adapter for tenant ${tenantId}`);
    }

    return adapter.sendSMS({
      to,
      message,
      userId: agentId,
    });
  }

  private async sendViaGoTo(
    tenantId: string,
    to: string,
    message: string,
    fromNumber?: string
  ): Promise<CanonicalSMSMessage> {
    const adapter = this.gotoAdapters.get(tenantId);
    if (!adapter) {
      throw new Error(`No GoTo adapter for tenant ${tenantId}`);
    }

    if (!fromNumber) {
      throw new Error('GoTo SMS requires a from number');
    }

    return adapter.sendSMS({
      from: fromNumber,
      to,
      message,
    });
  }

  // ============================================
  // AMS Integration
  // ============================================

  private async logSMSToAMS(
    tenantId: string,
    smsMessage: CanonicalSMSMessage,
    contactId: string,
    amsProvider: AMSProvider
  ): Promise<void> {
    const adapters = this.amsAdapters.get(tenantId);
    if (!adapters) {
      logger.warn('No AMS adapters for tenant', { tenantId });
      return;
    }

    const note: AMSActivityNote = {
      contactId,
      type: 'sms',
      subject: smsMessage.direction === 'inbound' ? 'SMS Received' : 'SMS Sent',
      body: this.formatSMSForNote(smsMessage),
      smsMessageId: smsMessage.id,
      activityDate: smsMessage.sentAt,
      agentId: smsMessage.agentId,
    };

    try {
      if (amsProvider === 'applied_epic' && adapters.appliedEpic) {
        await adapters.appliedEpic.createActivityNote(contactId, note);
      } else if (amsProvider === 'hawksoft' && adapters.hawksoft) {
        await adapters.hawksoft.createLogNote(contactId, note);
      }

      logger.info('SMS logged to AMS', {
        tenantId,
        smsId: smsMessage.id,
        amsProvider,
        contactId,
      });
    } catch (error) {
      logger.error('Failed to log SMS to AMS', {
        tenantId,
        smsId: smsMessage.id,
        amsProvider,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  }

  private formatSMSForNote(smsMessage: CanonicalSMSMessage): string {
    const lines: string[] = [];

    if (smsMessage.direction === 'inbound') {
      lines.push(`From: ${phoneNormalizer.formatForDisplay(smsMessage.fromNumber)}`);
    } else {
      lines.push(`To: ${phoneNormalizer.formatForDisplay(smsMessage.toNumber)}`);
    }

    lines.push(`Time: ${smsMessage.sentAt.toLocaleString()}`);
    lines.push('');
    lines.push('Message:');
    lines.push(smsMessage.body);

    if (smsMessage.mediaUrls && smsMessage.mediaUrls.length > 0) {
      lines.push('');
      lines.push(`Attachments: ${smsMessage.mediaUrls.length} media file(s)`);
    }

    return lines.join('\n');
  }

  // ============================================
  // Database Operations
  // ============================================

  private async storeSMSMessage(
    tenantId: string,
    smsMessage: CanonicalSMSMessage
  ): Promise<void> {
    await this.db.query(
      `INSERT INTO sms_messages (
        id, tenant_id, provider, provider_id, direction,
        from_number, to_number, body, media_urls, status,
        sent_at, delivered_at, matched_contact_id, matched_contact_source,
        agent_id, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
      [
        smsMessage.id,
        tenantId,
        smsMessage.provider,
        smsMessage.providerId,
        smsMessage.direction,
        smsMessage.fromNumber,
        smsMessage.toNumber,
        smsMessage.body,
        smsMessage.mediaUrls ? JSON.stringify(smsMessage.mediaUrls) : null,
        smsMessage.status,
        smsMessage.sentAt,
        smsMessage.deliveredAt,
        smsMessage.matchedContactId,
        smsMessage.matchedContactSource,
        smsMessage.agentId,
        new Date(),
      ]
    );
  }

  private async updateSMSContact(
    smsId: string,
    contactId: string,
    contactSource: AMSProvider
  ): Promise<void> {
    await this.db.query(
      `UPDATE sms_messages
       SET matched_contact_id = $1, matched_contact_source = $2, updated_at = $3
       WHERE id = $4`,
      [contactId, contactSource, new Date(), smsId]
    );
  }

  async getSMSMessage(id: string): Promise<CanonicalSMSMessage | null> {
    const result = await this.db.query(
      'SELECT * FROM sms_messages WHERE id = $1',
      [id]
    );

    if (result.rows.length === 0) return null;

    const row = result.rows[0];
    return this.rowToSMSMessage(row);
  }

  async getSMSHistory(
    tenantId: string,
    options: {
      phoneNumber?: string;
      contactId?: string;
      from?: Date;
      to?: Date;
      limit?: number;
      offset?: number;
    } = {}
  ): Promise<{ messages: CanonicalSMSMessage[]; total: number }> {
    const conditions: string[] = ['tenant_id = $1'];
    const values: unknown[] = [tenantId];
    let paramIndex = 2;

    if (options.phoneNumber) {
      const normalized = phoneNormalizer.normalizeOrNull(options.phoneNumber);
      if (normalized) {
        conditions.push(
          `(from_number = $${paramIndex} OR to_number = $${paramIndex})`
        );
        values.push(normalized);
        paramIndex++;
      }
    }

    if (options.contactId) {
      conditions.push(`matched_contact_id = $${paramIndex}`);
      values.push(options.contactId);
      paramIndex++;
    }

    if (options.from) {
      conditions.push(`sent_at >= $${paramIndex}`);
      values.push(options.from);
      paramIndex++;
    }

    if (options.to) {
      conditions.push(`sent_at <= $${paramIndex}`);
      values.push(options.to);
      paramIndex++;
    }

    const whereClause = conditions.join(' AND ');

    // Get total count
    const countResult = await this.db.query(
      `SELECT COUNT(*) FROM sms_messages WHERE ${whereClause}`,
      values
    );
    const total = parseInt(countResult.rows[0].count, 10);

    // Get messages
    const limit = options.limit || 50;
    const offset = options.offset || 0;

    const messagesResult = await this.db.query(
      `SELECT * FROM sms_messages
       WHERE ${whereClause}
       ORDER BY sent_at DESC
       LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`,
      [...values, limit, offset]
    );

    return {
      messages: messagesResult.rows.map((row) => this.rowToSMSMessage(row)),
      total,
    };
  }

  async getConversation(
    tenantId: string,
    phoneNumber: string,
    options: { limit?: number; before?: Date } = {}
  ): Promise<CanonicalSMSMessage[]> {
    const normalized = phoneNormalizer.normalizeOrNull(phoneNumber);
    if (!normalized) return [];

    const conditions = [
      'tenant_id = $1',
      '(from_number = $2 OR to_number = $2)',
    ];
    const values: unknown[] = [tenantId, normalized];
    let paramIndex = 3;

    if (options.before) {
      conditions.push(`sent_at < $${paramIndex}`);
      values.push(options.before);
      paramIndex++;
    }

    const limit = options.limit || 50;

    const result = await this.db.query(
      `SELECT * FROM sms_messages
       WHERE ${conditions.join(' AND ')}
       ORDER BY sent_at DESC
       LIMIT $${paramIndex}`,
      [...values, limit]
    );

    return result.rows.map((row) => this.rowToSMSMessage(row)).reverse();
  }

  private rowToSMSMessage(row: Record<string, unknown>): CanonicalSMSMessage {
    return {
      id: row.id as string,
      provider: row.provider as VoIPProvider,
      providerId: row.provider_id as string,
      direction: row.direction as 'inbound' | 'outbound',
      fromNumber: row.from_number as string,
      toNumber: row.to_number as string,
      body: row.body as string,
      mediaUrls: row.media_urls
        ? JSON.parse(row.media_urls as string)
        : undefined,
      status: row.status as CanonicalSMSMessage['status'],
      sentAt: row.sent_at as Date,
      deliveredAt: row.delivered_at as Date | undefined,
      matchedContactId: row.matched_contact_id as string | undefined,
      matchedContactSource: row.matched_contact_source as AMSProvider | undefined,
      agentId: row.agent_id as string | undefined,
    };
  }

  // ============================================
  // Real-time Notifications
  // ============================================

  private async publishSMSNotification(
    tenantId: string,
    smsMessage: CanonicalSMSMessage
  ): Promise<void> {
    const channel = `sms:${tenantId}`;
    await this.redis.publish(
      channel,
      JSON.stringify({
        type: smsMessage.direction === 'inbound' ? 'sms.received' : 'sms.sent',
        message: smsMessage,
      })
    );
  }

  // ============================================
  // Cleanup
  // ============================================

  async shutdown(): Promise<void> {
    await this.db.end();
    await this.redis.quit();
  }
}

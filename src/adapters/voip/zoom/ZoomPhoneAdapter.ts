/**
 * Zoom Phone Adapter
 * Handles OAuth, webhooks, SMS, recordings, and call operations
 */

import axios, { AxiosInstance, AxiosError } from 'axios';
import { TokenManager } from '../../../core/auth/TokenManager';
import { ZoomWebhookValidator, ZoomWebhookHeaders } from './ZoomWebhookValidator';
import { CredentialStore } from '../../../core/auth/CredentialStore';
import {
  CanonicalCallEvent,
  CanonicalSMSMessage,
  CanonicalRecording,
  CanonicalTranscription,
} from '../../../models/canonical';
import { dataNormalizer, ZoomCallEventRaw } from '../../../core/normalization/DataNormalizer';
import { logger } from '../../../config/logger';

// ============================================
// Types
// ============================================

export interface ZoomPhoneAdapterConfig {
  tenantId: string;
  credentialStore: CredentialStore;
  tokenManager: TokenManager;
  webhookSecretToken?: string;
}

export interface ZoomSMSSendOptions {
  to: string;
  message: string;
  userId?: string;  // Required for user-level SMS
}

export interface ZoomRecordingDownloadResult {
  buffer: Buffer;
  contentType: string;
  fileName: string;
}

export interface ZoomCallHistoryOptions {
  userId?: string;
  from?: Date;
  to?: Date;
  type?: 'missed' | 'voicemail' | 'all';
  pageSize?: number;
  nextPageToken?: string;
}

// ============================================
// Adapter
// ============================================

export class ZoomPhoneAdapter {
  private tenantId: string;
  private credentialStore: CredentialStore;
  private tokenManager: TokenManager;
  private webhookValidator?: ZoomWebhookValidator;
  private client: AxiosInstance;

  private baseUrl = 'https://api.zoom.us/v2';

  constructor(config: ZoomPhoneAdapterConfig) {
    this.tenantId = config.tenantId;
    this.credentialStore = config.credentialStore;
    this.tokenManager = config.tokenManager;

    if (config.webhookSecretToken) {
      this.webhookValidator = new ZoomWebhookValidator(config.webhookSecretToken);
    }

    this.client = axios.create({
      baseURL: this.baseUrl,
      headers: {
        'Content-Type': 'application/json',
      },
    });

    // Add auth interceptor
    this.client.interceptors.request.use(async (config) => {
      const token = await this.tokenManager.getAccessToken(this.tenantId, 'zoom');
      config.headers.Authorization = `Bearer ${token}`;
      return config;
    });

    // Add error interceptor with retry
    this.client.interceptors.response.use(
      (response) => response,
      async (error: AxiosError) => {
        const originalRequest = error.config;
        if (!originalRequest) throw error;

        if (error.response?.status === 401) {
          // Token expired, refresh and retry
          await this.tokenManager.forceRefresh(this.tenantId, 'zoom');
          const newToken = await this.tokenManager.getAccessToken(this.tenantId, 'zoom');
          originalRequest.headers.Authorization = `Bearer ${newToken}`;
          return this.client.request(originalRequest);
        }

        throw error;
      }
    );
  }

  // ============================================
  // Webhook Processing
  // ============================================

  async processWebhook(
    rawBody: string,
    headers: ZoomWebhookHeaders
  ): Promise<{
    isValid: boolean;
    isChallenge: boolean;
    challengeResponse?: { plainToken: string; encryptedToken: string };
    callEvent?: CanonicalCallEvent;
    smsEvent?: CanonicalSMSMessage;
    recordingAvailable?: { callId: string; recordingId: string };
  }> {
    if (!this.webhookValidator) {
      // If no webhook secret configured, try to get from credentials
      const credentials = await this.credentialStore.getZoomCredentials(this.tenantId);
      if (credentials?.webhookSecretToken) {
        this.webhookValidator = new ZoomWebhookValidator(credentials.webhookSecretToken);
      } else {
        logger.warn('No webhook secret token configured');
        return { isValid: false, isChallenge: false };
      }
    }

    const result = this.webhookValidator.processWebhook(rawBody, headers);

    if (!result.isValid) {
      return { isValid: false, isChallenge: false };
    }

    if (result.isChallenge) {
      return {
        isValid: true,
        isChallenge: true,
        challengeResponse: result.challengeResponse,
      };
    }

    // Process the webhook event
    const payload = result.parsedPayload as { event: string; payload: unknown };
    const eventType = payload.event;

    // Call events
    if (eventType.startsWith('phone.callee') || eventType.startsWith('phone.caller')) {
      const callEvent = dataNormalizer.normalizeZoomCallEvent(
        payload as ZoomCallEventRaw,
        this.tenantId
      );
      return { isValid: true, isChallenge: false, callEvent };
    }

    // SMS events
    if (eventType.startsWith('phone.sms')) {
      const smsPayload = (payload.payload as { object: unknown }).object as {
        id: string;
        direction: string;
        from: string;
        to: string;
        message: string;
        date_time: string;
        status?: string;
      };
      const smsEvent = dataNormalizer.normalizeZoomSMS(smsPayload);
      return { isValid: true, isChallenge: false, smsEvent };
    }

    // Recording events
    if (eventType === 'phone.recording_completed') {
      const recPayload = (payload.payload as { object: { call_id: string; recording_id: string } })
        .object;
      return {
        isValid: true,
        isChallenge: false,
        recordingAvailable: {
          callId: recPayload.call_id,
          recordingId: recPayload.recording_id,
        },
      };
    }

    // Unknown event type
    logger.debug('Unhandled Zoom webhook event', { eventType });
    return { isValid: true, isChallenge: false };
  }

  // ============================================
  // SMS Operations
  // ============================================

  async sendSMS(options: ZoomSMSSendOptions): Promise<CanonicalSMSMessage> {
    const { to, message, userId } = options;

    // Note: Zoom Phone API requires sending SMS on behalf of a specific user
    // or using an account-level phone number
    const endpoint = userId
      ? `/phone/users/${userId}/sms/messages`
      : '/phone/sms/messages';

    try {
      const response = await this.client.post(endpoint, {
        to_number: to,
        message,
      });

      return dataNormalizer.normalizeZoomSMS({
        id: response.data.id,
        direction: 'outbound',
        from: response.data.from_number,
        to: response.data.to_number,
        message: response.data.message,
        date_time: new Date().toISOString(),
        status: 'sent',
      });
    } catch (error) {
      logger.error('Failed to send Zoom SMS', { error, to });
      throw error;
    }
  }

  async getSMSHistory(
    userId: string,
    options: { from?: Date; to?: Date; pageSize?: number; nextPageToken?: string } = {}
  ): Promise<{ messages: CanonicalSMSMessage[]; nextPageToken?: string }> {
    const params: Record<string, string | number> = {
      page_size: options.pageSize || 30,
    };

    if (options.from) params.from = options.from.toISOString().split('T')[0];
    if (options.to) params.to = options.to.toISOString().split('T')[0];
    if (options.nextPageToken) params.next_page_token = options.nextPageToken;

    const response = await this.client.get(`/phone/users/${userId}/sms/messages`, {
      params,
    });

    const messages = response.data.sms_messages.map((msg: {
      id: string;
      direction: string;
      from: string;
      to: string;
      message: string;
      date_time: string;
      status?: string;
    }) =>
      dataNormalizer.normalizeZoomSMS({
        id: msg.id,
        direction: msg.direction,
        from: msg.from,
        to: msg.to,
        message: msg.message,
        date_time: msg.date_time,
        status: msg.status,
      })
    );

    return {
      messages,
      nextPageToken: response.data.next_page_token,
    };
  }

  // ============================================
  // Recording Operations
  // ============================================

  async downloadRecording(recordingId: string): Promise<ZoomRecordingDownloadResult> {
    // First get recording details
    const detailsResponse = await this.client.get(`/phone/recordings/${recordingId}`);
    const downloadUrl = detailsResponse.data.download_url;

    // Download the file
    const token = await this.tokenManager.getAccessToken(this.tenantId, 'zoom');
    const downloadResponse = await axios.get(downloadUrl, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
      responseType: 'arraybuffer',
    });

    return {
      buffer: Buffer.from(downloadResponse.data),
      contentType: downloadResponse.headers['content-type'] || 'audio/mpeg',
      fileName: `recording_${recordingId}.mp3`,
    };
  }

  async getRecordingMetadata(recordingId: string): Promise<{
    id: string;
    callId: string;
    duration: number;
    fileSize: number;
    downloadUrl: string;
    recordingStart: Date;
  }> {
    const response = await this.client.get(`/phone/recordings/${recordingId}`);
    const data = response.data;

    return {
      id: data.id,
      callId: data.call_id,
      duration: data.duration || 0,
      fileSize: data.file_size || 0,
      downloadUrl: data.download_url,
      recordingStart: new Date(data.date_time),
    };
  }

  async getTranscription(recordingId: string): Promise<CanonicalTranscription | null> {
    try {
      const response = await this.client.get(`/phone/recordings/${recordingId}/transcript`);

      if (!response.data || !response.data.transcript_content) {
        return null;
      }

      const segments = response.data.timeline?.map((seg: {
        start_time: number;
        end_time: number;
        text: string;
        speaker?: string;
      }) => ({
        startTime: seg.start_time,
        endTime: seg.end_time,
        text: seg.text,
        speaker: seg.speaker,
      }));

      return {
        id: `zoom_transcript_${recordingId}`,
        recordingId,
        provider: 'zoom',
        providerId: recordingId,
        text: response.data.transcript_content,
        segments,
        language: response.data.language || 'en',
        status: 'completed',
        processedAt: new Date(),
      };
    } catch (error) {
      if ((error as AxiosError).response?.status === 404) {
        return null;
      }
      throw error;
    }
  }

  // ============================================
  // Call Operations
  // ============================================

  async getCallHistory(options: ZoomCallHistoryOptions = {}): Promise<{
    calls: CanonicalCallEvent[];
    nextPageToken?: string;
  }> {
    const params: Record<string, string | number> = {
      page_size: options.pageSize || 30,
    };

    if (options.from) params.from = options.from.toISOString().split('T')[0];
    if (options.to) params.to = options.to.toISOString().split('T')[0];
    if (options.type && options.type !== 'all') params.type = options.type;
    if (options.nextPageToken) params.next_page_token = options.nextPageToken;

    const endpoint = options.userId
      ? `/phone/users/${options.userId}/call_logs`
      : '/phone/call_logs';

    const response = await this.client.get(endpoint, { params });

    const calls = response.data.call_logs.map((log: ZoomCallEventRaw['payload']['object']) =>
      dataNormalizer.normalizeZoomCallEvent(
        {
          event: 'phone.call_log',
          payload: { object: log },
        },
        this.tenantId
      )
    );

    return {
      calls,
      nextPageToken: response.data.next_page_token,
    };
  }

  async initiateCall(
    userId: string,
    toNumber: string
  ): Promise<{ callId: string }> {
    const response = await this.client.post(`/phone/users/${userId}/calls`, {
      callee_number: toNumber,
    });

    return {
      callId: response.data.call_id,
    };
  }

  // ============================================
  // User Operations
  // ============================================

  async getPhoneUsers(): Promise<
    Array<{
      userId: string;
      email: string;
      name: string;
      extension: string;
      phoneNumbers: string[];
    }>
  > {
    const response = await this.client.get('/phone/users', {
      params: { page_size: 100 },
    });

    return response.data.users.map((user: {
      id: string;
      email: string;
      name: string;
      extension_number: string;
      phone_numbers?: Array<{ number: string }>;
    }) => ({
      userId: user.id,
      email: user.email,
      name: user.name,
      extension: user.extension_number,
      phoneNumbers: user.phone_numbers?.map((p) => p.number) || [],
    }));
  }

  async getUserPhoneNumber(userId: string): Promise<string | null> {
    try {
      const response = await this.client.get(`/phone/users/${userId}`);
      const numbers = response.data.phone_numbers;
      return numbers?.[0]?.number || null;
    } catch {
      return null;
    }
  }
}

/**
 * GoTo Connect Adapter
 * Handles OAuth, call events, SMS, recordings, and transcriptions
 */

import axios, { AxiosInstance, AxiosError } from 'axios';
import { TokenManager } from '../../../core/auth/TokenManager';
import { CredentialStore } from '../../../core/auth/CredentialStore';
import {
  CanonicalCallEvent,
  CanonicalSMSMessage,
  CanonicalRecording,
  CanonicalTranscription,
} from '../../../models/canonical';
import { dataNormalizer, GoToCallEventRaw } from '../../../core/normalization/DataNormalizer';
import { logger } from '../../../config/logger';

// ============================================
// Types
// ============================================

export interface GoToConnectAdapterConfig {
  tenantId: string;
  credentialStore: CredentialStore;
  tokenManager: TokenManager;
}

export interface GoToSMSSendOptions {
  from: string;  // User's phone number
  to: string;
  message: string;
  mediaUrls?: string[];
}

export interface GoToRecordingDownloadResult {
  buffer: Buffer;
  contentType: string;
  fileName: string;
}

export interface GoToCallSubscription {
  subscriptionId: string;
  webhookUrl: string;
  events: string[];
}

// ============================================
// Recording-Call Correlation
// ============================================

interface CallLogEntry {
  callId: string;
  startTime: Date;
  endTime?: Date;
  duration?: number;
  userKey: string;
  direction: 'inbound' | 'outbound';
  fromNumber: string;
  toNumber: string;
}

// ============================================
// Adapter
// ============================================

export class GoToConnectAdapter {
  private tenantId: string;
  private credentialStore: CredentialStore;
  private tokenManager: TokenManager;
  private client: AxiosInstance;

  // Local call log for recording correlation (GoTo doesn't include callId in recordings)
  private callLog: Map<string, CallLogEntry[]> = new Map();
  private callLogRetentionMs = 24 * 60 * 60 * 1000; // 24 hours

  private authBaseUrl = 'https://authentication.logmeininc.com';
  private apiBaseUrl = 'https://api.goto.com';

  constructor(config: GoToConnectAdapterConfig) {
    this.tenantId = config.tenantId;
    this.credentialStore = config.credentialStore;
    this.tokenManager = config.tokenManager;

    this.client = axios.create({
      baseURL: this.apiBaseUrl,
      headers: {
        'Content-Type': 'application/json',
      },
    });

    // Add auth interceptor
    this.client.interceptors.request.use(async (config) => {
      const token = await this.tokenManager.getAccessToken(this.tenantId, 'goto');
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
          await this.tokenManager.forceRefresh(this.tenantId, 'goto');
          const newToken = await this.tokenManager.getAccessToken(this.tenantId, 'goto');
          originalRequest.headers.Authorization = `Bearer ${newToken}`;
          return this.client.request(originalRequest);
        }

        // Handle rate limiting
        if (error.response?.status === 429) {
          const retryAfter = parseInt(
            error.response.headers['retry-after'] || '5',
            10
          );
          await this.sleep(retryAfter * 1000);
          return this.client.request(originalRequest);
        }

        throw error;
      }
    );

    // Start cleanup interval for call log
    setInterval(() => this.cleanupCallLog(), 60 * 60 * 1000); // Every hour
  }

  // ============================================
  // OAuth
  // ============================================

  getAuthorizationUrl(redirectUri: string, state: string): string {
    const params = new URLSearchParams({
      response_type: 'code',
      redirect_uri: redirectUri,
      state,
    });

    return `${this.authBaseUrl}/oauth/authorize?${params.toString()}`;
  }

  // ============================================
  // Call Event Subscriptions
  // ============================================

  async createCallEventSubscription(
    webhookUrl: string,
    events: string[] = ['call.started', 'call.ended', 'call.answered', 'call.missed']
  ): Promise<GoToCallSubscription> {
    const response = await this.client.post('/call-events/v1/subscriptions', {
      webhookUrl,
      events,
    });

    return {
      subscriptionId: response.data.subscriptionId,
      webhookUrl: response.data.webhookUrl,
      events: response.data.events,
    };
  }

  async deleteCallEventSubscription(subscriptionId: string): Promise<void> {
    await this.client.delete(`/call-events/v1/subscriptions/${subscriptionId}`);
  }

  async listCallEventSubscriptions(): Promise<GoToCallSubscription[]> {
    const response = await this.client.get('/call-events/v1/subscriptions');
    return response.data.subscriptions || [];
  }

  // ============================================
  // Webhook Processing
  // ============================================

  processCallEventWebhook(payload: GoToCallEventRaw): CanonicalCallEvent {
    const callEvent = dataNormalizer.normalizeGoToCallEvent(payload, this.tenantId);

    // Store in local call log for recording correlation
    this.addToCallLog(callEvent);

    return callEvent;
  }

  private addToCallLog(event: CanonicalCallEvent): void {
    const userKey = event.agentId || 'unknown';
    const existing = this.callLog.get(userKey) || [];

    existing.push({
      callId: event.providerId,
      startTime: event.startTime,
      endTime: event.endTime,
      duration: event.duration,
      userKey,
      direction: event.direction,
      fromNumber: event.fromNumber,
      toNumber: event.toNumber,
    });

    this.callLog.set(userKey, existing);
  }

  private cleanupCallLog(): void {
    const cutoff = Date.now() - this.callLogRetentionMs;

    for (const [userKey, entries] of this.callLog.entries()) {
      const filtered = entries.filter(
        (e) => e.startTime.getTime() > cutoff
      );
      if (filtered.length === 0) {
        this.callLog.delete(userKey);
      } else {
        this.callLog.set(userKey, filtered);
      }
    }
  }

  // ============================================
  // SMS Operations
  // ============================================

  async sendSMS(options: GoToSMSSendOptions): Promise<CanonicalSMSMessage> {
    const response = await this.client.post('/messaging/v1/messages', {
      from: options.from,
      to: options.to,
      text: options.message,
      media: options.mediaUrls,
    });

    return dataNormalizer.normalizeGoToSMS({
      id: response.data.messageId,
      direction: 'OUTBOUND',
      senderNumber: options.from,
      recipientNumber: options.to,
      text: options.message,
      timestamp: new Date().toISOString(),
      status: 'sent',
      mediaUrls: options.mediaUrls,
    });
  }

  async getSMSHistory(options: {
    from?: Date;
    to?: Date;
    phoneNumber?: string;
    limit?: number;
    offset?: number;
  } = {}): Promise<{ messages: CanonicalSMSMessage[]; total: number }> {
    const params: Record<string, string | number> = {
      limit: options.limit || 50,
      offset: options.offset || 0,
    };

    if (options.from) params.startTime = options.from.toISOString();
    if (options.to) params.endTime = options.to.toISOString();
    if (options.phoneNumber) params.phoneNumber = options.phoneNumber;

    const response = await this.client.get('/messaging/v1/messages', { params });

    const messages = response.data.messages.map((msg: {
      messageId: string;
      direction: 'INBOUND' | 'OUTBOUND';
      from: string;
      to: string;
      text: string;
      timestamp: string;
      status?: string;
      media?: string[];
    }) =>
      dataNormalizer.normalizeGoToSMS({
        id: msg.messageId,
        direction: msg.direction,
        senderNumber: msg.from,
        recipientNumber: msg.to,
        text: msg.text,
        timestamp: msg.timestamp,
        status: msg.status,
        mediaUrls: msg.media,
      })
    );

    return {
      messages,
      total: response.data.total || messages.length,
    };
  }

  // ============================================
  // Recording Operations
  // ============================================

  async getRecordings(options: {
    from?: Date;
    to?: Date;
    userKey?: string;
    limit?: number;
    offset?: number;
  } = {}): Promise<Array<{
    id: string;
    duration: number;
    createdAt: Date;
    userKey: string;
    correlatedCallId?: string;
  }>> {
    const params: Record<string, string | number> = {
      limit: options.limit || 50,
      offset: options.offset || 0,
    };

    if (options.from) params.startTime = options.from.toISOString();
    if (options.to) params.endTime = options.to.toISOString();
    if (options.userKey) params.userKey = options.userKey;

    const response = await this.client.get('/recording/v1/recordings', { params });

    return response.data.recordings.map((rec: {
      recordingId: string;
      duration: number;
      createdAt: string;
      userKey: string;
    }) => {
      // Attempt to correlate with call log
      const correlatedCallId = this.correlateRecordingToCall(
        rec.userKey,
        new Date(rec.createdAt),
        rec.duration
      );

      return {
        id: rec.recordingId,
        duration: rec.duration,
        createdAt: new Date(rec.createdAt),
        userKey: rec.userKey,
        correlatedCallId,
      };
    });
  }

  /**
   * Correlate a recording to a call using timestamp and duration matching
   * This is necessary because GoTo doesn't include callId in recording payloads
   */
  private correlateRecordingToCall(
    userKey: string,
    recordingTime: Date,
    durationSeconds: number
  ): string | undefined {
    const userCalls = this.callLog.get(userKey);
    if (!userCalls || userCalls.length === 0) return undefined;

    const recordingMs = recordingTime.getTime();
    const toleranceMs = 60 * 1000; // 60 second tolerance

    // Find best matching call
    let bestMatch: CallLogEntry | undefined;
    let bestScore = Infinity;

    for (const call of userCalls) {
      // Check if recording time is within call timeframe
      const callEndTime = call.endTime?.getTime() ||
        call.startTime.getTime() + (call.duration || 0) * 1000;

      if (
        recordingMs >= call.startTime.getTime() - toleranceMs &&
        recordingMs <= callEndTime + toleranceMs
      ) {
        // Score based on duration match
        const durationDiff = Math.abs((call.duration || 0) - durationSeconds);
        const timeDiff = Math.abs(recordingMs - callEndTime);

        const score = durationDiff * 1000 + timeDiff;
        if (score < bestScore) {
          bestScore = score;
          bestMatch = call;
        }
      }
    }

    return bestMatch?.callId;
  }

  async downloadRecording(recordingId: string): Promise<GoToRecordingDownloadResult> {
    const response = await this.client.get(
      `/recording/v1/recordings/${recordingId}/content`,
      { responseType: 'arraybuffer' }
    );

    return {
      buffer: Buffer.from(response.data),
      contentType: response.headers['content-type'] || 'audio/mpeg',
      fileName: `recording_${recordingId}.mp3`,
    };
  }

  async getTranscription(recordingId: string): Promise<CanonicalTranscription | null> {
    try {
      const response = await this.client.get(
        `/recording/v1/transcriptions/${recordingId}`
      );

      if (!response.data || !response.data.text) {
        return null;
      }

      const segments = response.data.segments?.map((seg: {
        start: number;
        end: number;
        text: string;
        speaker?: string;
        confidence?: number;
      }) => ({
        startTime: seg.start,
        endTime: seg.end,
        text: seg.text,
        speaker: seg.speaker,
        confidence: seg.confidence,
      }));

      return {
        id: `goto_transcript_${recordingId}`,
        recordingId,
        provider: 'goto',
        providerId: recordingId,
        text: response.data.text,
        segments,
        language: response.data.language || 'en',
        confidence: response.data.confidence,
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

  async getCallHistory(options: {
    from?: Date;
    to?: Date;
    userKey?: string;
    direction?: 'inbound' | 'outbound';
    limit?: number;
    offset?: number;
  } = {}): Promise<{ calls: CanonicalCallEvent[]; total: number }> {
    const params: Record<string, string | number> = {
      limit: options.limit || 50,
      offset: options.offset || 0,
    };

    if (options.from) params.startTime = options.from.toISOString();
    if (options.to) params.endTime = options.to.toISOString();
    if (options.userKey) params.userKey = options.userKey;
    if (options.direction) params.direction = options.direction.toUpperCase();

    const response = await this.client.get('/call-reports/v1/calls', { params });

    const calls = response.data.calls.map((call: {
      callId: string;
      userKey?: string;
      caller?: { phoneNumber: string; name?: string };
      callee?: { phoneNumber: string; name?: string };
      direction?: 'INBOUND' | 'OUTBOUND';
      state?: string;
      startTime?: string;
      endTime?: string;
      duration?: number;
    }) =>
      dataNormalizer.normalizeGoToCallEvent(
        {
          type: 'call.history',
          id: call.callId,
          timestamp: call.startTime || new Date().toISOString(),
          data: {
            callId: call.callId,
            userKey: call.userKey,
            caller: call.caller,
            callee: call.callee,
            direction: call.direction,
            state: call.state,
            startTime: call.startTime,
            endTime: call.endTime,
            duration: call.duration,
          },
        },
        this.tenantId
      )
    );

    return {
      calls,
      total: response.data.total || calls.length,
    };
  }

  async initiateCall(
    userKey: string,
    toNumber: string
  ): Promise<{ success: boolean }> {
    // GoTo Connect uses click-to-dial which triggers the user's phone
    await this.client.post('/calls/v1/dial', {
      userKey,
      destination: toNumber,
    });

    return { success: true };
  }

  // ============================================
  // User Operations
  // ============================================

  async getUsers(): Promise<
    Array<{
      userKey: string;
      email: string;
      firstName: string;
      lastName: string;
      extension?: string;
      phoneNumbers: string[];
    }>
  > {
    const response = await this.client.get('/admin/v1/users');

    return response.data.users.map((user: {
      key: string;
      email: string;
      firstName: string;
      lastName: string;
      extension?: string;
      phoneNumbers?: Array<{ number: string }>;
    }) => ({
      userKey: user.key,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      extension: user.extension,
      phoneNumbers: user.phoneNumbers?.map((p) => p.number) || [],
    }));
  }

  // ============================================
  // Utilities
  // ============================================

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

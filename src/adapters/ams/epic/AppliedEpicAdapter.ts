/**
 * Applied Epic Adapter
 * REST API integration for contact lookup, notes, and attachments
 */

import axios, { AxiosInstance, AxiosError } from 'axios';
import {
  CredentialStore,
  AppliedEpicCredentials,
} from '../../../core/auth/CredentialStore';
import {
  CanonicalContact,
  AMSActivityNote,
  AMSAttachment,
} from '../../../models/canonical';
import {
  dataNormalizer,
  AppliedEpicContactRaw,
} from '../../../core/normalization/DataNormalizer';
import { phoneNormalizer } from '../../../core/normalization/PhoneNormalizer';
import { logger } from '../../../config/logger';

// ============================================
// Types
// ============================================

export interface AppliedEpicAdapterConfig {
  tenantId: string;
  credentialStore: CredentialStore;
}

export interface EpicSearchOptions {
  phoneNumber?: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  companyName?: string;
  policyNumber?: string;
  clientCode?: string;
  limit?: number;
}

interface EpicTokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
}

// ============================================
// Adapter
// ============================================

export class AppliedEpicAdapter {
  private tenantId: string;
  private credentialStore: CredentialStore;
  private client: AxiosInstance | null = null;
  private credentials: AppliedEpicCredentials | null = null;
  private accessToken: string | null = null;
  private tokenExpiresAt: Date | null = null;

  constructor(config: AppliedEpicAdapterConfig) {
    this.tenantId = config.tenantId;
    this.credentialStore = config.credentialStore;
  }

  // ============================================
  // Initialization
  // ============================================

  async initialize(): Promise<void> {
    this.credentials = await this.credentialStore.getAppliedEpicCredentials(
      this.tenantId
    );

    if (!this.credentials) {
      throw new Error(
        `No Applied Epic credentials found for tenant ${this.tenantId}`
      );
    }

    this.client = axios.create({
      baseURL: this.credentials.baseUrl,
      headers: {
        'Content-Type': 'application/json',
      },
    });

    // Add auth interceptor
    this.client.interceptors.request.use(async (config) => {
      const token = await this.getAccessToken();
      config.headers.Authorization = `Bearer ${token}`;
      return config;
    });

    // Add error interceptor
    this.client.interceptors.response.use(
      (response) => response,
      async (error: AxiosError) => {
        const originalRequest = error.config;
        if (!originalRequest) throw error;

        if (error.response?.status === 401) {
          // Token expired, refresh and retry
          this.accessToken = null;
          this.tokenExpiresAt = null;
          const newToken = await this.getAccessToken();
          originalRequest.headers.Authorization = `Bearer ${newToken}`;
          return this.client!.request(originalRequest);
        }

        throw error;
      }
    );
  }

  private async getAccessToken(): Promise<string> {
    // Check if current token is still valid
    if (
      this.accessToken &&
      this.tokenExpiresAt &&
      this.tokenExpiresAt > new Date()
    ) {
      return this.accessToken;
    }

    if (!this.credentials) {
      throw new Error('Adapter not initialized');
    }

    // Get new token
    const response = await axios.post<EpicTokenResponse>(
      `${this.credentials.baseUrl}/oauth/token`,
      new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: this.credentials.clientId,
        client_secret: this.credentials.clientSecret,
      }),
      {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
      }
    );

    this.accessToken = response.data.access_token;
    this.tokenExpiresAt = new Date(
      Date.now() + (response.data.expires_in - 60) * 1000
    );

    return this.accessToken;
  }

  // ============================================
  // Contact Lookup
  // ============================================

  async lookupByPhone(phoneNumber: string): Promise<CanonicalContact[]> {
    const normalized = phoneNormalizer.normalizeOrNull(phoneNumber);
    if (!normalized) {
      logger.warn('Invalid phone number for lookup', { phoneNumber });
      return [];
    }

    // Try multiple formats for better matching
    const formats = [
      normalized, // +1XXXXXXXXXX
      normalized.slice(2), // XXXXXXXXXX (no country code)
      phoneNormalizer.formatForDisplay(normalized, 'national'), // (XXX) XXX-XXXX
    ];

    const results: CanonicalContact[] = [];
    const seenIds = new Set<string>();

    for (const format of formats) {
      try {
        const contacts = await this.searchContacts({ phoneNumber: format });
        for (const contact of contacts) {
          if (!seenIds.has(contact.sourceId)) {
            seenIds.add(contact.sourceId);
            results.push(contact);
          }
        }
      } catch (error) {
        logger.debug('Phone lookup format failed', { format, error });
      }
    }

    return results;
  }

  async searchContacts(options: EpicSearchOptions): Promise<CanonicalContact[]> {
    if (!this.client) {
      await this.initialize();
    }

    const params: Record<string, string | number> = {
      $top: options.limit || 25,
    };

    // Build OData filter
    const filters: string[] = [];

    if (options.phoneNumber) {
      filters.push(
        `Phones/any(p: contains(p/PhoneNumber, '${this.escapeOData(options.phoneNumber)}'))`
      );
    }
    if (options.email) {
      filters.push(`contains(Email, '${this.escapeOData(options.email)}')`);
    }
    if (options.firstName) {
      filters.push(
        `contains(FirstName, '${this.escapeOData(options.firstName)}')`
      );
    }
    if (options.lastName) {
      filters.push(
        `contains(LastName, '${this.escapeOData(options.lastName)}')`
      );
    }
    if (options.companyName) {
      filters.push(
        `contains(CompanyName, '${this.escapeOData(options.companyName)}')`
      );
    }
    if (options.policyNumber) {
      filters.push(
        `PolicyNumbers/any(p: p eq '${this.escapeOData(options.policyNumber)}')`
      );
    }
    if (options.clientCode) {
      filters.push(`ClientCode eq '${this.escapeOData(options.clientCode)}'`);
    }

    if (filters.length > 0) {
      params.$filter = filters.join(' and ');
    }

    const response = await this.client!.get('/api/v1/contacts', { params });

    return response.data.value.map((raw: AppliedEpicContactRaw) =>
      dataNormalizer.normalizeAppliedEpicContact(raw)
    );
  }

  async getContactById(contactId: string): Promise<CanonicalContact | null> {
    if (!this.client) {
      await this.initialize();
    }

    try {
      const response = await this.client!.get(`/api/v1/contacts/${contactId}`);
      return dataNormalizer.normalizeAppliedEpicContact(response.data);
    } catch (error) {
      if ((error as AxiosError).response?.status === 404) {
        return null;
      }
      throw error;
    }
  }

  // ============================================
  // Activity Notes
  // ============================================

  async createActivityNote(
    contactId: string,
    note: AMSActivityNote
  ): Promise<string> {
    if (!this.client) {
      await this.initialize();
    }

    const epicNote = {
      ContactID: contactId,
      Subject: note.subject,
      NoteText: note.body,
      ActivityType: this.mapNoteTypeToEpic(note.type),
      ActivityDate: note.activityDate.toISOString(),
      UserName: note.agentName,
    };

    const response = await this.client!.post(
      `/api/v1/contacts/${contactId}/activities`,
      epicNote
    );

    logger.info('Created Applied Epic activity note', {
      contactId,
      noteId: response.data.ActivityID,
    });

    return response.data.ActivityID;
  }

  async updateActivityNote(
    contactId: string,
    noteId: string,
    updates: Partial<AMSActivityNote>
  ): Promise<void> {
    if (!this.client) {
      await this.initialize();
    }

    const epicUpdates: Record<string, unknown> = {};
    if (updates.subject) epicUpdates.Subject = updates.subject;
    if (updates.body) epicUpdates.NoteText = updates.body;
    if (updates.activityDate)
      epicUpdates.ActivityDate = updates.activityDate.toISOString();

    await this.client!.patch(
      `/api/v1/contacts/${contactId}/activities/${noteId}`,
      epicUpdates
    );
  }

  async getActivityNotes(
    contactId: string,
    options: { from?: Date; to?: Date; limit?: number } = {}
  ): Promise<AMSActivityNote[]> {
    if (!this.client) {
      await this.initialize();
    }

    const params: Record<string, string | number> = {
      $top: options.limit || 50,
      $orderby: 'ActivityDate desc',
    };

    const filters: string[] = [];
    if (options.from) {
      filters.push(`ActivityDate ge ${options.from.toISOString()}`);
    }
    if (options.to) {
      filters.push(`ActivityDate le ${options.to.toISOString()}`);
    }

    if (filters.length > 0) {
      params.$filter = filters.join(' and ');
    }

    const response = await this.client!.get(
      `/api/v1/contacts/${contactId}/activities`,
      { params }
    );

    return response.data.value.map((activity: {
      ActivityID: string;
      Subject: string;
      NoteText: string;
      ActivityType: string;
      ActivityDate: string;
      UserName?: string;
      CreateDate?: string;
    }) => ({
      id: activity.ActivityID,
      contactId,
      type: this.mapEpicNoteType(activity.ActivityType),
      subject: activity.Subject,
      body: activity.NoteText,
      activityDate: new Date(activity.ActivityDate),
      createdAt: activity.CreateDate ? new Date(activity.CreateDate) : undefined,
      agentName: activity.UserName,
    }));
  }

  // ============================================
  // Attachments
  // ============================================

  async uploadAttachment(
    contactId: string,
    attachment: AMSAttachment
  ): Promise<string> {
    if (!this.client) {
      await this.initialize();
    }

    if (!attachment.content) {
      throw new Error('Attachment content is required');
    }

    const formData = new FormData();
    formData.append(
      'file',
      new Blob([attachment.content], { type: attachment.mimeType }),
      attachment.fileName
    );
    formData.append('Description', attachment.sourceType);

    if (attachment.noteId) {
      formData.append('ActivityID', attachment.noteId);
    }

    const response = await this.client!.post(
      `/api/v1/contacts/${contactId}/attachments`,
      formData,
      {
        headers: {
          'Content-Type': 'multipart/form-data',
        },
      }
    );

    logger.info('Uploaded Applied Epic attachment', {
      contactId,
      attachmentId: response.data.AttachmentID,
      fileName: attachment.fileName,
    });

    return response.data.AttachmentID;
  }

  async getAttachments(contactId: string): Promise<AMSAttachment[]> {
    if (!this.client) {
      await this.initialize();
    }

    const response = await this.client!.get(
      `/api/v1/contacts/${contactId}/attachments`
    );

    return response.data.value.map((att: {
      AttachmentID: string;
      FileName: string;
      FileSize: number;
      ContentType: string;
      Description?: string;
      ActivityID?: string;
    }) => ({
      id: att.AttachmentID,
      contactId,
      noteId: att.ActivityID,
      fileName: att.FileName,
      mimeType: att.ContentType,
      fileSizeBytes: att.FileSize,
      sourceType: att.Description as AMSAttachment['sourceType'] || 'document',
    }));
  }

  async downloadAttachment(
    contactId: string,
    attachmentId: string
  ): Promise<Buffer> {
    if (!this.client) {
      await this.initialize();
    }

    const response = await this.client!.get(
      `/api/v1/contacts/${contactId}/attachments/${attachmentId}/content`,
      { responseType: 'arraybuffer' }
    );

    return Buffer.from(response.data);
  }

  // ============================================
  // Policy Information
  // ============================================

  async getContactPolicies(
    contactId: string
  ): Promise<
    Array<{
      policyNumber: string;
      policyType: string;
      effectiveDate: Date;
      expirationDate: Date;
      status: string;
      premium?: number;
    }>
  > {
    if (!this.client) {
      await this.initialize();
    }

    const response = await this.client!.get(
      `/api/v1/contacts/${contactId}/policies`
    );

    return response.data.value.map((policy: {
      PolicyNumber: string;
      PolicyType: string;
      EffectiveDate: string;
      ExpirationDate: string;
      Status: string;
      Premium?: number;
    }) => ({
      policyNumber: policy.PolicyNumber,
      policyType: policy.PolicyType,
      effectiveDate: new Date(policy.EffectiveDate),
      expirationDate: new Date(policy.ExpirationDate),
      status: policy.Status,
      premium: policy.Premium,
    }));
  }

  // ============================================
  // Helpers
  // ============================================

  private escapeOData(value: string): string {
    return value.replace(/'/g, "''");
  }

  private mapNoteTypeToEpic(
    type: AMSActivityNote['type']
  ): string {
    const mapping: Record<AMSActivityNote['type'], string> = {
      call: 'Phone Call',
      sms: 'Text Message',
      voicemail: 'Voicemail',
      note: 'Note',
    };
    return mapping[type] || 'Note';
  }

  private mapEpicNoteType(
    epicType: string
  ): AMSActivityNote['type'] {
    const lower = epicType.toLowerCase();
    if (lower.includes('phone') || lower.includes('call')) return 'call';
    if (lower.includes('text') || lower.includes('sms')) return 'sms';
    if (lower.includes('voicemail')) return 'voicemail';
    return 'note';
  }
}

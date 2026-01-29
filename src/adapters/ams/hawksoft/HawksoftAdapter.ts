/**
 * HawkSoft Partner API V3 Adapter
 * Integration for contact lookup, log notes, attachments, and suspenses
 */

import axios, { AxiosInstance, AxiosError } from 'axios';
import {
  CredentialStore,
  HawksoftCredentials,
} from '../../../core/auth/CredentialStore';
import {
  CanonicalContact,
  AMSActivityNote,
  AMSAttachment,
} from '../../../models/canonical';
import {
  dataNormalizer,
  HawksoftContactRaw,
} from '../../../core/normalization/DataNormalizer';
import { phoneNormalizer } from '../../../core/normalization/PhoneNormalizer';
import { logger } from '../../../config/logger';

// ============================================
// Types
// ============================================

export interface HawksoftAdapterConfig {
  tenantId: string;
  credentialStore: CredentialStore;
}

export interface HawksoftSearchOptions {
  phoneNumber?: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  companyName?: string;
  policyNumber?: string;
  limit?: number;
  offset?: number;
}

export interface HawksoftSuspense {
  id?: string;
  contactId: string;
  subject: string;
  description?: string;
  dueDate: Date;
  assignedTo?: string;
  priority?: 'low' | 'normal' | 'high';
  status?: 'open' | 'completed' | 'cancelled';
}

// ============================================
// Adapter
// ============================================

export class HawksoftAdapter {
  private tenantId: string;
  private credentialStore: CredentialStore;
  private client: AxiosInstance | null = null;
  private credentials: HawksoftCredentials | null = null;

  constructor(config: HawksoftAdapterConfig) {
    this.tenantId = config.tenantId;
    this.credentialStore = config.credentialStore;
  }

  // ============================================
  // Initialization
  // ============================================

  async initialize(): Promise<void> {
    this.credentials = await this.credentialStore.getHawksoftCredentials(
      this.tenantId
    );

    if (!this.credentials) {
      throw new Error(
        `No HawkSoft credentials found for tenant ${this.tenantId}`
      );
    }

    this.client = axios.create({
      baseURL: this.credentials.baseUrl || 'https://partner.hawksoft.app/v3',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': this.credentials.apiKey,
        'X-Partner-ID': this.credentials.partnerId,
      },
    });

    // Add error interceptor
    this.client.interceptors.response.use(
      (response) => response,
      async (error: AxiosError) => {
        if (error.response?.status === 429) {
          // Rate limited - exponential backoff
          const retryAfter = parseInt(
            error.response.headers['retry-after'] || '5',
            10
          );
          logger.warn('HawkSoft rate limited', { retryAfter });
          await this.sleep(retryAfter * 1000);
          return this.client!.request(error.config!);
        }
        throw error;
      }
    );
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

    // HawkSoft may store numbers in various formats
    const searchFormats = [
      normalized,
      normalized.slice(2), // Without country code
      phoneNormalizer.extractNationalNumber(normalized) || '',
    ].filter(Boolean);

    const results: CanonicalContact[] = [];
    const seenIds = new Set<string>();

    for (const format of searchFormats) {
      try {
        const contacts = await this.searchContacts({ phoneNumber: format });
        for (const contact of contacts) {
          if (!seenIds.has(contact.sourceId)) {
            seenIds.add(contact.sourceId);
            results.push(contact);
          }
        }
      } catch (error) {
        logger.debug('HawkSoft phone lookup format failed', { format, error });
      }
    }

    return results;
  }

  async searchContacts(options: HawksoftSearchOptions): Promise<CanonicalContact[]> {
    if (!this.client) {
      await this.initialize();
    }

    const params: Record<string, string | number> = {
      limit: options.limit || 25,
      offset: options.offset || 0,
    };

    if (options.phoneNumber) params.phone = options.phoneNumber;
    if (options.email) params.email = options.email;
    if (options.firstName) params.first_name = options.firstName;
    if (options.lastName) params.last_name = options.lastName;
    if (options.companyName) params.company_name = options.companyName;
    if (options.policyNumber) params.policy_number = options.policyNumber;

    const response = await this.client!.get('/contacts', { params });

    return response.data.data.map((raw: HawksoftContactRaw) =>
      dataNormalizer.normalizeHawksoftContact(raw)
    );
  }

  async getContactById(contactId: string): Promise<CanonicalContact | null> {
    if (!this.client) {
      await this.initialize();
    }

    try {
      const response = await this.client!.get(`/contacts/${contactId}`);
      return dataNormalizer.normalizeHawksoftContact(response.data);
    } catch (error) {
      if ((error as AxiosError).response?.status === 404) {
        return null;
      }
      throw error;
    }
  }

  // ============================================
  // Log Notes (Activity Notes)
  // ============================================

  async createLogNote(
    contactId: string,
    note: AMSActivityNote
  ): Promise<string> {
    if (!this.client) {
      await this.initialize();
    }

    const hawksoftNote = {
      contact_id: contactId,
      subject: note.subject,
      body: note.body,
      category: this.mapNoteTypeToHawksoft(note.type),
      activity_date: note.activityDate.toISOString(),
      created_by: note.agentName,
    };

    const response = await this.client!.post(
      `/contacts/${contactId}/log_notes`,
      hawksoftNote
    );

    logger.info('Created HawkSoft log note', {
      contactId,
      noteId: response.data.id,
    });

    return response.data.id;
  }

  async updateLogNote(
    contactId: string,
    noteId: string,
    updates: Partial<AMSActivityNote>
  ): Promise<void> {
    if (!this.client) {
      await this.initialize();
    }

    const hawksoftUpdates: Record<string, unknown> = {};
    if (updates.subject) hawksoftUpdates.subject = updates.subject;
    if (updates.body) hawksoftUpdates.body = updates.body;
    if (updates.activityDate)
      hawksoftUpdates.activity_date = updates.activityDate.toISOString();

    await this.client!.patch(
      `/contacts/${contactId}/log_notes/${noteId}`,
      hawksoftUpdates
    );
  }

  async getLogNotes(
    contactId: string,
    options: { from?: Date; to?: Date; limit?: number; offset?: number } = {}
  ): Promise<AMSActivityNote[]> {
    if (!this.client) {
      await this.initialize();
    }

    const params: Record<string, string | number> = {
      limit: options.limit || 50,
      offset: options.offset || 0,
    };

    if (options.from) params.from_date = options.from.toISOString();
    if (options.to) params.to_date = options.to.toISOString();

    const response = await this.client!.get(
      `/contacts/${contactId}/log_notes`,
      { params }
    );

    return response.data.data.map((note: {
      id: string;
      subject: string;
      body: string;
      category?: string;
      activity_date: string;
      created_at?: string;
      created_by?: string;
    }) => ({
      id: note.id,
      contactId,
      type: this.mapHawksoftNoteType(note.category),
      subject: note.subject,
      body: note.body,
      activityDate: new Date(note.activity_date),
      createdAt: note.created_at ? new Date(note.created_at) : undefined,
      agentName: note.created_by,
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
    formData.append('description', attachment.sourceType);

    if (attachment.noteId) {
      formData.append('log_note_id', attachment.noteId);
    }

    const response = await this.client!.post(
      `/contacts/${contactId}/attachments`,
      formData,
      {
        headers: {
          'Content-Type': 'multipart/form-data',
        },
      }
    );

    logger.info('Uploaded HawkSoft attachment', {
      contactId,
      attachmentId: response.data.id,
      fileName: attachment.fileName,
    });

    return response.data.id;
  }

  async getAttachments(contactId: string): Promise<AMSAttachment[]> {
    if (!this.client) {
      await this.initialize();
    }

    const response = await this.client!.get(
      `/contacts/${contactId}/attachments`
    );

    return response.data.data.map((att: {
      id: string;
      file_name: string;
      file_size: number;
      content_type: string;
      description?: string;
      log_note_id?: string;
    }) => ({
      id: att.id,
      contactId,
      noteId: att.log_note_id,
      fileName: att.file_name,
      mimeType: att.content_type,
      fileSizeBytes: att.file_size,
      sourceType: att.description as AMSAttachment['sourceType'] || 'document',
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
      `/contacts/${contactId}/attachments/${attachmentId}/download`,
      { responseType: 'arraybuffer' }
    );

    return Buffer.from(response.data);
  }

  // ============================================
  // Suspenses (Follow-up Tasks)
  // ============================================

  async createSuspense(suspense: HawksoftSuspense): Promise<string> {
    if (!this.client) {
      await this.initialize();
    }

    const hawksoftSuspense = {
      contact_id: suspense.contactId,
      subject: suspense.subject,
      description: suspense.description,
      due_date: suspense.dueDate.toISOString(),
      assigned_to: suspense.assignedTo,
      priority: suspense.priority || 'normal',
    };

    const response = await this.client!.post(
      `/contacts/${suspense.contactId}/suspenses`,
      hawksoftSuspense
    );

    logger.info('Created HawkSoft suspense', {
      contactId: suspense.contactId,
      suspenseId: response.data.id,
    });

    return response.data.id;
  }

  async updateSuspense(
    contactId: string,
    suspenseId: string,
    updates: Partial<HawksoftSuspense>
  ): Promise<void> {
    if (!this.client) {
      await this.initialize();
    }

    const hawksoftUpdates: Record<string, unknown> = {};
    if (updates.subject) hawksoftUpdates.subject = updates.subject;
    if (updates.description) hawksoftUpdates.description = updates.description;
    if (updates.dueDate) hawksoftUpdates.due_date = updates.dueDate.toISOString();
    if (updates.assignedTo) hawksoftUpdates.assigned_to = updates.assignedTo;
    if (updates.priority) hawksoftUpdates.priority = updates.priority;
    if (updates.status) hawksoftUpdates.status = updates.status;

    await this.client!.patch(
      `/contacts/${contactId}/suspenses/${suspenseId}`,
      hawksoftUpdates
    );
  }

  async getSuspenses(
    contactId: string,
    options: { status?: 'open' | 'completed' | 'all'; limit?: number } = {}
  ): Promise<HawksoftSuspense[]> {
    if (!this.client) {
      await this.initialize();
    }

    const params: Record<string, string | number> = {
      limit: options.limit || 50,
    };

    if (options.status && options.status !== 'all') {
      params.status = options.status;
    }

    const response = await this.client!.get(
      `/contacts/${contactId}/suspenses`,
      { params }
    );

    return response.data.data.map((s: {
      id: string;
      subject: string;
      description?: string;
      due_date: string;
      assigned_to?: string;
      priority?: string;
      status?: string;
    }) => ({
      id: s.id,
      contactId,
      subject: s.subject,
      description: s.description,
      dueDate: new Date(s.due_date),
      assignedTo: s.assigned_to,
      priority: s.priority as HawksoftSuspense['priority'],
      status: s.status as HawksoftSuspense['status'],
    }));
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
      carrier?: string;
      premium?: number;
    }>
  > {
    if (!this.client) {
      await this.initialize();
    }

    const response = await this.client!.get(`/contacts/${contactId}/policies`);

    return response.data.data.map((policy: {
      policy_number: string;
      policy_type: string;
      effective_date: string;
      expiration_date: string;
      status: string;
      carrier?: string;
      premium?: number;
    }) => ({
      policyNumber: policy.policy_number,
      policyType: policy.policy_type,
      effectiveDate: new Date(policy.effective_date),
      expirationDate: new Date(policy.expiration_date),
      status: policy.status,
      carrier: policy.carrier,
      premium: policy.premium,
    }));
  }

  // ============================================
  // Helpers
  // ============================================

  private mapNoteTypeToHawksoft(type: AMSActivityNote['type']): string {
    const mapping: Record<AMSActivityNote['type'], string> = {
      call: 'phone_call',
      sms: 'text_message',
      voicemail: 'voicemail',
      note: 'general',
    };
    return mapping[type] || 'general';
  }

  private mapHawksoftNoteType(category?: string): AMSActivityNote['type'] {
    if (!category) return 'note';
    const lower = category.toLowerCase();
    if (lower.includes('phone') || lower.includes('call')) return 'call';
    if (lower.includes('text') || lower.includes('sms')) return 'sms';
    if (lower.includes('voicemail')) return 'voicemail';
    return 'note';
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

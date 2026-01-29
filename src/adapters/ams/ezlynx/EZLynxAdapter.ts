/**
 * EZLynx Connect API Adapter
 * Integration for contact management, activity logging, and lead handling
 */

import axios, { AxiosInstance, AxiosError } from 'axios';
import {
  CredentialStore,
  EZLynxCredentials,
} from '../../../core/auth/CredentialStore';
import {
  CanonicalContact,
  AMSActivityNote,
  AMSAttachment,
  PhoneNumber,
} from '../../../models/canonical';
import { phoneNormalizer } from '../../../core/normalization/PhoneNormalizer';
import { logger } from '../../../config/logger';
import { v4 as uuidv4 } from 'uuid';
import crypto from 'crypto';

// ============================================
// Types
// ============================================

export interface EZLynxAdapterConfig {
  tenantId: string;
  credentialStore: CredentialStore;
}

export interface EZLynxSearchOptions {
  phoneNumber?: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  businessName?: string;
  applicantId?: string;
  policyNumber?: string;
  limit?: number;
  offset?: number;
}

interface EZLynxContactRaw {
  ApplicantId: string;
  FirstName?: string;
  LastName?: string;
  BusinessName?: string;
  Email?: string;
  HomePhone?: string;
  WorkPhone?: string;
  MobilePhone?: string;
  CustomerType?: string;
  Policies?: Array<{ PolicyNumber: string }>;
  CreatedDate?: string;
  ModifiedDate?: string;
}

// ============================================
// Adapter
// ============================================

export class EZLynxAdapter {
  private tenantId: string;
  private credentialStore: CredentialStore;
  private client: AxiosInstance | null = null;
  private credentials: EZLynxCredentials | null = null;

  constructor(config: EZLynxAdapterConfig) {
    this.tenantId = config.tenantId;
    this.credentialStore = config.credentialStore;
  }

  // ============================================
  // Initialization
  // ============================================

  async initialize(): Promise<void> {
    this.credentials = await this.credentialStore.getEZLynxCredentials(
      this.tenantId
    );

    if (!this.credentials) {
      throw new Error(
        `No EZLynx credentials found for tenant ${this.tenantId}`
      );
    }

    this.client = axios.create({
      baseURL: this.credentials.baseUrl || 'https://api.ezlynx.com/connect',
      headers: {
        'Content-Type': 'application/json',
      },
    });

    // Add auth interceptor with HMAC signature
    this.client.interceptors.request.use(async (config) => {
      const timestamp = new Date().toISOString();
      const signature = this.generateSignature(
        config.method?.toUpperCase() || 'GET',
        config.url || '',
        timestamp
      );

      config.headers['X-EZLynx-ApiKey'] = this.credentials!.apiKey;
      config.headers['X-EZLynx-AgencyId'] = this.credentials!.agencyId;
      config.headers['X-EZLynx-Timestamp'] = timestamp;
      config.headers['X-EZLynx-Signature'] = signature;

      return config;
    });

    // Add error interceptor
    this.client.interceptors.response.use(
      (response) => response,
      async (error: AxiosError) => {
        if (error.response?.status === 429) {
          const retryAfter = parseInt(
            error.response.headers['retry-after'] || '10',
            10
          );
          logger.warn('EZLynx rate limited', { retryAfter });
          await this.sleep(retryAfter * 1000);
          return this.client!.request(error.config!);
        }
        throw error;
      }
    );
  }

  private generateSignature(method: string, path: string, timestamp: string): string {
    const message = `${method}\n${path}\n${timestamp}`;
    return crypto
      .createHmac('sha256', this.credentials!.apiSecret)
      .update(message)
      .digest('base64');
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

    // EZLynx stores numbers in various formats
    const searchFormats = [
      normalized,
      normalized.slice(2),
      normalized.replace(/\D/g, '').slice(-10),
    ];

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
        logger.debug('EZLynx phone lookup format failed', { format, error });
      }
    }

    return results;
  }

  async searchContacts(options: EZLynxSearchOptions): Promise<CanonicalContact[]> {
    if (!this.client) {
      await this.initialize();
    }

    const params: Record<string, string | number> = {
      limit: options.limit || 25,
      offset: options.offset || 0,
    };

    if (options.phoneNumber) params.phone = options.phoneNumber;
    if (options.email) params.email = options.email;
    if (options.firstName) params.firstName = options.firstName;
    if (options.lastName) params.lastName = options.lastName;
    if (options.businessName) params.businessName = options.businessName;
    if (options.applicantId) params.applicantId = options.applicantId;
    if (options.policyNumber) params.policyNumber = options.policyNumber;

    const response = await this.client!.get('/v1/applicants', { params });

    return response.data.applicants.map((raw: EZLynxContactRaw) =>
      this.normalizeContact(raw)
    );
  }

  async getContactById(applicantId: string): Promise<CanonicalContact | null> {
    if (!this.client) {
      await this.initialize();
    }

    try {
      const response = await this.client!.get(`/v1/applicants/${applicantId}`);
      return this.normalizeContact(response.data);
    } catch (error) {
      if ((error as AxiosError).response?.status === 404) {
        return null;
      }
      throw error;
    }
  }

  private normalizeContact(raw: EZLynxContactRaw): CanonicalContact {
    const phoneNumbers: PhoneNumber[] = [];

    if (raw.MobilePhone) {
      const normalized = phoneNormalizer.normalizeOrNull(raw.MobilePhone);
      if (normalized) {
        phoneNumbers.push({ number: normalized, type: 'mobile', isPrimary: true });
      }
    }
    if (raw.HomePhone) {
      const normalized = phoneNormalizer.normalizeOrNull(raw.HomePhone);
      if (normalized) {
        phoneNumbers.push({
          number: normalized,
          type: 'home',
          isPrimary: phoneNumbers.length === 0,
        });
      }
    }
    if (raw.WorkPhone) {
      const normalized = phoneNormalizer.normalizeOrNull(raw.WorkPhone);
      if (normalized) {
        phoneNumbers.push({
          number: normalized,
          type: 'work',
          isPrimary: phoneNumbers.length === 0,
        });
      }
    }

    return {
      id: uuidv4(),
      sourceSystem: 'ezlynx',
      sourceId: raw.ApplicantId,
      firstName: raw.FirstName,
      lastName: raw.LastName,
      fullName: [raw.FirstName, raw.LastName].filter(Boolean).join(' '),
      companyName: raw.BusinessName,
      phoneNumbers,
      emails: raw.Email ? [raw.Email] : [],
      policyNumbers: raw.Policies?.map((p) => p.PolicyNumber),
      clientType: this.mapCustomerType(raw.CustomerType),
      createdAt: raw.CreatedDate ? new Date(raw.CreatedDate) : new Date(),
      updatedAt: raw.ModifiedDate ? new Date(raw.ModifiedDate) : new Date(),
    };
  }

  // ============================================
  // Activity Notes
  // ============================================

  async createActivityNote(
    applicantId: string,
    note: AMSActivityNote
  ): Promise<string> {
    if (!this.client) {
      await this.initialize();
    }

    const ezlynxNote = {
      applicantId,
      subject: note.subject,
      notes: note.body,
      activityType: this.mapNoteTypeToEZLynx(note.type),
      activityDate: note.activityDate.toISOString(),
      createdBy: note.agentName,
    };

    const response = await this.client!.post(
      `/v1/applicants/${applicantId}/activities`,
      ezlynxNote
    );

    logger.info('Created EZLynx activity note', {
      applicantId,
      activityId: response.data.activityId,
    });

    return response.data.activityId;
  }

  async updateActivityNote(
    applicantId: string,
    activityId: string,
    updates: Partial<AMSActivityNote>
  ): Promise<void> {
    if (!this.client) {
      await this.initialize();
    }

    const ezlynxUpdates: Record<string, unknown> = {};
    if (updates.subject) ezlynxUpdates.subject = updates.subject;
    if (updates.body) ezlynxUpdates.notes = updates.body;
    if (updates.activityDate)
      ezlynxUpdates.activityDate = updates.activityDate.toISOString();

    await this.client!.patch(
      `/v1/applicants/${applicantId}/activities/${activityId}`,
      ezlynxUpdates
    );
  }

  async getActivityNotes(
    applicantId: string,
    options: { from?: Date; to?: Date; limit?: number; offset?: number } = {}
  ): Promise<AMSActivityNote[]> {
    if (!this.client) {
      await this.initialize();
    }

    const params: Record<string, string | number> = {
      limit: options.limit || 50,
      offset: options.offset || 0,
    };

    if (options.from) params.fromDate = options.from.toISOString();
    if (options.to) params.toDate = options.to.toISOString();

    const response = await this.client!.get(
      `/v1/applicants/${applicantId}/activities`,
      { params }
    );

    return response.data.activities.map((activity: {
      activityId: string;
      subject: string;
      notes: string;
      activityType: string;
      activityDate: string;
      createdDate?: string;
      createdBy?: string;
    }) => ({
      id: activity.activityId,
      contactId: applicantId,
      type: this.mapEZLynxNoteType(activity.activityType),
      subject: activity.subject,
      body: activity.notes,
      activityDate: new Date(activity.activityDate),
      createdAt: activity.createdDate ? new Date(activity.createdDate) : undefined,
      agentName: activity.createdBy,
    }));
  }

  // ============================================
  // Attachments
  // ============================================

  async uploadAttachment(
    applicantId: string,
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
      formData.append('activityId', attachment.noteId);
    }

    const response = await this.client!.post(
      `/v1/applicants/${applicantId}/documents`,
      formData,
      {
        headers: {
          'Content-Type': 'multipart/form-data',
        },
      }
    );

    logger.info('Uploaded EZLynx attachment', {
      applicantId,
      documentId: response.data.documentId,
      fileName: attachment.fileName,
    });

    return response.data.documentId;
  }

  async getAttachments(applicantId: string): Promise<AMSAttachment[]> {
    if (!this.client) {
      await this.initialize();
    }

    const response = await this.client!.get(
      `/v1/applicants/${applicantId}/documents`
    );

    return response.data.documents.map((doc: {
      documentId: string;
      fileName: string;
      fileSize: number;
      contentType: string;
      description?: string;
      activityId?: string;
    }) => ({
      id: doc.documentId,
      contactId: applicantId,
      noteId: doc.activityId,
      fileName: doc.fileName,
      mimeType: doc.contentType,
      fileSizeBytes: doc.fileSize,
      sourceType: doc.description as AMSAttachment['sourceType'] || 'document',
    }));
  }

  async downloadAttachment(
    applicantId: string,
    documentId: string
  ): Promise<Buffer> {
    if (!this.client) {
      await this.initialize();
    }

    const response = await this.client!.get(
      `/v1/applicants/${applicantId}/documents/${documentId}/content`,
      { responseType: 'arraybuffer' }
    );

    return Buffer.from(response.data);
  }

  // ============================================
  // Lead Capture
  // ============================================

  async createLead(lead: {
    firstName: string;
    lastName: string;
    email?: string;
    phone?: string;
    source?: string;
    notes?: string;
    insuranceType?: string;
  }): Promise<string> {
    if (!this.client) {
      await this.initialize();
    }

    const response = await this.client!.post('/v1/leads', {
      firstName: lead.firstName,
      lastName: lead.lastName,
      email: lead.email,
      phone: lead.phone,
      leadSource: lead.source || 'VoIP Middleware',
      notes: lead.notes,
      insuranceType: lead.insuranceType,
    });

    logger.info('Created EZLynx lead', {
      leadId: response.data.leadId,
    });

    return response.data.leadId;
  }

  async updateLead(
    leadId: string,
    updates: Partial<{
      firstName: string;
      lastName: string;
      email: string;
      phone: string;
      status: string;
      notes: string;
    }>
  ): Promise<void> {
    if (!this.client) {
      await this.initialize();
    }

    await this.client!.patch(`/v1/leads/${leadId}`, updates);
  }

  // ============================================
  // Policy Information
  // ============================================

  async getApplicantPolicies(
    applicantId: string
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

    const response = await this.client!.get(
      `/v1/applicants/${applicantId}/policies`
    );

    return response.data.policies.map((policy: {
      policyNumber: string;
      lineOfBusiness: string;
      effectiveDate: string;
      expirationDate: string;
      status: string;
      carrier?: string;
      premium?: number;
    }) => ({
      policyNumber: policy.policyNumber,
      policyType: policy.lineOfBusiness,
      effectiveDate: new Date(policy.effectiveDate),
      expirationDate: new Date(policy.expirationDate),
      status: policy.status,
      carrier: policy.carrier,
      premium: policy.premium,
    }));
  }

  // ============================================
  // Helpers
  // ============================================

  private mapCustomerType(type?: string): CanonicalContact['clientType'] {
    if (!type) return undefined;
    const lower = type.toLowerCase();
    if (lower.includes('commercial') || lower.includes('business')) return 'commercial';
    if (lower.includes('personal') || lower.includes('individual')) return 'individual';
    if (lower.includes('prospect') || lower.includes('lead')) return 'prospect';
    return undefined;
  }

  private mapNoteTypeToEZLynx(type: AMSActivityNote['type']): string {
    const mapping: Record<AMSActivityNote['type'], string> = {
      call: 'PhoneCall',
      sms: 'TextMessage',
      voicemail: 'Voicemail',
      note: 'Note',
    };
    return mapping[type] || 'Note';
  }

  private mapEZLynxNoteType(activityType: string): AMSActivityNote['type'] {
    const lower = activityType.toLowerCase();
    if (lower.includes('phone') || lower.includes('call')) return 'call';
    if (lower.includes('text') || lower.includes('sms')) return 'sms';
    if (lower.includes('voicemail')) return 'voicemail';
    return 'note';
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

/**
 * AMS360 (Vertafore) Adapter
 * WSAPI (WCF) + OData integration for contact management
 */

import axios, { AxiosInstance, AxiosError } from 'axios';
import {
  CredentialStore,
  AMS360Credentials,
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

// ============================================
// Types
// ============================================

export interface AMS360AdapterConfig {
  tenantId: string;
  credentialStore: CredentialStore;
}

export interface AMS360SearchOptions {
  phoneNumber?: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  entityName?: string;  // Company/organization name
  customerId?: string;
  policyNumber?: string;
  limit?: number;
  skip?: number;
}

interface AMS360ContactRaw {
  CustomerId: string;
  FirstName?: string;
  LastName?: string;
  FullName?: string;
  EntityName?: string;
  EmailAddress?: string;
  CustomerType?: string;
  PhoneNumbers?: Array<{
    Number: string;
    Type: string;
    IsPrimary: boolean;
  }>;
  Policies?: Array<{ PolicyNumber: string }>;
  CreatedDate?: string;
  ModifiedDate?: string;
}

// ============================================
// Adapter
// ============================================

export class AMS360Adapter {
  private tenantId: string;
  private credentialStore: CredentialStore;
  private oauthClient: AxiosInstance | null = null;
  private wsapiClient: AxiosInstance | null = null;
  private credentials: AMS360Credentials | null = null;
  private accessToken: string | null = null;
  private tokenExpiresAt: Date | null = null;

  constructor(config: AMS360AdapterConfig) {
    this.tenantId = config.tenantId;
    this.credentialStore = config.credentialStore;
  }

  // ============================================
  // Initialization
  // ============================================

  async initialize(): Promise<void> {
    this.credentials = await this.credentialStore.getAMS360Credentials(
      this.tenantId
    );

    if (!this.credentials) {
      throw new Error(
        `No AMS360 credentials found for tenant ${this.tenantId}`
      );
    }

    // OAuth client for REST/OData endpoints
    this.oauthClient = axios.create({
      baseURL: `${this.credentials.baseUrl}/api`,
      headers: {
        'Content-Type': 'application/json',
      },
    });

    // Add auth interceptor for OAuth client
    this.oauthClient.interceptors.request.use(async (config) => {
      const token = await this.getAccessToken();
      config.headers.Authorization = `Bearer ${token}`;
      return config;
    });

    // WSAPI client for WCF endpoints
    this.wsapiClient = axios.create({
      baseURL: `${this.credentials.baseUrl}/wsapi`,
      headers: {
        'Content-Type': 'text/xml; charset=utf-8',
      },
      auth: {
        username: this.credentials.wsapiUsername,
        password: this.credentials.wsapiPassword,
      },
    });

    // Add error interceptors
    const errorInterceptor = async (error: AxiosError) => {
      if (error.response?.status === 401) {
        this.accessToken = null;
        this.tokenExpiresAt = null;
      }
      throw error;
    };

    this.oauthClient.interceptors.response.use((r) => r, errorInterceptor);
  }

  private async getAccessToken(): Promise<string> {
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

    const response = await axios.post(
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

    return this.accessToken!;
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

    // AMS360 may store numbers in various formats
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
        logger.debug('AMS360 phone lookup format failed', { format, error });
      }
    }

    return results;
  }

  async searchContacts(options: AMS360SearchOptions): Promise<CanonicalContact[]> {
    if (!this.oauthClient) {
      await this.initialize();
    }

    // Build OData query
    const params: Record<string, string | number> = {
      $top: options.limit || 25,
      $skip: options.skip || 0,
    };

    const filters: string[] = [];

    if (options.phoneNumber) {
      filters.push(
        `PhoneNumbers/any(p: contains(p/Number, '${this.escapeOData(options.phoneNumber)}'))`
      );
    }
    if (options.email) {
      filters.push(`contains(EmailAddress, '${this.escapeOData(options.email)}')`);
    }
    if (options.firstName) {
      filters.push(`contains(FirstName, '${this.escapeOData(options.firstName)}')`);
    }
    if (options.lastName) {
      filters.push(`contains(LastName, '${this.escapeOData(options.lastName)}')`);
    }
    if (options.entityName) {
      filters.push(`contains(EntityName, '${this.escapeOData(options.entityName)}')`);
    }
    if (options.customerId) {
      filters.push(`CustomerId eq '${this.escapeOData(options.customerId)}'`);
    }
    if (options.policyNumber) {
      filters.push(
        `Policies/any(p: p/PolicyNumber eq '${this.escapeOData(options.policyNumber)}')`
      );
    }

    if (filters.length > 0) {
      params.$filter = filters.join(' and ');
    }

    const response = await this.oauthClient!.get('/customers', { params });

    return response.data.value.map((raw: AMS360ContactRaw) =>
      this.normalizeContact(raw)
    );
  }

  async getContactById(customerId: string): Promise<CanonicalContact | null> {
    if (!this.oauthClient) {
      await this.initialize();
    }

    try {
      const response = await this.oauthClient!.get(`/customers/${customerId}`);
      return this.normalizeContact(response.data);
    } catch (error) {
      if ((error as AxiosError).response?.status === 404) {
        return null;
      }
      throw error;
    }
  }

  private normalizeContact(raw: AMS360ContactRaw): CanonicalContact {
    const phoneNumbers: PhoneNumber[] = [];

    if (raw.PhoneNumbers) {
      for (const phone of raw.PhoneNumbers) {
        const normalized = phoneNormalizer.normalizeOrNull(phone.Number);
        if (normalized) {
          phoneNumbers.push({
            number: normalized,
            type: this.mapPhoneType(phone.Type),
            isPrimary: phone.IsPrimary,
          });
        }
      }
    }

    return {
      id: uuidv4(),
      sourceSystem: 'ams360',
      sourceId: raw.CustomerId,
      firstName: raw.FirstName,
      lastName: raw.LastName,
      fullName: raw.FullName || [raw.FirstName, raw.LastName].filter(Boolean).join(' '),
      companyName: raw.EntityName,
      phoneNumbers,
      emails: raw.EmailAddress ? [raw.EmailAddress] : [],
      policyNumbers: raw.Policies?.map((p) => p.PolicyNumber),
      clientType: this.mapCustomerType(raw.CustomerType),
      createdAt: raw.CreatedDate ? new Date(raw.CreatedDate) : new Date(),
      updatedAt: raw.ModifiedDate ? new Date(raw.ModifiedDate) : new Date(),
    };
  }

  // ============================================
  // Activity Notes (via WSAPI)
  // ============================================

  async createActivityNote(
    customerId: string,
    note: AMSActivityNote
  ): Promise<string> {
    if (!this.wsapiClient) {
      await this.initialize();
    }

    const soapEnvelope = this.buildCreateActivitySoapRequest(customerId, note);

    const response = await this.wsapiClient!.post(
      '/ActivityService.svc',
      soapEnvelope,
      {
        headers: {
          SOAPAction: 'http://tempuri.org/IActivityService/CreateActivity',
        },
      }
    );

    const activityId = this.extractActivityIdFromResponse(response.data);

    logger.info('Created AMS360 activity note', {
      customerId,
      activityId,
    });

    return activityId;
  }

  private buildCreateActivitySoapRequest(
    customerId: string,
    note: AMSActivityNote
  ): string {
    return `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body>
    <CreateActivity xmlns="http://tempuri.org/">
      <activity>
        <CustomerId>${this.escapeXml(customerId)}</CustomerId>
        <Subject>${this.escapeXml(note.subject)}</Subject>
        <Description>${this.escapeXml(note.body)}</Description>
        <ActivityType>${this.mapNoteTypeToAMS360(note.type)}</ActivityType>
        <ActivityDate>${note.activityDate.toISOString()}</ActivityDate>
        <CreatedBy>${this.escapeXml(note.agentName || 'System')}</CreatedBy>
      </activity>
    </CreateActivity>
  </soap:Body>
</soap:Envelope>`;
  }

  private extractActivityIdFromResponse(soapResponse: string): string {
    const match = soapResponse.match(/<ActivityId>([^<]+)<\/ActivityId>/);
    if (!match) {
      throw new Error('Failed to extract activity ID from response');
    }
    return match[1];
  }

  async getActivityNotes(
    customerId: string,
    options: { from?: Date; to?: Date; limit?: number } = {}
  ): Promise<AMSActivityNote[]> {
    if (!this.oauthClient) {
      await this.initialize();
    }

    const params: Record<string, string | number> = {
      $top: options.limit || 50,
      $orderby: 'ActivityDate desc',
    };

    const filters: string[] = [`CustomerId eq '${customerId}'`];
    if (options.from) {
      filters.push(`ActivityDate ge ${options.from.toISOString()}`);
    }
    if (options.to) {
      filters.push(`ActivityDate le ${options.to.toISOString()}`);
    }
    params.$filter = filters.join(' and ');

    const response = await this.oauthClient!.get('/activities', { params });

    return response.data.value.map((activity: {
      ActivityId: string;
      Subject: string;
      Description: string;
      ActivityType: string;
      ActivityDate: string;
      CreatedDate?: string;
      CreatedBy?: string;
    }) => ({
      id: activity.ActivityId,
      contactId: customerId,
      type: this.mapAMS360NoteType(activity.ActivityType),
      subject: activity.Subject,
      body: activity.Description,
      activityDate: new Date(activity.ActivityDate),
      createdAt: activity.CreatedDate ? new Date(activity.CreatedDate) : undefined,
      agentName: activity.CreatedBy,
    }));
  }

  // ============================================
  // Attachments
  // ============================================

  async uploadAttachment(
    customerId: string,
    attachment: AMSAttachment
  ): Promise<string> {
    if (!this.oauthClient) {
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
    formData.append('customerId', customerId);
    formData.append('description', attachment.sourceType);

    if (attachment.noteId) {
      formData.append('activityId', attachment.noteId);
    }

    const response = await this.oauthClient!.post(
      '/attachments',
      formData,
      {
        headers: {
          'Content-Type': 'multipart/form-data',
        },
      }
    );

    logger.info('Uploaded AMS360 attachment', {
      customerId,
      attachmentId: response.data.AttachmentId,
      fileName: attachment.fileName,
    });

    return response.data.AttachmentId;
  }

  async getAttachments(customerId: string): Promise<AMSAttachment[]> {
    if (!this.oauthClient) {
      await this.initialize();
    }

    const response = await this.oauthClient!.get('/attachments', {
      params: { $filter: `CustomerId eq '${customerId}'` },
    });

    return response.data.value.map((att: {
      AttachmentId: string;
      FileName: string;
      FileSize: number;
      ContentType: string;
      Description?: string;
      ActivityId?: string;
    }) => ({
      id: att.AttachmentId,
      contactId: customerId,
      noteId: att.ActivityId,
      fileName: att.FileName,
      mimeType: att.ContentType,
      fileSizeBytes: att.FileSize,
      sourceType: att.Description as AMSAttachment['sourceType'] || 'document',
    }));
  }

  async downloadAttachment(attachmentId: string): Promise<Buffer> {
    if (!this.oauthClient) {
      await this.initialize();
    }

    const response = await this.oauthClient!.get(
      `/attachments/${attachmentId}/content`,
      { responseType: 'arraybuffer' }
    );

    return Buffer.from(response.data);
  }

  // ============================================
  // Policy Information
  // ============================================

  async getCustomerPolicies(
    customerId: string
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
    if (!this.oauthClient) {
      await this.initialize();
    }

    const response = await this.oauthClient!.get('/policies', {
      params: { $filter: `CustomerId eq '${customerId}'` },
    });

    return response.data.value.map((policy: {
      PolicyNumber: string;
      PolicyType: string;
      EffectiveDate: string;
      ExpirationDate: string;
      Status: string;
      Carrier?: string;
      WrittenPremium?: number;
    }) => ({
      policyNumber: policy.PolicyNumber,
      policyType: policy.PolicyType,
      effectiveDate: new Date(policy.EffectiveDate),
      expirationDate: new Date(policy.ExpirationDate),
      status: policy.Status,
      carrier: policy.Carrier,
      premium: policy.WrittenPremium,
    }));
  }

  // ============================================
  // Helpers
  // ============================================

  private escapeOData(value: string): string {
    return value.replace(/'/g, "''");
  }

  private escapeXml(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  private mapPhoneType(type: string): PhoneNumber['type'] {
    const mapping: Record<string, PhoneNumber['type']> = {
      Mobile: 'mobile',
      Cell: 'mobile',
      Home: 'home',
      Work: 'work',
      Business: 'work',
      Fax: 'fax',
    };
    return mapping[type] || 'other';
  }

  private mapCustomerType(type?: string): CanonicalContact['clientType'] {
    if (!type) return undefined;
    const lower = type.toLowerCase();
    if (lower.includes('commercial') || lower.includes('business')) return 'commercial';
    if (lower.includes('personal') || lower.includes('individual')) return 'individual';
    if (lower.includes('prospect')) return 'prospect';
    return undefined;
  }

  private mapNoteTypeToAMS360(type: AMSActivityNote['type']): string {
    const mapping: Record<AMSActivityNote['type'], string> = {
      call: 'PhoneCall',
      sms: 'TextMessage',
      voicemail: 'Voicemail',
      note: 'Note',
    };
    return mapping[type] || 'Note';
  }

  private mapAMS360NoteType(activityType: string): AMSActivityNote['type'] {
    const lower = activityType.toLowerCase();
    if (lower.includes('phone') || lower.includes('call')) return 'call';
    if (lower.includes('text') || lower.includes('sms')) return 'sms';
    if (lower.includes('voicemail')) return 'voicemail';
    return 'note';
  }
}

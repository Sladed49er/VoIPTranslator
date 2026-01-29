/**
 * Data normalization layer for converting provider-specific formats
 * to canonical data models
 */

import {
  CanonicalContact,
  CanonicalCallEvent,
  CanonicalSMSMessage,
  CanonicalRecording,
  CanonicalTranscription,
  VoIPProvider,
  AMSProvider,
  CallStatus,
  SMSStatus,
  PhoneNumber,
} from '../../models/canonical';
import { phoneNormalizer } from './PhoneNormalizer';
import { v4 as uuidv4 } from 'uuid';

// ============================================
// VoIP Provider Raw Types
// ============================================

export interface ZoomCallEventRaw {
  event: string;
  payload: {
    object: {
      call_id: string;
      user_id: string;
      user_name?: string;
      user_email?: string;
      phone_number?: string;
      callee_number?: string;
      caller_number?: string;
      call_type?: string;
      direction?: string;
      date_time?: string;
      duration?: number;
      result?: string;
      recording?: {
        id: string;
        download_url?: string;
      };
    };
  };
}

export interface GoToCallEventRaw {
  type: string;
  id: string;
  timestamp: string;
  data: {
    callId: string;
    organizerKey?: string;
    caller?: {
      phoneNumber: string;
      name?: string;
    };
    callee?: {
      phoneNumber: string;
      name?: string;
    };
    direction?: 'INBOUND' | 'OUTBOUND';
    state?: string;
    startTime?: string;
    endTime?: string;
    duration?: number;
    userKey?: string;
    extensionNumber?: string;
  };
}

// ============================================
// AMS Provider Raw Types
// ============================================

export interface AppliedEpicContactRaw {
  ContactID: string;
  FirstName?: string;
  LastName?: string;
  FullName?: string;
  CompanyName?: string;
  ClientCode?: string;
  Email?: string;
  Phones?: Array<{
    PhoneNumber: string;
    PhoneType: string;
    IsPrimary: boolean;
  }>;
  PolicyNumbers?: string[];
  AccountType?: string;
  CreateDate?: string;
  ModifyDate?: string;
}

export interface HawksoftContactRaw {
  id: string;
  first_name?: string;
  last_name?: string;
  company_name?: string;
  primary_phone?: string;
  mobile_phone?: string;
  work_phone?: string;
  home_phone?: string;
  email?: string;
  policy_numbers?: string[];
  client_type?: string;
  created_at?: string;
  updated_at?: string;
}

// ============================================
// Normalizer Class
// ============================================

export class DataNormalizer {
  // ============================================
  // Contact Normalization
  // ============================================

  normalizeAppliedEpicContact(raw: AppliedEpicContactRaw): CanonicalContact {
    const phoneNumbers: PhoneNumber[] = [];

    if (raw.Phones) {
      for (const phone of raw.Phones) {
        const normalized = phoneNormalizer.normalizeOrNull(phone.PhoneNumber);
        if (normalized) {
          phoneNumbers.push({
            number: normalized,
            type: this.mapAppliedEpicPhoneType(phone.PhoneType),
            isPrimary: phone.IsPrimary,
          });
        }
      }
    }

    return {
      id: uuidv4(),
      sourceSystem: 'applied_epic',
      sourceId: raw.ContactID,
      firstName: raw.FirstName,
      lastName: raw.LastName,
      fullName: raw.FullName || this.buildFullName(raw.FirstName, raw.LastName),
      companyName: raw.CompanyName,
      phoneNumbers,
      emails: raw.Email ? [raw.Email] : [],
      policyNumbers: raw.PolicyNumbers,
      accountNumber: raw.ClientCode,
      clientType: this.mapAppliedEpicClientType(raw.AccountType),
      createdAt: raw.CreateDate ? new Date(raw.CreateDate) : new Date(),
      updatedAt: raw.ModifyDate ? new Date(raw.ModifyDate) : new Date(),
    };
  }

  normalizeHawksoftContact(raw: HawksoftContactRaw): CanonicalContact {
    const phoneNumbers: PhoneNumber[] = [];

    if (raw.primary_phone) {
      const normalized = phoneNormalizer.normalizeOrNull(raw.primary_phone);
      if (normalized) {
        phoneNumbers.push({ number: normalized, type: 'other', isPrimary: true });
      }
    }
    if (raw.mobile_phone) {
      const normalized = phoneNormalizer.normalizeOrNull(raw.mobile_phone);
      if (normalized) {
        phoneNumbers.push({ number: normalized, type: 'mobile', isPrimary: false });
      }
    }
    if (raw.work_phone) {
      const normalized = phoneNormalizer.normalizeOrNull(raw.work_phone);
      if (normalized) {
        phoneNumbers.push({ number: normalized, type: 'work', isPrimary: false });
      }
    }
    if (raw.home_phone) {
      const normalized = phoneNormalizer.normalizeOrNull(raw.home_phone);
      if (normalized) {
        phoneNumbers.push({ number: normalized, type: 'home', isPrimary: false });
      }
    }

    return {
      id: uuidv4(),
      sourceSystem: 'hawksoft',
      sourceId: raw.id,
      firstName: raw.first_name,
      lastName: raw.last_name,
      fullName: this.buildFullName(raw.first_name, raw.last_name),
      companyName: raw.company_name,
      phoneNumbers,
      emails: raw.email ? [raw.email] : [],
      policyNumbers: raw.policy_numbers,
      clientType: this.mapHawksoftClientType(raw.client_type),
      createdAt: raw.created_at ? new Date(raw.created_at) : new Date(),
      updatedAt: raw.updated_at ? new Date(raw.updated_at) : new Date(),
    };
  }

  // ============================================
  // Call Event Normalization
  // ============================================

  normalizeZoomCallEvent(raw: ZoomCallEventRaw, tenantId: string): CanonicalCallEvent {
    const obj = raw.payload.object;
    const direction = this.mapZoomDirection(obj.direction || obj.call_type);

    let fromNumber: string;
    let toNumber: string;

    if (direction === 'inbound') {
      fromNumber = phoneNormalizer.normalizeOrNull(obj.caller_number || '') || obj.caller_number || '';
      toNumber = phoneNormalizer.normalizeOrNull(obj.phone_number || obj.callee_number || '') || '';
    } else {
      fromNumber = phoneNormalizer.normalizeOrNull(obj.phone_number || '') || obj.phone_number || '';
      toNumber = phoneNormalizer.normalizeOrNull(obj.callee_number || obj.caller_number || '') || '';
    }

    return {
      id: uuidv4(),
      provider: 'zoom',
      providerId: obj.call_id,
      direction,
      status: this.mapZoomCallStatus(raw.event, obj.result),
      fromNumber,
      toNumber,
      agentId: obj.user_id,
      agentName: obj.user_name,
      startTime: obj.date_time ? new Date(obj.date_time) : new Date(),
      duration: obj.duration,
      recordingId: obj.recording?.id,
    };
  }

  normalizeGoToCallEvent(raw: GoToCallEventRaw, tenantId: string): CanonicalCallEvent {
    const direction = raw.data.direction === 'INBOUND' ? 'inbound' : 'outbound';

    const fromNumber = phoneNormalizer.normalizeOrNull(raw.data.caller?.phoneNumber || '') || '';
    const toNumber = phoneNormalizer.normalizeOrNull(raw.data.callee?.phoneNumber || '') || '';

    return {
      id: uuidv4(),
      provider: 'goto',
      providerId: raw.data.callId,
      direction,
      status: this.mapGoToCallStatus(raw.type, raw.data.state),
      fromNumber,
      toNumber,
      agentId: raw.data.userKey,
      agentExtension: raw.data.extensionNumber,
      startTime: raw.data.startTime ? new Date(raw.data.startTime) : new Date(raw.timestamp),
      endTime: raw.data.endTime ? new Date(raw.data.endTime) : undefined,
      duration: raw.data.duration,
    };
  }

  // ============================================
  // SMS Normalization
  // ============================================

  normalizeZoomSMS(raw: {
    id: string;
    direction: string;
    from: string;
    to: string;
    message: string;
    date_time: string;
    status?: string;
  }): CanonicalSMSMessage {
    return {
      id: uuidv4(),
      provider: 'zoom',
      providerId: raw.id,
      direction: raw.direction === 'inbound' ? 'inbound' : 'outbound',
      fromNumber: phoneNormalizer.normalizeOrNull(raw.from) || raw.from,
      toNumber: phoneNormalizer.normalizeOrNull(raw.to) || raw.to,
      body: raw.message,
      status: this.mapSMSStatus(raw.status),
      sentAt: new Date(raw.date_time),
    };
  }

  normalizeGoToSMS(raw: {
    id: string;
    direction: 'INBOUND' | 'OUTBOUND';
    senderNumber: string;
    recipientNumber: string;
    text: string;
    timestamp: string;
    status?: string;
    mediaUrls?: string[];
  }): CanonicalSMSMessage {
    return {
      id: uuidv4(),
      provider: 'goto',
      providerId: raw.id,
      direction: raw.direction === 'INBOUND' ? 'inbound' : 'outbound',
      fromNumber: phoneNormalizer.normalizeOrNull(raw.senderNumber) || raw.senderNumber,
      toNumber: phoneNormalizer.normalizeOrNull(raw.recipientNumber) || raw.recipientNumber,
      body: raw.text,
      mediaUrls: raw.mediaUrls,
      status: this.mapSMSStatus(raw.status),
      sentAt: new Date(raw.timestamp),
    };
  }

  // ============================================
  // Recording Normalization
  // ============================================

  normalizeRecording(
    provider: VoIPProvider,
    providerId: string,
    callEventId: string,
    metadata: {
      durationSeconds: number;
      fileSizeBytes: number;
      mimeType: string;
      recordedAt: Date;
    }
  ): CanonicalRecording {
    return {
      id: uuidv4(),
      provider,
      providerId,
      callEventId,
      storageProvider: 's3',
      storagePath: '',  // Set when stored
      durationSeconds: metadata.durationSeconds,
      fileSizeBytes: metadata.fileSizeBytes,
      mimeType: metadata.mimeType,
      status: 'pending',
      recordedAt: metadata.recordedAt,
    };
  }

  // ============================================
  // Helper Methods
  // ============================================

  private buildFullName(firstName?: string, lastName?: string): string {
    return [firstName, lastName].filter(Boolean).join(' ') || '';
  }

  private mapAppliedEpicPhoneType(type: string): PhoneNumber['type'] {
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

  private mapAppliedEpicClientType(type?: string): CanonicalContact['clientType'] {
    if (!type) return undefined;
    const lower = type.toLowerCase();
    if (lower.includes('commercial') || lower.includes('business')) return 'commercial';
    if (lower.includes('personal') || lower.includes('individual')) return 'individual';
    if (lower.includes('prospect')) return 'prospect';
    return undefined;
  }

  private mapHawksoftClientType(type?: string): CanonicalContact['clientType'] {
    if (!type) return undefined;
    const lower = type.toLowerCase();
    if (lower === 'commercial') return 'commercial';
    if (lower === 'personal') return 'individual';
    if (lower === 'prospect') return 'prospect';
    return undefined;
  }

  private mapZoomDirection(direction?: string): 'inbound' | 'outbound' {
    if (!direction) return 'inbound';
    const lower = direction.toLowerCase();
    if (lower.includes('inbound') || lower.includes('incoming')) return 'inbound';
    return 'outbound';
  }

  private mapZoomCallStatus(event: string, result?: string): CallStatus {
    const eventLower = event.toLowerCase();

    if (eventLower.includes('ringing')) return 'ringing';
    if (eventLower.includes('answered') || eventLower.includes('connected')) return 'in_progress';
    if (eventLower.includes('ended') || eventLower.includes('completed')) {
      if (result?.toLowerCase() === 'missed') return 'missed';
      if (result?.toLowerCase() === 'voicemail') return 'voicemail';
      return 'completed';
    }
    if (eventLower.includes('missed')) return 'missed';
    if (eventLower.includes('voicemail')) return 'voicemail';
    if (eventLower.includes('cancelled')) return 'cancelled';

    return 'in_progress';
  }

  private mapGoToCallStatus(eventType: string, state?: string): CallStatus {
    const typeLower = eventType.toLowerCase();
    const stateLower = state?.toLowerCase() || '';

    if (typeLower.includes('ringing') || stateLower === 'ringing') return 'ringing';
    if (typeLower.includes('answered') || stateLower === 'active') return 'in_progress';
    if (typeLower.includes('ended') || stateLower === 'completed') return 'completed';
    if (typeLower.includes('missed') || stateLower === 'missed') return 'missed';
    if (stateLower === 'voicemail') return 'voicemail';

    return 'in_progress';
  }

  private mapSMSStatus(status?: string): SMSStatus {
    if (!status) return 'pending';
    const lower = status.toLowerCase();

    if (lower === 'sent') return 'sent';
    if (lower === 'delivered') return 'delivered';
    if (lower === 'failed' || lower === 'error') return 'failed';
    if (lower === 'received') return 'received';

    return 'pending';
  }
}

export const dataNormalizer = new DataNormalizer();

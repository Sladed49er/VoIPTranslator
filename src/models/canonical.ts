/**
 * Canonical data models for the Insurance VoIP Middleware
 * These types represent the normalized data format used internally
 */

// ============================================
// Contact & Customer Types
// ============================================

export interface CanonicalContact {
  id: string;
  sourceSystem: AMSProvider;
  sourceId: string;

  // Name fields
  firstName?: string;
  lastName?: string;
  fullName?: string;
  companyName?: string;

  // Contact info
  phoneNumbers: PhoneNumber[];
  emails: string[];

  // Insurance-specific
  policyNumbers?: string[];
  accountNumber?: string;
  clientType?: 'individual' | 'commercial' | 'prospect';

  // Metadata
  createdAt: Date;
  updatedAt: Date;
  lastContactedAt?: Date;
}

export interface PhoneNumber {
  number: string;        // E.164 format: +1XXXXXXXXXX
  type: 'mobile' | 'home' | 'work' | 'fax' | 'other';
  isPrimary: boolean;
  label?: string;
}

// ============================================
// Call & Communication Types
// ============================================

export interface CanonicalCallEvent {
  id: string;
  provider: VoIPProvider;
  providerId: string;

  // Call details
  direction: 'inbound' | 'outbound';
  status: CallStatus;

  // Participants
  fromNumber: string;    // E.164 format
  toNumber: string;      // E.164 format
  agentId?: string;
  agentName?: string;
  agentExtension?: string;

  // Timing
  startTime: Date;
  endTime?: Date;
  duration?: number;     // seconds
  ringDuration?: number; // seconds

  // Related data
  recordingId?: string;
  transcriptionId?: string;
  matchedContactId?: string;
  matchedContactSource?: AMSProvider;

  // Metadata
  queueName?: string;
  dispositionCode?: string;
  notes?: string;
}

export type CallStatus =
  | 'ringing'
  | 'in_progress'
  | 'completed'
  | 'missed'
  | 'voicemail'
  | 'cancelled'
  | 'failed';

export interface CanonicalSMSMessage {
  id: string;
  provider: VoIPProvider;
  providerId: string;

  direction: 'inbound' | 'outbound';

  fromNumber: string;
  toNumber: string;

  body: string;
  mediaUrls?: string[];

  status: SMSStatus;
  sentAt: Date;
  deliveredAt?: Date;

  matchedContactId?: string;
  matchedContactSource?: AMSProvider;

  agentId?: string;
}

export type SMSStatus =
  | 'pending'
  | 'sent'
  | 'delivered'
  | 'failed'
  | 'received';

// ============================================
// Recording & Transcription Types
// ============================================

export interface CanonicalRecording {
  id: string;
  provider: VoIPProvider;
  providerId: string;
  callEventId: string;

  // Storage
  storageProvider: 'local' | 's3';
  storagePath: string;
  storageUrl?: string;

  // Media details
  durationSeconds: number;
  fileSizeBytes: number;
  mimeType: string;

  // Processing status
  status: RecordingStatus;
  transcriptionId?: string;

  // Timestamps
  recordedAt: Date;
  downloadedAt?: Date;
  processedAt?: Date;
}

export type RecordingStatus =
  | 'pending'
  | 'downloading'
  | 'downloaded'
  | 'processing'
  | 'completed'
  | 'failed';

export interface CanonicalTranscription {
  id: string;
  recordingId: string;
  provider: VoIPProvider;
  providerId?: string;

  // Content
  text: string;
  segments?: TranscriptionSegment[];

  // Metadata
  language: string;
  confidence?: number;

  // Processing
  status: TranscriptionStatus;
  processedAt?: Date;
}

export interface TranscriptionSegment {
  startTime: number;     // seconds
  endTime: number;       // seconds
  text: string;
  speaker?: string;
  confidence?: number;
}

export type TranscriptionStatus =
  | 'pending'
  | 'processing'
  | 'completed'
  | 'failed';

// ============================================
// AMS Activity Types
// ============================================

export interface AMSActivityNote {
  id?: string;
  contactId: string;

  type: 'call' | 'sms' | 'voicemail' | 'note';
  subject: string;
  body: string;

  // Related communication
  callEventId?: string;
  smsMessageId?: string;
  recordingId?: string;

  // Timestamps
  activityDate: Date;
  createdAt?: Date;

  // Agent info
  agentId?: string;
  agentName?: string;
}

export interface AMSAttachment {
  id?: string;
  contactId: string;
  noteId?: string;

  fileName: string;
  mimeType: string;
  fileSizeBytes: number;

  // Source
  sourceType: 'recording' | 'transcription' | 'document';
  sourceId?: string;

  // Storage
  storageUrl?: string;
  content?: Buffer;
}

// ============================================
// Provider Enums
// ============================================

export type VoIPProvider = 'zoom' | 'goto';

export type AMSProvider =
  | 'applied_epic'
  | 'hawksoft'
  | 'ams360'
  | 'ezlynx';

// ============================================
// Tenant & Configuration Types
// ============================================

export interface Tenant {
  id: string;
  name: string;

  // VoIP configuration
  voipProvider: VoIPProvider;
  voipCredentials: EncryptedCredentials;

  // AMS configurations (can have multiple)
  amsConfigurations: AMSConfiguration[];

  // Settings
  settings: TenantSettings;

  // Status
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface AMSConfiguration {
  provider: AMSProvider;
  credentials: EncryptedCredentials;
  isActive: boolean;
  isPrimary: boolean;
  settings?: Record<string, unknown>;
}

export interface EncryptedCredentials {
  secretId: string;      // Reference to AWS Secrets Manager
  version?: string;
}

export interface TenantSettings {
  // Screen pop
  screenPopEnabled: boolean;
  screenPopDelayMs: number;

  // Recording
  recordingEnabled: boolean;
  recordingRetentionDays: number;
  transcriptionEnabled: boolean;

  // SMS
  smsEnabled: boolean;
  smsAgencyNumber?: string;

  // AMS sync
  autoLogCalls: boolean;
  autoLogSms: boolean;
  autoAttachRecordings: boolean;
  autoAttachTranscriptions: boolean;
}

// ============================================
// Event Types (for message queue)
// ============================================

export interface BaseEvent {
  id: string;
  type: string;
  tenantId: string;
  timestamp: Date;
  metadata?: Record<string, unknown>;
}

export interface CallEvent extends BaseEvent {
  type: 'call.started' | 'call.ringing' | 'call.answered' | 'call.ended' | 'call.missed';
  payload: CanonicalCallEvent;
}

export interface RecordingEvent extends BaseEvent {
  type: 'recording.available' | 'recording.downloaded' | 'recording.processed';
  payload: CanonicalRecording;
}

export interface SMSEvent extends BaseEvent {
  type: 'sms.received' | 'sms.sent' | 'sms.delivered' | 'sms.failed';
  payload: CanonicalSMSMessage;
}

export interface ContactMatchEvent extends BaseEvent {
  type: 'contact.matched' | 'contact.not_found';
  payload: {
    phoneNumber: string;
    callEventId?: string;
    smsMessageId?: string;
    matches: CanonicalContact[];
  };
}

export type MiddlewareEvent = CallEvent | RecordingEvent | SMSEvent | ContactMatchEvent;

// ============================================
// API Response Types
// ============================================

export interface ScreenPopData {
  callEventId: string;
  phoneNumber: string;
  direction: 'inbound' | 'outbound';
  contacts: CanonicalContact[];
  timestamp: Date;
}

export interface ContactLookupResult {
  found: boolean;
  contacts: CanonicalContact[];
  searchedSystems: AMSProvider[];
  timing: {
    totalMs: number;
    bySystem: Record<AMSProvider, number>;
  };
}

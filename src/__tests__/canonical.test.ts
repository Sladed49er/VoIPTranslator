import {
  CanonicalContact,
  CanonicalCallEvent,
  CanonicalSMSMessage,
  CanonicalRecording,
  CanonicalTranscription,
  AMSActivityNote,
  Tenant,
  ScreenPopData,
  ContactLookupResult,
  VoIPProvider,
  AMSProvider,
  CallStatus,
  SMSStatus,
  RecordingStatus,
  TranscriptionStatus,
} from '../models/canonical';

describe('Canonical Models', () => {
  describe('CanonicalContact', () => {
    it('should accept a valid contact', () => {
      const contact: CanonicalContact = {
        id: '123',
        sourceSystem: 'applied_epic',
        sourceId: 'EPIC-001',
        firstName: 'John',
        lastName: 'Doe',
        fullName: 'John Doe',
        companyName: 'Acme Corp',
        phoneNumbers: [
          { number: '+15551234567', type: 'mobile', isPrimary: true },
          { number: '+15559876543', type: 'work', isPrimary: false, label: 'Main Office' },
        ],
        emails: ['john@acme.com'],
        policyNumbers: ['POL-001', 'POL-002'],
        accountNumber: 'ACC-123',
        clientType: 'commercial',
        createdAt: new Date(),
        updatedAt: new Date(),
        lastContactedAt: new Date(),
      };

      expect(contact.id).toBe('123');
      expect(contact.phoneNumbers).toHaveLength(2);
      expect(contact.clientType).toBe('commercial');
    });

    it('should accept minimal contact', () => {
      const contact: CanonicalContact = {
        id: '456',
        sourceSystem: 'hawksoft',
        sourceId: 'HS-001',
        phoneNumbers: [],
        emails: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      expect(contact.firstName).toBeUndefined();
      expect(contact.phoneNumbers).toHaveLength(0);
    });
  });

  describe('CanonicalCallEvent', () => {
    it('should accept all call statuses', () => {
      const statuses: CallStatus[] = [
        'ringing',
        'in_progress',
        'completed',
        'missed',
        'voicemail',
        'cancelled',
        'failed',
      ];

      statuses.forEach((status) => {
        const call: CanonicalCallEvent = {
          id: '123',
          provider: 'zoom',
          providerId: 'ZOOM-123',
          direction: 'inbound',
          status,
          fromNumber: '+15551234567',
          toNumber: '+15559876543',
          startTime: new Date(),
        };

        expect(call.status).toBe(status);
      });
    });

    it('should accept complete call event', () => {
      const call: CanonicalCallEvent = {
        id: '123',
        provider: 'goto',
        providerId: 'GOTO-123',
        direction: 'outbound',
        status: 'completed',
        fromNumber: '+15551234567',
        toNumber: '+15559876543',
        agentId: 'AGENT-001',
        agentName: 'Agent Smith',
        agentExtension: '1234',
        startTime: new Date(),
        endTime: new Date(),
        duration: 300,
        ringDuration: 5,
        recordingId: 'REC-001',
        transcriptionId: 'TRANS-001',
        matchedContactId: 'CONTACT-001',
        matchedContactSource: 'applied_epic',
        queueName: 'Support',
        dispositionCode: 'RESOLVED',
        notes: 'Customer inquiry resolved',
      };

      expect(call.duration).toBe(300);
      expect(call.matchedContactSource).toBe('applied_epic');
    });
  });

  describe('CanonicalSMSMessage', () => {
    it('should accept all SMS statuses', () => {
      const statuses: SMSStatus[] = ['pending', 'sent', 'delivered', 'failed', 'received'];

      statuses.forEach((status) => {
        const sms: CanonicalSMSMessage = {
          id: '123',
          provider: 'zoom',
          providerId: 'SMS-123',
          direction: 'outbound',
          fromNumber: '+15551234567',
          toNumber: '+15559876543',
          body: 'Test message',
          status,
          sentAt: new Date(),
        };

        expect(sms.status).toBe(status);
      });
    });

    it('should accept SMS with media', () => {
      const sms: CanonicalSMSMessage = {
        id: '123',
        provider: 'goto',
        providerId: 'SMS-456',
        direction: 'inbound',
        fromNumber: '+15551234567',
        toNumber: '+15559876543',
        body: 'Check out this document',
        mediaUrls: ['https://example.com/doc.pdf', 'https://example.com/image.jpg'],
        status: 'received',
        sentAt: new Date(),
        matchedContactId: 'CONTACT-001',
        matchedContactSource: 'hawksoft',
        agentId: 'AGENT-001',
      };

      expect(sms.mediaUrls).toHaveLength(2);
    });
  });

  describe('CanonicalRecording', () => {
    it('should accept all recording statuses', () => {
      const statuses: RecordingStatus[] = [
        'pending',
        'downloading',
        'downloaded',
        'processing',
        'completed',
        'failed',
      ];

      statuses.forEach((status) => {
        const recording: CanonicalRecording = {
          id: '123',
          provider: 'zoom',
          providerId: 'REC-123',
          callEventId: 'CALL-123',
          storageProvider: 's3',
          storagePath: 's3://bucket/path',
          durationSeconds: 300,
          fileSizeBytes: 1500000,
          mimeType: 'audio/mpeg',
          status,
          recordedAt: new Date(),
        };

        expect(recording.status).toBe(status);
      });
    });
  });

  describe('CanonicalTranscription', () => {
    it('should accept transcription with segments', () => {
      const transcription: CanonicalTranscription = {
        id: '123',
        recordingId: 'REC-123',
        provider: 'zoom',
        providerId: 'TRANS-123',
        text: 'Hello, how can I help you today?',
        segments: [
          { startTime: 0, endTime: 2.5, text: 'Hello,', speaker: 'Agent', confidence: 0.95 },
          { startTime: 2.5, endTime: 5, text: 'how can I help you today?', speaker: 'Agent', confidence: 0.92 },
        ],
        language: 'en',
        confidence: 0.93,
        status: 'completed',
        processedAt: new Date(),
      };

      expect(transcription.segments).toHaveLength(2);
      expect(transcription.confidence).toBe(0.93);
    });
  });

  describe('AMSActivityNote', () => {
    it('should accept activity notes of different types', () => {
      const types: AMSActivityNote['type'][] = ['call', 'sms', 'voicemail', 'note'];

      types.forEach((type) => {
        const note: AMSActivityNote = {
          contactId: 'CONTACT-001',
          type,
          subject: 'Test Note',
          body: 'Note content',
          activityDate: new Date(),
        };

        expect(note.type).toBe(type);
      });
    });
  });

  describe('Tenant', () => {
    it('should accept complete tenant configuration', () => {
      const tenant: Tenant = {
        id: 'TENANT-001',
        name: 'Acme Insurance Agency',
        voipProvider: 'zoom',
        voipCredentials: { secretId: 'arn:aws:secretsmanager:...' },
        amsConfigurations: [
          {
            provider: 'applied_epic',
            credentials: { secretId: 'arn:aws:secretsmanager:...' },
            isActive: true,
            isPrimary: true,
          },
          {
            provider: 'hawksoft',
            credentials: { secretId: 'arn:aws:secretsmanager:...' },
            isActive: true,
            isPrimary: false,
            settings: { syncInterval: 3600 },
          },
        ],
        settings: {
          screenPopEnabled: true,
          screenPopDelayMs: 0,
          recordingEnabled: true,
          recordingRetentionDays: 90,
          transcriptionEnabled: true,
          smsEnabled: true,
          smsAgencyNumber: '+15551234567',
          autoLogCalls: true,
          autoLogSms: true,
          autoAttachRecordings: true,
          autoAttachTranscriptions: false,
        },
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      expect(tenant.amsConfigurations).toHaveLength(2);
      expect(tenant.settings.screenPopEnabled).toBe(true);
    });
  });

  describe('ScreenPopData', () => {
    it('should accept screen pop data', () => {
      const screenPop: ScreenPopData = {
        callEventId: 'CALL-123',
        phoneNumber: '+15551234567',
        direction: 'inbound',
        contacts: [
          {
            id: '1',
            sourceSystem: 'applied_epic',
            sourceId: 'EPIC-001',
            fullName: 'John Doe',
            phoneNumbers: [],
            emails: [],
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
        timestamp: new Date(),
      };

      expect(screenPop.contacts).toHaveLength(1);
    });
  });

  describe('ContactLookupResult', () => {
    it('should accept lookup result with timing', () => {
      const result: ContactLookupResult = {
        found: true,
        contacts: [],
        searchedSystems: ['applied_epic', 'hawksoft'],
        timing: {
          totalMs: 250,
          bySystem: {
            applied_epic: 120,
            hawksoft: 180,
            ams360: 0,
            ezlynx: 0,
          },
        },
      };

      expect(result.searchedSystems).toHaveLength(2);
      expect(result.timing.totalMs).toBe(250);
    });
  });

  describe('Provider types', () => {
    it('should accept valid VoIP providers', () => {
      const providers: VoIPProvider[] = ['zoom', 'goto'];
      expect(providers).toHaveLength(2);
    });

    it('should accept valid AMS providers', () => {
      const providers: AMSProvider[] = ['applied_epic', 'hawksoft', 'ams360', 'ezlynx'];
      expect(providers).toHaveLength(4);
    });
  });
});

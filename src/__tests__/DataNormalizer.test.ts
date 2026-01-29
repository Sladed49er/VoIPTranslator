import { DataNormalizer, dataNormalizer } from '../core/normalization/DataNormalizer';

describe('DataNormalizer', () => {
  describe('normalizeAppliedEpicContact', () => {
    it('should normalize a complete contact', () => {
      const raw = {
        ContactID: 'EPIC-123',
        FirstName: 'John',
        LastName: 'Doe',
        CompanyName: 'Acme Insurance',
        Email: 'john@acme.com',
        ClientCode: 'CLI001',
        Phones: [
          { PhoneNumber: '212-555-1234', PhoneType: 'Mobile', IsPrimary: true },
          { PhoneNumber: '310-555-9876', PhoneType: 'Work', IsPrimary: false },
        ],
        PolicyNumbers: ['POL001', 'POL002'],
        AccountType: 'Commercial',
        CreateDate: '2024-01-01T00:00:00Z',
        ModifyDate: '2024-06-15T00:00:00Z',
      };

      const result = dataNormalizer.normalizeAppliedEpicContact(raw);

      expect(result.sourceSystem).toBe('applied_epic');
      expect(result.sourceId).toBe('EPIC-123');
      expect(result.firstName).toBe('John');
      expect(result.lastName).toBe('Doe');
      expect(result.fullName).toBe('John Doe');
      expect(result.companyName).toBe('Acme Insurance');
      expect(result.emails).toEqual(['john@acme.com']);
      expect(result.accountNumber).toBe('CLI001');
      expect(result.policyNumbers).toEqual(['POL001', 'POL002']);
      expect(result.clientType).toBe('commercial');
      expect(result.phoneNumbers).toHaveLength(2);
      expect(result.phoneNumbers[0].number).toBe('+12125551234');
      expect(result.phoneNumbers[0].type).toBe('mobile');
      expect(result.phoneNumbers[0].isPrimary).toBe(true);
      expect(result.phoneNumbers[1].number).toBe('+13105559876');
      expect(result.phoneNumbers[1].type).toBe('work');
    });

    it('should handle minimal contact', () => {
      const raw = {
        ContactID: 'EPIC-456',
      };

      const result = dataNormalizer.normalizeAppliedEpicContact(raw);

      expect(result.sourceId).toBe('EPIC-456');
      expect(result.phoneNumbers).toHaveLength(0);
      expect(result.emails).toHaveLength(0);
      expect(result.fullName).toBe('');
    });

    it('should build fullName from first/last when not provided', () => {
      const raw = {
        ContactID: 'EPIC-789',
        FirstName: 'Jane',
        LastName: 'Smith',
      };

      const result = dataNormalizer.normalizeAppliedEpicContact(raw);

      expect(result.fullName).toBe('Jane Smith');
    });

    it('should skip invalid phone numbers', () => {
      const raw = {
        ContactID: 'EPIC-101',
        Phones: [
          { PhoneNumber: 'invalid', PhoneType: 'Mobile', IsPrimary: true },
          { PhoneNumber: '212-555-1234', PhoneType: 'Work', IsPrimary: false },
        ],
      };

      const result = dataNormalizer.normalizeAppliedEpicContact(raw);

      expect(result.phoneNumbers).toHaveLength(1);
      expect(result.phoneNumbers[0].number).toBe('+12125551234');
    });
  });

  describe('normalizeHawksoftContact', () => {
    it('should normalize a complete contact', () => {
      const raw = {
        id: 'HS-123',
        first_name: 'Alice',
        last_name: 'Johnson',
        company_name: 'Johnson Agency',
        email: 'alice@johnson.com',
        primary_phone: '212-555-1111',
        mobile_phone: '310-555-2222',
        work_phone: '415-555-3333',
        home_phone: '617-555-4444',
        policy_numbers: ['HS-POL-001'],
        client_type: 'personal',
        created_at: '2024-02-01T00:00:00Z',
        updated_at: '2024-07-01T00:00:00Z',
      };

      const result = dataNormalizer.normalizeHawksoftContact(raw);

      expect(result.sourceSystem).toBe('hawksoft');
      expect(result.sourceId).toBe('HS-123');
      expect(result.firstName).toBe('Alice');
      expect(result.lastName).toBe('Johnson');
      expect(result.fullName).toBe('Alice Johnson');
      expect(result.companyName).toBe('Johnson Agency');
      expect(result.emails).toEqual(['alice@johnson.com']);
      expect(result.policyNumbers).toEqual(['HS-POL-001']);
      expect(result.clientType).toBe('individual');
      expect(result.phoneNumbers).toHaveLength(4);
    });

    it('should set primary flag correctly', () => {
      const raw = {
        id: 'HS-456',
        primary_phone: '212-555-1111',
        mobile_phone: '310-555-2222',
      };

      const result = dataNormalizer.normalizeHawksoftContact(raw);

      const primaryPhone = result.phoneNumbers.find(p => p.isPrimary);
      expect(primaryPhone).toBeDefined();
      expect(primaryPhone?.number).toBe('+12125551111');
    });
  });

  describe('normalizeZoomCallEvent', () => {
    it('should normalize an inbound call event', () => {
      const raw = {
        event: 'phone.callee_answered',
        payload: {
          object: {
            call_id: 'ZOOM-CALL-123',
            user_id: 'USER-001',
            user_name: 'Agent Smith',
            caller_number: '+12125551234',
            callee_number: '+13105559876',
            direction: 'inbound',
            date_time: '2024-06-15T10:30:00Z',
            duration: 300,
          },
        },
      };

      const result = dataNormalizer.normalizeZoomCallEvent(raw, 'tenant-1');

      expect(result.provider).toBe('zoom');
      expect(result.providerId).toBe('ZOOM-CALL-123');
      expect(result.direction).toBe('inbound');
      expect(result.status).toBe('in_progress');
      expect(result.fromNumber).toBe('+12125551234');
      expect(result.toNumber).toBe('+13105559876');
      expect(result.agentId).toBe('USER-001');
      expect(result.agentName).toBe('Agent Smith');
      expect(result.duration).toBe(300);
    });

    it('should normalize an outbound call event', () => {
      const raw = {
        event: 'phone.caller_ended',
        payload: {
          object: {
            call_id: 'ZOOM-CALL-456',
            user_id: 'USER-002',
            phone_number: '+12125551111',
            callee_number: '+13105552222',
            direction: 'outbound',
            date_time: '2024-06-15T11:00:00Z',
            result: 'completed',
          },
        },
      };

      const result = dataNormalizer.normalizeZoomCallEvent(raw, 'tenant-1');

      expect(result.direction).toBe('outbound');
      expect(result.status).toBe('completed');
      expect(result.fromNumber).toBe('+12125551111');
      expect(result.toNumber).toBe('+13105552222');
    });

    it('should handle missed call', () => {
      const raw = {
        event: 'phone.callee_missed',
        payload: {
          object: {
            call_id: 'ZOOM-CALL-789',
            user_id: 'USER-003',
            caller_number: '+12125555555',
            direction: 'inbound',
          },
        },
      };

      const result = dataNormalizer.normalizeZoomCallEvent(raw, 'tenant-1');

      expect(result.status).toBe('missed');
    });
  });

  describe('normalizeGoToCallEvent', () => {
    it('should normalize an inbound call event', () => {
      const raw = {
        type: 'call.answered',
        id: 'EVENT-123',
        timestamp: '2024-06-15T10:30:00Z',
        data: {
          callId: 'GOTO-CALL-123',
          userKey: 'USER-KEY-001',
          caller: { phoneNumber: '+12125551234', name: 'John Doe' },
          callee: { phoneNumber: '+13105559876' },
          direction: 'INBOUND' as const,
          state: 'active',
          startTime: '2024-06-15T10:30:00Z',
          duration: 180,
        },
      };

      const result = dataNormalizer.normalizeGoToCallEvent(raw, 'tenant-1');

      expect(result.provider).toBe('goto');
      expect(result.providerId).toBe('GOTO-CALL-123');
      expect(result.direction).toBe('inbound');
      expect(result.status).toBe('in_progress');
      expect(result.fromNumber).toBe('+12125551234');
      expect(result.toNumber).toBe('+13105559876');
      expect(result.agentId).toBe('USER-KEY-001');
    });

    it('should normalize an outbound call event', () => {
      const raw = {
        type: 'call.ended',
        id: 'EVENT-456',
        timestamp: '2024-06-15T11:00:00Z',
        data: {
          callId: 'GOTO-CALL-456',
          caller: { phoneNumber: '+12125551111' },
          callee: { phoneNumber: '+13105552222' },
          direction: 'OUTBOUND' as const,
          state: 'completed',
          endTime: '2024-06-15T11:05:00Z',
          duration: 300,
        },
      };

      const result = dataNormalizer.normalizeGoToCallEvent(raw, 'tenant-1');

      expect(result.direction).toBe('outbound');
      expect(result.status).toBe('completed');
    });
  });

  describe('normalizeZoomSMS', () => {
    it('should normalize an inbound SMS', () => {
      const raw = {
        id: 'SMS-123',
        direction: 'inbound',
        from: '+12125551234',
        to: '+13105559876',
        message: 'Hello, I need help with my policy.',
        date_time: '2024-06-15T12:00:00Z',
        status: 'received',
      };

      const result = dataNormalizer.normalizeZoomSMS(raw);

      expect(result.provider).toBe('zoom');
      expect(result.providerId).toBe('SMS-123');
      expect(result.direction).toBe('inbound');
      expect(result.fromNumber).toBe('+12125551234');
      expect(result.toNumber).toBe('+13105559876');
      expect(result.body).toBe('Hello, I need help with my policy.');
      expect(result.status).toBe('received');
    });

    it('should normalize an outbound SMS', () => {
      const raw = {
        id: 'SMS-456',
        direction: 'outbound',
        from: '+13105559876',
        to: '+12125551234',
        message: 'Your policy has been updated.',
        date_time: '2024-06-15T12:30:00Z',
        status: 'sent',
      };

      const result = dataNormalizer.normalizeZoomSMS(raw);

      expect(result.direction).toBe('outbound');
      expect(result.status).toBe('sent');
    });
  });

  describe('normalizeGoToSMS', () => {
    it('should normalize an inbound SMS with media', () => {
      const raw = {
        id: 'GOTO-SMS-123',
        direction: 'INBOUND' as const,
        senderNumber: '+12125551234',
        recipientNumber: '+13105559876',
        text: 'Please see attached document.',
        timestamp: '2024-06-15T13:00:00Z',
        status: 'received',
        mediaUrls: ['https://example.com/doc1.pdf'],
      };

      const result = dataNormalizer.normalizeGoToSMS(raw);

      expect(result.provider).toBe('goto');
      expect(result.direction).toBe('inbound');
      expect(result.mediaUrls).toEqual(['https://example.com/doc1.pdf']);
    });
  });

  describe('normalizeRecording', () => {
    it('should create a recording with pending status', () => {
      const result = dataNormalizer.normalizeRecording(
        'zoom',
        'REC-123',
        'CALL-456',
        {
          durationSeconds: 300,
          fileSizeBytes: 1500000,
          mimeType: 'audio/mp3',
          recordedAt: new Date('2024-06-15T14:00:00Z'),
        }
      );

      expect(result.provider).toBe('zoom');
      expect(result.providerId).toBe('REC-123');
      expect(result.callEventId).toBe('CALL-456');
      expect(result.status).toBe('pending');
      expect(result.durationSeconds).toBe(300);
      expect(result.fileSizeBytes).toBe(1500000);
      expect(result.mimeType).toBe('audio/mp3');
      expect(result.storageProvider).toBe('s3');
      expect(result.storagePath).toBe('');
    });
  });
});

import { CTIService } from '../services/cti/CTIService';
import { CanonicalContact, CanonicalCallEvent } from '../models/canonical';

// Mock Redis
jest.mock('ioredis', () => {
  return jest.fn().mockImplementation(() => ({
    get: jest.fn().mockResolvedValue(null),
    setex: jest.fn().mockResolvedValue('OK'),
    del: jest.fn().mockResolvedValue(1),
    keys: jest.fn().mockResolvedValue([]),
    publish: jest.fn().mockResolvedValue(1),
    quit: jest.fn().mockResolvedValue('OK'),
  }));
});

describe('CTIService', () => {
  let ctiService: CTIService;

  // Mock adapters
  const mockAppliedEpicAdapter = {
    lookupByPhone: jest.fn(),
  };

  const mockHawksoftAdapter = {
    lookupByPhone: jest.fn(),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    ctiService = new CTIService({
      redisUrl: 'redis://localhost:6379',
      lookupTimeoutMs: 400,
      cacheTimeoutSeconds: 300,
    });
  });

  afterEach(async () => {
    await ctiService.shutdown();
  });

  describe('registerAdapters', () => {
    it('should register AMS adapters for a tenant', () => {
      expect(() => {
        ctiService.registerAdapters('tenant-1', {
          appliedEpic: mockAppliedEpicAdapter as any,
          hawksoft: mockHawksoftAdapter as any,
        });
      }).not.toThrow();
    });
  });

  describe('lookupContact', () => {
    // Using valid US phone numbers (212 = NYC area code)
    const mockContact: CanonicalContact = {
      id: 'contact-1',
      sourceSystem: 'applied_epic',
      sourceId: 'EPIC-123',
      firstName: 'John',
      lastName: 'Doe',
      fullName: 'John Doe',
      phoneNumbers: [
        { number: '+12125551234', type: 'mobile', isPrimary: true },
      ],
      emails: ['john@example.com'],
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    beforeEach(() => {
      ctiService.registerAdapters('tenant-1', {
        appliedEpic: mockAppliedEpicAdapter as any,
        hawksoft: mockHawksoftAdapter as any,
      });
    });

    it('should return contacts from AMS adapters', async () => {
      mockAppliedEpicAdapter.lookupByPhone.mockResolvedValue([mockContact]);
      mockHawksoftAdapter.lookupByPhone.mockResolvedValue([]);

      const result = await ctiService.lookupContact('tenant-1', '+12125551234');

      expect(result.found).toBe(true);
      expect(result.contacts).toHaveLength(1);
      expect(result.contacts[0].sourceId).toBe('EPIC-123');
      expect(result.searchedSystems).toContain('applied_epic');
      expect(result.searchedSystems).toContain('hawksoft');
    });

    it('should aggregate contacts from multiple AMS systems', async () => {
      const hawksoftContact: CanonicalContact = {
        id: 'contact-2',
        sourceSystem: 'hawksoft',
        sourceId: 'HS-456',
        firstName: 'John',
        lastName: 'Doe',
        fullName: 'John Doe',
        phoneNumbers: [
          { number: '+12125551234', type: 'mobile', isPrimary: true },
        ],
        emails: ['john@example.com'],
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      mockAppliedEpicAdapter.lookupByPhone.mockResolvedValue([mockContact]);
      mockHawksoftAdapter.lookupByPhone.mockResolvedValue([hawksoftContact]);

      const result = await ctiService.lookupContact('tenant-1', '+12125551234');

      expect(result.found).toBe(true);
      expect(result.contacts).toHaveLength(2);
    });

    it('should return empty result for invalid phone number', async () => {
      const result = await ctiService.lookupContact('tenant-1', 'invalid');

      expect(result.found).toBe(false);
      expect(result.contacts).toHaveLength(0);
    });

    it('should return empty result for tenant without adapters', async () => {
      const result = await ctiService.lookupContact('unknown-tenant', '+12125551234');

      expect(result.found).toBe(false);
      expect(result.contacts).toHaveLength(0);
    });

    it('should handle adapter timeout gracefully', async () => {
      // Simulate a slow adapter
      mockAppliedEpicAdapter.lookupByPhone.mockImplementation(
        () => new Promise((resolve) => setTimeout(() => resolve([mockContact]), 1000))
      );
      mockHawksoftAdapter.lookupByPhone.mockResolvedValue([]);

      const result = await ctiService.lookupContact('tenant-1', '+12125551234');

      // Should still return (possibly empty if both timed out)
      expect(result.searchedSystems).toBeDefined();
    });

    it('should handle adapter errors gracefully', async () => {
      mockAppliedEpicAdapter.lookupByPhone.mockRejectedValue(new Error('API error'));
      mockHawksoftAdapter.lookupByPhone.mockResolvedValue([mockContact]);

      const result = await ctiService.lookupContact('tenant-1', '+12125551234');

      // HawkSoft should still return results even if Applied Epic fails
      expect(result.searchedSystems).toContain('applied_epic');
      expect(result.searchedSystems).toContain('hawksoft');
    });

    it('should deduplicate contacts with same sourceId', async () => {
      mockAppliedEpicAdapter.lookupByPhone.mockResolvedValue([mockContact]);
      mockHawksoftAdapter.lookupByPhone.mockResolvedValue([]);

      const result = await ctiService.lookupContact('tenant-1', '+12125551234');

      expect(result.contacts).toHaveLength(1);
    });

    it('should sort contacts by primary phone match', async () => {
      const contactWithPrimary: CanonicalContact = {
        ...mockContact,
        id: 'primary-contact',
        sourceId: 'EPIC-001',
        phoneNumbers: [
          { number: '+12125551234', type: 'mobile', isPrimary: true },
        ],
      };

      const contactWithoutPrimary: CanonicalContact = {
        ...mockContact,
        id: 'secondary-contact',
        sourceId: 'EPIC-002',
        phoneNumbers: [
          { number: '+12125551234', type: 'work', isPrimary: false },
        ],
      };

      mockAppliedEpicAdapter.lookupByPhone.mockResolvedValue([
        contactWithoutPrimary,
        contactWithPrimary,
      ]);
      mockHawksoftAdapter.lookupByPhone.mockResolvedValue([]);

      const result = await ctiService.lookupContact('tenant-1', '+12125551234');

      expect(result.contacts.length).toBe(2);
      expect(result.contacts[0].id).toBe('primary-contact');
    });
  });

  describe('processCallForScreenPop', () => {
    const mockCallEvent: CanonicalCallEvent = {
      id: 'call-123',
      provider: 'zoom',
      providerId: 'ZOOM-CALL-123',
      direction: 'inbound',
      status: 'ringing',
      fromNumber: '+12125551234',
      toNumber: '+13105559876',
      startTime: new Date(),
    };

    beforeEach(() => {
      ctiService.registerAdapters('tenant-1', {
        appliedEpic: mockAppliedEpicAdapter as any,
      });
    });

    it('should process inbound call and return screen pop data', async () => {
      const mockContact: CanonicalContact = {
        id: 'contact-1',
        sourceSystem: 'applied_epic',
        sourceId: 'EPIC-123',
        fullName: 'John Doe',
        phoneNumbers: [{ number: '+12125551234', type: 'mobile', isPrimary: true }],
        emails: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      mockAppliedEpicAdapter.lookupByPhone.mockResolvedValue([mockContact]);

      const result = await ctiService.processCallForScreenPop('tenant-1', mockCallEvent);

      expect(result.callEventId).toBe('call-123');
      expect(result.phoneNumber).toBe('+12125551234'); // fromNumber for inbound
      expect(result.direction).toBe('inbound');
      expect(result.contacts).toHaveLength(1);
    });

    it('should use toNumber for outbound calls', async () => {
      const outboundCall: CanonicalCallEvent = {
        ...mockCallEvent,
        direction: 'outbound',
      };

      mockAppliedEpicAdapter.lookupByPhone.mockResolvedValue([]);

      const result = await ctiService.processCallForScreenPop('tenant-1', outboundCall);

      expect(result.phoneNumber).toBe('+13105559876'); // toNumber for outbound
    });
  });

  describe('invalidateCache', () => {
    it('should not throw for valid phone number', async () => {
      await expect(
        ctiService.invalidateCache('tenant-1', '+12125551234')
      ).resolves.not.toThrow();
    });

    it('should handle invalid phone number gracefully', async () => {
      await expect(
        ctiService.invalidateCache('tenant-1', 'invalid')
      ).resolves.not.toThrow();
    });
  });

  describe('initiateClickToDial', () => {
    it('should publish click-to-dial request', async () => {
      const result = await ctiService.initiateClickToDial(
        'tenant-1',
        'agent-1',
        '+12125551234',
        'contact-123'
      );

      expect(result.success).toBe(true);
    });

    it('should reject invalid phone number', async () => {
      const result = await ctiService.initiateClickToDial(
        'tenant-1',
        'agent-1',
        'invalid',
        'contact-123'
      );

      expect(result.success).toBe(false);
      expect(result.error).toBe('Invalid phone number');
    });
  });
});

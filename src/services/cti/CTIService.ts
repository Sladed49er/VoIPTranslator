/**
 * CTI Service - Screen Pop Orchestration
 * Handles contact lookup across AMS platforms and delivers real-time screen pop data
 */

import Redis from 'ioredis';
import {
  CanonicalCallEvent,
  CanonicalContact,
  ContactLookupResult,
  ScreenPopData,
  AMSProvider,
  Tenant,
} from '../../models/canonical';
import { AppliedEpicAdapter } from '../../adapters/ams/epic/AppliedEpicAdapter';
import { HawksoftAdapter } from '../../adapters/ams/hawksoft/HawksoftAdapter';
import { AMS360Adapter } from '../../adapters/ams/ams360/AMS360Adapter';
import { EZLynxAdapter } from '../../adapters/ams/ezlynx/EZLynxAdapter';
import { phoneNormalizer } from '../../core/normalization/PhoneNormalizer';
import { logger } from '../../config/logger';

// ============================================
// Types
// ============================================

export interface CTIServiceConfig {
  redisUrl: string;
  lookupTimeoutMs?: number;
  cacheTimeoutSeconds?: number;
}

interface AMSAdapters {
  appliedEpic?: AppliedEpicAdapter;
  hawksoft?: HawksoftAdapter;
  ams360?: AMS360Adapter;
  ezlynx?: EZLynxAdapter;
}

// ============================================
// Service
// ============================================

export class CTIService {
  private redis: Redis;
  private tenantAdapters: Map<string, AMSAdapters> = new Map();
  private lookupTimeoutMs: number;
  private cacheTimeoutSeconds: number;

  // Performance target: 500ms for screen pop
  private readonly TARGET_LATENCY_MS = 500;

  constructor(config: CTIServiceConfig) {
    this.redis = new Redis(config.redisUrl);
    this.lookupTimeoutMs = config.lookupTimeoutMs || 400; // Leave room for publishing
    this.cacheTimeoutSeconds = config.cacheTimeoutSeconds || 300; // 5 minutes
  }

  // ============================================
  // Adapter Registration
  // ============================================

  registerAdapters(tenantId: string, adapters: AMSAdapters): void {
    this.tenantAdapters.set(tenantId, adapters);
    logger.info('Registered AMS adapters for tenant', {
      tenantId,
      adapters: Object.keys(adapters).filter((k) => adapters[k as keyof AMSAdapters]),
    });
  }

  // ============================================
  // Screen Pop Processing
  // ============================================

  async processCallForScreenPop(
    tenantId: string,
    callEvent: CanonicalCallEvent
  ): Promise<ScreenPopData> {
    const startTime = Date.now();

    // Determine which phone number to look up
    const phoneNumber =
      callEvent.direction === 'inbound'
        ? callEvent.fromNumber
        : callEvent.toNumber;

    logger.info('Processing call for screen pop', {
      tenantId,
      callId: callEvent.id,
      phoneNumber,
      direction: callEvent.direction,
    });

    // Look up contacts
    const lookupResult = await this.lookupContact(tenantId, phoneNumber);

    const screenPopData: ScreenPopData = {
      callEventId: callEvent.id,
      phoneNumber,
      direction: callEvent.direction,
      contacts: lookupResult.contacts,
      timestamp: new Date(),
    };

    // Publish to Redis for WebSocket delivery
    await this.publishScreenPop(tenantId, screenPopData);

    const elapsed = Date.now() - startTime;
    logger.info('Screen pop processed', {
      tenantId,
      callId: callEvent.id,
      contactsFound: lookupResult.contacts.length,
      elapsedMs: elapsed,
      withinTarget: elapsed <= this.TARGET_LATENCY_MS,
    });

    return screenPopData;
  }

  // ============================================
  // Contact Lookup
  // ============================================

  async lookupContact(
    tenantId: string,
    phoneNumber: string
  ): Promise<ContactLookupResult> {
    const startTime = Date.now();

    // Normalize phone number
    const normalized = phoneNormalizer.normalizeOrNull(phoneNumber);
    if (!normalized) {
      return {
        found: false,
        contacts: [],
        searchedSystems: [],
        timing: { totalMs: Date.now() - startTime, bySystem: {} as Record<AMSProvider, number> },
      };
    }

    // Check cache first
    const cached = await this.getCachedLookup(tenantId, normalized);
    if (cached) {
      logger.debug('Contact lookup cache hit', { tenantId, phoneNumber });
      return {
        ...cached,
        timing: { totalMs: Date.now() - startTime, bySystem: {} as Record<AMSProvider, number> },
      };
    }

    // Get adapters for tenant
    const adapters = this.tenantAdapters.get(tenantId);
    if (!adapters) {
      logger.warn('No AMS adapters configured for tenant', { tenantId });
      return {
        found: false,
        contacts: [],
        searchedSystems: [],
        timing: { totalMs: Date.now() - startTime, bySystem: {} as Record<AMSProvider, number> },
      };
    }

    // Query all AMS platforms in parallel with timeout
    const lookupPromises = this.buildLookupPromises(adapters, normalized);
    const results = await this.executeLookupWithTimeout(lookupPromises);

    // Aggregate results
    const contacts: CanonicalContact[] = [];
    const searchedSystems: AMSProvider[] = [];
    const timing: Record<AMSProvider, number> = {} as Record<AMSProvider, number>;

    for (const result of results) {
      searchedSystems.push(result.system);
      timing[result.system] = result.elapsedMs;

      if (result.success && result.contacts) {
        contacts.push(...result.contacts);
      }
    }

    // Deduplicate contacts by sourceId
    const uniqueContacts = this.deduplicateContacts(contacts);

    // Sort by relevance (primary phone match first)
    const sortedContacts = this.sortContactsByRelevance(uniqueContacts, normalized);

    const lookupResult: ContactLookupResult = {
      found: sortedContacts.length > 0,
      contacts: sortedContacts,
      searchedSystems,
      timing: {
        totalMs: Date.now() - startTime,
        bySystem: timing,
      },
    };

    // Cache the result
    await this.cacheLookup(tenantId, normalized, lookupResult);

    return lookupResult;
  }

  private buildLookupPromises(
    adapters: AMSAdapters,
    phoneNumber: string
  ): Array<{
    system: AMSProvider;
    promise: Promise<CanonicalContact[]>;
  }> {
    const promises: Array<{
      system: AMSProvider;
      promise: Promise<CanonicalContact[]>;
    }> = [];

    if (adapters.appliedEpic) {
      promises.push({
        system: 'applied_epic',
        promise: adapters.appliedEpic.lookupByPhone(phoneNumber),
      });
    }

    if (adapters.hawksoft) {
      promises.push({
        system: 'hawksoft',
        promise: adapters.hawksoft.lookupByPhone(phoneNumber),
      });
    }

    if (adapters.ams360) {
      promises.push({
        system: 'ams360',
        promise: adapters.ams360.lookupByPhone(phoneNumber),
      });
    }

    if (adapters.ezlynx) {
      promises.push({
        system: 'ezlynx',
        promise: adapters.ezlynx.lookupByPhone(phoneNumber),
      });
    }

    return promises;
  }

  private async executeLookupWithTimeout(
    lookupPromises: Array<{
      system: AMSProvider;
      promise: Promise<CanonicalContact[]>;
    }>
  ): Promise<
    Array<{
      system: AMSProvider;
      success: boolean;
      contacts?: CanonicalContact[];
      error?: string;
      elapsedMs: number;
    }>
  > {
    const wrappedPromises = lookupPromises.map(async ({ system, promise }) => {
      const startTime = Date.now();

      try {
        const contacts = await Promise.race([
          promise,
          this.createTimeout(this.lookupTimeoutMs),
        ]);

        return {
          system,
          success: true,
          contacts: contacts as CanonicalContact[],
          elapsedMs: Date.now() - startTime,
        };
      } catch (error) {
        const elapsed = Date.now() - startTime;
        logger.warn('AMS lookup failed', {
          system,
          error: error instanceof Error ? error.message : 'Unknown error',
          elapsedMs: elapsed,
        });

        return {
          system,
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
          elapsedMs: elapsed,
        };
      }
    });

    return Promise.all(wrappedPromises);
  }

  private createTimeout(ms: number): Promise<never> {
    return new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Lookup timeout')), ms)
    );
  }

  private deduplicateContacts(contacts: CanonicalContact[]): CanonicalContact[] {
    const seen = new Map<string, CanonicalContact>();

    for (const contact of contacts) {
      const key = `${contact.sourceSystem}:${contact.sourceId}`;
      if (!seen.has(key)) {
        seen.set(key, contact);
      }
    }

    return Array.from(seen.values());
  }

  private sortContactsByRelevance(
    contacts: CanonicalContact[],
    phoneNumber: string
  ): CanonicalContact[] {
    return contacts.sort((a, b) => {
      // Primary phone match scores higher
      const aHasPrimary = a.phoneNumbers.some(
        (p) => p.isPrimary && p.number === phoneNumber
      );
      const bHasPrimary = b.phoneNumbers.some(
        (p) => p.isPrimary && p.number === phoneNumber
      );

      if (aHasPrimary && !bHasPrimary) return -1;
      if (!aHasPrimary && bHasPrimary) return 1;

      // More recent contact activity scores higher
      const aLastContact = a.lastContactedAt?.getTime() || 0;
      const bLastContact = b.lastContactedAt?.getTime() || 0;

      return bLastContact - aLastContact;
    });
  }

  // ============================================
  // Caching
  // ============================================

  private async getCachedLookup(
    tenantId: string,
    phoneNumber: string
  ): Promise<Omit<ContactLookupResult, 'timing'> | null> {
    const key = this.buildCacheKey(tenantId, phoneNumber);
    const cached = await this.redis.get(key);

    if (!cached) return null;

    try {
      return JSON.parse(cached);
    } catch {
      return null;
    }
  }

  private async cacheLookup(
    tenantId: string,
    phoneNumber: string,
    result: ContactLookupResult
  ): Promise<void> {
    const key = this.buildCacheKey(tenantId, phoneNumber);
    const value = JSON.stringify({
      found: result.found,
      contacts: result.contacts,
      searchedSystems: result.searchedSystems,
    });

    await this.redis.setex(key, this.cacheTimeoutSeconds, value);
  }

  async invalidateCache(tenantId: string, phoneNumber: string): Promise<void> {
    const normalized = phoneNormalizer.normalizeOrNull(phoneNumber);
    if (normalized) {
      const key = this.buildCacheKey(tenantId, normalized);
      await this.redis.del(key);
    }
  }

  async invalidateTenantCache(tenantId: string): Promise<void> {
    const pattern = `cti:lookup:${tenantId}:*`;
    const keys = await this.redis.keys(pattern);
    if (keys.length > 0) {
      await this.redis.del(...keys);
    }
  }

  private buildCacheKey(tenantId: string, phoneNumber: string): string {
    return `cti:lookup:${tenantId}:${phoneNumber}`;
  }

  // ============================================
  // Screen Pop Publishing
  // ============================================

  private async publishScreenPop(
    tenantId: string,
    data: ScreenPopData
  ): Promise<void> {
    const channel = `screenpop:${tenantId}`;
    await this.redis.publish(channel, JSON.stringify(data));
  }

  // ============================================
  // Click-to-Dial
  // ============================================

  async initiateClickToDial(
    tenantId: string,
    agentId: string,
    phoneNumber: string,
    contactId?: string
  ): Promise<{ success: boolean; callId?: string; error?: string }> {
    const normalized = phoneNormalizer.normalizeOrNull(phoneNumber);
    if (!normalized) {
      return { success: false, error: 'Invalid phone number' };
    }

    // Publish click-to-dial request
    const channel = `clicktodial:${tenantId}`;
    await this.redis.publish(
      channel,
      JSON.stringify({
        agentId,
        phoneNumber: normalized,
        contactId,
        timestamp: new Date().toISOString(),
      })
    );

    return { success: true };
  }

  // ============================================
  // Cleanup
  // ============================================

  async shutdown(): Promise<void> {
    await this.redis.quit();
  }
}

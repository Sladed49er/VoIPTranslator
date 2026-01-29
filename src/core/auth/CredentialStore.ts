/**
 * Credential Store - Manages secure storage and retrieval of credentials
 * using AWS Secrets Manager with per-tenant isolation
 */

import {
  SecretsManagerClient,
  GetSecretValueCommand,
  CreateSecretCommand,
  UpdateSecretCommand,
  DeleteSecretCommand,
  DescribeSecretCommand,
} from '@aws-sdk/client-secrets-manager';
import { VoIPProvider, AMSProvider } from '../../models/canonical';
import { logger } from '../../config/logger';

// ============================================
// Credential Types
// ============================================

export interface ZoomCredentials {
  accountId: string;
  clientId: string;
  clientSecret: string;
  webhookSecretToken?: string;
}

export interface GoToCredentials {
  clientId: string;
  clientSecret: string;
  refreshToken?: string;
  accessToken?: string;
  tokenExpiresAt?: string;
}

export interface AppliedEpicCredentials {
  clientId: string;
  clientSecret: string;
  baseUrl: string;
  agencyCode?: string;
}

export interface HawksoftCredentials {
  apiKey: string;
  partnerId: string;
  baseUrl: string;
}

export interface AMS360Credentials {
  clientId: string;
  clientSecret: string;
  wsapiUsername: string;
  wsapiPassword: string;
  baseUrl: string;
}

export interface EZLynxCredentials {
  apiKey: string;
  apiSecret: string;
  agencyId: string;
  baseUrl: string;
}

export type VoIPCredentials = ZoomCredentials | GoToCredentials;
export type AMSCredentials =
  | AppliedEpicCredentials
  | HawksoftCredentials
  | AMS360Credentials
  | EZLynxCredentials;

// ============================================
// Credential Store
// ============================================

export class CredentialStore {
  private client: SecretsManagerClient;
  private secretPrefix: string;
  private cache: Map<string, { value: unknown; expiresAt: number }> = new Map();
  private cacheTtlMs: number = 5 * 60 * 1000; // 5 minutes

  constructor(region: string = 'us-east-1', secretPrefix: string = 'voip-middleware') {
    this.client = new SecretsManagerClient({ region });
    this.secretPrefix = secretPrefix;
  }

  // ============================================
  // VoIP Credentials
  // ============================================

  async getVoIPCredentials(
    tenantId: string,
    provider: VoIPProvider
  ): Promise<VoIPCredentials | null> {
    const secretId = this.buildSecretId(tenantId, 'voip', provider);
    return this.getSecret<VoIPCredentials>(secretId);
  }

  async setVoIPCredentials(
    tenantId: string,
    provider: VoIPProvider,
    credentials: VoIPCredentials
  ): Promise<string> {
    const secretId = this.buildSecretId(tenantId, 'voip', provider);
    await this.setSecret(secretId, credentials, `VoIP credentials for ${provider}`);
    return secretId;
  }

  async getZoomCredentials(tenantId: string): Promise<ZoomCredentials | null> {
    return this.getVoIPCredentials(tenantId, 'zoom') as Promise<ZoomCredentials | null>;
  }

  async getGoToCredentials(tenantId: string): Promise<GoToCredentials | null> {
    return this.getVoIPCredentials(tenantId, 'goto') as Promise<GoToCredentials | null>;
  }

  // ============================================
  // AMS Credentials
  // ============================================

  async getAMSCredentials(
    tenantId: string,
    provider: AMSProvider
  ): Promise<AMSCredentials | null> {
    const secretId = this.buildSecretId(tenantId, 'ams', provider);
    return this.getSecret<AMSCredentials>(secretId);
  }

  async setAMSCredentials(
    tenantId: string,
    provider: AMSProvider,
    credentials: AMSCredentials
  ): Promise<string> {
    const secretId = this.buildSecretId(tenantId, 'ams', provider);
    await this.setSecret(secretId, credentials, `AMS credentials for ${provider}`);
    return secretId;
  }

  async getAppliedEpicCredentials(tenantId: string): Promise<AppliedEpicCredentials | null> {
    return this.getAMSCredentials(tenantId, 'applied_epic') as Promise<AppliedEpicCredentials | null>;
  }

  async getHawksoftCredentials(tenantId: string): Promise<HawksoftCredentials | null> {
    return this.getAMSCredentials(tenantId, 'hawksoft') as Promise<HawksoftCredentials | null>;
  }

  async getAMS360Credentials(tenantId: string): Promise<AMS360Credentials | null> {
    return this.getAMSCredentials(tenantId, 'ams360') as Promise<AMS360Credentials | null>;
  }

  async getEZLynxCredentials(tenantId: string): Promise<EZLynxCredentials | null> {
    return this.getAMSCredentials(tenantId, 'ezlynx') as Promise<EZLynxCredentials | null>;
  }

  // ============================================
  // Token Management (for OAuth refresh tokens)
  // ============================================

  async updateOAuthTokens(
    tenantId: string,
    provider: VoIPProvider,
    tokens: {
      accessToken: string;
      refreshToken?: string;
      expiresAt: Date;
    }
  ): Promise<void> {
    const existing = await this.getVoIPCredentials(tenantId, provider);
    if (!existing) {
      throw new Error(`No credentials found for tenant ${tenantId} provider ${provider}`);
    }

    const updated = {
      ...existing,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken || (existing as GoToCredentials).refreshToken,
      tokenExpiresAt: tokens.expiresAt.toISOString(),
    };

    await this.setVoIPCredentials(tenantId, provider, updated);
  }

  // ============================================
  // Credential Deletion
  // ============================================

  async deleteVoIPCredentials(tenantId: string, provider: VoIPProvider): Promise<void> {
    const secretId = this.buildSecretId(tenantId, 'voip', provider);
    await this.deleteSecret(secretId);
  }

  async deleteAMSCredentials(tenantId: string, provider: AMSProvider): Promise<void> {
    const secretId = this.buildSecretId(tenantId, 'ams', provider);
    await this.deleteSecret(secretId);
  }

  async deleteAllTenantCredentials(tenantId: string): Promise<void> {
    const voipProviders: VoIPProvider[] = ['zoom', 'goto'];
    const amsProviders: AMSProvider[] = ['applied_epic', 'hawksoft', 'ams360', 'ezlynx'];

    const deletions = [
      ...voipProviders.map((p) => this.deleteVoIPCredentials(tenantId, p).catch(() => {})),
      ...amsProviders.map((p) => this.deleteAMSCredentials(tenantId, p).catch(() => {})),
    ];

    await Promise.all(deletions);
  }

  // ============================================
  // Internal Methods
  // ============================================

  private buildSecretId(tenantId: string, category: 'voip' | 'ams', provider: string): string {
    return `${this.secretPrefix}/${tenantId}/${category}/${provider}`;
  }

  private async getSecret<T>(secretId: string): Promise<T | null> {
    // Check cache first
    const cached = this.cache.get(secretId);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value as T;
    }

    try {
      const command = new GetSecretValueCommand({ SecretId: secretId });
      const response = await this.client.send(command);

      if (!response.SecretString) {
        return null;
      }

      const value = JSON.parse(response.SecretString) as T;

      // Cache the result
      this.cache.set(secretId, {
        value,
        expiresAt: Date.now() + this.cacheTtlMs,
      });

      return value;
    } catch (error: unknown) {
      if ((error as { name?: string }).name === 'ResourceNotFoundException') {
        return null;
      }
      logger.error('Failed to get secret', { secretId, error });
      throw error;
    }
  }

  private async setSecret(secretId: string, value: unknown, description: string): Promise<void> {
    const secretString = JSON.stringify(value);

    try {
      // Check if secret exists
      await this.client.send(new DescribeSecretCommand({ SecretId: secretId }));

      // Update existing secret
      await this.client.send(
        new UpdateSecretCommand({
          SecretId: secretId,
          SecretString: secretString,
        })
      );
    } catch (error: unknown) {
      if ((error as { name?: string }).name === 'ResourceNotFoundException') {
        // Create new secret
        await this.client.send(
          new CreateSecretCommand({
            Name: secretId,
            SecretString: secretString,
            Description: description,
          })
        );
      } else {
        throw error;
      }
    }

    // Invalidate cache
    this.cache.delete(secretId);
  }

  private async deleteSecret(secretId: string): Promise<void> {
    try {
      await this.client.send(
        new DeleteSecretCommand({
          SecretId: secretId,
          ForceDeleteWithoutRecovery: false, // 30-day recovery window
        })
      );
      this.cache.delete(secretId);
    } catch (error: unknown) {
      if ((error as { name?: string }).name !== 'ResourceNotFoundException') {
        throw error;
      }
    }
  }

  clearCache(): void {
    this.cache.clear();
  }
}

export const credentialStore = new CredentialStore();

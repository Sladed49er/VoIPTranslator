/**
 * Token Manager - Handles OAuth token lifecycle for multiple providers
 * Includes proactive refresh, automatic retry, and token caching
 */

import axios from 'axios';
import { VoIPProvider } from '../../models/canonical';
import {
  CredentialStore,
  ZoomCredentials,
  GoToCredentials,
} from './CredentialStore';
import { logger } from '../../config/logger';

// ============================================
// Types
// ============================================

export interface TokenInfo {
  accessToken: string;
  expiresAt: Date;
  refreshToken?: string;
  scopes?: string[];
}

interface TokenCache {
  [key: string]: TokenInfo;
}

// ============================================
// Token Manager
// ============================================

export class TokenManager {
  private credentialStore: CredentialStore;
  private tokenCache: TokenCache = {};
  private refreshThresholdMs: number = 5 * 60 * 1000; // Refresh 5 minutes before expiry
  private refreshInProgress: Map<string, Promise<TokenInfo>> = new Map();

  constructor(credentialStore: CredentialStore) {
    this.credentialStore = credentialStore;
  }

  // ============================================
  // Public Methods
  // ============================================

  /**
   * Get a valid access token for the specified provider
   * Automatically refreshes if near expiry
   */
  async getAccessToken(tenantId: string, provider: VoIPProvider): Promise<string> {
    const cacheKey = this.buildCacheKey(tenantId, provider);

    // Check cache
    const cached = this.tokenCache[cacheKey];
    if (cached && !this.isTokenExpiringSoon(cached)) {
      return cached.accessToken;
    }

    // Get or refresh token
    const tokenInfo = await this.ensureValidToken(tenantId, provider);
    return tokenInfo.accessToken;
  }

  /**
   * Force token refresh (useful after token invalidation)
   */
  async forceRefresh(tenantId: string, provider: VoIPProvider): Promise<TokenInfo> {
    const cacheKey = this.buildCacheKey(tenantId, provider);
    delete this.tokenCache[cacheKey];

    return this.refreshToken(tenantId, provider);
  }

  /**
   * Revoke tokens (e.g., during tenant disconnection)
   */
  async revokeToken(tenantId: string, provider: VoIPProvider): Promise<void> {
    const cacheKey = this.buildCacheKey(tenantId, provider);

    try {
      if (provider === 'zoom') {
        await this.revokeZoomToken(tenantId);
      } else if (provider === 'goto') {
        await this.revokeGoToToken(tenantId);
      }
    } catch (error) {
      logger.warn('Failed to revoke token', { tenantId, provider, error });
    }

    delete this.tokenCache[cacheKey];
  }

  /**
   * Handle OAuth callback and store tokens
   */
  async handleOAuthCallback(
    tenantId: string,
    provider: VoIPProvider,
    authorizationCode: string,
    redirectUri: string
  ): Promise<TokenInfo> {
    if (provider === 'zoom') {
      return this.exchangeZoomCode(tenantId, authorizationCode, redirectUri);
    } else if (provider === 'goto') {
      return this.exchangeGoToCode(tenantId, authorizationCode, redirectUri);
    }

    throw new Error(`Unsupported provider: ${provider}`);
  }

  // ============================================
  // Zoom Token Management
  // ============================================

  private async getZoomServerToServerToken(tenantId: string): Promise<TokenInfo> {
    const credentials = await this.credentialStore.getZoomCredentials(tenantId);
    if (!credentials) {
      throw new Error(`No Zoom credentials found for tenant ${tenantId}`);
    }

    const response = await axios.post(
      'https://zoom.us/oauth/token',
      new URLSearchParams({
        grant_type: 'account_credentials',
        account_id: credentials.accountId,
      }),
      {
        auth: {
          username: credentials.clientId,
          password: credentials.clientSecret,
        },
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
      }
    );

    const tokenInfo: TokenInfo = {
      accessToken: response.data.access_token,
      expiresAt: new Date(Date.now() + response.data.expires_in * 1000),
      scopes: response.data.scope?.split(' '),
    };

    // Cache token
    const cacheKey = this.buildCacheKey(tenantId, 'zoom');
    this.tokenCache[cacheKey] = tokenInfo;

    return tokenInfo;
  }

  private async exchangeZoomCode(
    tenantId: string,
    code: string,
    redirectUri: string
  ): Promise<TokenInfo> {
    const credentials = await this.credentialStore.getZoomCredentials(tenantId);
    if (!credentials) {
      throw new Error(`No Zoom credentials found for tenant ${tenantId}`);
    }

    const response = await axios.post(
      'https://zoom.us/oauth/token',
      new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
      }),
      {
        auth: {
          username: credentials.clientId,
          password: credentials.clientSecret,
        },
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
      }
    );

    const tokenInfo: TokenInfo = {
      accessToken: response.data.access_token,
      refreshToken: response.data.refresh_token,
      expiresAt: new Date(Date.now() + response.data.expires_in * 1000),
      scopes: response.data.scope?.split(' '),
    };

    // Store refresh token
    if (tokenInfo.refreshToken) {
      await this.credentialStore.updateOAuthTokens(tenantId, 'zoom', {
        accessToken: tokenInfo.accessToken,
        refreshToken: tokenInfo.refreshToken,
        expiresAt: tokenInfo.expiresAt,
      });
    }

    // Cache token
    const cacheKey = this.buildCacheKey(tenantId, 'zoom');
    this.tokenCache[cacheKey] = tokenInfo;

    return tokenInfo;
  }

  private async refreshZoomToken(tenantId: string): Promise<TokenInfo> {
    // For Server-to-Server OAuth, just get a new token
    return this.getZoomServerToServerToken(tenantId);
  }

  private async revokeZoomToken(tenantId: string): Promise<void> {
    const cacheKey = this.buildCacheKey(tenantId, 'zoom');
    const cached = this.tokenCache[cacheKey];
    if (!cached) return;

    const credentials = await this.credentialStore.getZoomCredentials(tenantId);
    if (!credentials) return;

    await axios.post(
      'https://zoom.us/oauth/revoke',
      new URLSearchParams({ token: cached.accessToken }),
      {
        auth: {
          username: credentials.clientId,
          password: credentials.clientSecret,
        },
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
      }
    );
  }

  // ============================================
  // GoTo Token Management
  // ============================================

  private async exchangeGoToCode(
    tenantId: string,
    code: string,
    redirectUri: string
  ): Promise<TokenInfo> {
    const credentials = await this.credentialStore.getGoToCredentials(tenantId);
    if (!credentials) {
      throw new Error(`No GoTo credentials found for tenant ${tenantId}`);
    }

    const response = await axios.post(
      'https://authentication.logmeininc.com/oauth/token',
      new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: credentials.clientId,
      }),
      {
        auth: {
          username: credentials.clientId,
          password: credentials.clientSecret,
        },
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
      }
    );

    const tokenInfo: TokenInfo = {
      accessToken: response.data.access_token,
      refreshToken: response.data.refresh_token,
      expiresAt: new Date(Date.now() + response.data.expires_in * 1000),
    };

    // Store tokens
    await this.credentialStore.updateOAuthTokens(tenantId, 'goto', {
      accessToken: tokenInfo.accessToken,
      refreshToken: tokenInfo.refreshToken,
      expiresAt: tokenInfo.expiresAt,
    });

    // Cache token
    const cacheKey = this.buildCacheKey(tenantId, 'goto');
    this.tokenCache[cacheKey] = tokenInfo;

    return tokenInfo;
  }

  private async refreshGoToToken(tenantId: string): Promise<TokenInfo> {
    const credentials = await this.credentialStore.getGoToCredentials(tenantId);
    if (!credentials || !credentials.refreshToken) {
      throw new Error(`No GoTo refresh token found for tenant ${tenantId}`);
    }

    const response = await axios.post(
      'https://authentication.logmeininc.com/oauth/token',
      new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: credentials.refreshToken,
        client_id: credentials.clientId,
      }),
      {
        auth: {
          username: credentials.clientId,
          password: credentials.clientSecret,
        },
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
      }
    );

    const tokenInfo: TokenInfo = {
      accessToken: response.data.access_token,
      refreshToken: response.data.refresh_token || credentials.refreshToken,
      expiresAt: new Date(Date.now() + response.data.expires_in * 1000),
    };

    // Store updated tokens
    await this.credentialStore.updateOAuthTokens(tenantId, 'goto', {
      accessToken: tokenInfo.accessToken,
      refreshToken: tokenInfo.refreshToken,
      expiresAt: tokenInfo.expiresAt,
    });

    // Cache token
    const cacheKey = this.buildCacheKey(tenantId, 'goto');
    this.tokenCache[cacheKey] = tokenInfo;

    return tokenInfo;
  }

  private async revokeGoToToken(tenantId: string): Promise<void> {
    const credentials = await this.credentialStore.getGoToCredentials(tenantId);
    if (!credentials?.accessToken) return;

    await axios.delete('https://authentication.logmeininc.com/oauth/token', {
      headers: {
        Authorization: `Bearer ${credentials.accessToken}`,
      },
    });
  }

  // ============================================
  // Internal Methods
  // ============================================

  private async ensureValidToken(tenantId: string, provider: VoIPProvider): Promise<TokenInfo> {
    const cacheKey = this.buildCacheKey(tenantId, provider);

    // Check if refresh is already in progress
    const inProgress = this.refreshInProgress.get(cacheKey);
    if (inProgress) {
      return inProgress;
    }

    // Start refresh
    const refreshPromise = this.refreshToken(tenantId, provider);
    this.refreshInProgress.set(cacheKey, refreshPromise);

    try {
      const result = await refreshPromise;
      return result;
    } finally {
      this.refreshInProgress.delete(cacheKey);
    }
  }

  private async refreshToken(tenantId: string, provider: VoIPProvider): Promise<TokenInfo> {
    const maxRetries = 3;
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        if (provider === 'zoom') {
          return await this.refreshZoomToken(tenantId);
        } else if (provider === 'goto') {
          return await this.refreshGoToToken(tenantId);
        }
        throw new Error(`Unsupported provider: ${provider}`);
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        logger.warn('Token refresh failed', {
          tenantId,
          provider,
          attempt,
          error: lastError.message,
        });

        if (attempt < maxRetries) {
          // Exponential backoff
          await this.sleep(Math.pow(2, attempt) * 1000);
        }
      }
    }

    throw lastError || new Error('Token refresh failed');
  }

  private isTokenExpiringSoon(token: TokenInfo): boolean {
    return token.expiresAt.getTime() - Date.now() < this.refreshThresholdMs;
  }

  private buildCacheKey(tenantId: string, provider: VoIPProvider): string {
    return `${tenantId}:${provider}`;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

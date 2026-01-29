/**
 * Zoom Webhook Validator
 * Handles signature verification and webhook validation challenges
 */

import crypto from 'crypto';
import { logger } from '../../../config/logger';

export interface ZoomWebhookHeaders {
  'x-zm-signature'?: string;
  'x-zm-request-timestamp'?: string;
}

export interface ZoomWebhookValidationChallenge {
  event: 'endpoint.url_validation';
  payload: {
    plainToken: string;
  };
}

export interface ZoomWebhookValidationResponse {
  plainToken: string;
  encryptedToken: string;
}

export class ZoomWebhookValidator {
  private secretToken: string;
  private timestampToleranceSeconds: number;

  constructor(secretToken: string, timestampToleranceSeconds: number = 300) {
    this.secretToken = secretToken;
    this.timestampToleranceSeconds = timestampToleranceSeconds;
  }

  /**
   * Validate webhook signature
   */
  validateSignature(
    payload: string,
    signature: string,
    timestamp: string
  ): boolean {
    try {
      // Check timestamp is within tolerance
      const requestTime = parseInt(timestamp, 10);
      const currentTime = Math.floor(Date.now() / 1000);

      if (Math.abs(currentTime - requestTime) > this.timestampToleranceSeconds) {
        logger.warn('Webhook timestamp outside tolerance', {
          requestTime,
          currentTime,
          difference: Math.abs(currentTime - requestTime),
        });
        return false;
      }

      // Build message to hash
      const message = `v0:${timestamp}:${payload}`;

      // Calculate expected signature
      const expectedSignature =
        'v0=' +
        crypto
          .createHmac('sha256', this.secretToken)
          .update(message)
          .digest('hex');

      // Constant-time comparison
      return crypto.timingSafeEqual(
        Buffer.from(signature),
        Buffer.from(expectedSignature)
      );
    } catch (error) {
      logger.error('Webhook signature validation error', { error });
      return false;
    }
  }

  /**
   * Check if the payload is a URL validation challenge
   */
  isValidationChallenge(payload: unknown): payload is ZoomWebhookValidationChallenge {
    return (
      typeof payload === 'object' &&
      payload !== null &&
      (payload as ZoomWebhookValidationChallenge).event === 'endpoint.url_validation' &&
      typeof (payload as ZoomWebhookValidationChallenge).payload?.plainToken === 'string'
    );
  }

  /**
   * Generate response for URL validation challenge
   */
  generateValidationResponse(plainToken: string): ZoomWebhookValidationResponse {
    const encryptedToken = crypto
      .createHmac('sha256', this.secretToken)
      .update(plainToken)
      .digest('hex');

    return {
      plainToken,
      encryptedToken,
    };
  }

  /**
   * Process incoming webhook request
   * Returns validation response if challenge, or null if regular webhook
   */
  processWebhook(
    payload: string,
    headers: ZoomWebhookHeaders
  ): {
    isValid: boolean;
    isChallenge: boolean;
    challengeResponse?: ZoomWebhookValidationResponse;
    parsedPayload?: unknown;
  } {
    const signature = headers['x-zm-signature'];
    const timestamp = headers['x-zm-request-timestamp'];

    // Parse payload
    let parsedPayload: unknown;
    try {
      parsedPayload = JSON.parse(payload);
    } catch {
      return { isValid: false, isChallenge: false };
    }

    // Check for validation challenge
    if (this.isValidationChallenge(parsedPayload)) {
      const challengeResponse = this.generateValidationResponse(
        parsedPayload.payload.plainToken
      );
      return {
        isValid: true,
        isChallenge: true,
        challengeResponse,
        parsedPayload,
      };
    }

    // Validate signature for regular webhooks
    if (!signature || !timestamp) {
      logger.warn('Missing webhook signature headers');
      return { isValid: false, isChallenge: false };
    }

    const isValid = this.validateSignature(payload, signature, timestamp);

    return {
      isValid,
      isChallenge: false,
      parsedPayload: isValid ? parsedPayload : undefined,
    };
  }
}

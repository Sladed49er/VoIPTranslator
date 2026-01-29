import { ZoomWebhookValidator } from '../adapters/voip/zoom/ZoomWebhookValidator';
import crypto from 'crypto';

describe('ZoomWebhookValidator', () => {
  const secretToken = 'test-secret-token';
  let validator: ZoomWebhookValidator;

  beforeEach(() => {
    validator = new ZoomWebhookValidator(secretToken);
  });

  describe('validateSignature', () => {
    it('should validate a correct signature', () => {
      const payload = JSON.stringify({ event: 'phone.callee_answered' });
      const timestamp = Math.floor(Date.now() / 1000).toString();

      // Generate valid signature
      const message = `v0:${timestamp}:${payload}`;
      const signature = 'v0=' + crypto
        .createHmac('sha256', secretToken)
        .update(message)
        .digest('hex');

      const isValid = validator.validateSignature(payload, signature, timestamp);
      expect(isValid).toBe(true);
    });

    it('should reject an invalid signature', () => {
      const payload = JSON.stringify({ event: 'phone.callee_answered' });
      const timestamp = Math.floor(Date.now() / 1000).toString();
      const invalidSignature = 'v0=invalid-signature';

      const isValid = validator.validateSignature(payload, invalidSignature, timestamp);
      expect(isValid).toBe(false);
    });

    it('should reject an old timestamp', () => {
      const payload = JSON.stringify({ event: 'phone.callee_answered' });
      // Timestamp from 10 minutes ago (beyond 5 minute tolerance)
      const oldTimestamp = (Math.floor(Date.now() / 1000) - 600).toString();

      const message = `v0:${oldTimestamp}:${payload}`;
      const signature = 'v0=' + crypto
        .createHmac('sha256', secretToken)
        .update(message)
        .digest('hex');

      const isValid = validator.validateSignature(payload, signature, oldTimestamp);
      expect(isValid).toBe(false);
    });

    it('should accept timestamp within tolerance', () => {
      const payload = JSON.stringify({ event: 'phone.callee_answered' });
      // Timestamp from 2 minutes ago (within 5 minute tolerance)
      const recentTimestamp = (Math.floor(Date.now() / 1000) - 120).toString();

      const message = `v0:${recentTimestamp}:${payload}`;
      const signature = 'v0=' + crypto
        .createHmac('sha256', secretToken)
        .update(message)
        .digest('hex');

      const isValid = validator.validateSignature(payload, signature, recentTimestamp);
      expect(isValid).toBe(true);
    });
  });

  describe('isValidationChallenge', () => {
    it('should identify URL validation challenge', () => {
      const challenge = {
        event: 'endpoint.url_validation',
        payload: {
          plainToken: 'test-token-123',
        },
      };

      expect(validator.isValidationChallenge(challenge)).toBe(true);
    });

    it('should reject non-challenge events', () => {
      const regularEvent = {
        event: 'phone.callee_answered',
        payload: {
          object: { call_id: '123' },
        },
      };

      expect(validator.isValidationChallenge(regularEvent)).toBe(false);
    });

    it('should reject null payload', () => {
      expect(validator.isValidationChallenge(null)).toBe(false);
    });

    it('should reject missing plainToken', () => {
      const invalidChallenge = {
        event: 'endpoint.url_validation',
        payload: {},
      };

      expect(validator.isValidationChallenge(invalidChallenge)).toBe(false);
    });
  });

  describe('generateValidationResponse', () => {
    it('should generate correct encrypted token', () => {
      const plainToken = 'test-plain-token';

      const response = validator.generateValidationResponse(plainToken);

      expect(response.plainToken).toBe(plainToken);
      expect(response.encryptedToken).toBeDefined();

      // Verify the encrypted token
      const expectedEncrypted = crypto
        .createHmac('sha256', secretToken)
        .update(plainToken)
        .digest('hex');

      expect(response.encryptedToken).toBe(expectedEncrypted);
    });
  });

  describe('processWebhook', () => {
    it('should handle URL validation challenge', () => {
      const challenge = {
        event: 'endpoint.url_validation',
        payload: {
          plainToken: 'test-token',
        },
      };

      const result = validator.processWebhook(
        JSON.stringify(challenge),
        {}
      );

      expect(result.isValid).toBe(true);
      expect(result.isChallenge).toBe(true);
      expect(result.challengeResponse).toBeDefined();
      expect(result.challengeResponse?.plainToken).toBe('test-token');
    });

    it('should validate and return parsed payload for regular webhook', () => {
      const payload = {
        event: 'phone.callee_answered',
        payload: { object: { call_id: '123' } },
      };
      const payloadString = JSON.stringify(payload);
      const timestamp = Math.floor(Date.now() / 1000).toString();

      const message = `v0:${timestamp}:${payloadString}`;
      const signature = 'v0=' + crypto
        .createHmac('sha256', secretToken)
        .update(message)
        .digest('hex');

      const result = validator.processWebhook(payloadString, {
        'x-zm-signature': signature,
        'x-zm-request-timestamp': timestamp,
      });

      expect(result.isValid).toBe(true);
      expect(result.isChallenge).toBe(false);
      expect(result.parsedPayload).toEqual(payload);
    });

    it('should reject webhook with invalid signature', () => {
      const payload = JSON.stringify({ event: 'phone.callee_answered' });
      const timestamp = Math.floor(Date.now() / 1000).toString();

      const result = validator.processWebhook(payload, {
        'x-zm-signature': 'v0=invalid',
        'x-zm-request-timestamp': timestamp,
      });

      expect(result.isValid).toBe(false);
      expect(result.parsedPayload).toBeUndefined();
    });

    it('should reject webhook with missing headers', () => {
      const payload = JSON.stringify({ event: 'phone.callee_answered' });

      const result = validator.processWebhook(payload, {});

      expect(result.isValid).toBe(false);
    });

    it('should reject invalid JSON', () => {
      const result = validator.processWebhook('not valid json', {});

      expect(result.isValid).toBe(false);
    });
  });

  describe('custom timestamp tolerance', () => {
    it('should respect custom tolerance', () => {
      const strictValidator = new ZoomWebhookValidator(secretToken, 60); // 1 minute tolerance
      const payload = JSON.stringify({ event: 'test' });

      // 2 minutes ago - should fail with 1 minute tolerance
      const oldTimestamp = (Math.floor(Date.now() / 1000) - 120).toString();

      const message = `v0:${oldTimestamp}:${payload}`;
      const signature = 'v0=' + crypto
        .createHmac('sha256', secretToken)
        .update(message)
        .digest('hex');

      const isValid = strictValidator.validateSignature(payload, signature, oldTimestamp);
      expect(isValid).toBe(false);
    });
  });
});

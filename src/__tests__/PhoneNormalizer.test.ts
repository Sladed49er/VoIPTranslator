import { PhoneNormalizer, phoneNormalizer } from '../core/normalization/PhoneNormalizer';

describe('PhoneNormalizer', () => {
  describe('normalize', () => {
    // Using valid US phone number patterns (area code 212 = New York)
    it('should normalize a 10-digit US number to E.164', () => {
      const result = phoneNormalizer.normalize('2125551234');
      expect(result.success).toBe(true);
      expect(result.normalized).toBe('+12125551234');
    });

    it('should normalize a formatted US number', () => {
      const result = phoneNormalizer.normalize('(212) 555-1234');
      expect(result.success).toBe(true);
      expect(result.normalized).toBe('+12125551234');
    });

    it('should normalize a number with country code', () => {
      const result = phoneNormalizer.normalize('+1 212 555 1234');
      expect(result.success).toBe(true);
      expect(result.normalized).toBe('+12125551234');
    });

    it('should normalize a number with dots', () => {
      const result = phoneNormalizer.normalize('212.555.1234');
      expect(result.success).toBe(true);
      expect(result.normalized).toBe('+12125551234');
    });

    it('should normalize a number with dashes', () => {
      const result = phoneNormalizer.normalize('212-555-1234');
      expect(result.success).toBe(true);
      expect(result.normalized).toBe('+12125551234');
    });

    it('should handle tel: URI format', () => {
      const result = phoneNormalizer.normalize('tel:+12125551234');
      expect(result.success).toBe(true);
      expect(result.normalized).toBe('+12125551234');
    });

    it('should strip extensions', () => {
      const result = phoneNormalizer.normalize('212-555-1234 x123');
      expect(result.success).toBe(true);
      expect(result.normalized).toBe('+12125551234');
    });

    it('should return error for invalid number', () => {
      const result = phoneNormalizer.normalize('123');
      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    });

    it('should return error for empty string', () => {
      const result = phoneNormalizer.normalize('');
      expect(result.success).toBe(false);
    });

    it('should return error for non-digit string', () => {
      const result = phoneNormalizer.normalize('abcdefghij');
      expect(result.success).toBe(false);
    });
  });

  describe('normalizeOrNull', () => {
    it('should return normalized number on success', () => {
      const result = phoneNormalizer.normalizeOrNull('2125551234');
      expect(result).toBe('+12125551234');
    });

    it('should return null on failure', () => {
      const result = phoneNormalizer.normalizeOrNull('invalid');
      expect(result).toBeNull();
    });
  });

  describe('normalizeOrThrow', () => {
    it('should return normalized number on success', () => {
      const result = phoneNormalizer.normalizeOrThrow('2125551234');
      expect(result).toBe('+12125551234');
    });

    it('should throw on failure', () => {
      expect(() => phoneNormalizer.normalizeOrThrow('invalid')).toThrow();
    });
  });

  describe('isValid', () => {
    it('should return true for valid numbers', () => {
      expect(phoneNormalizer.isValid('2125551234')).toBe(true);
      expect(phoneNormalizer.isValid('+12125551234')).toBe(true);
      expect(phoneNormalizer.isValid('(212) 555-1234')).toBe(true);
    });

    it('should return false for invalid numbers', () => {
      expect(phoneNormalizer.isValid('123')).toBe(false);
      expect(phoneNormalizer.isValid('invalid')).toBe(false);
      expect(phoneNormalizer.isValid('')).toBe(false);
    });
  });

  describe('areEqual', () => {
    it('should return true for equivalent numbers', () => {
      expect(phoneNormalizer.areEqual('2125551234', '+12125551234')).toBe(true);
      expect(phoneNormalizer.areEqual('(212) 555-1234', '212.555.1234')).toBe(true);
    });

    it('should return false for different numbers', () => {
      expect(phoneNormalizer.areEqual('2125551234', '2129876543')).toBe(false);
    });

    it('should return false when one is invalid', () => {
      expect(phoneNormalizer.areEqual('2125551234', 'invalid')).toBe(false);
    });
  });

  describe('formatForDisplay', () => {
    it('should format as national by default', () => {
      const result = phoneNormalizer.formatForDisplay('+12125551234');
      expect(result).toBe('(212) 555-1234');
    });

    it('should format as international when specified', () => {
      const result = phoneNormalizer.formatForDisplay('+12125551234', 'international');
      expect(result).toBe('+1 212 555 1234');
    });

    it('should return original if invalid', () => {
      const result = phoneNormalizer.formatForDisplay('invalid');
      expect(result).toBe('invalid');
    });
  });

  describe('normalizeMany', () => {
    it('should normalize multiple numbers', () => {
      const results = phoneNormalizer.normalizeMany([
        '2125551234',
        '(310) 555-9876',
        'invalid',
      ]);

      expect(results).toHaveLength(3);
      expect(results[0].success).toBe(true);
      expect(results[0].normalized).toBe('+12125551234');
      expect(results[1].success).toBe(true);
      expect(results[1].normalized).toBe('+13105559876');
      expect(results[2].success).toBe(false);
    });
  });

  describe('extractNationalNumber', () => {
    it('should extract national number without country code', () => {
      const result = phoneNormalizer.extractNationalNumber('+12125551234');
      expect(result).toBe('2125551234');
    });

    it('should return null for invalid number', () => {
      const result = phoneNormalizer.extractNationalNumber('invalid');
      expect(result).toBeNull();
    });
  });

  describe('custom default country', () => {
    it('should normalize with different default country', () => {
      const ukNormalizer = new PhoneNormalizer('GB');
      // Using a clearly UK landline number (020 = London)
      const result = ukNormalizer.normalize('020 7946 0958');
      expect(result.success).toBe(true);
      expect(result.normalized).toBe('+442079460958');
      expect(result.country).toBe('GB');
    });
  });
});

/**
 * Phone number normalization to E.164 format
 * Handles various input formats and normalizes to +1XXXXXXXXXX for US numbers
 */

import { parsePhoneNumber, isValidPhoneNumber, CountryCode } from 'libphonenumber-js';

export interface NormalizationResult {
  success: boolean;
  normalized?: string;
  original: string;
  error?: string;
  country?: string;
}

export class PhoneNormalizer {
  private defaultCountry: CountryCode;

  constructor(defaultCountry: CountryCode = 'US') {
    this.defaultCountry = defaultCountry;
  }

  /**
   * Normalize a phone number to E.164 format
   */
  normalize(phoneNumber: string): NormalizationResult {
    const original = phoneNumber;

    if (!phoneNumber || typeof phoneNumber !== 'string') {
      return {
        success: false,
        original,
        error: 'Invalid input: phone number must be a non-empty string',
      };
    }

    // Clean the input - remove common formatting characters
    const cleaned = this.cleanPhoneNumber(phoneNumber);

    if (!cleaned) {
      return {
        success: false,
        original,
        error: 'Phone number contains no valid digits',
      };
    }

    try {
      // Try parsing with default country
      const parsed = parsePhoneNumber(cleaned, this.defaultCountry);

      if (!parsed) {
        return {
          success: false,
          original,
          error: 'Unable to parse phone number',
        };
      }

      if (!parsed.isValid()) {
        return {
          success: false,
          original,
          error: `Invalid phone number for country: ${parsed.country || this.defaultCountry}`,
        };
      }

      return {
        success: true,
        normalized: parsed.format('E.164'),
        original,
        country: parsed.country,
      };
    } catch (error) {
      return {
        success: false,
        original,
        error: `Parse error: ${error instanceof Error ? error.message : 'Unknown error'}`,
      };
    }
  }

  /**
   * Normalize a phone number, returning the E.164 format or null if invalid
   */
  normalizeOrNull(phoneNumber: string): string | null {
    const result = this.normalize(phoneNumber);
    return result.success ? result.normalized! : null;
  }

  /**
   * Normalize a phone number, throwing an error if invalid
   */
  normalizeOrThrow(phoneNumber: string): string {
    const result = this.normalize(phoneNumber);
    if (!result.success) {
      throw new Error(result.error);
    }
    return result.normalized!;
  }

  /**
   * Check if a phone number is valid
   */
  isValid(phoneNumber: string): boolean {
    try {
      const cleaned = this.cleanPhoneNumber(phoneNumber);
      return isValidPhoneNumber(cleaned, this.defaultCountry);
    } catch {
      return false;
    }
  }

  /**
   * Compare two phone numbers for equality after normalization
   */
  areEqual(phone1: string, phone2: string): boolean {
    const norm1 = this.normalizeOrNull(phone1);
    const norm2 = this.normalizeOrNull(phone2);

    if (!norm1 || !norm2) {
      return false;
    }

    return norm1 === norm2;
  }

  /**
   * Normalize multiple phone numbers
   */
  normalizeMany(phoneNumbers: string[]): NormalizationResult[] {
    return phoneNumbers.map((phone) => this.normalize(phone));
  }

  /**
   * Format a phone number for display
   */
  formatForDisplay(phoneNumber: string, format: 'national' | 'international' = 'national'): string {
    try {
      const cleaned = this.cleanPhoneNumber(phoneNumber);
      const parsed = parsePhoneNumber(cleaned, this.defaultCountry);

      if (!parsed || !parsed.isValid()) {
        return phoneNumber; // Return original if can't parse
      }

      return format === 'national'
        ? parsed.formatNational()
        : parsed.formatInternational();
    } catch {
      return phoneNumber;
    }
  }

  /**
   * Extract the national number without country code
   */
  extractNationalNumber(phoneNumber: string): string | null {
    try {
      const cleaned = this.cleanPhoneNumber(phoneNumber);
      const parsed = parsePhoneNumber(cleaned, this.defaultCountry);

      if (!parsed || !parsed.isValid()) {
        return null;
      }

      return parsed.nationalNumber;
    } catch {
      return null;
    }
  }

  /**
   * Clean a phone number string by removing formatting characters
   */
  private cleanPhoneNumber(phoneNumber: string): string {
    // Remove common formatting: spaces, dashes, dots, parentheses
    // Keep + at start for international numbers
    let cleaned = phoneNumber.trim();

    // Handle 'tel:' URIs
    if (cleaned.toLowerCase().startsWith('tel:')) {
      cleaned = cleaned.substring(4);
    }

    // Remove extension indicators and everything after
    const extMatch = cleaned.match(/^([^x,;#]+)/i);
    if (extMatch) {
      cleaned = extMatch[1];
    }

    // Preserve leading + then strip non-digits
    const hasPlus = cleaned.startsWith('+');
    cleaned = cleaned.replace(/[^\d]/g, '');

    if (hasPlus) {
      cleaned = '+' + cleaned;
    }

    return cleaned;
  }
}

// Singleton instance for convenience
export const phoneNormalizer = new PhoneNormalizer('US');

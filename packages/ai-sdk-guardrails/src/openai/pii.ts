/**
 * Regex PII detection for the "Contains PII" check, covering every entity name
 * the guardrails.openai.com wizard can export.
 */

import { z } from 'zod';
import { maskSpans } from './mask-spans';
import type { Span } from './mask-spans';

const STREET =
  'Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Drive|Dr|Lane|Ln|Place|Pl|Court|Ct|Way|Highway|Hwy|Parkway|Pkwy|Circle|Cir|Trail|Trl|Terrace|Ter';

const PATTERNS = {
  CREDIT_CARD:
    /\b(?:(?:\d{4}[-\s]?){3}\d{4}|3[47]\d{2}[-\s]?\d{6}[-\s]?\d{5})\b/g,
  CRYPTO: /\b(?:[13][a-km-zA-HJ-NP-Z1-9]{25,34}|0x[a-fA-F0-9]{40})\b/g,
  DATE_TIME:
    /\b(?:0[1-9]|1[0-2])[/-](?:0[1-9]|[12]\d|3[01])[/-](?:19|20)\d{2}\b/g,
  EMAIL_ADDRESS: /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,}\b/g,
  IBAN_CODE: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b/g,
  IP_ADDRESS:
    /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b|(?<![\w:])(?:[0-9a-fA-F]{1,4}:){2,7}(?::?[0-9a-fA-F]{1,4}){1,6}(?![\w:])/g,
  NRP: /\b[A-Za-z]+ [A-Za-z]+\b/g,
  LOCATION: new RegExp(
    String.raw`\b\d{1,6}\s[A-Za-z0-9\s]{1,60}(?:\b(?:${STREET})\b|,[A-Za-z\s]{1,40},\s*[A-Z]{2}\b)`,
    'g',
  ),
  PERSON: /\b[A-Z][a-z]+ [A-Z][a-z]+\b/g,
  PHONE_NUMBER:
    /(?<![\w.])(?:\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}|\+\d{1,3}(?:[-.\s]?\(?\d{1,5}\)?){2,5})\b/g,
  MEDICAL_LICENSE: /\b[A-Z]{2}\d{6}\b/g,
  URL: /\bhttps?:\/\/[^\s<>"']+/g,
  CVV: /\b(?:cvv|cvc|security\s*code|card\s*code)[\s:=]*\d{3,4}\b/gi,
  BIC_SWIFT:
    /\b(?:swift|bic|bank)(?:[\s-]?code)?[:\s=]+[A-Z]{6}[A-Z0-9]{2}(?:[A-Z0-9]{3})?\b/gi,
  US_BANK_NUMBER: /\b\d{8,17}\b/g,
  US_DRIVER_LICENSE: /\b[A-Z]\d{7}\b/g,
  US_ITIN: /\b9\d{2}-\d{2}-\d{4}\b/g,
  US_PASSPORT: /\b[A-Z]\d{8}\b/g,
  US_SSN: /\b(?:\d{3}([- ])\d{2}\1\d{4}|\d{9})\b/g,
  UK_NHS: /\b\d{3} \d{3} \d{4}\b/g,
  UK_NINO: /\b[A-Z]{2} ?(?:\d{2} ?){3}[A-Z]\b/g,
  ES_NIF: /\b(?:[A-Z]\d{8}|\d{8}[A-Z])\b/g,
  ES_NIE: /\b(?:[A-Z]\d{8}|[XYZ]\d{7}[A-Z])\b/g,
  IT_FISCAL_CODE: /\b[A-Z]{6}\d{2}[A-Z]\d{2}[A-Z]\d{3}[A-Z]\b/g,
  IT_DRIVER_LICENSE: /\b[A-Z]{2}\d{7}[A-Z]?\b/g,
  IT_VAT_CODE: /\bIT\d{11}\b/g,
  IT_PASSPORT: /\b[A-Z]{2}\d{7}\b/g,
  IT_IDENTITY_CARD: /\b[A-Z]{2}(?:\d{7}|\d{5}[A-Z]{2})\b/g,
  PL_PESEL: /\b\d{11}\b/g,
  SG_NRIC_FIN: /\b[A-Z]\d{7}[A-Z]\b/g,
  SG_UEN: /\b\d{8,9}[A-Z]\b/g,
  AU_ABN: /\b\d{2} \d{3} \d{3} \d{3}\b/g,
  AU_ACN: /\b\d{3} \d{3} \d{3}\b/g,
  AU_TFN: /\b(?:\d{9}|\d{3} \d{3} \d{3})\b/g,
  AU_MEDICARE: /\b\d{4} \d{5} \d\b/g,
  IN_PAN: /\b[A-Z]{5}\d{4}[A-Z]\b/g,
  IN_AADHAAR: /\b\d{4} \d{4} \d{4}\b/g,
  IN_VEHICLE_REGISTRATION: /\b[A-Z]{2}\d{2}[A-Z]{1,2}\d{4}\b/g,
  IN_VOTER: /\b[A-Z]{3}\d{7}\b/g,
  IN_PASSPORT: /\b[A-Z]\d{7}\b/g,
  FI_PERSONAL_IDENTITY_CODE: /\b\d{6}[-+A]\d{3}[A-Z0-9]\b/g,
  KR_RRN: /\b\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])-[1-4]\d{6}\b/g,
};

const entitySchema = z.enum([
  'CREDIT_CARD',
  'CRYPTO',
  'DATE_TIME',
  'EMAIL_ADDRESS',
  'IBAN_CODE',
  'IP_ADDRESS',
  'NRP',
  'LOCATION',
  'PERSON',
  'PHONE_NUMBER',
  'MEDICAL_LICENSE',
  'URL',
  'CVV',
  'BIC_SWIFT',
  'US_BANK_NUMBER',
  'US_DRIVER_LICENSE',
  'US_ITIN',
  'US_PASSPORT',
  'US_SSN',
  'UK_NHS',
  'UK_NINO',
  'ES_NIF',
  'ES_NIE',
  'IT_FISCAL_CODE',
  'IT_DRIVER_LICENSE',
  'IT_VAT_CODE',
  'IT_PASSPORT',
  'IT_IDENTITY_CARD',
  'PL_PESEL',
  'SG_NRIC_FIN',
  'SG_UEN',
  'AU_ABN',
  'AU_ACN',
  'AU_TFN',
  'AU_MEDICARE',
  'IN_PAN',
  'IN_AADHAAR',
  'IN_VEHICLE_REGISTRATION',
  'IN_VOTER',
  'IN_PASSPORT',
  'FI_PERSONAL_IDENTITY_CODE',
  'KR_RRN',
]);

type Entity = z.infer<typeof entitySchema>;

export const piiConfigSchema = z.object({
  // PERSON and NRP match any two words, so they only run when asked for.
  entities: z
    .array(entitySchema)
    .default(() => entitySchema.exclude(['PERSON', 'NRP']).options.slice()),
  block: z.boolean().default(false),
  detect_encoded_pii: z.boolean().default(false),
});

export type PIIConfig = z.infer<typeof piiConfigSchema>;

type Detected = Partial<Record<Entity, Array<string>>>;

interface PIIFindings {
  detected: Detected;
  /** The original text with each finding replaced by its entity name. */
  maskedText: string;
  /** False when an encoded value was too long to decode and check. */
  complete: boolean;
}

/** One way to read a text, with where each character came from. */
interface Reading {
  text: string;
  starts: Array<number>;
  ends: Array<number>;
}

const INVISIBLE = /^\p{Default_Ignorable_Code_Point}$/u;

// One invisible character, or a character with its combining marks.
const CHUNK =
  /\p{Default_Ignorable_Code_Point}|[^\p{M}\p{Default_Ignorable_Code_Point}](?:(?!\p{Default_Ignorable_Code_Point})\p{M})*|\p{M}/gu;

/** Folds full-width forms, and turns runs of invisible characters into `gap`. */
function readText(original: string, gap: '' | ' '): Reading {
  const reading: Reading = { text: '', starts: [], ends: [] };
  let afterGap = false;

  for (const { 0: chunk, index } of original.matchAll(CHUNK)) {
    const invisible = INVISIBLE.test(chunk);
    const replacement = afterGap ? '' : gap;
    const folded = invisible ? replacement : chunk.normalize('NFKC');

    reading.text += folded;

    // One entry per UTF-16 unit, which is how match positions count.
    for (const _unit of folded.split('')) {
      reading.starts.push(index);
      reading.ends.push(index + chunk.length);
    }

    afterGap = invisible;
  }

  return reading;
}

function toSpan(
  { starts, ends }: Reading,
  { 0: value, index }: RegExpExecArray,
  label: string,
): Span {
  return {
    start: starts[index] ?? 0,
    end: ends[index + value.length - 1] ?? 0,
    label,
  };
}

function addMatches(
  detected: Detected,
  text: string,
  entities: Array<Entity>,
): void {
  for (const entity of entities) {
    const matches = text.match(PATTERNS[entity]) ?? [];

    if (matches.length > 0) {
      detected[entity] = [
        ...new Set([...(detected[entity] ?? []), ...matches]),
      ];
    }
  }
}

const MAX_DECODED_LENGTH = 10_000;
const BASE64_OR_HEX = /[A-Za-z0-9+/]{16,}={0,2}/g;

function decode(value: string): string {
  try {
    if (value.includes('%')) {
      return decodeURIComponent(value);
    }

    const isHex = /^[0-9a-fA-F]+$/.test(value) && value.length % 2 === 0;

    const bytes = isHex
      ? Array.from(value.match(/../g) ?? [], (pair) =>
          Number.parseInt(pair, 16),
        )
      : Array.from(atob(value), (char) => char.codePointAt(0) ?? 0);

    return new TextDecoder().decode(Uint8Array.from(bytes));
  } catch {
    // Not actually encoded, so there is nothing hidden to check.
    return '';
  }
}

/** Tokens that could be URL-encoded, hex or base64 values. */
function encodedTokens(text: string): Array<RegExpExecArray> {
  return [...text.matchAll(/[^\s"'<>]+/g)].flatMap((token) => {
    if (/%[0-9a-f]{2}/i.test(token[0])) {
      return [token];
    }

    return Array.from(token[0].matchAll(BASE64_OR_HEX), (match) =>
      Object.assign(match, { index: token.index + match.index }),
    );
  });
}

/** Finds PII, including values hidden by invisible or full-width characters. */
export function findPII(text: string, config: PIIConfig): PIIFindings {
  const plain = readText(text, '');
  // An invisible character can also be what separates a value from its label.
  const readings = [plain, readText(text, ' ')];
  const detected: Detected = {};
  const spans: Array<Span> = [];
  let complete = true;

  for (const reading of readings) {
    addMatches(detected, reading.text, config.entities);

    for (const entity of config.entities) {
      for (const match of reading.text.matchAll(PATTERNS[entity])) {
        spans.push(toSpan(reading, match, entity));
      }
    }
  }

  const encoded = config.detect_encoded_pii ? encodedTokens(plain.text) : [];

  for (const match of encoded) {
    const tooLong = match[0].length > MAX_DECODED_LENGTH;
    const decoded = tooLong ? '' : decode(match[0]);

    const entity = config.entities.find(
      (name) => decoded.match(PATTERNS[name]) !== null,
    );

    complete &&= !tooLong;

    if (entity !== undefined) {
      addMatches(detected, decoded, config.entities);
      spans.push(toSpan(plain, match, `${entity}_ENCODED`));
    }
  }

  return { detected, maskedText: maskSpans(text, spans), complete };
}

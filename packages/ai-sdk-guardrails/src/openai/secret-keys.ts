/**
 * Credential detection for the "Secret Keys" check: known key prefixes, bearer
 * tokens, random-looking strings and custom patterns.
 */

import { z } from 'zod';
import { maskSpans } from './mask-spans';

const isRegex = (source: string): boolean => {
  try {
    return new RegExp(source, 'g') instanceof RegExp;
  } catch {
    return false;
  }
};

export const secretKeysConfigSchema = z.object({
  threshold: z.enum(['strict', 'balanced', 'permissive']).default('balanced'),
  custom_regex: z
    .array(z.string().max(1024).refine(isRegex, 'Invalid regular expression'))
    .max(32)
    .optional(),
});

export type SecretKeysConfig = z.infer<typeof secretKeysConfigSchema>;

interface Sensitivity {
  minLength: number;
  minEntropy: number;
  minDiversity: number;
  /** Also flags word-like values, filenames and plain URL paths. */
  strict: boolean;
}

const SENSITIVITY: Record<SecretKeysConfig['threshold'], Sensitivity> = {
  strict: { minLength: 10, minEntropy: 3, minDiversity: 2, strict: true },
  balanced: { minLength: 10, minEntropy: 3.8, minDiversity: 3, strict: false },
  permissive: {
    minLength: 20,
    minEntropy: 3.5,
    minDiversity: 2,
    strict: false,
  },
};

const PREFIXED_KEY =
  /(?<![A-Za-z0-9])(?:[sp]k[-_]|gh[opsur]_|github_pat_|AKIA|xox[a-z]-|SG\.|hf_|AIza|(?:api|apikey|key|token|secret)-)[\w.%+~-]{6,}=*/g;

const WORD_PATH =
  /^(?:[A-Z]?[a-z]+|[A-Z]+|[vV]?\d{1,4})(?:[-_.](?:[A-Z]?[a-z]+|[A-Z]+|[vV]?\d{1,4}))*$/;

/** Checksums and UUIDs look random but are not credentials. */
const PUBLIC_ID =
  /^\W*(?:sha\d{1,3}[-:]|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\W*$)/i;

const FILE_NAME =
  /\.(?:bat|c|conf|cpp|cs|css|csv|docx?|go|h|html|ini|jar|jpe?g|jsx?|json|log|md|pdf|php|png|pptx?|py|rb|rs|sh|so|sql|tsx?|txt|vue|xlsx?|xml|ya?ml)$/i;

function entropy(value: string): number {
  const counts = new Map<string, number>();

  for (const char of value) {
    counts.set(char, (counts.get(char) ?? 0) + 1);
  }

  let bits = 0;

  for (const count of counts.values()) {
    const share = count / value.length;
    bits -= share * Math.log2(share);
  }

  return bits;
}

function looksRandom(value: string, level: Sensitivity): boolean {
  if (value.length < level.minLength) {
    return false;
  }

  if (!level.strict && (WORD_PATH.test(value) || FILE_NAME.test(value))) {
    return false;
  }

  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /\W/];
  const diversity = kinds.filter((kind) => kind.test(value)).length;

  return diversity >= level.minDiversity && entropy(value) >= level.minEntropy;
}

/** The secrets inside one token, split at whitespace and between JSON values. */
function secretsInToken(token: string, level: Sensitivity): Array<string> {
  const keys = (token.match(PREFIXED_KEY) ?? []).filter(
    (key) => level.strict || !WORD_PATH.test(key),
  );

  if (keys.length > 0) {
    return keys;
  }

  if (!level.strict && PUBLIC_ID.test(token)) {
    return [];
  }

  const isUrl = /^\W*https?:\/\//i.test(token);

  // The parts of a URL, or the values inside JSON and assignments.
  const parts = token.match(isUrl ? /[^/?#:@&=]+/g : /[\w.%+~/-]+=*/g) ?? [];
  const random = parts.filter((part) => looksRandom(part, level));

  if (random.length > 0) {
    return random;
  }

  return !isUrl && looksRandom(token, level) ? [token] : [];
}

const BEARER = /\bBearer\s+([\w.+~/-]{8,}=*)/gi;

function bearerTokens(text: string): Array<string> {
  return Array.from(text.matchAll(BEARER), ([, value = '']) => value).filter(
    (value) => /\d/.test(value),
  );
}

const CUSTOM_REGEX_TIMEOUT_MS = 250;
const MAX_CUSTOM_MATCHES = 1000;

// The patterns and texts are passed in as data, never as part of this code.
const MATCH_SCRIPT = `JSON.stringify([...new Set(patterns.flatMap((source) =>
  texts.flatMap((text) => text.match(new RegExp(source, 'g')) ?? []),
))])`;

/**
 * Matches of the config's own patterns. They can come from users, so they run
 * in `node:vm`, the only way to stop a regex that backtracks forever. Throws,
 * which blocks, on a timeout or where `node:vm` is missing.
 */
async function customMatches(
  patterns: Array<string>,
  texts: Array<string>,
): Promise<Array<string>> {
  if (patterns.length === 0) {
    return [];
  }

  // Dynamic import keeps node:vm out of browser bundles.
  const { runInNewContext } = await import('node:vm');
  let json: string;

  try {
    json = String(
      runInNewContext(
        MATCH_SCRIPT,
        { patterns, texts },
        { timeout: CUSTOM_REGEX_TIMEOUT_MS },
      ),
    );
  } catch (error) {
    throw new Error(
      `custom_regex did not finish within ${CUSTOM_REGEX_TIMEOUT_MS}ms`,
      { cause: error },
    );
  }

  const found = z.array(z.string()).parse(JSON.parse(json));

  // Masking takes one pass over the text per match.
  if (found.length > MAX_CUSTOM_MATCHES) {
    throw new Error(`custom_regex matched over ${MAX_CUSTOM_MATCHES} values`);
  }

  return found;
}

/** Markdown emphasis can split a key without changing how it reads. */
const withoutMarkdown = (text: string): string => text.replaceAll(/[*`]/g, '');

const readingsOf = (texts: Array<string>): Array<string> => [
  ...new Set(texts.flatMap((text) => [text, withoutMarkdown(text)])),
];

/**
 * Distinct secrets found in the text, longest first. Custom patterns match
 * against `textFields`, so anchors mean the start and end of one value.
 */
export async function findSecrets(
  text: string,
  config: SecretKeysConfig,
  textFields = [text],
): Promise<Array<string>> {
  const level = SENSITIVITY[config.threshold];

  const found = readingsOf([text]).flatMap((reading) => [
    ...reading
      .split(/\s+|"[:,]+/)
      .flatMap((token) => secretsInToken(token, level)),
    ...bearerTokens(reading),
  ]);

  const custom = await customMatches(
    config.custom_regex ?? [],
    readingsOf(textFields),
  );

  return [...new Set([...found, ...custom])]
    .filter((secret) => secret !== '')
    .toSorted((a, b) => b.length - a.length);
}

function positionsOf(text: string, value: string): Array<number> {
  const positions: Array<number> = [];
  let at = text.indexOf(value);

  while (at !== -1) {
    positions.push(at);
    at = text.indexOf(value, at + value.length);
  }

  return positions;
}

/** Masks each secret in the original text, also where Markdown splits it. */
export function maskSecrets(text: string, secrets: Array<string>): string {
  const plain = withoutMarkdown(text);
  const origins = Array.from(text.matchAll(/[^*`]/g), ({ index }) => index);

  const spans = secrets.flatMap((secret) => [
    ...positionsOf(text, secret).map((start) => ({
      start,
      end: start + secret.length,
      label: 'SECRET',
    })),
    ...positionsOf(plain, secret).map((at) => ({
      start: origins[at] ?? 0,
      end: (origins[at + secret.length - 1] ?? 0) + 1,
      label: 'SECRET',
    })),
  ]);

  return maskSpans(text, spans);
}

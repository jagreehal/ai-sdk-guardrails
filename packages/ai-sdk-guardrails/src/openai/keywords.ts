/**
 * Keyword matching for the "Keyword Filter" and "Competitors" checks.
 */

import { z } from 'zod';

export const keywordsConfigSchema = z.object({
  keywords: z.array(z.string().min(1)).min(1),
});

export type KeywordsConfig = z.infer<typeof keywordsConfigSchema>;

/** Folds full-width and other compatibility forms and drops invisible characters. */
export function foldText(text: string): string {
  return text
    .normalize('NFKC')
    .replaceAll(/\p{Default_Ignorable_Code_Point}/gu, '');
}

const WORD = String.raw`[\p{L}\p{N}_]`;
const startsWithWord = new RegExp(`^${WORD}`, 'u');
const endsWithWord = new RegExp(`${WORD}$`, 'u');

/** Case-insensitive whole-word matches of any keyword, each reported once. */
export function matchKeywords(
  text: string,
  keywords: Array<string>,
): Array<string> {
  const terms = keywords.flatMap((keyword) => {
    const term = foldText(keyword).replace(/[.,!?;:]+$/, '');

    if (term === '') {
      return [];
    }

    const escaped = term.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
    const left = startsWithWord.test(term) ? `(?<!${WORD})` : '';
    const right = endsWithWord.test(term) ? `(?!${WORD})` : '';

    return [left + escaped + right];
  });

  if (terms.length === 0) {
    return [];
  }

  const matches = foldText(text).matchAll(new RegExp(terms.join('|'), 'giu'));

  return [...new Set(Array.from(matches, ([match]) => match.toLowerCase()))];
}

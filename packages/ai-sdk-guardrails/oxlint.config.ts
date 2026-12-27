import autoAntiSlop from 'auto-anti-slop';
import { defineConfig } from 'oxlint';

export default defineConfig({
  ...autoAntiSlop,
  ignorePatterns: [
    ...(autoAntiSlop.ignorePatterns ?? []),
    'dist/**',
    'coverage/**',
  ],
  overrides: [
    ...(autoAntiSlop.overrides ?? []),
    {
      files: ['src/enhanced-types.ts'],
      rules: { 'typescript/no-explicit-any': 'off' },
    },
  ],
});

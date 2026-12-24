// ESLint flat config. The 1.8.6 code is dense on purpose; rules that only flag style stay off,
// rules that catch real bugs are errors.
'use strict';
const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
  { ignores: ['node_modules/**', 'data/**', 'install/windows/wa-counter/**'] },
  js.configs.recommended,
  {
    files: ['server/**/*.js', 'install/**/*.js', 'test/**/*.js', 'tools/**/*.js', 'eslint.config.js'],
    ignores: ['tools/preview/client.js'],
    languageOptions: { ecmaVersion: 2024, sourceType: 'commonjs', globals: { ...globals.node } },
  },
  {
    files: ['public/**/*.js', 'tools/preview/client.js'],
    languageOptions: { ecmaVersion: 2024, sourceType: 'script', globals: { ...globals.browser } },
    // the panel's scripts share functions and state through globals across <script> tags,
    // and use [, x][1] as a fallback idiom
    rules: { 'no-undef': 'off', 'no-sparse-arrays': 'off' },
  },
  {
    rules: {
      'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none' }],
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-useless-escape': 'warn',
    },
  },
];

'use strict';
// Lint policy for the API. Deliberately small: the rules here are the ones
// that catch real defects (a misspelled global, an unused import, a shadowed
// variable, a loose equality that hides a type bug) rather than a style
// opinion, so `npm run lint` stays useful and fast on a 5,000-line entry point.
const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
  js.configs.recommended,
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'commonjs',
      globals: { ...globals.node },
    },
    rules: {
      // An unused function argument is often part of an Express signature
      // (`(req, res, next)`), so only bindings are checked.
      'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }],
      // `catch (_) {}` is this codebase's way of saying "best effort".
      'no-empty': ['error', { allowEmptyCatch: true }],
      // `== null` is intentional (null or undefined); `==` otherwise is not.
      eqeqeq: ['error', 'smart'],
      'no-var': 'error',
      'no-shadow': 'error',
      'no-return-await': 'error',
      // require-atomic-updates is deliberately off: its heuristic flags the
      // ordinary `req.user = await ...` middleware idiom and any cached value
      // refreshed after an await, which is 4 of this file's 4 hits and none of
      // them a race. The real ones are covered by transactional writes.
    },
  },
];

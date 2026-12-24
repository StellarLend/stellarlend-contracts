// @ts-check
const tseslint = require('@typescript-eslint/eslint-plugin');
const tsparser = require('@typescript-eslint/parser');

// Rule subset kept deliberately small; @typescript-eslint v8 supports ESLint v9.
const safeRules = {
  '@typescript-eslint/no-explicit-any': 'warn',
  '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
  '@typescript-eslint/explicit-module-boundary-types': 'off',
  '@typescript-eslint/no-unsafe-declaration-merging': 'off',
  'no-console': 'off',
};

const jestGlobals = {
  afterAll: 'readonly',
  afterEach: 'readonly',
  beforeAll: 'readonly',
  beforeEach: 'readonly',
  describe: 'readonly',
  expect: 'readonly',
  fail: 'readonly',
  fdescribe: 'readonly',
  fit: 'readonly',
  it: 'readonly',
  jest: 'readonly',
  pit: 'readonly',
  spyOn: 'readonly',
  test: 'readonly',
  xdescribe: 'readonly',
  xit: 'readonly',
  xtest: 'readonly',
};

const baseLanguageOptions = {
  parser: tsparser,
  parserOptions: {
    ecmaVersion: 2020,
    sourceType: 'module',
  },
};

const basePlugins = {
  '@typescript-eslint': tseslint,
};

module.exports = [
  {
    files: ['src/**/*.ts'],
    ignores: [
      'dist/**',
      'node_modules/**',
      'src/**/__tests__/**',
      'src/**/*.test.ts',
    ],
    languageOptions: baseLanguageOptions,
    plugins: basePlugins,
    rules: safeRules,
  },
  {
    files: ['src/**/__tests__/**/*.ts', 'src/**/*.test.ts'],
    languageOptions: {
      ...baseLanguageOptions,
      globals: jestGlobals,
    },
    plugins: basePlugins,
    rules: {
      ...safeRules,
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
];

import js from '@eslint/js';
import { configs, plugins } from 'eslint-config-airbnb-extended';
import prettierConfig from 'eslint-config-prettier';
import globals from 'globals';

const tsAndJsFiles = ['**/*.{js,mjs,cjs,ts,tsx}'];
const webReactFiles = ['apps/web/src/**/*.{ts,tsx}'];
const testFiles = ['**/tests/**/*.{ts,tsx}', '**/*.test.{ts,tsx}'];

export default [
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/coverage/**',
      '.husky/**',
      'docs/**',
      'deploy/**',
      'data/**',
    ],
  },

  // Base JS + Airbnb Base + Airbnb TypeScript + Stylistic + Import-X plugins
  {
    name: 'w2fu/js-recommended',
    files: tsAndJsFiles,
    ...js.configs.recommended,
  },
  plugins.stylistic,
  plugins.importX,
  plugins.typescriptEslint,
  ...configs.base.recommended,
  ...configs.base.typescript,

  // Airbnb React + React Hooks + JSX a11y + TypeScript rules for @w2fu/web
  {
    ...plugins.react,
    files: webReactFiles,
  },
  {
    ...plugins.reactHooks,
    files: webReactFiles,
  },
  {
    ...plugins.reactA11y,
    files: webReactFiles,
  },
  ...configs.react.recommended.map((cfg) => ({
    ...cfg,
    files: webReactFiles,
  })),
  ...configs.react.typescript.map((cfg) => ({
    ...cfg,
    files: webReactFiles,
  })),

  // TypeScript project resolution & pragmatic NodeNext / React 19 / monorepo overrides
  {
    name: 'w2fu/ts-settings',
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      parserOptions: {
        projectService: false,
        project: [
          './packages/shared/tsconfig.json',
          './apps/api/tsconfig.json',
          './apps/api/tsconfig.test.json',
          './apps/web/tsconfig.json',
        ],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    settings: {
      'import-x/resolver': {
        typescript: {
          alwaysTryTypes: true,
          project: [
            './packages/shared/tsconfig.json',
            './apps/api/tsconfig.json',
            './apps/api/tsconfig.test.json',
            './apps/web/tsconfig.json',
          ],
        },
      },
    },
    rules: {
      // Modern TS / Node ESM / financial-engine loop compatibility
      'import-x/prefer-default-export': 'off',
      'import-x/extensions': 'off',
      'import-x/no-extraneous-dependencies': 'off',
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ForInStatement',
          message:
            'for..in loops iterate over the entire prototype chain; use Object.keys/entries instead.',
        },
        {
          selector: 'LabeledStatement',
          message: 'Labels are a form of GOTO; avoid using them.',
        },
        {
          selector: 'WithStatement',
          message: '`with` is disallowed in strict mode.',
        },
      ],
      'no-continue': 'off',
      'no-plusplus': 'off',
      'no-underscore-dangle': 'off',
      'no-await-in-loop': 'off',
      'no-console': 'off',
      'no-param-reassign': ['error', { props: false }],
      'no-nested-ternary': 'off',
      'no-bitwise': 'off',
      'max-classes-per-file': 'off',
      'no-void': ['error', { allowAsStatement: true }],
      'class-methods-use-this': 'off',
      'consistent-return': 'off',
      'default-case': 'off',
      'no-use-before-define': 'off',
      '@typescript-eslint/no-use-before-define': ['error', { functions: false, classes: false }],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': 'off',
      '@typescript-eslint/explicit-module-boundary-types': 'off',
    },
  },

  // React 19 automatic JSX runtime + MUI ergonomics
  {
    name: 'w2fu/react-overrides',
    files: webReactFiles,
    rules: {
      'react/react-in-jsx-scope': 'off',
      'react/require-default-props': 'off',
      'react/jsx-props-no-spreading': 'off',
      'react/function-component-definition': 'off',
      'react/no-array-index-key': 'warn',
      'react/jsx-no-bind': 'off',
      'react/prop-types': 'off',
      'jsx-a11y/label-has-associated-control': 'warn',
    },
  },

  // Plain JS/MJS scripts (build scripts, config files)
  {
    name: 'w2fu/mjs-scripts',
    files: ['**/*.{js,mjs,cjs}'],
    languageOptions: {
      globals: { ...globals.node },
    },
    rules: {
      'import-x/no-extraneous-dependencies': 'off',
      'import-x/extensions': 'off',
      'no-console': 'off',
      'no-underscore-dangle': 'off',
      'no-await-in-loop': 'off',
      'no-continue': 'off',
      'no-plusplus': 'off',
      'no-restricted-syntax': 'off',
    },
  },

  // Test files
  {
    name: 'w2fu/tests',
    files: testFiles,
    rules: {
      'max-classes-per-file': 'off',
      'import-x/no-relative-packages': 'off',
      'no-restricted-syntax': 'off',
      'no-promise-executor-return': 'off',
      'no-template-curly-in-string': 'off',
      '@typescript-eslint/no-empty-function': 'off',
      '@typescript-eslint/no-use-before-define': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-floating-promises': 'off',
    },
  },

  // Prettier always last to disable formatting rules that conflict with .prettierrc.json
  prettierConfig,
];

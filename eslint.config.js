import { resolve } from 'node:path'

import eslint from '@eslint/js'
import tseslint from 'typescript-eslint'

const NODE_AND_TEST_FILES = [
  '**/src/node/**/*.ts',
  '**/test/**/*.ts',
  '**/test/**/*.tsx',
  '**/vite.config.ts',
  '**/vitest.config.ts',
  '**/driver/**/*.ts',
  '**/wsl-reader/**/*.ts',
  'driver/**/*.ts',
  'src/node/**/*.ts',
  'test/**/*.ts',
  'test/**/*.tsx',
  'vite.config.ts',
  'vitest.config.ts',
]

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/dist-wsl-reader/**',
      '**/node_modules/**',
      '**/src-tauri/**',
      'scripts/**',
      'eslint.config.js',
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,
  {
    ignores: NODE_AND_TEST_FILES,
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    files: NODE_AND_TEST_FILES,
    languageOptions: {
      parserOptions: {
        project: [
          resolve(import.meta.dirname, 'packages/agent-logs/tsconfig.node.json'),
          resolve(import.meta.dirname, 'apps/runs/tsconfig.node.json'),
          resolve(import.meta.dirname, 'packages/run-share/tsconfig.node.json'),
          resolve(import.meta.dirname, 'apps/share-server/tsconfig.json'),
        ],
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unsafe-argument': 'error',
      '@typescript-eslint/no-unsafe-assignment': 'error',
      '@typescript-eslint/no-unsafe-call': 'error',
      '@typescript-eslint/no-unsafe-member-access': 'error',
      '@typescript-eslint/no-unsafe-return': 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/consistent-type-assertions': ['error', { assertionStyle: 'never' }],
    },
  },
  {
    files: ['**/test/**/*.ts', '**/test/**/*.tsx', 'test/**/*.ts', 'test/**/*.tsx'],
    rules: {
      '@typescript-eslint/consistent-type-assertions': ['error', { assertionStyle: 'as' }],
    },
  },
)

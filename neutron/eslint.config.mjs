import tseslint from 'typescript-eslint';
import eslint from '@eslint/js';

export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  {
    // Pure packages use tsconfig.pure.json so they aren't typechecked a second
    // time inside tsconfig.json's program.
    files: ['contracts/src/**/*.ts', 'core/src/**/*.ts', 'ports/src/**/*.ts'],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.pure.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    files: ['ui/**/*.ts', 'ui/**/*.tsx'],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    // The codebase forbids TypeScript enums (prefer string unions); disabling
    // no-unsafe-enum-assignment avoids deep recursive walks over the 63-command
    // Zod v4 CommandRegistry union that otherwise exceed Node's 2 GB heap cap.
    rules: {
      '@typescript-eslint/no-unsafe-enum-assignment': 'off',
      'no-restricted-syntax': [
        'error',
        {
          selector: 'TSEnumDeclaration',
          message: 'Use string literal unions instead of TypeScript enums.',
        },
      ],
    },
  },
  {
    // AD-2 second line of defense: no DOM globals in the pure layers.
    // (tsc already blocks them via lib/types; this catches dynamic access.)
    files: ['contracts/src/**/*.ts', 'core/src/**/*.ts', 'ports/src/**/*.ts'],
    rules: {
      'no-restricted-globals': [
        'error',
        { name: 'window', message: 'AD-2: no DOM in contracts/core/ports' },
        { name: 'document', message: 'AD-2: no DOM in contracts/core/ports' },
        { name: 'localStorage', message: 'AD-2: no DOM in contracts/core/ports' },
        { name: 'fetch', message: 'AD-2: no I/O in contracts/core/ports — use a port' },
      ],
    },
  },
  {
    // Config files, fixtures, and tests: no type-aware rules (not in tsconfig).
    files: [
      '**/*.config.ts',
      '**/*.config.mjs',
      '**/*.config.cjs',
      '**/*.mjs',
      '**/__fixtures__/**/*.ts',
      'boundaries.test.ts',
      'eslint.config.mjs',
      '.dependency-cruiser.cjs',
    ],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    // Node.js scripts (.mjs, .cjs): allow node globals.
    files: ['**/*.mjs', '**/*.cjs'],
    languageOptions: {
      globals: {
        process: 'readonly',
        console: 'readonly',
        module: 'writable',
        require: 'readonly',
        __dirname: 'readonly',
      },
    },
  },
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/target/**',
      'ui/dist/**',
      // Generated artifacts: the JSON Schema document and its scratch build dir.
      'contracts/schema/**',
      'contracts/dist-schema/**',
      // Vendored verbatim (MIT, liquid-glass): checked upstream, not here.
      'ui/main/src/shell/vendor/**',
    ],
  },
);

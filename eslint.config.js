import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node } },
    rules: { '@typescript-eslint/no-explicit-any': 'error' },
  },
  { files: ['**/*.tsx'], ...reactHooks.configs.flat.recommended },
  {
    // The terminal UI (Ink, no React Compiler) keeps one mutable session object and re-renders on
    // demand; the compiler-only purity/immutability/refs rules don't apply to it.
    files: ['src/tui.tsx'],
    rules: { 'react-hooks/purity': 'off', 'react-hooks/immutability': 'off', 'react-hooks/refs': 'off' },
  },
);

// Native Mod tests import claude-code/testing, supplied only by `claude plugin test plugins/4ge`.
// Keep them in that runner, as in the source repository, not in Vitest.
import { configDefaults } from 'vitest/config';

export default {
  test: {
    exclude: [
      ...configDefaults.exclude,
      '_runs/**',
      '.worktrees/**',
      'plugins/4ge/hooks/mod/operator.test.tsx',
      'plugins/4ge/hooks/mod/shadow.test.tsx',
    ],
  },
};

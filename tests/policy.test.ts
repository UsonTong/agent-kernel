import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDefaultPolicy, isLegacyProtectedTestPath, matchRiskPaths } from '../src/index.js';

test('matchRiskPaths uses identifier-boundary word matching and avoids false auth escalation on author paths', () => {
  const policy = createDefaultPolicy();
  assert.deepEqual(
    matchRiskPaths(['src/author.ts', 'src/authors/list.ts', 'src/authorship/meta.ts'], { policy }),
    [],
  );

  assert.deepEqual(
    matchRiskPaths(
      [
        'apps/api/src/modules/auth/login.ts',
        'src/userAuth.ts',
        'src/oauth/callback.ts',
        'src/authn_middleware.ts',
        'src/authz-guard.ts',
        'prisma/migrations/001/migration.sql',
        'src/payments/checkout.ts',
        'prisma/schema.prisma',
        '.github/workflows/ci.yml',
      ],
      { policy },
    ),
    [
      '.github/workflows/ci.yml',
      'apps/api/src/modules/auth/login.ts',
      'prisma/migrations/001/migration.sql',
      'prisma/schema.prisma',
      'src/authn_middleware.ts',
      'src/authz-guard.ts',
      'src/oauth/callback.ts',
      'src/payments/checkout.ts',
      'src/userAuth.ts',
    ],
  );
});

test('matchRiskPaths filters legacy test directories while preserving sensitive config paths and honoring exclusions', () => {
  assert.equal(isLegacyProtectedTestPath('apps/web/_test'), true);
  assert.equal(isLegacyProtectedTestPath('apps/api/tests'), true);
  assert.equal(isLegacyProtectedTestPath('tests'), true);
  assert.equal(isLegacyProtectedTestPath('apps/mobile/src/androidTest'), true);
  assert.equal(isLegacyProtectedTestPath('.github'), false);
  assert.equal(isLegacyProtectedTestPath('pnpm-lock.yaml'), false);
  assert.equal(isLegacyProtectedTestPath('.npmrc'), false);

  const legacyProtectedPaths = ['apps/web/_test', 'apps/api/tests', 'tests', '.github', 'pnpm-lock.yaml', '.npmrc'];
  assert.deepEqual(
    matchRiskPaths(['apps/web/_test/sample.mjs', 'apps/api/tests/test_sample.py'], { legacyProtectedPaths }),
    [],
  );
  assert.deepEqual(
    matchRiskPaths(['.github/dependabot.yml', 'pnpm-lock.yaml', '.npmrc', 'apps/web/_test/sample.mjs'], { legacyProtectedPaths }),
    ['.github/dependabot.yml', '.npmrc', 'pnpm-lock.yaml'],
  );

  assert.deepEqual(
    matchRiskPaths(['apps/api/tests/test_auth.py', 'src/author.ts'], {
      legacyProtectedPaths,
      excludePaths: ['apps/api/tests/test_auth.py'],
    }),
    [],
  );
  assert.deepEqual(
    matchRiskPaths(['tests/test_auth.spec.ts', 'apps/api/src/modules/auth/login.ts'], {
      ignoreTestPaths: true,
    }),
    ['apps/api/src/modules/auth/login.ts'],
  );
});

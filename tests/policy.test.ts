import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseStructuredReview } from '../src/verify/review.js';
import { adjudicateReview, classifyBlastRadius, parsePolicy, PolicyStore, reviewRepetition } from '../src/index.js';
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

test('ADR-23 default routing, overrides and partial policy updates are deterministic', () => {
  const policy = parsePolicy({ version: 1 });
  assert.deepEqual(policy.blastRadius, { enabled: true, maxFastFiles: 15, maxFastLines: 600 });
  assert.deepEqual(policy.reviewPolicy, { nonBlockingCategories: ['style', 'refactor', 'nitpick'],
    maxOscillationRepeats: 2, standaloneDepth: 'light', intermediateDepth: 'bypass' });
  const store = new PolicyStore(undefined, policy);
  store.update({ blastRadius: { maxFastLines: 12 }, reviewPolicy: { standaloneDepth: 'bypass' } });
  const next = store.update({ blastRadius: { maxFastFiles: 2 }, reviewPolicy: { intermediateDepth: 'full' } }).next;
  assert.equal(next.blastRadius.maxFastLines, 12);
  const local = { changedPaths: ['src/author.ts'], changedLines: 12, policy: next };
  assert.equal(classifyBlastRadius(local).reviewDepth, 'bypass');
  assert.equal(classifyBlastRadius({ ...local, waveRole: 'intermediate' }).reviewDepth, 'full');
  assert.equal(classifyBlastRadius({ ...local, changedLines: 13 }).tier, 'L2_full');
  assert.throws(() => parsePolicy({ blastRadius: { maxFastFiles: -1 } }));
  assert.throws(() => parsePolicy({ reviewPolicy: { intermediateDepth: 'none' } }));
  assert.throws(() => parsePolicy({ reviewPolicy: { maxOscillationRepeats: 1 } }));
});

test('ADR-23 routing gives risk and size precedence over docs, waves and requested fast', () => {
  const local = { changedPaths: ['src/author.ts'], changedLines: 1 };
  const docs = { ...local, changedPaths: ['guide.md', 'assets/logo.png'] };
  assert.equal(classifyBlastRadius(docs).tier, 'L0_docs');
  assert.equal(classifyBlastRadius({ ...local, changedPaths: ['docs/script.ts'] }).tier, 'L1_fast');
  const files = Array.from({ length: 15 }, (_, i) => `src/file${i}.ts`);
  assert.deepEqual(classifyBlastRadius({ changedPaths: files, changedLines: 600, verifyProfile: 'standard' }),
    { tier: 'L1_fast', effectiveVerifyProfile: 'fast', reviewDepth: 'light', reasons: ['auto_fast'] });
  assert.equal(classifyBlastRadius({ ...local, waveRole: 'intermediate' }).reviewDepth, 'bypass');
  for (const input of [
    { ...docs, forceFullVerify: true }, { ...docs, waveRole: 'join' as const },
    { ...docs, workflowMode: 'v2_guarded' as const }, { ...docs, changedLines: 601 },
    { ...local, changedPaths: [...files, 'one.ts'] }, { ...local, alwaysFullPaths: ['src/'] },
    { ...local, protectedEdit: true }, { ...local, contractRiskPaths: ['author'] },
    { ...local, projectId: 'sample', policy: parsePolicy({ projectRiskPaths: { sample: ['src'] } }) },
    ...['src/auth.ts', 'pnpm-lock.yaml', 'package-lock.json', 'package.json', 'tsconfig.app.json', 'yarn.lock',
      'src/billing/guide.md'].map(path => ({ ...local, changedPaths: [path] })),
  ]) {
    const route = classifyBlastRadius({ verifyProfile: 'fast', waveRole: 'intermediate', ...input });
    assert.equal(route.tier, 'L2_full', JSON.stringify(input));
    assert.equal(route.reviewDepth, 'full');
    assert.equal(route.effectiveVerifyProfile, 'standard');
    assert.ok(route.reasons.length);
  }
});

test('ADR-23 category ceilings retain evidence and never turn legacy refusals into approval', () => {
  for (const severity of ['P0', 'P1', 'HIGH'] as const) {
    for (const category of ['style', 'refactor', 'nitpick'] as const) {
      const finding = { severity, category, summary: 'Rename this', evidence: 'name', fix: 'shorten' };
      const { stats, findings } = adjudicateReview({ decision: 'reject', findings: [finding] });
      assert.deepEqual(findings, [{ ...finding, severity: 'P2', downgradedFrom: severity, ceilingApplied: true }]);
      assert.deepEqual(stats, { rawVerdict: 'reject', effectiveVerdict: 'approve', blockingCount: 0,
        advisoryCount: 1, ceilingDowngradedCount: 1, reviewBypassReason: null });
    }
  }
  for (const decision of ['reject', 'approve'] as const) {
    const { stats, findings } = adjudicateReview({ decision, findings: [] });
    assert.equal(stats.rawVerdict, decision);
    assert.equal(stats.effectiveVerdict, decision);
    assert.deepEqual(findings, []);
  }
  const p1 = { severity: 'P1', category: 'regression', summary: 'Missing entry' } as const;
  assert.equal(adjudicateReview({ decision: 'reject', summary: 'unstructured' }).stats.effectiveVerdict, 'reject');
  assert.equal(adjudicateReview({ decision: 'reject', findings: [{ ...p1, summary: '  ' }] }).stats.blockingCount, 0);
  assert.equal(adjudicateReview({ decision: 'reject', findings: [p1] },
    parsePolicy({ reviewPolicy: { nonBlockingCategories: ['regression'] } }).reviewPolicy).stats.effectiveVerdict, 'approve');
  const mixed = adjudicateReview({ decision: 'approve', findings: [p1, { ...p1, category: 'style' }] });
  assert.equal(mixed.stats.effectiveVerdict, 'reject');
  assert.equal(mixed.stats.blockingCount, 1);
  assert.equal(mixed.stats.advisoryCount, 1);
});

test('ADR-23 repeated signatures ignore order, line drift, whitespace and path spelling but never suppress P0', () => {
  const p1 = { severity: 'P1', category: 'bug', file: './src/App.ts', line: 5, summary: 'Missing entry.' } as const;
  const other = { ...p1, summary: 'Missing check' };
  const previous = { headCommit: 'old', summary: '', repeats: 1, blockers: [p1, other] };
  const policy = createDefaultPolicy().reviewPolicy;
  const repeated = [other, { ...p1, file: 'src\\app.ts', line: 17, summary: 'Missing   ENTRY' }];
  assert.deepEqual(reviewRepetition(repeated, previous, policy), { repeats: 2, oscillationDetected: true });
  assert.equal(reviewRepetition(repeated, previous, { ...policy, maxOscillationRepeats: 3 }).oscillationDetected, false);
  assert.equal(reviewRepetition([other], previous, policy).repeats, 1);
  assert.deepEqual(reviewRepetition([{ ...p1, severity: 'P0' }, other], previous, policy), {});
});

test('ADR-23 normalizes public router inputs and always verifies dependency and build files in full', () => {
  const route = (path: string, alwaysFullPaths: string[] = []) =>
    classifyBlastRadius({ changedPaths: [path], changedLines: 1, alwaysFullPaths, verifyProfile: 'fast' });
  assert.equal(route('.\\docs\\guide.md').tier, 'L0_docs');
  assert.ok(route('.\\src\\helpers\\app.ts', ['./src/helpers/']).reasons.includes('alwaysFullPaths'));
  for (const name of ['constraints.txt', 'constraints-dev.txt', 'Dockerfile.dev', 'Dockerfile.ci.local', 'go.sum', 'gradle.properties']) {
    const result = route('.\\tools\\' + name);
    assert.equal(result.tier, 'L2_full', name);
    assert.ok(result.reasons.includes('build_config'), name);
  }
});

test('ADR-23 normalizes model aliases, caps advisory categories and accepts null optional fields', () => {
  const parse = (verdict: string, severity: string, category: string) => parseStructuredReview(JSON.stringify({
    verdict, summary: 'Review', findings: [{ severity, category, summary: 'Name', file: null, line: null, evidence: null, fix: null }],
  }))!;
  for (const category of ['Style', 'Refactor', 'Nitpick']) {
    const result = parse(' REJECT ', ' High ', ' ' + category + ' ');
    assert.equal(result.decision, 'reject');
    const { stats, findings } = adjudicateReview(result);
    assert.equal(stats.effectiveVerdict, 'approve');
    assert.deepEqual(findings, [{ severity: 'P2', category: category.toLowerCase(), summary: 'Name',
      downgradedFrom: 'HIGH', ceilingApplied: true }]);
  }
  const result = parse(' Approve ', ' p2 ', 'Bug');
  assert.equal(result.decision, 'approve');
  const finding = result.findings![0]!;
  assert.equal(finding.file, undefined);
  assert.equal(finding.line, undefined);
  assert.equal(finding.evidence, undefined);
  assert.equal(finding.fix, undefined);
  assert.equal(parse('approve', 'unknown', 'bug').decision, 'unavailable');
});

test('ADR-23 uses evidence for substantive blockers with blank summaries and maps aliases before adjudication', () => {
  for (const [severity, level] of Object.entries({ CRITICAL: 'P0', HIGH: 'P1', P0: 'P0', P1: 'P1', MEDIUM: 'P2', LOW: 'P2', INFO: 'P2' })) {
    const result = parseStructuredReview(JSON.stringify({ verdict: 'approve', summary: 'Review',
      findings: [{ severity: severity.toLowerCase(), category: 'Bug', summary: '  ', evidence: ' Missing check ' }] }))!;
    const { stats, findings } = adjudicateReview(result);
    assert.equal(findings?.[0]?.severity, level, severity);
    assert.equal(findings?.[0]?.summary, level === 'P2' ? '' : 'Missing check');
    assert.equal(stats.effectiveVerdict, level === 'P2' ? 'approve' : 'reject');
    assert.equal(stats.ceilingDowngradedCount, 0);
  }
});

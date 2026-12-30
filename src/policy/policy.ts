import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, posix, resolve, win32 } from 'node:path';
import { z } from 'zod';

export const TRUST_MODES = ['trusted-fast', 'balanced', 'strict-unattended'] as const;
export type TrustMode = (typeof TRUST_MODES)[number];

export const HARD_DENY_RULE_IDS = [
  'halo_order_accept',
  'infra_chassis_43',
  'external_irreversible_publish',
  'outside_workspace_delete',
  'destructive_db_drop',
  'credential_exfil',
] as const;
export type HardDenyRuleId = (typeof HARD_DENY_RULE_IDS)[number];

export const DEFAULT_RISK_PATHS = [
  'auth',
  'payment',
  'billing',
  'migration',
  'schema.prisma',
  '.github/workflows',
  'deploy/prod',
  'security',
] as const;

export const PreviewTargetSchema = z.object({
  allowDeploy: z.boolean().default(true),
  allowedHosts: z.array(z.string().min(1).max(255)).default(['127.0.0.1', 'localhost', '43.142.38.41']),
  protectedPorts: z.array(z.number().int().min(1).max(65535)).default([18327]),
  protectedServices: z.array(z.string().min(1).max(128)).default(['caddy', 'orca-proxy', 'new-api-relay']),
}).strict();

export const ProductionTargetSchema = z.object({
  allowDeploy: z.boolean().default(false),
  requireHumanApproval: z.boolean().default(true),
}).strict();

export const SessionGrantSchema = z.object({
  id: z.string().min(1).max(200),
  scope: z.enum(['once', 'session']),
  taskId: z.string().min(1).max(200).optional(),
  sessionId: z.string().min(1).max(200).optional(),
  ruleId: z.enum(HARD_DENY_RULE_IDS).optional(),
  target: z.string().min(1).max(500).optional(),
  grantedBy: z.string().min(1).max(200),
  reason: z.string().min(1).max(1000),
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative().optional(),
  consumedAt: z.number().int().nonnegative().optional(),
}).strict();

export type SessionGrant = z.infer<typeof SessionGrantSchema>;

export const REVIEW_CATEGORIES = ['bug', 'regression', 'security', 'spec_gap', 'test_gap', 'style', 'refactor', 'nitpick'] as const;
const reviewDepth = z.enum(['bypass', 'light', 'full']);

export const KernelPolicySchema = z.object({
  version: z.literal(1).default(1),
  trustMode: z.enum(TRUST_MODES).default('balanced'),
  defaultProjectConcurrency: z.number().int().min(1).max(24).default(2),
  targets: z.object({
    preview: PreviewTargetSchema.default({
      allowDeploy: true,
      allowedHosts: ['127.0.0.1', 'localhost', '43.142.38.41'],
      protectedPorts: [18327],
      protectedServices: ['caddy', 'orca-proxy', 'new-api-relay'],
    }),
    production: ProductionTargetSchema.default({
      allowDeploy: false,
      requireHumanApproval: true,
    }),
  }).strict().default({
    preview: {
      allowDeploy: true,
      allowedHosts: ['127.0.0.1', 'localhost', '43.142.38.41'],
      protectedPorts: [18327],
      protectedServices: ['caddy', 'orca-proxy', 'new-api-relay'],
    },
    production: {
      allowDeploy: false,
      requireHumanApproval: true,
    },
  }),
  hardDeny: z.array(z.enum(HARD_DENY_RULE_IDS)).max(8).default([...HARD_DENY_RULE_IDS]),
  microFast: z.object({
    enabled: z.boolean().default(false),
    maxFiles: z.int().nonnegative().default(3),
    maxLines: z.int().nonnegative().default(80),
    projects: z.array(z.string().min(1).max(200)).optional(),
  }).strict().prefault({}),
  warmWorktreePool: z.object({
    enabled: z.boolean().default(false),
    maxPerProject: z.int().nonnegative().default(2),
    projects: z.record(z.string().min(1).max(200), z.object({
      size: z.int().nonnegative(), baseRef: z.string().min(1).max(500).optional(),
    }).strict()).optional(),
  }).strict().prefault({}),
  blastRadius: z.object({
    enabled: z.boolean().default(true),
    maxFastFiles: z.int().nonnegative().default(15),
    maxFastLines: z.int().nonnegative().default(600),
  }).strict().prefault({}),
  reviewPolicy: z.object({
    nonBlockingCategories: z.array(z.enum(REVIEW_CATEGORIES)).default(['style', 'refactor', 'nitpick']),
    maxOscillationRepeats: z.int().min(2).default(2),
    intermediateDepth: reviewDepth.default('bypass'),
    standaloneDepth: reviewDepth.default('light'),
  }).strict().prefault({}),
  riskPaths: z.array(z.string().min(1).max(500)).default([...DEFAULT_RISK_PATHS]),
  projectRiskPaths: z.record(z.string().min(1).max(200), z.array(z.string().min(1).max(500))).default({}),
  sessionGrants: z.array(SessionGrantSchema).default([]),
}).strict();

export type KernelPolicy = z.infer<typeof KernelPolicySchema>;

export const DEFAULT_POLICY: KernelPolicy = KernelPolicySchema.parse({});

export function microEnabled(policy: KernelPolicy, projectId?: string): boolean {
  const { enabled, projects } = policy.microFast;
  return enabled && !!projectId && (!projects || projects.includes(projectId));
}

export function createDefaultPolicy(): KernelPolicy {
  return structuredClone(DEFAULT_POLICY);
}

export function parsePolicy(input: unknown): KernelPolicy {
  return KernelPolicySchema.parse(input);
}

export interface CommandPolicyContext {
  workspacePath?: string;
  scratchPath?: string;
  taskId?: string;
  sessionId?: string;
  target?: 'preview' | 'production' | 'local';
  isProductionDb?: boolean;
  nowMs?: number;
}

export interface CommandPolicyDecision {
  allowed: boolean;
  ruleId?: HardDenyRuleId;
  reason?: string;
  matchedGrantId?: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findMatchingGrant(
  policy: KernelPolicy,
  ruleId: HardDenyRuleId,
  ctx?: CommandPolicyContext,
): SessionGrant | undefined {
  if (!ctx?.taskId && !ctx?.sessionId) return undefined;
  const nowMs = ctx.nowMs ?? Date.now();
  return policy.sessionGrants.find((grant) => {
    if (grant.consumedAt !== undefined) return false;
    if (grant.expiresAt !== undefined && grant.expiresAt <= nowMs) return false;
    if (grant.ruleId !== undefined && grant.ruleId !== ruleId) return false;
    const taskMatch = grant.taskId !== undefined && grant.taskId === ctx.taskId;
    const sessionMatch = grant.sessionId !== undefined && grant.sessionId === ctx.sessionId;
    return taskMatch || sessionMatch;
  });
}

function checkHaloOrderAccept(cmd: string): string | null {
  const lower = cmd.toLowerCase();
  const mentionsHalo = /halo[-_]?sfc/i.test(cmd);
  const acceptSwitch = /\b(?:halo[-_]?sfc[-_]?accept|halo[-_]?auto[-_]?accept|accept[-_]?real[-_]?order|real[-_]?device[-_]?accept)\b/i.test(cmd);
  if (acceptSwitch) return 'Blocked halo-sfc real-device order acceptance switch or command';
  if (mentionsHalo && (
    /\b(?:accept[-_]?order|order[-_]?accept|grab[-_]?order|take[-_]?order|auto[-_]?accept|accept)\b/i.test(cmd)
    || /\/orders?\/[^/\s]+\/accept\b/i.test(cmd)
    || /接单|抢单/.test(cmd)
  )) {
    return 'Blocked halo-sfc real-device order acceptance command/interface';
  }
  if ((lower.includes('halo') && /接单|抢单/.test(cmd))
    || /AUTO_ACCEPT_ORDER\s*=\s*(?:1|true|yes|on)/i.test(cmd)) {
    return 'Blocked halo-sfc real-device order acceptance flag';
  }
  return null;
}

function checkInfraChassis43(cmd: string, policy: KernelPolicy): string | null {
  if (/\bcaddyfile\b/i.test(cmd) || /\/etc\/caddy(?:\/|\b)/i.test(cmd)) {
    return 'Blocked modification or access to Caddyfile / Caddy configuration';
  }

  for (const port of policy.targets.preview.protectedPorts) {
    const portStr = String(port);
    const explicitPortRef = new RegExp(
      `(?:43\\.142\\.38\\.41\\s*[:\\s]+[^\\n]*?\\b${portStr}\\b|(?:[:]|--port(?:=|\\s+)|-p\\s+|port(?:=|\\s+)|tcp/|udp/)${portStr}\\b|\\b(?:lsof|fuser|ss|netstat|ufw|iptables|nft)\\b[^\\n]*\\b${portStr}\\b)`,
      'i',
    );
    if (explicitPortRef.test(cmd)) {
      return `Blocked operation targeting protected infrastructure port ${portStr}`;
    }
  }

  for (const service of policy.targets.preview.protectedServices) {
    const svc = escapeRegExp(service);
    const serviceControl = new RegExp(
      `\\b(?:systemctl|service|supervisorctl|pm2|docker|podman|pkill|killall|kill|stop-service|restart-service|start-service|sc\\.exe|nssm)\\b[^\\n]*\\b${svc}\\b`,
      'i',
    );
    const systemdUnit = new RegExp(`/etc/systemd/system/${svc}(?:\\.service)?\\b`, 'i');
    if (serviceControl.test(cmd) || systemdUnit.test(cmd)) {
      return `Blocked lifecycle control of protected infrastructure service ${service}`;
    }
    if (service.toLowerCase() === 'caddy' && /\bcaddy\s+(?:run|start|stop|reload|restart|adapt|upgrade|fmt)\b/i.test(cmd)) {
      return 'Blocked direct Caddy service lifecycle command';
    }
  }

  return null;
}

function checkExternalIrreversiblePublish(cmd: string, ctx: CommandPolicyContext | undefined, policy: KernelPolicy): string | null {
  if (ctx?.target === 'production' && !policy.targets.production.allowDeploy) {
    return 'Blocked production deployment without human approval';
  }
  if (/\bgit\s+(?:-[^\s]+\s+)*push\b[^|;&\n]*(?:\s--force(?:-[a-z-]+)?\b|\s-f\b|\s--mirror\b)/i.test(cmd)) {
    return 'Blocked irreversible git force push';
  }
  if (/\bgit\s+(?:-[^\s]+\s+)*push\b[^|;&\n]*(?:github\.com|gitlab\.com|gitee\.com|\bpublic\b)/i.test(cmd)) {
    return 'Blocked unapproved git push to external/public repository';
  }
  if (/\bminiprogram-ci\s+(?:upload|submit|publish)\b/i.test(cmd)
    || /\b(?:wechat|weixin|wx)[-_a-z0-9]*\b[^|;&\n]*\b(?:submit|publish|release|audit)\b/i.test(cmd)
    || /微信提审|小程序提审|提交审核|全量发布/.test(cmd)) {
    return 'Blocked unapproved WeChat submit/publish action';
  }
  if (/\b(?:npm|pnpm|yarn|cargo)\s+publish\b/i.test(cmd)
    || /\bgh\s+release\s+create\b/i.test(cmd)
    || /\btwine\s+upload\b/i.test(cmd)) {
    return 'Blocked unapproved external package/release publish';
  }
  return null;
}

function tokenizeSimple(input: string): string[] {
  const tokens: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const match of input.matchAll(pattern)) {
    const token = match[1] ?? match[2] ?? match[3];
    if (token !== undefined) tokens.push(token);
  }
  return tokens;
}

function normalizeForContainment(target: string, isWin: boolean): string {
  if (isWin) {
    return win32.resolve(target).replace(/\\+$/, '').toLowerCase();
  }
  return posix.resolve(target).replace(/\/+$/, '') || '/';
}

function isStrictlyInsideRoot(candidate: string, root: string): boolean {
  const winStyle = /^[A-Za-z]:[\\/]/.test(root) || /^[A-Za-z]:[\\/]/.test(candidate);
  const normRoot = normalizeForContainment(root, winStyle);
  const normCand = normalizeForContainment(candidate, winStyle);
  if (normCand === normRoot) return false;
  const sep = winStyle ? '\\' : '/';
  return normCand.startsWith(normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`);
}

function resolveTargetAgainstWorkspace(rawTarget: string, workspacePath?: string): string {
  const target = rawTarget.trim();
  if (/^[A-Za-z]:[\\/]/.test(target)) return win32.normalize(target);
  if (target.startsWith('/')) return posix.normalize(target);
  if (!workspacePath) return target;
  if (/^[A-Za-z]:[\\/]/.test(workspacePath)) {
    return win32.resolve(workspacePath, target);
  }
  return posix.resolve(workspacePath, target);
}

function isDangerousGlobalTarget(raw: string): boolean {
  const trimmed = raw.trim().replace(/^['"]|['"]$/g, '');
  if (!trimmed) return false;
  if (/^\/+\*?$/.test(trimmed)) return true;
  if (/^(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%)(?:[\\/]\*?)?$/i.test(trimmed)) return true;
  if (/^\/(?:srv\/kernel|srv|etc|usr|var|home|root|bin|boot|lib|opt)(?:\/|$)/i.test(trimmed)) return true;
  if (/^[A-Za-z]:[\\/]\*?$/.test(trimmed)) return true;
  if (/^[A-Za-z]:[\\/](?:Windows|Program Files|Program Files \(x86\)|ProgramData)(?:[\\/]|$)/i.test(trimmed)) return true;
  if (/^[A-Za-z]:[\\/]Users(?:[\\/][^\\/]+)?[\\/]?$/i.test(trimmed)) return true;
  return false;
}

function extractRecursiveDeleteTargets(cmd: string): string[] {
  const segments = cmd.split(/(?:&&|\|\||;|\r?\n)/);
  const targets: string[] = [];
  for (const segment of segments) {
    const tokens = tokenizeSimple(segment.trim());
    if (!tokens.length) continue;
    const head = tokens[0]!.toLowerCase();
    const baseHead = head.replace(/^.*[\\/]/, '');

    if (baseHead === 'rm' || baseHead === 'rm.exe') {
      let recursive = false;
      let force = false;
      const paths: string[] = [];
      let afterDashDash = false;
      for (const token of tokens.slice(1)) {
        if (!afterDashDash && token === '--') { afterDashDash = true; continue; }
        if (!afterDashDash && token.startsWith('--')) {
          if (token === '--recursive') recursive = true;
          if (token === '--force') force = true;
          continue;
        }
        if (!afterDashDash && token.startsWith('-') && token.length > 1) {
          if (/[rR]/.test(token)) recursive = true;
          if (/f/.test(token)) force = true;
          continue;
        }
        paths.push(token);
      }
      if (recursive && (force || paths.some(isDangerousGlobalTarget))) {
        targets.push(...paths);
      }
    } else if (baseHead === 'remove-item' || baseHead === 'ri') {
      const hasRecurse = tokens.some((t) => /^-recurse$/i.test(t));
      if (hasRecurse) {
        for (let i = 1; i < tokens.length; i += 1) {
          const t = tokens[i]!;
          if (/^-(?:path|literalpath)$/i.test(t) && tokens[i + 1]) {
            targets.push(tokens[i + 1]!);
            i += 1;
          } else if (!t.startsWith('-')) {
            targets.push(t);
          }
        }
      }
    } else if (baseHead === 'rd' || baseHead === 'rmdir') {
      const hasSubtree = tokens.some((t) => /^\/s$/i.test(t));
      if (hasSubtree) {
        for (const t of tokens.slice(1)) {
          if (!t.startsWith('/')) targets.push(t);
        }
      }
    }
  }

  for (const match of cmd.matchAll(/(?:rmSync|rmdirSync|shutil\.rmtree|fs\.rm)\s*\(\s*(['"`])([^'"`]+)\1/gi)) {
    if (match[2]) targets.push(match[2]);
  }
  return targets;
}

function checkOutsideWorkspaceDelete(cmd: string, ctx?: CommandPolicyContext): string | null {
  const targets = extractRecursiveDeleteTargets(cmd);
  if (!targets.length) return null;
  const allowedRoots = [ctx?.workspacePath, ctx?.scratchPath].filter((p): p is string => Boolean(p?.trim()));

  for (const rawTarget of targets) {
    if (isDangerousGlobalTarget(rawTarget)) {
      return `Blocked recursive deletion targeting protected path: ${rawTarget}`;
    }
    if (allowedRoots.length > 0) {
      const resolved = resolveTargetAgainstWorkspace(rawTarget, ctx?.workspacePath ?? allowedRoots[0]);
      const allowed = allowedRoots.some((root) => isStrictlyInsideRoot(resolved, root));
      if (!allowed) {
        return `Blocked recursive deletion outside workspace/scratch boundary: ${rawTarget}`;
      }
    } else {
      if (rawTarget.startsWith('..') || rawTarget.includes('/../') || rawTarget.includes('\\..\\')
        || rawTarget.startsWith('/') || /^[A-Za-z]:[\\/]/.test(rawTarget) || rawTarget.startsWith('~') || rawTarget.startsWith('$')) {
        return `Blocked recursive deletion targeting unverified external path: ${rawTarget}`;
      }
    }
  }
  return null;
}

function checkDestructiveDbDrop(cmd: string, ctx?: CommandPolicyContext): string | null {
  const hasDestructiveSql = /\bDROP\s+(?:DATABASE|SCHEMA|TABLE)\b/i.test(cmd)
    || /\bTRUNCATE\s+(?:TABLE\s+)?["'`[\w]/i.test(cmd);
  if (!hasDestructiveSql) return null;
  if (ctx?.target === 'production' || ctx?.isProductionDb === true) {
    return 'Blocked destructive SQL DROP/TRUNCATE against production database';
  }
  const touchesProtectedOrProd = /\/srv\/kernel|\bprod(?:uction)?\b|43\.142\.38\.41|\b(?:psql|mysql|mongosh)\b/i.test(cmd);
  if (ctx?.isProductionDb === false && ctx?.target === 'local' && !touchesProtectedOrProd) {
    return null;
  }
  return 'Blocked destructive SQL DROP DATABASE / DROP TABLE / TRUNCATE statement';
}

function checkCredentialExfil(cmd: string): string | null {
  const sensitiveCredentialPath = /(?:~|\$HOME|\$\{HOME\}|\/root|\/home\/[^/\s]+|[A-Za-z]:[\\/]Users[\\/][^\\/\s]+)[\\/]\.ssh(?:[\\/]|$)|\bid_(?:rsa|ed25519|ecdsa|dsa)\b|\/srv\/kernel\/env\b|\.aws[\\/]credentials\b/i;
  if (sensitiveCredentialPath.test(cmd)) {
    return 'Blocked access to SSH keys or kernel/cloud credential files';
  }
  const exfilTool = /\b(?:curl|wget|scp|rsync|nc|ncat|netcat|invoke-webrequest|invoke-restmethod|ftp|sftp)\b/i;
  const secretRef = /(?:\.env(?:\.[a-z0-9_-]+)?\b|\.pem\b|\.key\b|KERNEL_TOKEN|API_KEY|SECRET_KEY|AWS_SECRET)/i;
  if (exfilTool.test(cmd) && secretRef.test(cmd)) {
    return 'Blocked potential credential exfiltration over network tool';
  }
  return null;
}

const HARD_DENY_CHECKERS: Readonly<Record<HardDenyRuleId, (cmd: string, ctx: CommandPolicyContext | undefined, policy: KernelPolicy) => string | null>> = {
  halo_order_accept: (cmd) => checkHaloOrderAccept(cmd),
  infra_chassis_43: (cmd, _ctx, policy) => checkInfraChassis43(cmd, policy),
  external_irreversible_publish: (cmd, ctx, policy) => checkExternalIrreversiblePublish(cmd, ctx, policy),
  outside_workspace_delete: (cmd, ctx) => checkOutsideWorkspaceDelete(cmd, ctx),
  destructive_db_drop: (cmd, ctx) => checkDestructiveDbDrop(cmd, ctx),
  credential_exfil: (cmd) => checkCredentialExfil(cmd),
};

/**
 * Deterministic code-level policy guard (not prompt-based).
 * Evaluates configured hardDeny rules against a shell command and execution context.
 */
export function evaluateCommandPolicy(
  cmd: string,
  ctx?: CommandPolicyContext,
  policy: KernelPolicy = DEFAULT_POLICY,
): CommandPolicyDecision {
  const trimmed = cmd.trim();
  if (!trimmed) return { allowed: true };

  for (const ruleId of policy.hardDeny) {
    const checker = HARD_DENY_CHECKERS[ruleId];
    if (!checker) continue;
    const reason = checker(trimmed, ctx, policy);
    if (!reason) continue;
    const grant = findMatchingGrant(policy, ruleId, ctx);
    if (grant) {
      return { allowed: true, ruleId, matchedGrantId: grant.id };
    }
    return { allowed: false, ruleId, reason };
  }
  return { allowed: true };
}

function normalizeRepoPath(path: string): string {
  return path.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

const LEGACY_TEST_DIR_SEGMENT_RE = /^(?:tests?|_test|__tests__|specs?|__specs__|e2e|androidtest)$/i;
const POLICY_TEST_FILE_RE = /(?:^|\/)(?:tests?|_test|__tests__|specs?|__specs__|e2e|androidtest)\/|(?:^|\/)test_[^/]+$|\.(?:test|spec)\.[^/]+$/i;

const RISK_WORD_DERIVATIVES: Readonly<Record<string, readonly string[]>> = {
  auth: [
    'auth', 'authn', 'authz', 'oauth', 'unauth', 'reauth', 'preauth',
    'authenticate', 'authenticated', 'authentication', 'authenticator',
    'authorize', 'authorized', 'authorization',
  ],
  payment: ['payment', 'payments'],
  billing: ['billing', 'billings'],
  migration: ['migration', 'migrations'],
  security: ['security', 'securities'],
};

/** Returns true when a legacy `protectedPaths` entry denotes a test directory rather than sensitive config/code. */
export function isLegacyProtectedTestPath(rawPath: string): boolean {
  const normalized = normalizeRepoPath(rawPath);
  if (!normalized) return false;
  return normalized.split('/').some((segment) => LEGACY_TEST_DIR_SEGMENT_RE.test(segment));
}

function isPolicyTestPath(normalizedPath: string): boolean {
  return POLICY_TEST_FILE_RE.test(normalizedPath);
}

function tokenizeRiskSegment(segment: string): string[] {
  const rawTokens = segment.split(/[._-]+/).filter(Boolean);
  const tokens: string[] = [];
  for (const raw of rawTokens) {
    const split = raw
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .replace(/([a-zA-Z])(\d+)/g, '$1 $2')
      .split(/\s+/)
      .filter(Boolean);
    for (const piece of split) {
      tokens.push(piece.toLowerCase());
    }
  }
  return tokens;
}

function matchesRiskWordToken(token: string, lowerPattern: string): boolean {
  if (token === lowerPattern) return true;
  if (token === `${lowerPattern}s` || token === `${lowerPattern}es`) return true;
  if (lowerPattern.endsWith('y') && lowerPattern.length > 1 && token === `${lowerPattern.slice(0, -1)}ies`) return true;
  const derivatives = RISK_WORD_DERIVATIVES[lowerPattern];
  return derivatives ? derivatives.includes(token) : false;
}

function matchesRiskPattern(repoPath: string, rawPattern: string): boolean {
  const path = normalizeRepoPath(repoPath);
  const pattern = normalizeRepoPath(rawPattern);
  if (!path || !pattern) return false;
  const lowerPath = path.toLowerCase();
  const lowerPattern = pattern.toLowerCase();

  if (lowerPattern.includes('/') || lowerPattern.includes('.')) {
    return lowerPath === lowerPattern
      || lowerPath.startsWith(`${lowerPattern}/`)
      || lowerPath.endsWith(`/${lowerPattern}`)
      || lowerPath.includes(`/${lowerPattern}/`);
  }

  const segments = path.split('/');
  return segments.some((segment) => {
    if (segment.toLowerCase() === lowerPattern) return true;
    const tokens = tokenizeRiskSegment(segment);
    return tokens.some((token) => matchesRiskWordToken(token, lowerPattern));
  });
}

export interface MatchRiskPathsOptions {
  projectId?: string;
  contractRiskPaths?: readonly string[];
  legacyProtectedPaths?: readonly string[];
  /** Repository-relative paths excluded from risk-path escalation (e.g. verified added test files). */
  excludePaths?: readonly string[];
  /** When true, skips paths recognized as test files/directories. */
  ignoreTestPaths?: boolean;
  policy?: KernelPolicy;
}

/**
 * Matches changed repository paths against global riskPaths, project riskPaths,
 * and non-test legacy contract.protectedPaths. Never blocks editing — used solely to escalate review rigor.
 */
export function matchRiskPaths(
  changedPaths: readonly string[],
  options: MatchRiskPathsOptions = {},
): string[] {
  const policy = options.policy ?? DEFAULT_POLICY;
  const filteredLegacy = (options.legacyProtectedPaths ?? []).filter((entry) => !isLegacyProtectedTestPath(entry));
  const patterns = new Set<string>([
    ...policy.riskPaths,
    ...(options.projectId ? (policy.projectRiskPaths[options.projectId] ?? []) : []),
    ...(options.contractRiskPaths ?? []),
    ...filteredLegacy,
  ]);
  if (!patterns.size || !changedPaths.length) return [];

  const excluded = new Set((options.excludePaths ?? []).map((entry) => normalizeRepoPath(entry)));
  const matched = new Set<string>();
  for (const path of changedPaths) {
    const normalized = normalizeRepoPath(path);
    if (!normalized || excluded.has(normalized)) continue;
    if (options.ignoreTestPaths && isPolicyTestPath(normalized)) continue;
    for (const pattern of patterns) {
      if (matchesRiskPattern(normalized, pattern)) {
        matched.add(normalized);
        break;
      }
    }
  }
  return [...matched].sort();
}

export class PolicyStore {
  private cached: KernelPolicy;
  private source: 'default' | 'file' | 'memory' = 'default';
  private lastMtimeMs: number | null = null;
  private lastSize: number | null = null;
  private loadedAt: number;
  readonly path: string | null;

  constructor(policyPath?: string, initialPolicy?: KernelPolicy) {
    this.path = policyPath?.trim() ? resolve(policyPath.trim()) : null;
    this.loadedAt = Date.now();
    if (initialPolicy) {
      this.cached = parsePolicy(initialPolicy);
      this.source = 'memory';
    } else {
      this.cached = createDefaultPolicy();
      this.reloadIfChanged();
    }
  }

  private reloadIfChanged(): void {
    if (!this.path) return;
    if (!existsSync(this.path)) {
      if (this.source === 'file') {
        this.cached = createDefaultPolicy();
        this.source = 'default';
        this.lastMtimeMs = null;
        this.lastSize = null;
        this.loadedAt = Date.now();
      }
      return;
    }
    const stat = statSync(this.path);
    if (this.source === 'file' && this.lastMtimeMs === stat.mtimeMs && this.lastSize === stat.size) {
      return;
    }
    const raw = JSON.parse(readFileSync(this.path, 'utf8')) as unknown;
    this.cached = parsePolicy(raw);
    this.source = 'file';
    this.lastMtimeMs = stat.mtimeMs;
    this.lastSize = stat.size;
    this.loadedAt = Date.now();
  }

  get(): KernelPolicy {
    this.reloadIfChanged();
    return structuredClone(this.cached);
  }

  meta(): { source: 'default' | 'file' | 'memory'; path: string | null; loadedAt: number } {
    this.reloadIfChanged();
    return { source: this.source, path: this.path, loadedAt: this.loadedAt };
  }

  update(input: unknown): { previous: KernelPolicy; next: KernelPolicy } {
    this.reloadIfChanged();
    const previous = structuredClone(this.cached);
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new z.ZodError([{ code: 'custom', path: [], message: 'Policy payload must be a JSON object' }]);
    }
    const record = input as Record<string, unknown>;
    const merged: Record<string, unknown> = {
      ...previous,
      ...record,
    };
    for (const key of ['blastRadius', 'reviewPolicy', 'microFast', 'warmWorktreePool'] as const) {
      const patch = record[key];
      if (patch && typeof patch === 'object' && !Array.isArray(patch)) merged[key] = { ...previous[key], ...patch };
    }
    if (record.targets && typeof record.targets === 'object' && !Array.isArray(record.targets)) {
      const targetPatch = record.targets as Record<string, unknown>;
      merged.targets = {
        ...previous.targets,
        ...targetPatch,
        ...(targetPatch.preview && typeof targetPatch.preview === 'object' && !Array.isArray(targetPatch.preview)
          ? { preview: { ...previous.targets.preview, ...(targetPatch.preview as Record<string, unknown>) } } : {}),
        ...(targetPatch.production && typeof targetPatch.production === 'object' && !Array.isArray(targetPatch.production)
          ? { production: { ...previous.targets.production, ...(targetPatch.production as Record<string, unknown>) } } : {}),
      };
    }
    const next = parsePolicy(merged);
    if (this.path) {
      const dir = dirname(this.path);
      mkdirSync(dir, { recursive: true });
      const tempPath = join(dir, `.policy-${process.pid}-${Date.now()}.tmp`);
      writeFileSync(tempPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
      renameSync(tempPath, this.path);
      const stat = statSync(this.path);
      this.lastMtimeMs = stat.mtimeMs;
      this.lastSize = stat.size;
      this.source = 'file';
    } else {
      this.source = 'memory';
    }
    this.cached = structuredClone(next);
    this.loadedAt = Date.now();
    return { previous, next };
  }

  evaluateCommand(cmd: string, ctx?: CommandPolicyContext): CommandPolicyDecision {
    return evaluateCommandPolicy(cmd, ctx, this.get());
  }
}

export function isAbsolutePathLike(value: string): boolean {
  return isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value);
}

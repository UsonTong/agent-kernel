#!/usr/bin/env node
// 一句话接入新项目：定位仓库 -> 生成并实跑验货命令 -> Orca 登记 -> 内核登记 -> 热开启自动驾驶。
// 用法：node scripts/onboard-project.mjs <owner/repo | GitHub URL | 本地路径> [--id <id>] [--dry-run] [--json]
//       node scripts/onboard-project.mjs --remove <id>   （只允许删除没有任何任务的项目，用于清理测试登记）
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const NPM_CLI = 'C:/Program Files/nodejs/node_modules/npm/bin/npm-cli.js';
const DEFAULT_CLONE_ROOT = 'C:\\Users\\SC990785\\orca';
const DEFAULT_ORCA_BIN = join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Programs', 'orca', 'resources', 'bin', 'orca.exe');
const BASE_PROTECTED_PATHS = ['.github', '.gitlab-ci.yml', '.claude', '.codex', '.agents', '.vscode', '.mcp.json', '.orca', 'AGENTS.md', 'CLAUDE.md',
  '.gitignore', '.gitattributes', '.npmrc', '.pnpmrc', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'package-lock.json', 'package.json', '.env', '.env.example'];
const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', '.next', '.gradle', 'target', 'vendor']);
const SECRET_ENV = /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|PRIVATE|^GH_|^GITHUB_|^ANTHROPIC|^OPENAI|^AWS_|^AZURE_)/i;

export class OnboardError extends Error {
  constructor(message, step) { super(message); this.step = step; }
}

const posix = (value) => value.replace(/\\/g, '/');
const samePath = (a, b) => posix(a).replace(/\/+$/, '').toLowerCase() === posix(b).replace(/\/+$/, '').toLowerCase();

// ---------------------------------------------------------------- 参数解析

/** 把用户给的仓库参数解析成 GitHub 仓库、本地路径之一。纯函数，便于测试。 */
export function parseTarget(input, { exists = existsSync } = {}) {
  const raw = String(input ?? '').trim();
  if (!raw) throw new OnboardError('没有给仓库。请给 owner/repo、GitHub 链接或本地路径。', 'locate');
  const url = /^(?:https?:\/\/(?:www\.)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/\s]+)\/([^/\s?#]+?)(?:\.git)?(?:[/?#].*)?$/i.exec(raw);
  if (url) return { kind: 'github', owner: url[1], repo: url[2], slug: `${url[1]}/${url[2]}` };
  if (/^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('/') || raw.startsWith('.') || raw.startsWith('~')) return { kind: 'local', path: raw };
  const slug = /^([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+?)(?:\.git)?$/.exec(raw);
  if (slug && !exists(raw)) return { kind: 'github', owner: slug[1], repo: slug[2], slug: `${slug[1]}/${slug[2]}` };
  if (exists(raw)) return { kind: 'local', path: raw };
  throw new OnboardError(`看不懂这个仓库参数：${raw}。请给 owner/repo、GitHub 链接或本地路径。`, 'locate');
}

export function defaultProjectId(name) {
  const id = String(name).trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '');
  if (!id) throw new OnboardError(`无法从“${name}”生成项目 id，请用 --id 指定。`, 'locate');
  return id;
}

// ---------------------------------------------------------------- 技术栈识别与候选命令

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')); } catch { return undefined; }
}
const isFile = (path) => { try { return statSync(path).isFile(); } catch { return false; } };
const isDir = (path) => { try { return statSync(path).isDirectory(); } catch { return false; } };
const listDirs = (path) => { try { return readdirSync(path, { withFileTypes: true }).filter((e) => e.isDirectory() && !SKIP_DIRS.has(e.name) && !e.name.startsWith('.')).map((e) => e.name); } catch { return []; } };

function packageManagerOf(dir, pkg) {
  const declared = typeof pkg?.packageManager === 'string' ? pkg.packageManager.split('@')[0] : undefined;
  if (isFile(join(dir, 'pnpm-lock.yaml'))) return 'pnpm';
  if (isFile(join(dir, 'yarn.lock'))) return 'yarn';
  if (isFile(join(dir, 'package-lock.json'))) return 'npm';
  return declared === 'pnpm' || declared === 'yarn' ? declared : 'npm';
}
const hasOwnLock = (dir) => ['pnpm-lock.yaml', 'yarn.lock', 'package-lock.json'].some((name) => isFile(join(dir, name)));

/** 声明了 workspaces 的子包目录（只展开 `dir/*` 与确切目录），其次是常见的 apps/packages 约定目录。 */
function subPackageDirs(root, pkg) {
  const patterns = [];
  const workspaces = Array.isArray(pkg?.workspaces) ? pkg.workspaces : Array.isArray(pkg?.workspaces?.packages) ? pkg.workspaces.packages : [];
  patterns.push(...workspaces.filter((item) => typeof item === 'string'));
  const pnpmWorkspace = join(root, 'pnpm-workspace.yaml');
  if (isFile(pnpmWorkspace)) {
    for (const line of readFileSync(pnpmWorkspace, 'utf8').split(/\r?\n/)) {
      const match = /^\s*-\s*['"]?([^'"#\s]+)['"]?/.exec(line);
      if (match && !match[1].startsWith('!')) patterns.push(match[1]);
    }
  }
  const declared = patterns.length > 0;
  if (!declared) for (const group of ['apps', 'packages', 'services']) patterns.push(`${group}/*`);
  for (const name of ['web', 'frontend', 'backend', 'server', 'client', 'api']) if (!declared) patterns.push(name);
  const found = [];
  for (const pattern of patterns) {
    const clean = posix(pattern).replace(/^\.\//, '').replace(/\/+$/, '');
    const candidates = clean.endsWith('/*') || clean.endsWith('/**')
      ? listDirs(join(root, clean.replace(/\/\*+$/, ''))).map((name) => `${clean.replace(/\/\*+$/, '')}/${name}`)
      : [clean];
    for (const rel of candidates) if (!rel.includes('*') && isFile(join(root, rel, 'package.json')) && !found.includes(rel)) found.push(rel);
  }
  return { dirs: found.slice(0, 8), declaredWorkspaces: declared };
}

function npmCommand(args) { return { file: 'node', args: [NPM_CLI, ...args] }; }

function packageManagerCommand(pm, verb, script, extra = []) {
  if (verb === 'install') {
    if (pm === 'pnpm') return { file: 'pnpm', args: ['install', '--frozen-lockfile', '--ignore-scripts'] };
    if (pm === 'yarn') return { file: 'yarn', args: ['install', '--frozen-lockfile', '--ignore-scripts'] };
    return null; // npm 在调用处按有无 lock 文件处理
  }
  const args = script === 'test' && pm !== 'npm' ? ['run', 'test'] : script === 'test' ? ['test'] : ['run', script];
  const tail = extra.length ? ['--', ...extra] : [];
  if (pm === 'pnpm') return { file: 'pnpm', args: [...args, ...tail] };
  if (pm === 'yarn') return { file: 'yarn', args: [...args, ...tail] };
  return npmCommand([...args, ...tail]);
}

const TIMEOUTS = { install: 900_000, typecheck: 300_000, test: 900_000, build: 600_000 };
const SCRIPT_ORDER = [
  ['typecheck', ['typecheck', 'type-check', 'check-types', 'tsc']],
  ['test', ['test']],
  ['build', ['build']],
];

function nodeCandidates(root, dirRel, pkg, covered, pm, ownInstall) {
  const dir = dirRel === '.' ? root : join(root, dirRel);
  const out = [];
  const label = dirRel === '.' ? '' : `${dirRel} `;
  if (ownInstall) {
    const install = pm === 'npm'
      ? npmCommand([hasOwnLock(dir) ? 'ci' : 'install', '--ignore-scripts', '--no-audit', '--no-fund'])
      : packageManagerCommand(pm, 'install');
    out.push({ id: `${dirRel}:install`, label: `${label}安装依赖（${pm}）`, kind: 'install', cwd: dirRel, timeoutMs: TIMEOUTS.install, ...install });
  }
  const scripts = pkg?.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  for (const [kind, names] of SCRIPT_ORDER) {
    if (covered.has(kind)) continue;
    const name = names.find((candidate) => typeof scripts[candidate] === 'string' && scripts[candidate].trim());
    if (!name) continue;
    const body = scripts[name];
    if (kind === 'test' && /no test specified/i.test(body)) continue;
    const extra = kind === 'test' && /^\s*vitest(\s|$)/.test(body) && !/\b(run|--run|--watch[= ]false)\b/.test(body) ? ['--run'] : [];
    out.push({ id: `${dirRel}:${kind}`, label: `${label}${kind === 'test' ? '测试' : kind === 'build' ? '构建' : '类型检查'}（${pm} ${name}）`, kind, cwd: dirRel,
      timeoutMs: TIMEOUTS[kind], ...packageManagerCommand(pm, 'run', name, extra) });
  }
  return out;
}

const PY_CHECK_SCRIPT = [
  'import os,sys',
  'SKIP={".git","node_modules",".venv","venv","__pycache__",".pytest_cache","dist","build"}',
  'n=0',
  'for dp,dns,fns in os.walk("."):',
  ' dns[:]=[d for d in dns if d not in SKIP]',
  ' for fn in fns:',
  '  if fn.endswith(".py"):',
  '   p=os.path.join(dp,fn)',
  '   compile(open(p,"rb").read(),p,"exec")',
  '   n+=1',
  'print("py_checked",n)',
  'assert n>0,"no python files"',
].join('\n');

/** 兜底基础检查：git 可读，.mjs/.cjs 语法正确，json 能解析。仓库里没有这些文件也能通过。 */
export const BASE_CHECK_SCRIPT = [
  "const {execFileSync}=require('node:child_process'),fs=require('node:fs');",
  "const files=execFileSync('git',['ls-files','-z'],{encoding:'utf8',maxBuffer:1<<28}).split('\\0').filter(Boolean);",
  'let js=0,json=0;',
  'for(const f of files){if(!fs.existsSync(f))continue;',
  "if(/\\.(mjs|cjs)$/.test(f)){execFileSync(process.execPath,['--check',f],{stdio:'pipe'});js++;}",
  "else if(/(^|\\/)(package|package-lock|manifest|app|project)\\.json$/.test(f)){JSON.parse(fs.readFileSync(f,'utf8').replace(/^\\uFEFF/,''));json++;}}",
  "console.log('base_check_ok files='+files.length+' js='+js+' json='+json);",
].join('');

export function baseCheckCandidates() {
  return [
    { id: '.:base', label: '基础检查（git 可读、JS/JSON 语法）', kind: 'base', cwd: '.', timeoutMs: 120_000, file: 'node', args: ['-e', BASE_CHECK_SCRIPT] },
    { id: '.:base-git', label: '基础检查（git 仓库可读）', kind: 'base', cwd: '.', timeoutMs: 60_000, file: 'git', args: ['rev-parse', '--verify', 'HEAD'] },
  ];
}

/**
 * 识别技术栈并给出候选验货命令。不执行任何命令；python 解释器路径由调用方注入（默认 'python'）。
 * 返回 { stacks: string[], candidates: [{id,label,kind,file,args,cwd,timeoutMs}] }。
 */
export function detectStack(root, { pythonExe = 'python', javaExe = 'java' } = {}) {
  const stacks = [];
  const candidates = [];
  const pkg = readJson(join(root, 'package.json'));
  if (pkg) {
    const pm = packageManagerOf(root, pkg);
    const { dirs, declaredWorkspaces } = subPackageDirs(root, pkg);
    stacks.push(`Node（${pm}${dirs.length ? `，含 ${dirs.length} 个子包` : ''}）`);
    const rootCandidates = nodeCandidates(root, '.', pkg, new Set(), pm, true);
    candidates.push(...rootCandidates);
    const rootCovers = new Set(rootCandidates.map((item) => item.kind));
    for (const rel of dirs) {
      const subPkg = readJson(join(root, rel, 'package.json'));
      if (!subPkg) continue;
      const subDir = join(root, rel);
      const independent = hasOwnLock(subDir) || !declaredWorkspaces;
      const subPm = hasOwnLock(subDir) ? packageManagerOf(subDir, subPkg) : pm;
      // 根脚本已经覆盖的同名脚本不重复加；有自己 lock 文件的子项目是独立项目，脚本全加。
      candidates.push(...nodeCandidates(root, rel, subPkg, independent ? new Set() : rootCovers, subPm, independent));
    }
  } else {
    // 根目录没有 package.json 时，只在 monorepo 常见子目录里找带自己 lock 文件的独立 Node 项目。
    const { dirs } = subPackageDirs(root, undefined);
    const independents = dirs.filter((rel) => hasOwnLock(join(root, rel)));
    if (independents.length) stacks.push(`Node 子项目（${independents.join('、')}）`);
    for (const rel of independents) {
      const subPkg = readJson(join(root, rel, 'package.json'));
      candidates.push(...nodeCandidates(root, rel, subPkg, new Set(), packageManagerOf(join(root, rel), subPkg), true));
    }
  }
  const hasPython = ['pyproject.toml', 'requirements.txt', 'setup.py', 'setup.cfg', 'Pipfile'].some((name) => isFile(join(root, name)));
  if (hasPython) {
    stacks.push('Python');
    candidates.push({ id: '.:py-syntax', label: 'Python 语法检查', kind: 'check', cwd: '.', timeoutMs: 300_000, file: posix(pythonExe), args: ['-B', '-c', PY_CHECK_SCRIPT] });
    const deps = ['pyproject.toml', 'requirements.txt', 'requirements-dev.txt'].map((name) => (isFile(join(root, name)) ? readFileSync(join(root, name), 'utf8') : '')).join('\n');
    if (isDir(join(root, 'tests')) || isDir(join(root, 'test')) || /pytest/i.test(deps)) {
      if (isFile(join(root, 'uv.lock'))) {
        candidates.push({ id: '.:uv-pytest', label: '测试（uv run pytest）', kind: 'test', cwd: '.', timeoutMs: 900_000, file: 'uv', args: ['run', '--frozen', '--no-progress', 'pytest', '-q', '-p', 'no:cacheprovider'] });
      }
      candidates.push({ id: '.:pytest', label: '测试（pytest）', kind: 'test', cwd: '.', timeoutMs: 600_000, file: posix(pythonExe), args: ['-B', '-m', 'pytest', '-p', 'no:cacheprovider', '-q'] });
    }
  }
  const gradleBuild = ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'].some((name) => isFile(join(root, name)));
  if (gradleBuild) {
    const android = ['build.gradle', 'build.gradle.kts', 'app/build.gradle', 'app/build.gradle.kts'].some((name) => isFile(join(root, name)) && /com\.android/.test(readFileSync(join(root, name), 'utf8')));
    stacks.push(android ? 'Gradle（Android）' : 'Gradle');
    const task = android ? 'testDebugUnitTest' : 'test';
    if (isFile(join(root, 'gradle', 'wrapper', 'gradle-wrapper.jar'))) {
      // 不直接调 gradlew.bat：.bat/.cmd 在 execFile 下会报 spawn EINVAL，所以走 wrapper jar。
      candidates.push({ id: '.:gradle-test', label: `测试（gradle ${task}）`, kind: 'test', cwd: '.', timeoutMs: 1_200_000, file: posix(javaExe),
        args: ['-Dorg.gradle.appname=gradlew', '-classpath', 'gradle/wrapper/gradle-wrapper.jar', 'org.gradle.wrapper.GradleWrapperMain', task, '--console=plain', '--no-daemon'] });
    } else {
      candidates.push({ id: '.:gradle-test', label: `测试（gradle ${task}）`, kind: 'test', cwd: '.', timeoutMs: 1_200_000, file: 'gradle', args: [task, '--console=plain', '--no-daemon'] });
    }
  }
  if (isFile(join(root, 'Cargo.toml'))) {
    stacks.push('Rust');
    candidates.push({ id: '.:cargo-test', label: '测试（cargo test）', kind: 'test', cwd: '.', timeoutMs: 900_000, file: 'cargo', args: ['test', '--quiet'] });
  }
  if (isFile(join(root, 'go.mod'))) {
    stacks.push('Go');
    candidates.push({ id: '.:go-test', label: '测试（go test）', kind: 'test', cwd: '.', timeoutMs: 900_000, file: 'go', args: ['test', './...'] });
  }
  return { stacks, candidates: candidates.slice(0, 30) };
}

// ---------------------------------------------------------------- 命令实跑与筛选

function sanitizedEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !SECRET_ENV.test(key)) env[key] = value;
  return { ...env, CI: '1', GIT_TERMINAL_PROMPT: '0', npm_config_audit: 'false', npm_config_fund: 'false', ...extra };
}

function tail(text, lines = 6) {
  return String(text).split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-lines).join('\n').slice(-800);
}

/** 带超时地跑一条命令，返回 { exitCode, timedOut, error, output, durationMs }。超时会杀掉整个进程树。 */
export function runCommand(file, args, { cwd, timeoutMs, env = sanitizedEnv() }) {
  return new Promise((done) => {
    const started = Date.now();
    let output = '';
    let timedOut = false;
    let settled = false;
    const finish = (result) => { if (!settled) { settled = true; clearTimeout(timer); done({ durationMs: Date.now() - started, output: tail(output), ...result }); } };
    let child;
    try { child = spawn(file, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (error) {
      finish({ exitCode: null, timedOut: false, error: error.message }); return;
    }
    const collect = (chunk) => { output += chunk.toString('utf8'); if (output.length > 200_000) output = output.slice(-100_000); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', (error) => finish({ exitCode: null, timedOut, error: error.message }));
    child.on('close', (code) => finish({ exitCode: code, timedOut, error: undefined }));
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === 'win32' && child.pid) execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {});
      else child.kill('SIGKILL');
    }, timeoutMs);
  });
}

function gitOut(cwd, args, { allowFail = false } = {}) {
  return new Promise((done, fail) => {
    execFile('git', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 26, windowsHide: true, env: sanitizedEnv() }, (error, stdout, stderr) => {
      if (error && !allowFail) fail(new Error(`git ${args.join(' ')} 失败：${tail(stderr || error.message, 3)}`));
      else done(error ? undefined : stdout.trim());
    });
  });
}

function dropReason(result, trialTimeoutMs) {
  if (result.timedOut) return `超时（试跑上限 ${Math.round(trialTimeoutMs / 1000)} 秒）`;
  if (result.error) return `无法启动：${result.error}`;
  // 优先取最后一行真正的错误输出，跳过 npm/pnpm 回显的 "> 命令" 行。
  const lines = result.output.split('\n').filter(Boolean);
  const hint = [...lines].reverse().find((line) => !/^>/.test(line)) ?? lines.slice(-1)[0] ?? '';
  return `退出码 ${result.exitCode}${hint ? `：${hint.slice(0, 160)}` : ''}`;
}

/** 在临时 worktree 里逐条实跑候选命令，只保留退出码为 0 的。run 可注入，便于测试。 */
export async function screenCandidates(candidates, worktree, { run = runCommand, trialTimeoutMs = 600_000, totalBudgetMs = 1_800_000, now = Date.now } = {}) {
  const kept = [];
  const dropped = [];
  const started = now();
  for (const candidate of candidates) {
    const remaining = totalBudgetMs - (now() - started);
    if (remaining <= 0) { dropped.push({ ...candidate, reason: '试跑总时间用完，没有来得及跑' }); continue; }
    const timeout = Math.min(candidate.timeoutMs, trialTimeoutMs, remaining);
    const cwd = candidate.cwd === '.' ? worktree : join(worktree, candidate.cwd);
    const result = await run(candidate.file, candidate.args, { cwd, timeoutMs: timeout });
    const record = { ...candidate, exitCode: result.exitCode, durationMs: result.durationMs };
    if (result.exitCode === 0 && !result.timedOut && !result.error) kept.push(record);
    else dropped.push({ ...record, reason: dropReason(result, timeout), output: result.output });
  }
  return { kept, dropped };
}

export function buildContract(commands) {
  return {
    commands: commands.map(({ file, args, cwd, timeoutMs }) => ({ file, args, cwd, timeoutMs, continueAfterFailure: false })),
    protectedPaths: [...BASE_PROTECTED_PATHS],
    allowNewTestsWithSourceChanges: true,
  };
}

/** 从通过的命令里组出合同；全部失败时退回基础检查并标记 fallback。 */
export async function selectContract(candidates, worktree, options = {}) {
  let { kept, dropped } = await screenCandidates(candidates.filter((item) => item.kind !== 'base'), worktree, options);
  let fallback = false;
  if (!kept.length) {
    fallback = true;
    const base = baseCheckCandidates();
    const result = await screenCandidates(base, worktree, { ...options, trialTimeoutMs: 120_000 });
    // 基础检查只需要一条：第一条能跑通就不用第二条。
    const [first] = result.kept;
    kept = first ? [first] : [];
    dropped = [...dropped, ...result.dropped.filter((item) => !first || item.id !== first.id)];
    if (!kept.length) throw new OnboardError('连基础检查都没跑通（git 仓库读不出来），先不登记。请确认仓库至少有一个提交。', 'verify');
  }
  return { kept, dropped, fallback, contract: buildContract(kept) };
}

// ---------------------------------------------------------------- 仓库定位

async function remoteSlug(dir) {
  const url = await gitOut(dir, ['remote', 'get-url', 'origin'], { allowFail: true });
  const match = url && /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url);
  return match ? `${match[1]}/${match[2]}`.toLowerCase() : undefined;
}

export async function locateRepo(target, { cloneRoot = DEFAULT_CLONE_ROOT, log = () => {} } = {}) {
  let repoPath;
  let cloned = false;
  let reused = false;
  if (target.kind === 'local') {
    repoPath = resolve(target.path.startsWith('~') ? join(homedir(), target.path.slice(1)) : target.path);
    if (!isDir(repoPath)) throw new OnboardError(`本地路径不存在：${repoPath}`, 'locate');
  } else {
    repoPath = join(cloneRoot, target.repo);
    if (existsSync(repoPath)) {
      if (!isDir(join(repoPath, '.git'))) throw new OnboardError(`目录 ${repoPath} 已存在但不是 git 仓库，没有动它。请换个位置或先处理这个目录。`, 'locate');
      const slug = await remoteSlug(repoPath);
      if (slug !== target.slug.toLowerCase()) throw new OnboardError(`目录 ${repoPath} 已存在，但它的远端是 ${slug ?? '（没有 origin）'}，不是 ${target.slug}，没有动它。`, 'locate');
      reused = true;
      await gitOut(repoPath, ['fetch', '--quiet', 'origin'], { allowFail: true });
      log(`复用已有克隆 ${repoPath}`);
    } else {
      log(`克隆 ${target.slug} 到 ${repoPath}`);
      const result = await runCommand('gh', ['repo', 'clone', target.slug, repoPath], { cwd: cloneRoot && isDir(cloneRoot) ? cloneRoot : tmpdir(), timeoutMs: 600_000 });
      if (result.exitCode !== 0) {
        if (existsSync(repoPath)) rmSync(repoPath, { recursive: true, force: true });
        throw new OnboardError(`克隆 ${target.slug} 失败：${result.error ?? result.output.split('\n').slice(-1)[0] ?? '未知原因'}。请确认仓库名正确、gh 已登录且有权限。`, 'locate');
      }
      cloned = true;
    }
  }
  if (!(await gitOut(repoPath, ['rev-parse', '--git-dir'], { allowFail: true }))) throw new OnboardError(`${repoPath} 不是 git 仓库。`, 'locate');
  if (!(await gitOut(repoPath, ['rev-parse', '--verify', 'HEAD'], { allowFail: true }))) throw new OnboardError(`${repoPath} 还没有任何提交，没法接入。请先提交一次。`, 'locate');
  const head = await gitOut(repoPath, ['symbolic-ref', 'refs/remotes/origin/HEAD'], { allowFail: true });
  const defaultBranch = head ? head.replace(/^refs\/remotes\/origin\//, '') : (await gitOut(repoPath, ['branch', '--show-current'], { allowFail: true })) || 'main';
  return { repoPath: posix(repoPath), defaultBranch, cloned, reused };
}

// ---------------------------------------------------------------- 临时 worktree

export async function withTempWorktree(repoPath, defaultBranch, work) {
  const base = mkdtempSync(join(tmpdir(), 'onboard-'));
  const worktree = join(base, 'wt');
  let added = false;
  try {
    const ref = (await gitOut(repoPath, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${defaultBranch}`], { allowFail: true })) ? `origin/${defaultBranch}`
      : (await gitOut(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${defaultBranch}`], { allowFail: true })) ? defaultBranch : 'HEAD';
    await gitOut(repoPath, ['worktree', 'add', '--detach', '--force', worktree, ref]);
    added = true;
    return await work(worktree);
  } finally {
    if (added) await gitOut(repoPath, ['worktree', 'remove', '--force', worktree], { allowFail: true });
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    await gitOut(repoPath, ['worktree', 'prune'], { allowFail: true });
  }
}

// ---------------------------------------------------------------- Orca

function orcaBin() { return process.env.KERNEL_ORCA_BIN || (existsSync(DEFAULT_ORCA_BIN) ? DEFAULT_ORCA_BIN : 'orca'); }

async function orcaCommand(args) {
  const result = await runCommand(orcaBin(), [...args, '--json'], { cwd: tmpdir(), timeoutMs: 60_000 });
  if (result.exitCode !== 0) throw new OnboardError(`调用 Orca 失败：${result.error ?? (result.output || `退出码 ${result.exitCode}`)}。请确认 Orca 在运行。`, 'orca');
  return result;
}

async function orcaRepos() {
  const result = await new Promise((done) => {
    execFile(orcaBin(), ['repo', 'list', '--json'], { encoding: 'utf8', maxBuffer: 1 << 26, windowsHide: true, timeout: 60_000 }, (error, stdout, stderr) => done({ error, stdout, stderr }));
  });
  if (result.error && !result.stdout) throw new OnboardError(`调用 Orca 失败：${tail(result.stderr || result.error.message, 2)}。请确认 Orca 在运行。`, 'orca');
  let parsed;
  try { parsed = JSON.parse(result.stdout); } catch { throw new OnboardError('Orca 返回的仓库列表读不懂。', 'orca'); }
  return Array.isArray(parsed?.result?.repos) ? parsed.result.repos : [];
}

export async function ensureOrcaRepo(repoPath) {
  const find = (repos) => repos.find((repo) => typeof repo.path === 'string' && samePath(repo.path, repoPath));
  const existing = find(await orcaRepos());
  if (existing) return { id: existing.id, added: false };
  await orcaCommand(['repo', 'add', '--path', repoPath.replace(/\//g, '\\')]);
  const added = find(await orcaRepos());
  if (!added) throw new OnboardError('已调用 Orca 添加仓库，但在仓库列表里没有找到它。', 'orca');
  return { id: added.id, added: true };
}

// ---------------------------------------------------------------- 内核

export function loadKernelClient(env = process.env) {
  const path = env.AGENT_KERNEL_CLIENT_CONFIG || join(homedir(), '.config', 'agent-kernel', 'client.json');
  const config = readJson(path);
  if (!config?.url || !config?.token) throw new OnboardError(`读不到内核地址和 token：${path}`, 'kernel');
  return { url: String(config.url).replace(/\/+$/, ''), token: String(config.token) };
}

export function kernelApi(client, fetchImpl = fetch) {
  return async (method, path, body) => {
    let response;
    try {
      response = await fetchImpl(`${client.url}${path}`, {
        method, headers: { Authorization: `Bearer ${client.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'error', signal: AbortSignal.timeout(30_000),
      });
    } catch (error) { throw new OnboardError(`连不上内核（${client.url}）：${error.message}`, 'kernel'); }
    const text = await response.text();
    let data;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: response.status, ok: response.ok, data };
  };
}

// ---------------------------------------------------------------- 汇报

export function renderSummary(report) {
  const lines = [];
  const name = report.projectId;
  if (report.status === 'failed') {
    lines.push(`❌ 接入 ${name ?? ''} 没成功：${report.error}`.trim());
    if (report.done.length) lines.push(`已经做到：${report.done.join('；')}。`);
    lines.push(report.cleanup ?? '没有留下半登记的状态。');
    return lines.join('\n');
  }
  const prefix = report.status === 'dry-run' ? '🔍 试运行（没有登记任何东西）' : report.status === 'already' ? '✅ 已接入' : '✅ 接好了';
  lines.push(`${prefix}：${name}（${report.repoPath}，默认分支 ${report.defaultBranch}${report.stacks?.length ? `，识别为 ${report.stacks.join('、')}` : ''}）。`);
  if (report.status === 'already') {
    lines.push(report.autopilotHealed ? '内核里已有这个项目，但自动驾驶没开，这次补开了。' : '内核里已有这个项目且路径一致，没有重复登记。');
    return lines.join('\n');
  }
  if (report.commands) {
    lines.push(`验货用了 ${report.commands.kept.length} 条：${report.commands.kept.map((item) => item.label).join('、')}。`);
    if (report.commands.dropped.length) lines.push(`剔除了 ${report.commands.dropped.length} 条：${report.commands.dropped.map((item) => `${item.label}（${item.reason}）`).join('；')}。`);
    if (report.usedFallback) lines.push('验货命令没跑通，先按基础检查接入，建议补一条测试命令。');
  }
  if (report.status === 'dry-run') lines.push('这是试运行，没有登记 Orca、没有登记内核、没有开自动驾驶。');
  else lines.push(`自动驾驶已热开启（不用重启内核），可以直接给它派活：对「项目」Bot 说“给 ${name} 加一个……”。`);
  return lines.join('\n');
}

// ---------------------------------------------------------------- 主流程

export async function onboard(input, options = {}) {
  const log = options.log ?? (() => {});
  const report = { status: 'failed', done: [], projectId: undefined, cleanup: undefined };
  let registered = false;
  let api;
  try {
    const target = parseTarget(input);
    const located = await locateRepo(target, { log, ...(options.cloneRoot ? { cloneRoot: options.cloneRoot } : {}) });
    Object.assign(report, { repoPath: located.repoPath, defaultBranch: located.defaultBranch });
    report.done.push(located.cloned ? '已克隆仓库' : '已定位仓库');
    const projectId = options.id ?? defaultProjectId(target.kind === 'github' ? target.repo : basename(located.repoPath));
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(projectId)) throw new OnboardError(`项目 id「${projectId}」不合法，请用 --id 指定（字母数字和 . _ -）。`, 'locate');
    report.projectId = projectId;
    if (/ai-boq-pricing-demo/i.test(`${projectId} ${located.repoPath} ${target.slug ?? ''}`)) {
      throw new OnboardError('ai-boq-pricing-demo 留给主人自己接入，这里不处理。', 'locate');
    }

    // 内核已登记的项目：路径一致就不重复登记。
    if (!options.dryRun) {
      api = kernelApi(options.client ?? loadKernelClient(), options.fetch);
      const listed = await api('GET', '/api/projects');
      if (!listed.ok) throw new OnboardError(`读取内核项目列表失败（HTTP ${listed.status}）`, 'kernel');
      const existing = listed.data.find((project) => project.id === projectId);
      if (existing) {
        if (!samePath(existing.repoPath, located.repoPath)) {
          throw new OnboardError(`内核里已经有一个叫 ${projectId} 的项目，但路径是 ${existing.repoPath}，和这次的 ${located.repoPath} 不一致。如果是另一个仓库，请用 --id 换个名字。`, 'kernel');
        }
        Object.assign(report, { status: 'already', orcaRepoId: existing.orca_repo, autopilotHealed: false });
        if (!existing.autopilotEnabled) {
          const enabled = await api('POST', `/api/projects/${encodeURIComponent(projectId)}/autopilot`, { enabled: true });
          if (!enabled.ok) throw new OnboardError(`项目已登记，但开启自动驾驶失败（HTTP ${enabled.status}）。`, 'autopilot');
          report.autopilotHealed = true;
        }
        report.summary = renderSummary(report);
        return report;
      }
    }

    // 验货命令：识别技术栈 -> 临时 worktree 里实跑 -> 只保留通过的。
    log('识别技术栈并实跑验货命令（可能要几分钟）');
    const pythonExe = options.pythonExe ?? await resolvePython();
    const javaExe = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', 'java.exe') : 'java';
    const picked = await withTempWorktree(located.repoPath, located.defaultBranch, async (worktree) => {
      const detected = detectStack(worktree, { pythonExe, javaExe: existsSync(javaExe) ? javaExe : 'java' });
      const selected = await selectContract(detected.candidates, worktree, { trialTimeoutMs: options.trialTimeoutMs ?? 600_000 });
      return { ...selected, stacks: detected.stacks };
    });
    Object.assign(report, { stacks: picked.stacks, usedFallback: picked.fallback,
      commands: { kept: picked.kept.map(publicCommand), dropped: picked.dropped.map(publicCommand) } });
    report.done.push(`已实跑验货命令（通过 ${picked.kept.length} 条，剔除 ${picked.dropped.length} 条）`);
    if (options.dryRun) {
      report.status = 'dry-run';
      report.contract = picked.contract;
      report.summary = renderSummary(report);
      return report;
    }

    // Orca 登记
    const orca = await (options.ensureOrcaRepo ?? ensureOrcaRepo)(located.repoPath);
    report.orcaRepoId = orca.id;
    report.done.push(orca.added ? '已在 Orca 登记仓库' : 'Orca 里已有该仓库');

    // 内核登记
    const verifyCommand = picked.kept.map((item) => item.label).join(' + ').slice(0, 3900);
    const created = await api('POST', '/api/projects', { id: projectId, name: projectId, repoPath: located.repoPath, defaultBranch: located.defaultBranch,
      execution_environment: 'win-native', orca_repo: `id:${orca.id}`, maxConcurrency: 2, verifyCommand, contract: picked.contract });
    if (!created.ok) throw new OnboardError(`内核登记失败（HTTP ${created.status}）：${typeof created.data === 'object' ? created.data?.error : created.data}`, 'kernel');
    registered = true;
    report.done.push('已在内核登记项目');

    // 热开启自动驾驶
    const enabled = await api('POST', `/api/projects/${encodeURIComponent(projectId)}/autopilot`, { enabled: true });
    if (!enabled.ok) throw new OnboardError(enabled.status === 404
      ? '内核还没升级到支持热开启自动驾驶的版本（需要重启一次内核）'
      : `开启自动驾驶失败（HTTP ${enabled.status}）`, 'autopilot');
    report.done.push('已热开启自动驾驶');
    const health = await api('GET', '/health');
    report.autopilotListed = Boolean(health.ok && health.data?.autopilotProjects?.includes(projectId));
    if (!report.autopilotListed) throw new OnboardError('已开启自动驾驶，但 /health 的自动驾驶名单里没有这个项目，请检查项目状态。', 'autopilot');
    report.status = 'onboarded';
    report.summary = renderSummary(report);
    return report;
  } catch (error) {
    report.status = 'failed';
    report.error = error instanceof Error ? error.message : String(error);
    report.failedStep = error instanceof OnboardError ? error.step : 'unknown';
    if (registered && api) {
      // 没有任务的新登记项目可以安全回滚，避免留下半登记状态。
      const removed = await api('DELETE', `/api/projects/${encodeURIComponent(report.projectId)}`).catch(() => undefined);
      report.cleanup = removed?.ok ? '已把刚登记的内核项目撤销，没有留下半登记状态（重新运行即可）。'
        : `内核项目 ${report.projectId} 已登记但自动驾驶没开，撤销也没成功；重新运行同一条命令会补开。`;
    } else report.cleanup = report.done.length ? '内核里没有登记任何东西，重新运行即可。' : '没有留下任何登记。';
    report.summary = renderSummary(report);
    return report;
  }
}

function publicCommand(item) {
  return { id: item.id, label: item.label, file: item.file, args: item.args, cwd: item.cwd,
    ...(item.exitCode !== undefined ? { exitCode: item.exitCode } : {}), ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
    ...(item.reason ? { reason: item.reason } : {}) };
}

async function resolvePython() {
  const result = await runCommand('python', ['-c', 'import sys;print(sys.executable)'], { cwd: tmpdir(), timeoutMs: 15_000 });
  const exe = result.exitCode === 0 ? result.output.split('\n').filter(Boolean).slice(-1)[0] : undefined;
  return exe && existsSync(exe) ? exe : 'python';
}

export async function removeProject(id, options = {}) {
  try {
    const api = kernelApi(options.client ?? loadKernelClient(), options.fetch);
    const response = await api('DELETE', `/api/projects/${encodeURIComponent(id)}`);
    if (response.ok) return { status: 'removed', projectId: id, summary: `已从内核移除项目 ${id}（它没有任何任务）。Orca 里的仓库登记保留，需要的话在 Orca 里隐藏。` };
    const reason = response.status === 409 ? '它已经有任务/请求/决策记录，不允许删除' : response.status === 404 ? '内核里没有这个项目' : `HTTP ${response.status}`;
    return { status: 'failed', projectId: id, error: `移除 ${id} 失败：${reason}`, summary: `❌ 移除 ${id} 失败：${reason}` };
  } catch (error) {
    return { status: 'failed', projectId: id, error: error.message, summary: `❌ 移除 ${id} 失败：${error.message}` };
  }
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    id: { type: 'string' }, 'dry-run': { type: 'boolean' }, json: { type: 'boolean' }, remove: { type: 'string' }, timeout: { type: 'string' },
  } });
  const emit = (report) => {
    process.stdout.write(values.json ? `${JSON.stringify(report, null, 2)}\n` : `${report.summary}\n`);
    process.exitCode = report.status === 'failed' ? 1 : 0;
  };
  if (values.remove) { emit(await removeProject(values.remove)); return; }
  if (positionals.length !== 1) {
    emit({ status: 'failed', error: '用法：node scripts/onboard-project.mjs <owner/repo | GitHub 链接 | 本地路径> [--id <id>] [--dry-run] [--json]',
      summary: '用法：node scripts/onboard-project.mjs <owner/repo | GitHub 链接 | 本地路径> [--id <id>] [--dry-run] [--json]' });
    return;
  }
  const trial = values.timeout ? Number(values.timeout) * 1000 : undefined;
  const log = values.json ? () => {} : (message) => process.stderr.write(`… ${message}\n`);
  emit(await onboard(positionals[0], { ...(values.id ? { id: values.id } : {}), dryRun: values['dry-run'] ?? false, log,
    ...(trial && trial > 0 ? { trialTimeoutMs: trial } : {}), ...(process.env.ONBOARD_CLONE_ROOT ? { cloneRoot: process.env.ONBOARD_CLONE_ROOT } : {}) }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
}

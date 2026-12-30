import type { digest } from './digest.js';

export type IntakeLane = 'instant' | 'readonly_fast' | 'micro_code' | 'guarded';
export interface IntakeMessage {
  id: number;
  threadId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  attachments: string[];
  source: string;
  createdAt: number;
}
export interface IntakeContext {
  text: string;
  projectId: string | null;
  history: IntakeMessage[];
  recentMessages: Pick<IntakeMessage, 'threadId' | 'role' | 'content'>[];
  projects: { id: string; name: string }[];
  digest: ReturnType<typeof digest>;
}
export type IntakeClassifier = (context: IntakeContext) => Promise<IntakeLane>;

export function identifyProject(text: string, projects: IntakeContext['projects']): string | null {
  const input = text.toLowerCase();
  const matches = projects.flatMap(({ id, name }) => [name, id].flatMap(key => {
    const term = key.toLowerCase().trim();
    const index = input.indexOf(term);
    if (!term || index < 0 || (/\w/.test(term[0]!) && /\w/.test(input[index - 1] ?? ''))
      || (/\w/.test(term.at(-1)!) && /\w/.test(input[index + term.length] ?? ''))) return [];
    return [{ id, length: term.length }];
  })).sort((a, b) => b.length - a.length);
  const best = matches[0];
  return best && !matches.some(m => m.length === best.length && m.id !== best.id) ? best.id : null;
}

const guardedAction = /重构|发版|发布|部署|迁移|删除|大改|安全修复|\b(refactor|deploy|release|delete|migrate)\b/i;
const writeAction = /修改|改动|改下|改成|改为|改一下|改代码|再改|小改|调整|修复|修正|修一下|修下|修好|新增|实现|更新|提交|添加|替换|上线|写代码|重写|写一个|\b(fix|change|edit|update|implement|add|commit)\b/i;

export function requiresGuardedWorkflow(text: string): boolean {
  return guardedAction.test(text) || /权限|支付|通宵|全量/.test(text);
}

export function classify(text: string, micro: boolean): IntakeLane | undefined {
  if (guardedAction.test(text)) return 'guarded';
  if (writeAction.test(text)) {
    if (requiresGuardedWorkflow(text)) return 'guarded';
    return micro && /单点|小改|轻量|一处|一下|文案|错别字|颜色|样式|typo|small|minor/i.test(text) ? 'micro_code' : 'guarded';
  }
  if (/为什么|怎么回事|原因|什么情况|总结|解释|对比|分析|怎么解决|排查|只读|日志|链接|调研|定位|代码|https?:\/\/|\b(debug|inspect|research|logs?|investigate|why|explain|how)\b/i.test(text)) return 'readonly_fast';
  if (/进度|状态|待办|待决|队列|进行到哪|怎么样了|完成了吗|还剩多少|\b(status|progress|todo|queue)\b/i.test(text)) return 'instant';
  if (/查一下|帮我查|看看|问一下|\bcheck\b/i.test(text)) return 'readonly_fast';
  return undefined;
}

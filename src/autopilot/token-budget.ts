import { fileURLToPath } from 'node:url';

const kernel = fileURLToPath(new URL('../../../', import.meta.url));
export const tokenBrief = [
  '简单任务直接用原生批处理，合并无需中途决策的步骤，一次返回各项证据，不额外探测或包装。长命令单次等待，私存全日志，保留退出码、超时、取消和心跳。只处理授权脱敏内容。',
  `复杂任务可选工具（根目录 ${kernel}）scripts/token-read.mjs、dist/scripts/token-run.js。交接只补差异、证据、风险和下一步，按原要求独立复核。`,
  '可信用量50K/80K/120K摘要≤500/250/120字，80K交接，120K仅安全点建议换会话。未知不估，不强停，不截协议。',
].join('\n');

export const complexBrief = '在授权工作树用 node 调用上述绝对路径。重复批读才用前者，stdin {"task":"任务ID","requests":[{"file":"路径","find":"字面串"}]}，next 续读，独立复核用 force:true。后者参数为 毫秒 -- 程序 参数。';

export function guidance(tokens: number | undefined, safe: boolean) {
  const known = tokens !== undefined && Number.isSafeInteger(tokens) && tokens >= 0;
  const usage = known ? tokens : null;
  const n = usage ?? 0;
  return {
    usage, maxChars: n >= 120000 ? 120 : n >= 80000 ? 250 : n >= 50000 ? 500 : 1000,
    handoff: n >= 80000, suggestNewSession: n >= 120000 && safe,
  };
}

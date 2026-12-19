import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../../scripts/token-run.js', import.meta.url));
const reader = fileURLToPath(new URL('../../../scripts/token-read.mjs', import.meta.url));
export const tokenBrief = [
  `在授权工作树根目录批读脱敏源码，stdin JSON 给 node "${reader}"，如 {"task":"本次任务ID","requests":[{"file":"a.ts","start":1,"end":20},{"file":"b.ts","find":"foo"}],"budget":3000}。缓存仅记摘要，changed 重读，skipped 已读，next 续读；独立复核用 force:true，异常或超限用 reset:true 或定点核查原文件。`,
  '交接附增量 JSON {base,head,changed:[路径及行号],checks:[run,status,firstError],risks,next}。沿用原目标、约束与验收，复核者独立查差异并重跑验收，不凭摘要放行。',
  '长命令单次长等待，禁止空转轮询。用 node <内核绝对路径>/dist/scripts/token-run.js <超时毫秒> -- <程序> [参数]，工具不可达则本地重定向并保留退出码。仅限无密钥和用户原文的命令，完整日志私存，仅报脱敏摘要。保留原验收、超时、取消和真实进度上报。',
  '只按可信会话用量，未知不估。50K 起摘要≤500字，80K 起≤250字并交接，120K 起≤120字且仅在安全节点建议换会话，禁止强停。交接含阶段、已完成、证据、风险、下一步。不得截断必需协议。',
].join('\n').replace('<内核绝对路径>/dist/scripts/token-run.js', () => '"' + runner + '"');

export function guidance(tokens: number | undefined, safe: boolean) {
  const known = tokens !== undefined && Number.isSafeInteger(tokens) && tokens >= 0;
  const usage = known ? tokens : null;
  const n = usage ?? 0;
  return {
    usage, maxChars: n >= 120000 ? 120 : n >= 80000 ? 250 : n >= 50000 ? 500 : 1000,
    handoff: n >= 80000, suggestNewSession: n >= 120000 && safe,
  };
}

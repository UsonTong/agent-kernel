import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../../scripts/token-run.js', import.meta.url));
export const tokenBrief = [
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

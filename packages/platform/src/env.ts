// packages/platform/src/env.ts — Worker 环境变量黑名单清洗与防递归判定

import { ContractError, ERROR_CODES } from '@ovsr/protocol';

export const WORKER_ROLE_ENV_KEY = 'AGY_OVERSEER_WORKER_ROLE' as const;

function isBlacklistedEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return (
    upper.startsWith('ANTIGRAVITY_') ||
    upper.startsWith('PLUGIN_') ||
    upper === WORKER_ROLE_ENV_KEY
  );
}

/**
 * 环境变量黑名单清洗：
 * - 仅复制值为字符串的条目；
 * - 大小写不敏感剔除所有 ANTIGRAVITY_*、PLUGIN_* 与既有 AGY_OVERSEER_WORKER_ROLE；
 * - 保留代理、证书与工具链变量；
 * - 注入 AGY_OVERSEER_WORKER_ROLE = role（防递归守门）。
 */
export function buildWorkerEnv(
  baseEnv: Readonly<Record<string, unknown>>,
  role: string,
): Record<string, string> {
  if (typeof role !== 'string' || role.trim().length === 0) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'buildWorkerEnv 必须提供非空字符串 role。',
      { reason: 'invalid_worker_role' },
    );
  }

  const cleanEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value !== 'string') continue;
    if (isBlacklistedEnvKey(key)) continue;
    cleanEnv[key] = value;
  }

  cleanEnv[WORKER_ROLE_ENV_KEY] = role.trim();
  return cleanEnv;
}

/**
 * 防递归判定：
 * 仅当环境变量中 AGY_OVERSEER_WORKER_ROLE（大小写不敏感匹配键名）为字符串且 trim().length > 0 时返回 true；
 * 缺失、空串或纯空白均返回 false（放行）。
 */
export function hasWorkerRoleEnv(env: Readonly<Record<string, unknown>>): boolean {
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() !== WORKER_ROLE_ENV_KEY) continue;
    if (typeof value === 'string' && value.trim().length > 0) {
      return true;
    }
  }
  return false;
}

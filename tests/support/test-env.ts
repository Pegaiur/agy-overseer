// tests/support/test-env.ts — 测试环境构造助手（避免外层 Worker 环境变量干扰非防递归测试）

import { WORKER_ROLE_ENV_KEY } from '@ovsr/platform';

/** 构造剥离 AGY_OVERSEER_WORKER_ROLE 的干净环境变量副本（供非防递归测试在 Worker 宿主下自举运行）。 */
export function createNonWorkerEnv(
  overrides: Readonly<Record<string, string | undefined>> = {},
): Record<string, string | undefined> {
  const clean: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase() === WORKER_ROLE_ENV_KEY) continue;
    clean[key] = value;
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete clean[key];
    } else {
      clean[key] = value;
    }
  }
  return clean;
}

// packages/protocol/src/standby-policy.ts — 正交只读待命查询席（retention: 'standby'）单源资格校验、退出核验与追踪归属规则（零 node:*、零 DOM）

import { CODEX_ADAPTER_ID } from './codex-policy.ts';
import type { CaseTemplate, RunAccess } from './domain.ts';
import { ContractError, ERROR_CODES } from './errors.ts';
import type { ProtocolExitFact } from './exit-boundary.ts';
import type { CaseRetention } from './turn-spec-types.ts';

/** 只读待命查询席（retention: 'standby'）默认运行预算（受 1..64 上限约束，耗尽后可显式 extraRuns）。 */
export const STANDBY_DEFAULT_MAX_RUNS = 16 as const;

/** 支持自动会话复用且允许开启 retention: 'standby' 的规范驱动白名单。 */
export const STANDBY_SUPPORTED_ADAPTERS = Object.freeze([
  'agy-acp',
  CODEX_ADAPTER_ID,
] as const);

const STANDBY_SUPPORTED_ADAPTER_SET: ReadonlySet<string> = new Set(STANDBY_SUPPORTED_ADAPTERS);

export function isCaseRetention(value: unknown): value is CaseRetention {
  return value === 'close' || value === 'standby';
}

export function assertOptionalCaseRetention(value: unknown): CaseRetention | undefined {
  if (value === undefined) return undefined;
  if (!isCaseRetention(value)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `无效的 retention：${String(value)}（仅允许 close 或 standby）。`,
      { reason: 'invalid_retention' },
    );
  }
  return value;
}

export function isStandbySupportedAdapter(adapter: string | undefined | null): boolean {
  if (typeof adapter !== 'string') return false;
  return STANDBY_SUPPORTED_ADAPTER_SET.has(adapter.trim());
}

export interface ValidateStandbyEligibilityInput {
  readonly retention?: CaseRetention;
  readonly template: CaseTemplate | string;
  readonly purpose?: string;
  readonly access?: RunAccess;
  readonly workspaceMode?: string;
  readonly memberCount?: number;
  readonly adapter?: string;
  readonly ephemeral?: boolean;
}

/**
 * 正交只读待命查询席严格资格校验（受理入口同步 Fail-Closed，严禁静默降级为 'close'）：
 * - 仅允许 template === 'single'、单成员（memberCount === 1）、只读（access === 'read'）、非 worktree（direct 或只读 reuse）；
 * - 仅允许支持自动会话复用的驱动（agy-acp / codex-gpt）；
 * - 禁止与显式 ephemeral: true 共存。
 */
export function validateStandbyEligibility(input: ValidateStandbyEligibilityInput): void {
  if (input.retention !== 'standby') return;

  if (input.template !== 'single') {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `retention="standby" 仅支持 template="single" 单席只读查询，当前模板为 "${String(input.template)}"。`,
      { reason: 'standby_requires_single_template', details: { template: input.template } },
    );
  }

  if (input.memberCount !== undefined && input.memberCount !== 1) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `retention="standby" 仅支持单成员只读席位，当前成员数为 ${input.memberCount}。`,
      { reason: 'standby_requires_single_member', details: { memberCount: input.memberCount } },
    );
  }

  const normalizedPurpose =
    typeof input.purpose === 'string' ? input.purpose.trim() : undefined;
  if (
    (input.access !== undefined && input.access !== 'read') ||
    normalizedPurpose === 'implement'
  ) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'retention="standby" 严禁用于写任务（purpose="implement" / access="write"），仅支持只读查询席。',
      {
        reason: 'standby_requires_read_access',
        details: {
          ...(input.access !== undefined ? { access: input.access } : {}),
          ...(normalizedPurpose !== undefined ? { purpose: normalizedPurpose } : {}),
        },
      },
    );
  }

  if (input.workspaceMode === 'worktree') {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'retention="standby" 禁止新建独立 worktree，仅支持 direct 或只读 reuse 工作区模式。',
      { reason: 'standby_forbids_worktree', details: { workspaceMode: input.workspaceMode } },
    );
  }

  if (input.ephemeral === true) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'retention="standby" 依赖持久会话复用，禁止与 ephemeral=true 同时传入。',
      { reason: 'standby_forbids_ephemeral' },
    );
  }

  if (input.adapter !== undefined && !isStandbySupportedAdapter(input.adapter)) {
    throw new ContractError(
      ERROR_CODES.UNSUPPORTED,
      `驱动 "${input.adapter}" 不支持自动会话复用，禁止启用 retention="standby"（仅支持 ${STANDBY_SUPPORTED_ADAPTERS.join(' / ')}）。`,
      {
        reason: 'standby_adapter_unsupported',
        details: {
          adapter: input.adapter,
          supportedAdapters: [...STANDBY_SUPPORTED_ADAPTERS],
        },
      },
    );
  }
}

/** 严格核验真实收敛待命退出事实（防手动 pause(reason: 'standby_ready') 以 interrupted 冒充）。 */
export function isVerifiedStandbyReadyExit(
  exit: Pick<ProtocolExitFact, 'class' | 'reason'> | null | undefined,
): boolean {
  return exit != null && exit.class === 'converged' && exit.reason === 'standby_ready';
}

/**
 * submit-wait.ts 与 wait-orchestrator.ts 共享请求追踪归属单源规则：
 * - retention === 'standby' 的首派、同号重放与 wait(requestIds) 统一追踪对应 Case 段；
 * - case(start/resume) 始终追踪 Case 段；
 * - 普通 dispatch（retention: 'close'）有 runId 时追踪 Run 终态。
 */
export function resolveRequestWaitTrackingKind(input: {
  readonly op?: 'dispatch' | 'case';
  readonly receipt?: Readonly<Record<string, unknown>> | null;
  readonly payload?: Readonly<Record<string, unknown>> | null;
  readonly submittedRunId?: string;
  readonly submittedCaseId?: string;
}): 'run' | 'case' {
  const isStandby =
    input.receipt?.['retention'] === 'standby' ||
    input.payload?.['retention'] === 'standby';
  if (isStandby && input.submittedCaseId) {
    return 'case';
  }
  if (input.op === 'case') {
    return 'case';
  }
  return input.submittedRunId ? 'run' : 'case';
}

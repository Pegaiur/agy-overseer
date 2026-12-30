// packages/sidecar/src/dispatch-parse.ts — Run 启动载荷契约与 Codex 持久线程标题/项目名派生助手

import path from 'node:path';
import type {
  CaseTemplate,
  EphemeralTriState,
  PeerToolApprovalRule,
  RunAccess,
  WorktreeAttachment,
} from '@ovsr/protocol';
import type { AttachExistingWorktreeInput } from '@ovsr/drivers';

export const MAX_THREAD_TITLE_CHARS = 120;

export interface ResolveRunThreadTitleInput {
  readonly caseTitle?: string | null;
  readonly brief?: string | null;
  readonly caseId: string;
  readonly template: CaseTemplate | string;
  readonly alias?: string | null;
  readonly memberId?: string | null;
  readonly isBlindTurn?: boolean;
}

function normalizeInlineTitleSegment(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\x00-\x1f\x7f\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function clipTitleChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - 1)}…`;
}

/**
 * 统一派生 Codex 持久线程标题（总长 <= 120 字符）：
 * - 盲审轮（含 salon_blind 持久 seed）强制中性脱敏格式 `OVSR · ${template} · ${shortCase} · ${memberId}`（`shortCase` 剥离 `case-` 前缀后取前 8 位，空串兜底 `caseId.slice(0, 8)`），绝不暴露 brief 或敏感别名；
 * - 普通单发使用 caseTitle 或 brief 派生主标题；
 * - 普通多成员先为 ` · ${alias || memberId}` 预留长度，再裁剪主体确保总长 <= 120 字符。
 */
export function resolveRunThreadTitle(input: ResolveRunThreadTitleInput): string {
  const shortCase = input.caseId.replace(/^case-/, '').slice(0, 8) || input.caseId.slice(0, 8);
  const template = normalizeInlineTitleSegment(String(input.template || 'single')) || 'single';
  const memberId = normalizeInlineTitleSegment(input.memberId) || 'm1';

  if (input.isBlindTurn === true) {
    return clipTitleChars(`OVSR · ${template} · ${shortCase} · ${memberId}`, MAX_THREAD_TITLE_CHARS);
  }

  const baseTitle =
    normalizeInlineTitleSegment(input.caseTitle) ||
    normalizeInlineTitleSegment(input.brief) ||
    `OVSR · ${template} · ${shortCase}`;

  if (template === 'single') {
    return clipTitleChars(baseTitle, MAX_THREAD_TITLE_CHARS);
  }

  const label = normalizeInlineTitleSegment(input.alias) || memberId;
  const suffix = ` · ${label}`;
  if (suffix.length >= MAX_THREAD_TITLE_CHARS) {
    return clipTitleChars(label, MAX_THREAD_TITLE_CHARS);
  }
  const maxBaseLen = MAX_THREAD_TITLE_CHARS - suffix.length;
  return `${clipTitleChars(baseTitle, maxBaseLen)}${suffix}`;
}

/** 从项目根目录推导 Codex Desktop 项目兜底名称（仅在路径精确/最长祖先均未命中且唯一时兜底）。 */
export function deriveFallbackProjectName(projectRoot: string | null | undefined): string | undefined {
  if (typeof projectRoot !== 'string') return undefined;
  const cleaned = projectRoot.trim().replace(/[\\/]+$/, '');
  if (cleaned.length === 0) return undefined;
  const base = path.basename(cleaned).trim();
  return base.length > 0 && base !== '.' && base !== '..' ? base : undefined;
}

export interface ExpectedLockedCheckout {
  readonly checkoutRoot: string;
  readonly checkoutKey: string;
  readonly sourceCheckoutRoot?: string;
  /** 仅标记升级前缺失 t0 冻结快照的超旧在途行，允许复挂校验走只读物理兜底；默认/省略严格纯词法精确比对。 */
  readonly legacyUnfrozen?: true;
}

export interface IsolatedReadOnlyGuard {
  /** 冻结的来源检出物理根（若 legacyUnfrozen 则为待实探兜底的来源根）。 */
  readonly expectedSourceRoot: string;
  /** 作者工作树物理根，隔离只读成员实际 cwd 严禁落入该工作树。 */
  readonly authorWorktreeRoot: string;
  /** 仅标记升级前缺失 t0 冻结 sourceCheckoutRoot 的超旧行。 */
  readonly legacyUnfrozen?: true;
}

export interface LaunchRunRequest {
  readonly runId: string;
  readonly caseId: string;
  readonly segment: number;
  readonly memberId: string;
  readonly role: string;
  readonly adapter: string;
  readonly purpose: string;
  readonly access: RunAccess;
  readonly brief: string;
  readonly ephemeralTriState: EphemeralTriState;
  readonly ephemeral?: boolean;
  readonly cwd: string;
  readonly cwdRel: string;
  readonly sessionKey?: string;
  readonly memoryKey?: string;
  readonly memoryScope?: string | null;
  readonly hermesHome?: string;
  readonly independentBlind?: boolean;
  readonly checkoutKey?: string;
  readonly workerId?: string;
  readonly workerInstanceId?: string;
  readonly entryPaths?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly scope?: readonly string[];
  readonly sourceRunId?: string;
  readonly sourceMode?: 'default' | 'changes';
  readonly worktree?: WorktreeAttachment;
  readonly reuseWorktree?: AttachExistingWorktreeInput;
  readonly expectedLockedCheckout?: ExpectedLockedCheckout;
  readonly isolatedReadOnlyGuard?: IsolatedReadOnlyGuard;
  readonly resumeSessionId?: string;
  readonly sessionId?: string;
  readonly sessionDir?: string;
  readonly keepSessionDir?: boolean;
  readonly memberSlot?: number;
  readonly threadId?: string;
  readonly expectedLastTurnId?: string;
  readonly expectEmptyThreadHistory?: boolean;
  readonly projectName?: string;
  readonly fallbackProjectName?: string;
  readonly threadTitle?: string;
  readonly threadTitleKind?: 'blind_placeholder' | 'topic';
  readonly expectedBlindTitle?: string;
  readonly sessionMeta?: Readonly<Record<string, unknown>> | null;
  readonly contextMode?: 'full' | 'delta';
  readonly resumedFromRunId?: string;
  readonly sessionResetReason?: string;
  readonly model?: string;
  readonly thoughtLevel?: string;
  readonly mode?: string | null;
  readonly directivePostId?: number;
  readonly resumeMessage?: string;
  readonly isMultiMember?: boolean;
  readonly inlinePeerActive?: boolean;
  readonly allowedAskTargets?: readonly string[];
  readonly mcpServers?: readonly Readonly<Record<string, unknown>>[];
  readonly peerToolApproval?: PeerToolApprovalRule;
  readonly deadlineAt?: number;
  readonly injectSavepointError?: () => void;
}

export interface StartSingleCaseLaunchMeta {
  readonly ephemeralTriState: EphemeralTriState;
  readonly ephemeral?: boolean;
  readonly cwd: string;
  readonly cwdRel: string;
  readonly workerId?: string;
  readonly workerInstanceId?: string;
  readonly threadId?: string;
  readonly projectName?: string;
  readonly fallbackProjectName?: string;
  readonly threadTitle?: string;
  readonly memoryScope?: string | null;
  readonly hermesHome?: string;
  readonly checkoutKey?: string;
  readonly entryPaths?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly scope?: readonly string[];
  readonly sourceRunId?: string;
  readonly sourceMode?: 'default' | 'changes';
  readonly worktree?: WorktreeAttachment;
  readonly reuseWorktree?: AttachExistingWorktreeInput;
  readonly expectedLockedCheckout?: ExpectedLockedCheckout;
  readonly isolatedReadOnlyGuard?: IsolatedReadOnlyGuard;
  readonly resumeSessionId?: string;
  readonly sessionId?: string;
  readonly keepSessionDir?: boolean;
  readonly model?: string;
  readonly thoughtLevel?: string;
  readonly mode?: string | null;
  readonly directivePostId?: number;
  readonly resumeMessage?: string;
  readonly isMultiMember?: boolean;
  readonly inlinePeerActive?: boolean;
  readonly allowedAskTargets?: readonly string[];
  readonly mcpServers?: readonly Readonly<Record<string, unknown>>[];
  readonly peerToolApproval?: PeerToolApprovalRule;
  readonly deadlineAt?: number;
  readonly injectSavepointError?: () => void;
}

// packages/sidecar/src/peer-inline.ts — 轮内 peer-mcp 临时凭据管理、/v1/peer-ask 脱离父队列调度与父停级联取消

import crypto from 'node:crypto';
import {
  ContractError,
  ERROR_CODES,
  isActiveRunStatus,
  type CompiledCaseMember,
  type CompiledCasePlan,
  type DriverRegistryPort,
  type PeerToolApprovalRule,
  type PluginProfile,
  type ProtocolTurnContext,
  type TerminalRunStatus,
  type TurnStage,
} from '@ovsr/protocol';
import type { StoreHandle } from '@ovsr/store';
import { computeHermesReservationMemoryKey } from './session-wiring.ts';

export const INLINE_PEER_DEFAULT_WAIT_MS = 90_000;
export const INLINE_PEER_MAX_REPLY_BYTES = 64 * 1024; // 64 KiB
export const INLINE_PEER_MAX_QUESTION_CHARS = 4_000;
export const INLINE_PEER_MAX_TO_CHARS = 64;
export const INLINE_PEER_MAX_REFS = 16;
export const INLINE_PEER_MAX_REF_CHARS = 512;

export interface PeerServerEndpoint {
  readonly port: number;
  readonly mcpEntryPath: string;
  readonly profile: PluginProfile;
}

export interface InlinePeerPreparationResult {
  readonly inlinePeerActive: boolean;
  readonly allowedTargets: readonly string[];
  readonly token?: string;
  readonly mcpServers?: readonly Readonly<Record<string, unknown>>[];
  readonly peerToolApproval?: PeerToolApprovalRule;
}

export interface InlinePeerAskRequestBody {
  readonly parentRunId: string;
  readonly token: string;
  readonly to: string;
  readonly question: string;
  readonly refs?: readonly string[];
  readonly timeoutMs?: number;
}

export interface InlinePeerAskSuccessData {
  readonly askPostId: number;
  readonly childRunId: string;
  readonly replyPostId: number | null;
  readonly from: string;
  readonly status: TerminalRunStatus;
  readonly reply: string;
  readonly truncated?: boolean;
  readonly totalBytes?: number;
  readonly readHint?: {
    readonly view: 'artifact';
    readonly runId: string;
    readonly offset: number;
  };
}

export interface InlineChildSettlementNotice {
  readonly childRunId: string;
  readonly parentRunId: string;
  readonly status: TerminalRunStatus;
  readonly reason: string | null;
  readonly replyPostId: number | null;
  readonly fullReportText: string;
}

interface InlinePeerGrant {
  readonly parentRunId: string;
  readonly caseId: string;
  readonly segment: number;
  readonly parentMemberId: string;
  readonly parentStage: TurnStage;
  readonly parentCycle?: number;
  readonly workspaceId: string | null;
  readonly allowedTargets: readonly string[];
  readonly memberById: ReadonlyMap<string, CompiledCaseMember>;
  readonly tokenBuf: Buffer;
  readonly deadlineAt: number;
  inlineSeq: number;
  revoked: boolean;
  readonly activeChildRunIds: Set<string>;
}

interface ChildWaiter {
  readonly parentRunId: string;
  readonly askPostId: number;
  readonly childRunId: string;
  readonly toMemberId: string;
  readonly resolve: (data: InlinePeerAskSuccessData) => void;
  readonly reject: (err: ContractError) => void;
  readonly timer: NodeJS.Timeout;
  settled: boolean;
}

function truncateUtf8Bytes(text: string, maxBytes: number): {
  readonly text: string;
  readonly truncated: boolean;
  readonly totalBytes: number;
} {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false, totalBytes: buf.byteLength };
  }
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return {
    text: buf.subarray(0, end).toString('utf8'),
    truncated: true,
    totalBytes: buf.byteLength,
  };
}

function timingSafeTokenMatch(expectedBuf: Buffer, candidate: string): boolean {
  const candBuf = Buffer.from(candidate, 'utf8');
  if (candBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, candBuf);
}

export interface PeerInlineHubOptions {
  readonly instanceId: string;
  readonly store: StoreHandle;
  readonly drivers: DriverRegistryPort;
  readonly launchChildRun: (params: {
    readonly childRunId: string;
    readonly caseId: string;
    readonly segment: number;
    readonly member: CompiledCaseMember;
    readonly workspaceId: string | null;
    readonly brief: string;
    readonly parentRunId: string;
  }) => boolean | void | Promise<boolean | void>;
  readonly cancelChildRun: (childRunId: string, cause: string) => void;
  readonly defaultWaitMs?: number;
}

export class PeerInlineHub {
  readonly #instanceId: string;
  readonly #store: StoreHandle;
  readonly #drivers: DriverRegistryPort;
  readonly #launchChildRun: PeerInlineHubOptions['launchChildRun'];
  readonly #cancelChildRun: PeerInlineHubOptions['cancelChildRun'];
  readonly #defaultWaitMs: number;

  #endpoint: PeerServerEndpoint | null = null;
  readonly #grants = new Map<string, InlinePeerGrant>();
  readonly #childWaiters = new Map<string, ChildWaiter>();
  readonly #childToParent = new Map<string, string>();

  constructor(options: PeerInlineHubOptions) {
    this.#instanceId = options.instanceId;
    this.#store = options.store;
    this.#drivers = options.drivers;
    this.#launchChildRun = options.launchChildRun;
    this.#cancelChildRun = options.cancelChildRun;
    this.#defaultWaitMs = options.defaultWaitMs ?? INLINE_PEER_DEFAULT_WAIT_MS;
  }

  setEndpoint(endpoint: PeerServerEndpoint): void {
    this.#endpoint = endpoint;
  }

  getEndpoint(): PeerServerEndpoint | null {
    return this.#endpoint;
  }

  getActiveGrantCount(): number {
    return this.#grants.size;
  }

  /**
   * 判定并签发父级轮内 peer-mcp 临时凭据与 ACP 注入配置；
   * 任一门禁不满足时静默回落回合末 ovsr-action，返回 inlinePeerActive = false。
   */
  prepareForParentRun(params: {
    readonly parentRunId: string;
    readonly caseId: string;
    readonly segment: number;
    readonly plan: CompiledCasePlan;
    readonly member: CompiledCaseMember;
    readonly turnContext?: ProtocolTurnContext;
    readonly workspaceId: string | null;
    readonly deadlineAt?: number;
  }): InlinePeerPreparationResult {
    const { parentRunId, caseId, segment, plan, member, turnContext, workspaceId } = params;
    const isDepth0 = turnContext?.via !== 'ask_reply' && turnContext?.via !== 'handover';
    const allowedTargets = [...member.canAsk];

    if (
      !this.#endpoint ||
      this.#endpoint.port <= 0 ||
      plan.peerMode !== 'inline' ||
      !member.inlinePeer ||
      !isDepth0 ||
      allowedTargets.length === 0
    ) {
      return { inlinePeerActive: false, allowedTargets: [] };
    }

    // 校验驱动有效能力：必须 inlinePeer === true 且具备非 external 的可靠中断能力
    const eff = this.#drivers.resolveEffectiveCapabilities?.(member.adapter);
    const caps = eff?.capabilities;
    if (!caps || caps.inlinePeer !== true || caps.stop === null || caps.stop === 'external') {
      return { inlinePeerActive: false, allowedTargets: [] };
    }

    const vis = this.#store.getBlindVisibilityContext(caseId);
    if (vis.blockingBlind.blocked) {
      return { inlinePeerActive: false, allowedTargets: [] };
    }

    const token = crypto.randomBytes(24).toString('hex');
    const stage: TurnStage =
      turnContext?.stage ??
      (plan.template === 'consult'
        ? 'consult'
        : plan.template === 'review_loop'
          ? 'implement'
          : plan.template === 'salon'
            ? 'salon_turn'
            : 'single');

    const grant: InlinePeerGrant = {
      parentRunId,
      caseId,
      segment,
      parentMemberId: member.id,
      parentStage: stage,
      parentCycle: turnContext?.cycle,
      workspaceId,
      allowedTargets,
      memberById: new Map(plan.members.map((m) => [m.id, m])),
      tokenBuf: Buffer.from(token, 'utf8'),
      deadlineAt: params.deadlineAt ?? Date.now() + 1_800_000,
      inlineSeq: 0,
      revoked: false,
      activeChildRunIds: new Set(),
    };
    this.#grants.set(parentRunId, grant);

    const mcpServers = [
      {
        name: 'ovsr-peer',
        command: process.execPath,
        args: [
          this.#endpoint.mcpEntryPath,
          '--mode=peer',
          `--parent-run-id=${parentRunId}`,
          `--token=${token}`,
          `--port=${this.#endpoint.port}`,
          `--instance-id=${this.#instanceId}`,
          `--profile=${this.#endpoint.profile}`,
        ],
        env: [],
      },
    ];

    const peerToolApproval: PeerToolApprovalRule = {
      serverName: 'ovsr-peer',
      toolName: 'ask_peer',
      allowedTargets,
    };

    return {
      inlinePeerActive: true,
      allowedTargets,
      token,
      mcpServers,
      peerToolApproval,
    };
  }

  /**
   * 仅用于测试或自定义集成场景显式签发已存在的运行凭据（生产路径统一经 prepareForParentRun）。
   */
  getParentTokenForTest(parentRunId: string): string | null {
    const grant = this.#grants.get(parentRunId);
    return grant && !grant.revoked ? grant.tokenBuf.toString('utf8') : null;
  }

  /**
   * 处理 POST /v1/peer-ask（完全脱离父 Run 的 #runQueues，彻底杜绝父等子、子等父死锁）。
   */
  async handlePeerAsk(
    raw: Record<string, unknown>,
    opts: { readonly isDraining: () => boolean },
  ): Promise<InlinePeerAskSuccessData> {
    if (opts.isDraining()) {
      throw new ContractError(ERROR_CODES.SIDECAR_OFFLINE, 'Sidecar 正在排空关闭，拒绝轮内问询。', {
        reason: 'draining',
      });
    }

    const parentRunId = typeof raw['parentRunId'] === 'string' ? raw['parentRunId'].trim() : '';
    const token = typeof raw['token'] === 'string' ? raw['token'] : '';
    const to = typeof raw['to'] === 'string' ? raw['to'].trim() : '';
    const question = typeof raw['question'] === 'string' ? raw['question'] : '';

    if (!parentRunId || !token) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, '缺少 parentRunId 或临时 token。', {
        reason: 'missing_peer_credentials',
      });
    }
    if (!to || to.length > INLINE_PEER_MAX_TO_CHARS) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'ask_peer.to 必须为 1–64 字符。', {
        reason: 'invalid_peer_target',
      });
    }
    if (question.trim().length < 1 || question.length > INLINE_PEER_MAX_QUESTION_CHARS) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'ask_peer.question 必须为 1–4000 字符。', {
        reason: 'invalid_peer_question',
      });
    }

    let refs: string[] | undefined;
    if (raw['refs'] !== undefined) {
      if (!Array.isArray(raw['refs']) || raw['refs'].length > INLINE_PEER_MAX_REFS) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'ask_peer.refs 最多 16 项。', {
          reason: 'invalid_peer_refs',
        });
      }
      refs = [];
      for (const item of raw['refs']) {
        if (typeof item !== 'string' || item.length === 0 || item.length > INLINE_PEER_MAX_REF_CHARS) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, 'ask_peer.refs 每项须为 1–512 字符。', {
            reason: 'invalid_peer_refs',
          });
        }
        refs.push(item);
      }
    }

    const grant = this.#grants.get(parentRunId);
    if (!grant || grant.revoked) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '父运行凭据已撤销或不存在。', {
        reason: 'PARENT_STOPPED',
      });
    }
    if (!timingSafeTokenMatch(grant.tokenBuf, token)) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '轮内问询临时凭据无效。', {
        reason: 'invalid_peer_token',
      });
    }
    if (!grant.allowedTargets.includes(to)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `目标成员 ${to} 不在 canAsk 白名单内。`, {
        reason: 'peer_target_not_allowed',
      });
    }

    const targetMember = grant.memberById.get(to);
    if (!targetMember) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `找不到目标成员：${to}`, {
        reason: 'unknown_target_member',
      });
    }

    const parentSnap = this.#store.queryRunStatus(parentRunId, 'internal_gather');
    if (!parentSnap || parentSnap.status === 'stopping' || !isActiveRunStatus(parentSnap.status)) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '父运行已停止或已终态。', {
        reason: 'PARENT_STOPPED',
      });
    }

    const reqTimeoutRaw = raw['timeoutMs'];
    const requestedTimeoutMs =
      typeof reqTimeoutRaw === 'number' && Number.isFinite(reqTimeoutRaw) && reqTimeoutRaw > 0
        ? Math.min(reqTimeoutRaw, this.#defaultWaitMs)
        : this.#defaultWaitMs;
    const parentRemainingMs = Math.max(0, grant.deadlineAt - Date.now());
    if (parentRemainingMs <= 0) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '父运行已超过执行期限。', {
        reason: 'PEER_TIMEOUT',
      });
    }
    const effectiveWaitMs = Math.max(50, Math.min(requestedTimeoutMs, parentRemainingMs));

    grant.inlineSeq += 1;
    const inlineSeq = grant.inlineSeq;
    const childRunId = `run-${crypto.randomUUID()}`;

    const hm = computeHermesReservationMemoryKey({
      runId: childRunId,
      adapter: targetMember.adapter,
      caseId: grant.caseId,
      memberId: targetMember.id,
      workerId: targetMember.workerId,
      independentBlind: true,
      explicitMemoryKey: null,
      memberMemoryScope: targetMember.memoryScope,
    });
    const reserved = this.#store.reserveInlinePeerAsk({
      childRunId,
      caseId: grant.caseId,
      segment: grant.segment,
      parentRunId,
      parentMemberId: grant.parentMemberId,
      instanceId: this.#instanceId,
      toMemberId: targetMember.id,
      toAdapter: targetMember.adapter,
      workspaceId: grant.workspaceId,
      question,
      refs,
      inlineSeq,
      parentStage: grant.parentStage,
      parentCycle: grant.parentCycle,
      // ask_reply 临时隔离轮（Codex / AGY）均不继承主线程或主会话目录锁
      sessionKey:
        targetMember.adapter === 'codex-gpt' || targetMember.adapter === 'agy-acp'
          ? null
          : targetMember.sessionKey,
      memoryKey: targetMember.adapter === 'hermes-acp' ? hm.memoryKey : targetMember.memoryKey,
    });

    grant.activeChildRunIds.add(reserved.childRunId);
    this.#childToParent.set(reserved.childRunId, parentRunId);

    const caseDetail = this.#store.queryCaseDetail(grant.caseId, { viewer: 'external', limit: 1 });
    const brief = caseDetail?.brief ?? question;

    return await new Promise<InlinePeerAskSuccessData>((resolve, reject) => {
      const timer = setTimeout(() => {
        const w = this.#childWaiters.get(reserved.childRunId);
        if (!w || w.settled) return;
        w.settled = true;
        this.#childWaiters.delete(reserved.childRunId);
        reject(
          new ContractError(
            ERROR_CODES.INTERNAL_ERROR,
            `轮内同伴问询等待超时（${effectiveWaitMs}ms），迟到答卷将仅归档。`,
            { reason: 'PEER_TIMEOUT', details: { askPostId: reserved.askPostId, childRunId: reserved.childRunId } },
          ),
        );
      }, effectiveWaitMs);
      timer.unref?.();

      const waiter: ChildWaiter = {
        parentRunId,
        askPostId: reserved.askPostId,
        childRunId: reserved.childRunId,
        toMemberId: targetMember.id,
        resolve,
        reject,
        timer,
        settled: false,
      };
      this.#childWaiters.set(reserved.childRunId, waiter);

      // 脱离父队列异步拉起只读子 Run；同步/异步拉起失败时立即结算 starting 子 Run、退还预算并清理 waiter/索引
      const failChildLaunch = (launchErr: unknown) => {
        const w = this.#childWaiters.get(reserved.childRunId);
        if (w && w.settled) return;
        if (w) {
          w.settled = true;
          clearTimeout(w.timer);
          this.#childWaiters.delete(reserved.childRunId);
        }
        grant.activeChildRunIds.delete(reserved.childRunId);
        this.#childToParent.delete(reserved.childRunId);
        let settledOk = false;
        try {
          this.#store.settleRunAndAdvanceWithSavepoint({
            runId: reserved.childRunId,
            instanceId: this.#instanceId,
            status: 'blocked',
            reason: 'launch_failed',
            preStartBlocked: true,
            refundBudget: true,
            result: {
              launchError: launchErr instanceof Error ? launchErr.message : String(launchErr),
            },
          });
          settledOk = true;
        } catch {
          settledOk = false;
        }
        reject(
          new ContractError(
            ERROR_CODES.INTERNAL_ERROR,
            `轮内同伴子运行 ${reserved.childRunId} 启动失败：${launchErr instanceof Error ? launchErr.message : String(launchErr)}`,
            {
              reason: settledOk ? 'LAUNCH_FAILED' : 'LAUNCH_FAILED_UNSETTLED',
              details: { childRunId: reserved.childRunId, askPostId: reserved.askPostId },
            },
          ),
        );
      };

      try {
        const launched = this.#launchChildRun({
          childRunId: reserved.childRunId,
          caseId: grant.caseId,
          segment: grant.segment,
          member: targetMember,
          workspaceId: grant.workspaceId,
          brief,
          parentRunId,
        });
        if (launched === false) {
          failChildLaunch(new Error('无法构造或拉起轮内子运行。'));
        } else if (launched && typeof (launched as Promise<unknown>).then === 'function') {
          void Promise.resolve(launched).then(
            (ok) => {
              if (ok === false) failChildLaunch(new Error('无法构造或拉起轮内子运行。'));
            },
            (err) => failChildLaunch(err),
          );
        }
      } catch (launchErr) {
        failChildLaunch(launchErr);
      }
    });
  }

  /** 子 Run 结算后通知对应轮内等待者（若已超时或父已停则静默仅归档）。 */
  notifyInlineChildSettled(notice: InlineChildSettlementNotice): void {
    const parentId = this.#childToParent.get(notice.childRunId) ?? notice.parentRunId;
    this.#childToParent.delete(notice.childRunId);
    const grant = this.#grants.get(parentId);
    grant?.activeChildRunIds.delete(notice.childRunId);

    const waiter = this.#childWaiters.get(notice.childRunId);
    if (!waiter || waiter.settled) return;
    waiter.settled = true;
    clearTimeout(waiter.timer);
    this.#childWaiters.delete(notice.childRunId);

    if (notice.status === 'completed') {
      const clipped = truncateUtf8Bytes(notice.fullReportText, INLINE_PEER_MAX_REPLY_BYTES);
      const actualBytes = Buffer.byteLength(clipped.text, 'utf8');
      waiter.resolve({
        askPostId: waiter.askPostId,
        childRunId: notice.childRunId,
        replyPostId: notice.replyPostId,
        from: waiter.toMemberId,
        status: notice.status,
        reply: clipped.text,
        ...(clipped.truncated
          ? {
              truncated: true,
              totalBytes: clipped.totalBytes,
              readHint: {
                view: 'artifact',
                runId: notice.childRunId,
                offset: actualBytes,
              },
            }
          : {}),
      });
      return;
    }

    if (notice.status === 'cancelled') {
      waiter.reject(
        new ContractError(
          ERROR_CODES.STALE_CONTROL,
          `轮内同伴运行 ${notice.childRunId} 已被取消（${notice.reason ?? 'cancelled'}）。`,
          { reason: 'PEER_CANCELLED', details: { childRunId: notice.childRunId, status: notice.status } },
        ),
      );
      return;
    }

    waiter.reject(
      new ContractError(
        ERROR_CODES.INTERNAL_ERROR,
        `轮内同伴运行 ${notice.childRunId} 失败（status=${notice.status}, reason=${notice.reason ?? 'failed'}）。`,
        { reason: 'PEER_FAILED', details: { childRunId: notice.childRunId, status: notice.status } },
      ),
    );
  }

  /**
   * 父 Run 触发停止时同步撤销凭据、立即唤醒所有等待者返回 PARENT_STOPPED，并级联中断在途子 Run。
   */
  revokeAndCancelForParent(parentRunId: string): readonly string[] {
    const grant = this.#grants.get(parentRunId);
    if (!grant) return [];
    grant.revoked = true;
    this.#grants.delete(parentRunId);

    const childRunIds = [...grant.activeChildRunIds];
    for (const childRunId of childRunIds) {
      const waiter = this.#childWaiters.get(childRunId);
      if (waiter && !waiter.settled) {
        waiter.settled = true;
        clearTimeout(waiter.timer);
        this.#childWaiters.delete(childRunId);
        waiter.reject(
          new ContractError(
            ERROR_CODES.STALE_CONTROL,
            `父运行 ${parentRunId} 已停止，轮内问询已终止。`,
            { reason: 'PARENT_STOPPED', details: { parentRunId, childRunId } },
          ),
        );
      }
      this.#cancelChildRun(childRunId, 'parent_stopped');
    }
    return childRunIds;
  }

  /** 父 Run 正常结束后回收凭据与已终态子运行反向映射。 */
  cleanupParent(parentRunId: string): void {
    const grant = this.#grants.get(parentRunId);
    if (!grant) return;
    grant.revoked = true;
    this.#grants.delete(parentRunId);
    for (const childRunId of [...grant.activeChildRunIds]) {
      const snap = this.#store.queryRunStatus(childRunId, 'internal_gather');
      if (!snap || !isActiveRunStatus(snap.status)) {
        grant.activeChildRunIds.delete(childRunId);
        this.#childToParent.delete(childRunId);
      }
    }
  }

  /** 只读诊断计数：供泄漏监测测试与运行时审计核查 grants / waiters / childToParent 归零。 */
  getRuntimeCounts(): {
    readonly grants: number;
    readonly childWaiters: number;
    readonly childToParent: number;
  } {
    return {
      grants: this.#grants.size,
      childWaiters: this.#childWaiters.size,
      childToParent: this.#childToParent.size,
    };
  }
}

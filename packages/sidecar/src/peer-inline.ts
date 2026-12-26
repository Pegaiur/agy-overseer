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
import { DEFAULT_ACP_DEADLINE_MS } from '@ovsr/drivers';
import type { StoreHandle } from '@ovsr/store';
import { computeHermesReservationMemoryKey } from './session-wiring.ts';
import {
  INLINE_PEER_DEFAULT_WAIT_MS,
  INLINE_PEER_MAX_QUESTION_CHARS,
  INLINE_PEER_MAX_REFS,
  INLINE_PEER_MAX_REF_CHARS,
  INLINE_PEER_MAX_REPLY_BYTES,
  INLINE_PEER_MAX_TO_CHARS,
  awaitInlinePeerProbeWithInterrupts,
  parseInlinePeerAskInput,
  timingSafeTokenMatch,
  truncateUtf8Bytes,
} from './peer-inline-helpers.ts';

export {
  INLINE_PEER_DEFAULT_WAIT_MS,
  INLINE_PEER_MAX_QUESTION_CHARS,
  INLINE_PEER_MAX_REFS,
  INLINE_PEER_MAX_REF_CHARS,
  INLINE_PEER_MAX_REPLY_BYTES,
  INLINE_PEER_MAX_TO_CHARS,
};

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
  readonly pendingProbeAborters: Set<(err: ContractError) => void>;
}

interface ChildWaiter {
  readonly parentRunId: string;
  readonly askPostId: number;
  readonly childRunId: string;
  readonly toMemberId: string;
  readonly askDeadlineAt: number;
  readonly resolve: (data: InlinePeerAskSuccessData) => void;
  readonly reject: (err: ContractError) => void;
  readonly timer: NodeJS.Timeout | null;
  readonly cleanupSignal?: () => void;
  settled: boolean;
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
  readonly now?: () => number;
}

export class PeerInlineHub {
  readonly #instanceId: string;
  readonly #store: StoreHandle;
  readonly #drivers: DriverRegistryPort;
  readonly #launchChildRun: PeerInlineHubOptions['launchChildRun'];
  readonly #cancelChildRun: PeerInlineHubOptions['cancelChildRun'];
  readonly #defaultWaitMs: number;
  readonly #now: () => number;

  #endpoint: PeerServerEndpoint | null = null;
  #disposed = false;
  readonly #grants = new Map<string, InlinePeerGrant>();
  readonly #childWaiters = new Map<string, ChildWaiter>();
  readonly #childToParent = new Map<string, string>();
  readonly #pendingProbeAborters = new Set<(err: ContractError) => void>();

  constructor(options: PeerInlineHubOptions) {
    this.#instanceId = options.instanceId;
    this.#store = options.store;
    this.#drivers = options.drivers;
    this.#launchChildRun = options.launchChildRun;
    this.#cancelChildRun = options.cancelChildRun;
    this.#defaultWaitMs = options.defaultWaitMs ?? INLINE_PEER_DEFAULT_WAIT_MS;
    this.#now = options.now ?? (() => Date.now());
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

  /** 读取在途父运行的绝对执行截止时间（供轮内子 Run 封顶对齐）。 */
  getParentDeadlineAt(parentRunId: string): number | undefined {
    const grant = this.#grants.get(parentRunId);
    return grant && !grant.revoked ? grant.deadlineAt : undefined;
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
      deadlineAt: params.deadlineAt ?? this.#now() + DEFAULT_ACP_DEADLINE_MS,
      inlineSeq: 0,
      revoked: false,
      activeChildRunIds: new Set(),
      pendingProbeAborters: new Set(),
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
    opts: { readonly isDraining: () => boolean; readonly signal?: AbortSignal },
  ): Promise<InlinePeerAskSuccessData> {
    if (this.#disposed || opts.isDraining()) {
      throw new ContractError(ERROR_CODES.SIDECAR_OFFLINE, 'Sidecar 正在排空关闭，拒绝轮内问询。', {
        reason: 'draining',
      });
    }
    if (opts.signal?.aborted) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '轮内问询客户端已断开连接。', {
        reason: 'peer_client_disconnected',
      });
    }

    const { parentRunId, token, to, question, refs, requestedTimeoutMs } = parseInlinePeerAskInput(
      raw,
      this.#defaultWaitMs,
    );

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

    const requestStartedAt = this.#now();
    const askDeadlineAt = Math.min(requestStartedAt + requestedTimeoutMs, grant.deadlineAt);
    const preProbeRemainingMs = askDeadlineAt - this.#now();
    if (preProbeRemainingMs <= 0) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '父运行已超过执行期限。', {
        reason: 'PEER_TIMEOUT',
      });
    }

    // 预留前仅核验目标驱动已注册与可中断有界 probe（不强加多余能力要求），零扣预算/零写库
    if (!this.#drivers.hasAdapter(targetMember.adapter)) {
      throw new ContractError(
        ERROR_CODES.DRIVER_UNAVAILABLE,
        `目标成员 ${targetMember.id} 绑定的驱动 ${targetMember.adapter} 未注册。`,
        { reason: 'driver_unregistered', details: { adapter: targetMember.adapter, to: targetMember.id } },
      );
    }
    if (typeof this.#drivers.probe === 'function') {
      const probeTimeoutMs = Math.max(1, Math.min(15_000, Math.floor(preProbeRemainingMs)));
      const probeRes = await awaitInlinePeerProbeWithInterrupts({
        probePromise: this.#drivers.probe(targetMember.adapter, { timeoutMs: probeTimeoutMs }),
        askDeadlineAt,
        now: this.#now,
        isDisposed: () => this.#disposed,
        isGrantRevoked: () => grant.revoked,
        signal: opts.signal,
        globalAborters: this.#pendingProbeAborters,
        grantAborters: grant.pendingProbeAborters,
      });
      if (!probeRes.available) {
        throw new ContractError(
          ERROR_CODES.DRIVER_UNAVAILABLE,
          `目标成员 ${targetMember.id} 的驱动 ${targetMember.adapter} 当前不可用：${probeRes.reason ?? 'driver_unavailable'}`,
          {
            reason: probeRes.reason ?? 'driver_unavailable',
            details: { adapter: targetMember.adapter, to: targetMember.id },
          },
        );
      }
    }

    // 预检返回后二次复核停机、断连、父运行状态与绝对截止余量
    if (this.#disposed || opts.isDraining()) {
      throw new ContractError(ERROR_CODES.SIDECAR_OFFLINE, 'Sidecar 正在排空关闭，拒绝轮内问询。', {
        reason: 'draining',
      });
    }
    if (opts.signal?.aborted) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '轮内问询客户端已断开连接。', {
        reason: 'peer_client_disconnected',
      });
    }
    if (grant.revoked) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '父运行凭据已撤销。', {
        reason: 'PARENT_STOPPED',
      });
    }
    const postProbeParent = this.#store.queryRunStatus(parentRunId, 'internal_gather');
    if (!postProbeParent || postProbeParent.status === 'stopping' || !isActiveRunStatus(postProbeParent.status)) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '父运行已停止或已终态。', {
        reason: 'PARENT_STOPPED',
      });
    }
    const postProbeRemainingMs = askDeadlineAt - this.#now();
    if (postProbeRemainingMs <= 0) {
      throw new ContractError(ERROR_CODES.INTERNAL_ERROR, '轮内问询等待期限已耗尽。', {
        reason: 'PEER_TIMEOUT',
      });
    }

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

    // 预留与查询完成后依据绝对 askDeadlineAt 重算真实剩余等待时长，扣除同步事务耗时
    const remainingAfterReserveMs = askDeadlineAt - this.#now();
    const effectiveWaitMs = Math.max(0, Math.floor(remainingAfterReserveMs));

    return await new Promise<InlinePeerAskSuccessData>((resolve, reject) => {
      let handedOff = false;
      let launchFailedHandled = false;

      const rejectTimeout = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.cleanupSignal?.();
        this.#childWaiters.delete(reserved.childRunId);
        reject(
          new ContractError(
            ERROR_CODES.INTERNAL_ERROR,
            `轮内同伴问询等待超时（${effectiveWaitMs}ms），迟到答卷将仅归档。`,
            { reason: 'PEER_TIMEOUT', details: { askPostId: reserved.askPostId, childRunId: reserved.childRunId } },
          ),
        );
      };

      const onSignalAbort = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.cleanupSignal?.();
        this.#childWaiters.delete(reserved.childRunId);
        this.#cancelChildRun(reserved.childRunId, 'peer_client_disconnected');
        reject(
          new ContractError(ERROR_CODES.STALE_CONTROL, '轮内问询客户端异常断连，已取消子运行。', {
            reason: 'peer_client_disconnected',
            details: { askPostId: reserved.askPostId, childRunId: reserved.childRunId },
          }),
        );
      };

      const timer =
        effectiveWaitMs > 0
          ? setTimeout(rejectTimeout, effectiveWaitMs)
          : null;
      timer?.unref?.();

      const cleanupSignal = opts.signal
        ? () => opts.signal!.removeEventListener('abort', onSignalAbort)
        : undefined;
      opts.signal?.addEventListener('abort', onSignalAbort, { once: true });

      const waiter: ChildWaiter = {
        parentRunId,
        askPostId: reserved.askPostId,
        childRunId: reserved.childRunId,
        toMemberId: targetMember.id,
        askDeadlineAt,
        resolve,
        reject,
        timer,
        cleanupSignal,
        settled: false,
      };
      this.#childWaiters.set(reserved.childRunId, waiter);

      // 区分等待者完成与执行权交接：若启动未成功交接给驱动，即便 waiter 已先超时/撤销也须诚实结算 starting 子 Run 并退还预算
      const failChildLaunch = (launchErr: unknown) => {
        if (launchFailedHandled || handedOff) return;
        launchFailedHandled = true;
        const waiterAlreadySettled = waiter.settled;
        if (!waiter.settled) {
          waiter.settled = true;
          if (waiter.timer) clearTimeout(waiter.timer);
          waiter.cleanupSignal?.();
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
        if (!waiterAlreadySettled) {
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
        }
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
              else {
                handedOff = true;
                if (effectiveWaitMs <= 0) rejectTimeout();
              }
            },
            (err) => failChildLaunch(err),
          );
        } else {
          handedOff = true;
          if (effectiveWaitMs <= 0) rejectTimeout();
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
    if (waiter.timer) clearTimeout(waiter.timer);
    waiter.cleanupSignal?.();
    this.#childWaiters.delete(notice.childRunId);

    // 复核绝对截止时间：已过 askDeadlineAt 的迟到答卷仅归档，不得再以成功返回给父 Run
    if (this.#now() > waiter.askDeadlineAt) {
      waiter.reject(
        new ContractError(
          ERROR_CODES.INTERNAL_ERROR,
          '轮内同伴问询答卷抵达时已超过执行期限，迟到答卷将仅归档。',
          { reason: 'PEER_TIMEOUT', details: { askPostId: waiter.askPostId, childRunId: notice.childRunId } },
        ),
      );
      return;
    }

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

  /** 立即中断指定父凭据下全部挂起的驱动预检并释放引用。 */
  #abortGrantProbes(grant: InlinePeerGrant, parentRunId: string): void {
    if (grant.pendingProbeAborters.size === 0) return;
    const err = new ContractError(
      ERROR_CODES.STALE_CONTROL,
      `父运行 ${parentRunId} 已结束或停止，轮内问询已终止。`,
      { reason: 'PARENT_STOPPED', details: { parentRunId } },
    );
    for (const abortProbe of [...grant.pendingProbeAborters]) {
      abortProbe(err);
    }
    grant.pendingProbeAborters.clear();
  }

  /**
   * 父 Run 触发停止时同步撤销凭据、立即唤醒所有等待者返回 PARENT_STOPPED，并级联中断在途子 Run。
   */
  revokeAndCancelForParent(parentRunId: string): readonly string[] {
    const grant = this.#grants.get(parentRunId);
    if (!grant) return [];
    grant.revoked = true;
    this.#grants.delete(parentRunId);
    this.#abortGrantProbes(grant, parentRunId);

    const childRunIds = [...grant.activeChildRunIds];
    for (const childRunId of childRunIds) {
      const waiter = this.#childWaiters.get(childRunId);
      if (waiter && !waiter.settled) {
        waiter.settled = true;
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.cleanupSignal?.();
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

  /**
   * Sidecar 停机排空：幂等拒绝全部在途预检与等待请求（SIDECAR_OFFLINE/draining）、清空全部映射，
   * 并枚举 #childWaiters、grants 与 #childToParent（含迟到子 Run）级联请求取消，返回被取消的子 Run ID 列表。
   */
  disposeAll(): readonly string[] {
    if (this.#disposed) return [];
    this.#disposed = true;

    const drainingErr = new ContractError(
      ERROR_CODES.SIDECAR_OFFLINE,
      'Sidecar 正在排空关闭，轮内问询已中止。',
      { reason: 'draining' },
    );
    for (const abortProbe of [...this.#pendingProbeAborters]) {
      abortProbe(drainingErr);
    }
    this.#pendingProbeAborters.clear();

    const childrenToCancel = new Set<string>();
    for (const grant of this.#grants.values()) {
      grant.revoked = true;
      grant.pendingProbeAborters.clear();
      for (const cid of grant.activeChildRunIds) childrenToCancel.add(cid);
    }
    for (const [cid, waiter] of this.#childWaiters.entries()) {
      childrenToCancel.add(cid);
      if (!waiter.settled) {
        waiter.settled = true;
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.cleanupSignal?.();
        waiter.reject(drainingErr);
      }
    }
    for (const cid of this.#childToParent.keys()) {
      childrenToCancel.add(cid);
    }

    this.#grants.clear();
    this.#childWaiters.clear();
    this.#childToParent.clear();

    const cancelled = [...childrenToCancel];
    for (const childRunId of cancelled) {
      this.#cancelChildRun(childRunId, 'sidecar_shutdown');
    }
    return cancelled;
  }

  /** 父 Run 正常结束后回收凭据、中断挂起预检并清理已终态子运行反向映射（保留在途迟到子 Run 归档）。 */
  cleanupParent(parentRunId: string): void {
    const grant = this.#grants.get(parentRunId);
    if (!grant) return;
    grant.revoked = true;
    this.#grants.delete(parentRunId);
    this.#abortGrantProbes(grant, parentRunId);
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

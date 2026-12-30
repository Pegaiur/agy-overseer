// packages/drivers/src/codex-gpt-connection.ts — Codex App-Server stdio 连接封装、握手初始化、项目分页与请求分派

import type { ChildProcess } from 'node:child_process';
import {
  OVERSEER_VERSION,
  type DeliveredContextMetadata,
  type DriverRunOutcomePort,
  type DriverStartContextPort,
  type ProcessTreePort,
  type StopEvidence,
} from '@ovsr/protocol';
import {
  buildWorkerEnv,
  createProcessTreeController,
  spawnManagedProcess,
  type ProcessLike,
} from '@ovsr/platform';
import {
  JsonRpcTransport,
  type JsonRpcNotificationMessage,
  type JsonRpcRequestMessage,
  type JsonRpcTransportDiagnostic,
} from './json-rpc-transport.ts';
import { createUnstartedStopEvidence } from './acp-lifecycle-helpers.ts';
import {
  asRecord,
  checkThreadContinuity,
  classifyCodexInteractionRequest,
  classifyCodexRequestScope,
  extractThreadIdFromPayload,
  isCodexThreadBusy,
  matchDesktopProject,
  nonEmptyReportString,
  nonEmptyString,
  parseAgentItemRecord,
  type CodexAgentItemRecord,
  type DesktopProjectCandidate,
} from './codex-gpt-protocol.ts';

export {
  buildCodexCompletedOutcome,
  buildCodexPreStartDeadlineOutcome,
  extractMatchedCodexTurnReadback,
  finalizeCodexSessionOutcome,
  isConfirmedCodexTerminalStatus,
  isSafeSingleRunSegment,
  normalizeCodexTerminalStatus,
  resolveCodexCaughtSessionOutcome,
  resolveCodexNonCompletedOutcome,
  settleCodexTurnAfterLoop,
} from './codex-gpt-outcome.ts';

export interface CodexSessionTimings {
  readonly rpcTimeoutMs?: number;
  readonly silenceWindowMs?: number;
  /** 持久轮/临时轮在静默窗内发起观察性早探活的间隔（默认 240_000ms，即 4 分钟，支持测试注入）。 */
  readonly earlyProbeIntervalMs?: number;
  readonly maxSilenceExtensions?: number;
  readonly hardTimeoutMs?: number;
  readonly stopBudgetMs?: number;
  /** 单 Run 当前轮次连续交互拒收允许上限（默认 5 次，第 6 次触发熔断，支持测试注入）。 */
  readonly maxConsecutiveInteractionDenials?: number;
  /** 单 Run 当前轮次累计交互拒收允许上限（默认 15 次，永不清零，第 16 次触发熔断，支持测试注入）。 */
  readonly maxTotalInteractionDenials?: number;
  readonly now?: () => number;
}

export interface CodexSessionOptions extends CodexSessionTimings {
  readonly context: DriverStartContextPort;
  readonly cwd: string;
  readonly promptText: string;
  readonly ephemeral: boolean;
  readonly pendingDeliveryMeta: DeliveredContextMetadata;
  readonly executable: string;
  readonly baseEnv: Readonly<Record<string, unknown>>;
  readonly platform: NodeJS.Platform;
  readonly buildSpawnSpec?: CodexBuildSpawnSpecFn;
  readonly spawnFn?: CodexSpawnFn;
  /** 登记本地连接/计时器清理器（仅用于驱动 dispose 释放本地资源，绝不伪造远端取消）。 */
  readonly registerLocalDisposer?: (disposeLocal: () => Promise<void>) => () => void;
}

export interface CodexSpawnSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Record<string, string>;
}

export type CodexBuildSpawnSpecFn = (params: {
  readonly defaultCommand: string;
  readonly defaultArgs: readonly string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly mode: 'main' | 'readback';
}) => CodexSpawnSpec;

export type CodexSpawnFn = (
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: Record<string, string>; readonly windowsHide: boolean },
) => ChildProcess;

export const CODEX_APP_SERVER_ARGS: readonly string[] = Object.freeze([
  'app-server',
  '--listen',
  'stdio://',
]);

export interface CodexConnectionHandle {
  readonly child: ChildProcess;
  readonly transport: JsonRpcTransport;
  readonly processTree: ProcessTreePort;
  readonly exitPromise: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
  getSpawnError(): Error | null;
  isExited(): boolean;
  closeAndVerify(cause: string): Promise<StopEvidence>;
}

export function spawnCodexConnection(params: {
  readonly executable: string;
  readonly cwd: string;
  readonly baseEnv: Readonly<Record<string, unknown>>;
  readonly platform: NodeJS.Platform;
  readonly rpcTimeoutMs: number;
  readonly stopBudgetMs: number;
  readonly mode: 'main' | 'readback';
  readonly buildSpawnSpec?: CodexBuildSpawnSpecFn;
  readonly spawnFn?: CodexSpawnFn;
  readonly onNotification?: (msg: JsonRpcNotificationMessage) => void;
  readonly onRequest?: (msg: JsonRpcRequestMessage) => Promise<void> | void;
  readonly onDiagnostic?: (diag: JsonRpcTransportDiagnostic) => void;
  readonly onDisconnect?: () => void;
}): CodexConnectionHandle {
  const cleanEnv = buildWorkerEnv(params.baseEnv, 'gpt');
  const spec: CodexSpawnSpec = params.buildSpawnSpec
    ? params.buildSpawnSpec({
        defaultCommand: params.executable,
        defaultArgs: CODEX_APP_SERVER_ARGS,
        cwd: params.cwd,
        env: cleanEnv,
        mode: params.mode,
      })
    : { command: params.executable, args: CODEX_APP_SERVER_ARGS, env: cleanEnv };

  const child = params.spawnFn
    ? params.spawnFn(spec.command, spec.args, { cwd: params.cwd, env: spec.env, windowsHide: true })
    : spawnManagedProcess(spec.command, spec.args, {
        cwd: params.cwd,
        env: spec.env,
        windowsHide: true,
        platform: params.platform,
      });

  if (!child.stdin || !child.stdout) {
    throw new Error('Codex app-server 子进程缺少 stdin/stdout 管道。');
  }
  child.stdin.on('error', () => {});
  child.stderr?.resume();

  let exited = child.exitCode !== null || child.signalCode !== null;
  let disconnected = false;
  let spawnError: Error | null = null;
  const triggerDisconnect = () => {
    if (disconnected) return;
    disconnected = true;
    params.onDisconnect?.();
  };

  const transport = new JsonRpcTransport({
    stdin: child.stdin,
    stdout: child.stdout,
    defaultTimeoutMs: params.rpcTimeoutMs,
    onNotification: params.onNotification,
    onRequest: params.onRequest,
    onDiagnostic: params.onDiagnostic,
    onStdoutEnd: triggerDisconnect,
    onStdinError: triggerDisconnect,
  });

  // 立即挂载 child.on('error') 吸收异步 ENOENT/EACCES/无效 cwd，防止未捕获事件击穿整个 Sidecar
  child.on('error', (err) => {
    spawnError = err;
    exited = true;
    transport.close(err);
    triggerDisconnect();
  });

  const exitPromise = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>(
    (resolve) => {
      if (exited) {
        resolve({ code: child.exitCode, signal: child.signalCode });
        return;
      }
      child.once('exit', (code, signal) => {
        exited = true;
        resolve({ code, signal });
        // 先有界排空 stdout（100ms）再触发断开，防止子进程发完 turn/completed 随即退出时丢终帧
        void transport.waitStdoutDrained(100).finally(() => {
          triggerDisconnect();
        });
      });
    },
  );

  const processTree = createProcessTreeController({
    child: child as unknown as ProcessLike,
    budgetMs: params.stopBudgetMs,
    platform: params.platform,
    sendProtocolCancel: () => {
      transport.endStdin();
      return false;
    },
  });

  let closePromise: Promise<StopEvidence> | null = null;
  const closeAndVerify = (cause: string): Promise<StopEvidence> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      transport.endStdin();
      const res = await processTree.stop(cause, { budgetMs: params.stopBudgetMs });
      transport.close();
      return res.evidence;
    })();
    return closePromise;
  };

  return {
    child,
    transport,
    processTree,
    exitPromise,
    getSpawnError: () => spawnError,
    isExited: () => exited || child.exitCode !== null || child.signalCode !== null,
    closeAndVerify,
  };
}

export async function initializeCodexTransport(
  transport: JsonRpcTransport,
  rpcTimeoutMs: number,
): Promise<void> {
  await transport.request(
    'initialize',
    {
      clientInfo: { name: 'agy-overseer', version: OVERSEER_VERSION },
      capabilities: { experimentalApi: true },
    },
    { timeoutMs: rpcTimeoutMs },
  );
  await transport.sendNotification('initialized', {});
}

export type CodexReadOnlyThreadReadResult =
  | { readonly ok: true; readonly rawRead: unknown; readonly stopEvidence: StopEvidence }
  | { readonly ok: false; readonly error: Error; readonly stopEvidence: StopEvidence };

/** 独立只读补读单次连接（受共享硬截止约束，成功与失败分支均显式返回停稳证据）。 */
export async function performCodexReadOnlyThreadRead(params: {
  readonly targetThreadId: string;
  readonly hardDeadlineAt: number;
  readonly now: () => number;
  readonly executable: string;
  readonly cwd: string;
  readonly baseEnv: Readonly<Record<string, unknown>>;
  readonly platform: NodeJS.Platform;
  readonly rpcTimeoutMs: number;
  readonly stopBudgetMs: number;
  readonly buildSpawnSpec?: CodexBuildSpawnSpecFn;
  readonly spawnFn?: CodexSpawnFn;
  readonly onDiagnostic?: (diag: JsonRpcTransportDiagnostic) => void;
  readonly registerActiveConn?: (conn: CodexConnectionHandle) => () => void;
}): Promise<CodexReadOnlyThreadReadResult> {
  const remBeforeSpawn = params.hardDeadlineAt - params.now();
  if (remBeforeSpawn <= 0) {
    return {
      ok: false,
      error: new Error('hard_deadline_exceeded'),
      stopEvidence: createUnstartedStopEvidence(),
    };
  }
  let conn: CodexConnectionHandle;
  try {
    conn = spawnCodexConnection({
      executable: params.executable,
      cwd: params.cwd,
      baseEnv: params.baseEnv,
      platform: params.platform,
      rpcTimeoutMs: Math.min(params.rpcTimeoutMs, Math.max(1, remBeforeSpawn)),
      stopBudgetMs: params.stopBudgetMs,
      mode: 'readback',
      buildSpawnSpec: params.buildSpawnSpec,
      spawnFn: params.spawnFn,
      onDiagnostic: params.onDiagnostic,
    });
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err : new Error(String(err)),
      stopEvidence: createUnstartedStopEvidence(),
    };
  }
  const unregisterConn = params.registerActiveConn?.(conn);
  let rawRead: unknown;
  let readErr: unknown;
  let stopEvidence: StopEvidence;
  try {
    try {
      const remInit = params.hardDeadlineAt - params.now();
      if (remInit <= 0) throw new Error('hard_deadline_exceeded');
      await initializeCodexTransport(conn.transport, Math.min(params.rpcTimeoutMs, Math.max(1, remInit)));
      const remRead = params.hardDeadlineAt - params.now();
      if (remRead <= 0) throw new Error('hard_deadline_exceeded');
      rawRead = await conn.transport.request(
        'thread/read',
        { threadId: params.targetThreadId, includeTurns: true },
        { timeoutMs: Math.min(params.rpcTimeoutMs, Math.max(1, remRead)) },
      );
    } catch (err) {
      readErr = err;
    }
    stopEvidence = await conn.closeAndVerify('readback_done');
  } finally {
    unregisterConn?.();
  }
  if (readErr !== undefined) {
    return {
      ok: false,
      error: readErr instanceof Error ? readErr : new Error(String(readErr)),
      stopEvidence,
    };
  }
  return { ok: true, rawRead, stopEvidence };
}

function extractDesktopProjectRoots(p: Record<string, unknown>): readonly string[] {
  const roots: string[] = [];
  const pushUnique = (raw: unknown): void => {
    const val = nonEmptyString(raw);
    if (val && !roots.includes(val)) {
      roots.push(val);
    }
  };
  if (Array.isArray(p['roots'])) {
    for (const entry of p['roots']) {
      if (typeof entry === 'string') {
        pushUnique(entry);
      } else {
        const rec = asRecord(entry);
        if (rec) {
          pushUnique(rec['path']);
          pushUnique(rec['root']);
          pushUnique(rec['rootPath']);
          pushUnique(rec['cwd']);
        }
      }
    }
  }
  pushUnique(p['root']);
  pushUnique(p['rootPath']);
  pushUnique(p['cwd']);
  pushUnique(p['path']);
  return roots;
}

export async function listAllDesktopProjects(
  transport: JsonRpcTransport,
  rpcTimeoutMs: number | (() => number),
): Promise<DesktopProjectCandidate[]> {
  const projects: DesktopProjectCandidate[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 20; page += 1) {
    const pageTimeoutMs = typeof rpcTimeoutMs === 'function' ? rpcTimeoutMs() : rpcTimeoutMs;
    if (pageTimeoutMs <= 0) break;
    const res = await transport.request<unknown>(
      'project/list',
      cursor ? { cursor } : {},
      { timeoutMs: pageTimeoutMs },
    );
    const rec = asRecord(res);
    if (!rec) break;
    const rawItems = Array.isArray(rec['data'])
      ? rec['data']
      : Array.isArray(rec['projects'])
        ? rec['projects']
        : Array.isArray(rec['items'])
          ? rec['items']
          : [];
    for (const item of rawItems) {
      const p = asRecord(item);
      if (!p) continue;
      const id = nonEmptyString(p['id']) ?? nonEmptyString(p['projectId']);
      if (!id) continue;
      const roots = extractDesktopProjectRoots(p);
      projects.push({
        id,
        name: nonEmptyString(p['name']) ?? undefined,
        ...(roots.length > 0 ? { roots } : {}),
        root: nonEmptyString(p['root']) ?? undefined,
        rootPath: nonEmptyString(p['rootPath']) ?? undefined,
        cwd: nonEmptyString(p['cwd']) ?? undefined,
        path: nonEmptyString(p['path']) ?? undefined,
      });
    }
    const nextCursor = nonEmptyString(rec['nextCursor']) ?? nonEmptyString(rec['cursor']);
    if (!nextCursor || nextCursor === cursor) break;
    cursor = nextCursor;
  }
  return projects;
}

/** 包内私有：为新建持久线程解析 Codex Desktop projectId（外部超时原样上抛，其他异常降级告警）。 */
export async function resolveCodexDesktopProjectId(params: {
  readonly transport: JsonRpcTransport;
  readonly cwd: string;
  readonly explicitProject?: string | null;
  readonly fallbackProjectName?: string | null;
  readonly platform: NodeJS.Platform;
  readonly preSendRpcTimeoutMs: () => number;
  readonly isPreSendExternalTimeout: (err: unknown) => boolean;
  readonly onWarning: (warning: string) => void;
}): Promise<{ readonly kind: 'ok'; readonly desktopProjectId: string | null } | { readonly kind: 'deadline' }> {
  if (params.preSendRpcTimeoutMs() <= 0) return { kind: 'deadline' };
  try {
    const projects = await listAllDesktopProjects(params.transport, params.preSendRpcTimeoutMs);
    if (params.preSendRpcTimeoutMs() <= 0) return { kind: 'deadline' };
    const matched = matchDesktopProject(projects, {
      cwd: params.cwd,
      explicitProject: params.explicitProject,
      fallbackProjectName: params.fallbackProjectName,
      platform: params.platform,
    });
    if (matched) return { kind: 'ok', desktopProjectId: matched.id };
    params.onWarning('desktop_project_unmatched');
    return { kind: 'ok', desktopProjectId: null };
  } catch (err) {
    if (params.isPreSendExternalTimeout(err)) throw err;
    params.onWarning('desktop_project_list_failed');
    return { kind: 'ok', desktopProjectId: null };
  }
}

/** 校验 thread/read 回包的线程归属、忙碌与连续性状态，统一复用于续聊预检与投递前终检。 */
export function validateCodexThreadReadState(params: {
  readonly rawRead: unknown;
  readonly expectedThreadId: string;
  readonly externalActivityBeforeSend: boolean;
  readonly expectedLastTurnId?: string | null;
  readonly expectEmptyThreadHistory?: boolean;
  readonly bindingPatch: Record<string, unknown>;
  readonly stageLabel: string;
}): { readonly ok: true } | { readonly ok: false; readonly outcome: DriverRunOutcomePort; readonly stopCause: string } {
  const readTid = extractThreadIdFromPayload(params.rawRead);
  if (!readTid || readTid !== params.expectedThreadId) {
    return {
      ok: false,
      stopCause: 'thread_mismatch',
      outcome: {
        status: 'unknown',
        reason: 'thread_mismatch',
        message: `${params.stageLabel} thread/read 线程不匹配（expected=${params.expectedThreadId}, actual=${readTid ?? 'none'}）。`,
        bindingPatch: params.bindingPatch,
      },
    };
  }
  if (params.externalActivityBeforeSend || isCodexThreadBusy(params.rawRead)) {
    return {
      ok: false,
      stopCause: 'busy',
      outcome: {
        status: 'blocked',
        reason: 'busy',
        message: `${params.stageLabel}检测到目标 Codex 线程繁忙或存在外部活动，拒绝干扰外部写者。`,
        preStartBlocked: true,
        bindingPatch: params.bindingPatch,
      },
    };
  }
  const cont = checkThreadContinuity(params.rawRead, {
    expectedLastTurnId: params.expectedLastTurnId,
    expectEmptyThreadHistory: params.expectEmptyThreadHistory,
  });
  if (!cont.ok) {
    return {
      ok: false,
      stopCause: 'external_thread_activity',
      outcome: {
        status: 'blocked',
        reason: 'external_thread_activity',
        message: cont.detail,
        preStartBlocked: true,
        bindingPatch: params.bindingPatch,
      },
    };
  }
  return { ok: true };
}

/** 提取 turn/completed 通知中的终稿项、兜底文本、终态与错误消息。 */
export function parseCodexTurnCompletedNotification(params: Readonly<Record<string, unknown>>): {
  readonly items: readonly CodexAgentItemRecord[];
  readonly outputText: string | null;
  readonly status: string;
  readonly errorMessage: string | null;
} {
  const turnRec = asRecord(params['turn']) ?? params;
  const items: CodexAgentItemRecord[] = [];
  if (Array.isArray(turnRec['items'])) {
    turnRec['items'].forEach((rawItem, idx) => {
      const parsed = parseAgentItemRecord(rawItem, `turn-complete-item-${idx}`);
      if (parsed) items.push(parsed);
    });
  }
  const outputText =
    nonEmptyReportString(turnRec['outputText']) ?? nonEmptyReportString(params['outputText']);
  // turn/completed 通知缺失远端状态不得默认推断 completed，保留 unknown 由终态边界保守占位
  const status = nonEmptyString(turnRec['status']) ?? nonEmptyString(params['status']) ?? 'unknown';
  const errRec = asRecord(turnRec['error']) ?? asRecord(params['error']);
  const errorMessage = errRec && typeof errRec['message'] === 'string' ? errRec['message'] : null;
  return { items, outputText, status, errorMessage };
}

/** 等待唤醒集合触发或超时，并在返回时清理定时器与监听。 */
export function waitForCodexWakeOrTimeout(
  ms: number,
  wakeWaiters: Set<() => void>,
  isAlreadyAwake: () => boolean,
): Promise<void> {
  if (ms <= 0 || isAlreadyAwake()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let done = false;
    const doneFn = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      wakeWaiters.delete(doneFn);
      resolve();
    };
    const timer = setTimeout(doneFn, Math.max(1, Math.floor(ms)));
    wakeWaiters.add(doneFn);
  });
}

/** 探活期间并发竞速 thread/read 与实时唤醒信号（终帧/断线/熔断/新活动），并保证无泄漏监听与未捕获拒绝。 */
export async function raceCodexProbeWithWake<T>(
  probePromise: Promise<T>,
  wakeWaiters: Set<() => void>,
  isAlreadyAwake: () => boolean,
): Promise<{ readonly kind: 'probe'; readonly ok: true; readonly res: T } | { readonly kind: 'probe'; readonly ok: false } | { readonly kind: 'wake' }> {
  if (isAlreadyAwake()) {
    void probePromise.catch(() => {});
    return { kind: 'wake' };
  }
  let resolveWake: ((value: { readonly kind: 'wake' }) => void) | null = null;
  const wakePromise = new Promise<{ readonly kind: 'wake' }>((resolve) => {
    resolveWake = resolve;
  });
  const onWake = (): void => {
    wakeWaiters.delete(onWake);
    resolveWake?.({ kind: 'wake' });
  };
  wakeWaiters.add(onWake);
  try {
    return await Promise.race([
      probePromise.then(
        (res) => ({ kind: 'probe' as const, ok: true as const, res }),
        () => ({ kind: 'probe' as const, ok: false as const }),
      ),
      wakePromise,
    ]);
  } finally {
    wakeWaiters.delete(onWake);
  }
}

/** 构造 thread/start RPC 入参（只读任务可单向收窄 sandbox: 'read-only'，写任务绝不自动提权）。 */
export function buildCodexThreadStartParams(params: {
  readonly cwd: string;
  readonly ephemeral: boolean;
  readonly desktopProjectId: string | null;
  readonly requestedModel: string | null;
  readonly requestedEffort: string | null;
  readonly sandbox?: string | null;
}): Record<string, unknown> {
  return {
    cwd: params.cwd,
    ephemeral: params.ephemeral,
    threadSource: 'user',
    ...(params.sandbox ? { sandbox: params.sandbox } : {}),
    ...(params.desktopProjectId ? { projectId: params.desktopProjectId } : {}),
    ...(params.requestedModel ? { model: params.requestedModel, allowProviderModelFallback: false } : {}),
    ...(params.requestedEffort ? { config: { model_reasoning_effort: params.requestedEffort } } : {}),
  };
}

export interface CodexInteractionDenialRecord {
  readonly scope: { readonly threadId: string | null; readonly turnId: string | null };
  readonly tool: string;
  readonly isWriteDenial: boolean;
}

/** 统一响应 Codex App-Server 服务端请求（跨线程/跨轮校验、结构化写/非写分类、无头交互拒收计数与未知方法报错）。 */
export async function dispatchCodexServerRequest(params: {
  readonly transport: JsonRpcTransport;
  readonly req: JsonRpcRequestMessage;
  readonly threadId: string | null;
  readonly turnId: string | null;
  readonly sentTurnStart: boolean;
  readonly bufferingBeforeTurnId: boolean;
  readonly extractScope: (raw: unknown) => { readonly threadId: string | null; readonly turnId: string | null };
  readonly isInteractive: (method: string) => boolean;
  readonly onWarning: (warning: string) => void;
  readonly onBufferInteractionDenial: (record: CodexInteractionDenialRecord) => void;
  readonly onRecordInteractionDenial: (record: CodexInteractionDenialRecord) => void;
}): Promise<void> {
  const { transport, req, threadId, turnId, sentTurnStart, bufferingBeforeTurnId } = params;
  const scope = params.extractScope(req.params);
  const scopeMatch = classifyCodexRequestScope(scope, { threadId, turnId });
  if (scopeMatch === 'mismatch_thread') {
    await transport.sendError(req.id, -32602, 'Invalid params: threadId mismatch').catch(() => {});
    return;
  }
  if (scopeMatch === 'mismatch_turn') {
    await transport.sendError(req.id, -32602, 'Invalid params: turnId mismatch').catch(() => {});
    return;
  }
  if (params.isInteractive(req.method)) {
    const classified = classifyCodexInteractionRequest(req.method, req.params);
    params.onWarning(`interaction_unavailable:${classified.safeTool}`);
    if (sentTurnStart && threadId !== null) {
      const denialRecord: CodexInteractionDenialRecord = {
        scope,
        tool: classified.safeTool,
        isWriteDenial: classified.isWriteDenial,
      };
      if (bufferingBeforeTurnId) {
        params.onBufferInteractionDenial(denialRecord);
      } else {
        params.onRecordInteractionDenial(denialRecord);
      }
    }
    await transport
      .sendError(req.id, -32000, 'interaction_unavailable', { reason: 'interaction_unavailable' })
      .catch(() => {});
    return;
  }
  await transport.sendError(req.id, -32601, `Method not found: ${req.method}`).catch(() => {});
}

export type CodexPreSendMetadataResult =
  | {
      readonly kind: 'ok';
      readonly threadTitleKind: 'blind_placeholder' | 'topic' | null | undefined;
    }
  | {
      readonly kind: 'deadline';
      readonly threadTitleKind: 'blind_placeholder' | 'topic' | null | undefined;
    }
  | {
      readonly kind: 'busy';
      readonly message: string;
      readonly threadTitleKind: 'blind_placeholder' | 'topic' | null | undefined;
    };

/**
 * 包内私有：在 onBound 之后、onBeforeSend 之前维护 Codex 线程标题与续聊设置。
 * 外部活跃与外部改名均通过实时 getter 读取，严禁跨 await 缓存旧布尔值。
 */
export async function applyCodexPreSendThreadMetadata(params: {
  readonly transport: JsonRpcTransport;
  readonly threadId: string;
  readonly resumeThreadId: string | null;
  readonly effectiveEphemeral: boolean;
  readonly threadTitle: string | null;
  readonly requestedModel: string | null;
  readonly requestedEffort: string | null;
  readonly observedModel: string | null | undefined;
  readonly observedEffort: string | null | undefined;
  readonly initialShouldRefreshTitle: boolean;
  readonly initialThreadTitleKind: 'blind_placeholder' | 'topic' | null | undefined;
  readonly assertCurrent?: () => Promise<void> | void;
  readonly isExternalActivityBeforeSend: () => boolean;
  readonly isExternalTitleChangedBeforeSend: () => boolean;
  readonly preSendRpcTimeoutMs: () => number;
  readonly isPreSendExternalTimeout: (err: unknown) => boolean;
  readonly setSelfRenaming: (active: boolean) => void;
  readonly onSettingsUpdated?: (raw: unknown) => void;
  readonly onModelSettingsUpdateFailed?: (err: unknown) => void;
  readonly onWarning: (warning: string) => void;
}): Promise<CodexPreSendMetadataResult> {
  let threadTitleKind = params.initialThreadTitleKind;
  let shouldRefreshTitle = params.initialShouldRefreshTitle;

  if (!params.resumeThreadId && !params.effectiveEphemeral) {
    if (!params.threadTitle) {
      params.onWarning('thread_title_missing');
    } else {
      const nameTimeoutMs = params.preSendRpcTimeoutMs();
      if (nameTimeoutMs <= 0) return { kind: 'deadline', threadTitleKind };
      try {
        await params.transport.request(
          'thread/name/set',
          { threadId: params.threadId, name: params.threadTitle },
          { timeoutMs: nameTimeoutMs },
        );
      } catch (err) {
        if (params.isPreSendExternalTimeout(err)) throw err;
        params.onWarning('thread_name_set_failed');
      }
    }
    return { kind: 'ok', threadTitleKind };
  }

  if (
    params.resumeThreadId &&
    ((params.requestedModel !== null && params.observedModel !== params.requestedModel) ||
      (params.requestedEffort !== null && params.observedEffort !== params.requestedEffort))
  ) {
    await params.assertCurrent?.();
    if (params.isExternalActivityBeforeSend()) {
      return {
        kind: 'busy',
        message: 'thread/settings/update 前检测到外部 turn 活动，拒绝改写活跃线程设置。',
        threadTitleKind,
      };
    }
    const settingsTimeoutMs = params.preSendRpcTimeoutMs();
    if (settingsTimeoutMs <= 0) return { kind: 'deadline', threadTitleKind };
    try {
      const updateRes = await params.transport.request(
        'thread/settings/update',
        {
          threadId: params.threadId,
          ...(params.requestedModel ? { model: params.requestedModel } : {}),
          ...(params.requestedEffort ? { effort: params.requestedEffort } : {}),
        },
        { timeoutMs: settingsTimeoutMs },
      );
      params.onSettingsUpdated?.(updateRes);
    } catch (err) {
      if (params.isPreSendExternalTimeout(err)) throw err;
      params.onWarning('thread_settings_update_failed');
      if (params.requestedModel !== null && params.observedModel !== params.requestedModel) {
        params.onModelSettingsUpdateFailed?.(err);
      }
    }
  }

  if (params.resumeThreadId && !params.effectiveEphemeral && shouldRefreshTitle) {
    if (params.isExternalTitleChangedBeforeSend()) {
      shouldRefreshTitle = false;
      threadTitleKind = null;
      return { kind: 'ok', threadTitleKind };
    }
    await params.assertCurrent?.();
    if (params.isExternalActivityBeforeSend()) {
      return {
        kind: 'busy',
        message: 'thread/name/set 前检测到外部 turn 活动，拒绝改写活跃线程标题。',
        threadTitleKind,
      };
    }
    if (params.isExternalTitleChangedBeforeSend()) {
      shouldRefreshTitle = false;
      threadTitleKind = null;
      return { kind: 'ok', threadTitleKind };
    }
    if (!params.threadTitle) {
      params.onWarning('thread_title_missing');
      return { kind: 'ok', threadTitleKind };
    }
    const nameTimeoutMs = params.preSendRpcTimeoutMs();
    if (nameTimeoutMs <= 0) return { kind: 'deadline', threadTitleKind };
    params.setSelfRenaming(true);
    try {
      await params.transport.request(
        'thread/name/set',
        { threadId: params.threadId, name: params.threadTitle },
        { timeoutMs: nameTimeoutMs },
      );
      threadTitleKind = 'topic';
    } catch (err) {
      if (params.isPreSendExternalTimeout(err)) throw err;
      params.onWarning('thread_name_set_failed');
    } finally {
      params.setSelfRenaming(false);
    }
  }

  return { kind: 'ok', threadTitleKind };
}

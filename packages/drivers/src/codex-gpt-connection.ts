// packages/drivers/src/codex-gpt-connection.ts — Codex App-Server stdio 连接封装、握手初始化、项目分页与报告落盘

import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  OVERSEER_VERSION,
  type DriverRunOutcomePort,
  type ProcessTreePort,
  type StopEvidence,
} from '@ovsr/protocol';
import {
  buildWorkerEnv,
  createProcessTreeController,
  foldPathKey,
  isWithinRootWin,
  realpathSafe,
  type ProcessLike,
} from '@ovsr/platform';
import {
  AcpTransport,
  type JsonRpcNotificationMessage,
  type JsonRpcRequestMessage,
} from './acp-transport.ts';
import { spawnAgyProcess } from './agy-acp.ts';
import {
  CODEX_PREVIEW_MAX_CHARS,
  asRecord,
  checkThreadContinuity,
  extractThreadIdFromPayload,
  isCodexThreadBusy,
  nonEmptyString,
  parseAgentItemRecord,
  type CodexAgentItemRecord,
  type DesktopProjectCandidate,
} from './codex-gpt-protocol.ts';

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
  readonly transport: AcpTransport;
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
    : spawnAgyProcess(spec.command, spec.args, {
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

  const transport = new AcpTransport({
    stdin: child.stdin,
    stdout: child.stdout,
    defaultTimeoutMs: params.rpcTimeoutMs,
    onNotification: params.onNotification,
    onRequest: params.onRequest,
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
  transport: AcpTransport,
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

/** 独立只读补读单次连接（受共享硬截止约束，始终返回停稳证据）。 */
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
}): Promise<{ readonly rawRead: unknown; readonly stopEvidence: StopEvidence }> {
  const remBeforeSpawn = params.hardDeadlineAt - params.now();
  if (remBeforeSpawn <= 0) {
    throw new Error('hard_deadline_exceeded');
  }
  const conn = spawnCodexConnection({
    executable: params.executable,
    cwd: params.cwd,
    baseEnv: params.baseEnv,
    platform: params.platform,
    rpcTimeoutMs: Math.min(params.rpcTimeoutMs, Math.max(1, remBeforeSpawn)),
    stopBudgetMs: params.stopBudgetMs,
    mode: 'readback',
    buildSpawnSpec: params.buildSpawnSpec,
    spawnFn: params.spawnFn,
  });
  let rawRead: unknown;
  let readErr: unknown;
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
  const stopEvidence = await conn.closeAndVerify('readback_done');
  if (readErr !== undefined) {
    throw Object.assign(readErr instanceof Error ? readErr : new Error(String(readErr)), {
      readbackStopEvidence: stopEvidence,
    });
  }
  return { rawRead, stopEvidence };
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
  transport: AcpTransport,
  rpcTimeoutMs: number,
): Promise<DesktopProjectCandidate[]> {
  const projects: DesktopProjectCandidate[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 20; page += 1) {
    const res = await transport.request<unknown>(
      'project/list',
      cursor ? { cursor } : {},
      { timeoutMs: rpcTimeoutMs },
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

function isSafeSingleRunSegment(runId: string): boolean {
  return (
    typeof runId === 'string' &&
    runId.length > 0 &&
    runId !== '.' &&
    runId !== '..' &&
    !/[\\/\x00-\x1f\x7f]/.test(runId)
  );
}

export function buildCodexCompletedOutcome(params: {
  readonly runId: string;
  readonly runsDir?: string;
  readonly reportText: string;
  readonly effectiveEphemeral: boolean;
  readonly threadId: string | null;
  readonly bindingPatch: Record<string, unknown>;
}): DriverRunOutcomePort {
  const trimmed = params.reportText.trim();
  const preview = trimmed.slice(0, CODEX_PREVIEW_MAX_CHARS);
  const bytes = Buffer.byteLength(trimmed, 'utf8');
  const evidence: Record<string, unknown>[] = [];
  if (!params.effectiveEphemeral && params.threadId) {
    evidence.push({ kind: 'codex_thread', uri: `codex://threads/${params.threadId}` });
  }

  let reportPath: string | undefined;
  if (nonEmptyString(params.runsDir)) {
    try {
      if (!isSafeSingleRunSegment(params.runId)) {
        throw new Error(`非法 runId，拒绝写入越界报告产物：${JSON.stringify(params.runId)}`);
      }
      const realRunsRoot = realpathSafe(params.runsDir!);
      const expectedRunDir = path.join(realRunsRoot, params.runId);
      if (
        !isWithinRootWin(expectedRunDir, realRunsRoot) ||
        foldPathKey(expectedRunDir) === foldPathKey(realRunsRoot)
      ) {
        throw new Error('报告目录超出 runsDir 边界，已拒绝写入。');
      }
      if (fs.existsSync(expectedRunDir) && fs.lstatSync(expectedRunDir).isSymbolicLink()) {
        throw new Error('报告 runDir 不得为符号链接或 Junction。');
      }
      fs.mkdirSync(expectedRunDir, { recursive: true });
      const realRunDir = realpathSafe(expectedRunDir);
      if (foldPathKey(realRunDir) !== foldPathKey(expectedRunDir)) {
        throw new Error('报告目录真实路径偏离预期 runsDir 边界，已拒绝写入。');
      }
      reportPath = path.join(realRunDir, 'report.md');
      if (fs.existsSync(reportPath) && fs.lstatSync(reportPath).isSymbolicLink()) {
        throw new Error('report.md 不得为符号链接。');
      }
      fs.writeFileSync(reportPath, trimmed, 'utf8');
    } catch (err) {
      return {
        status: 'unknown',
        reason: 'report_write_failed',
        message: `写入 Codex 报告失败：${err instanceof Error ? err.message : String(err)}`,
        bindingPatch: params.bindingPatch,
        result: { bytes, preview, evidence },
      };
    }
  }

  return {
    status: 'completed',
    reason: 'completed',
    reportText: trimmed,
    summary: preview || undefined,
    endTurnReceived: true,
    bindingPatch: params.bindingPatch,
    result: {
      bytes,
      preview,
      ...(reportPath ? { reportPath } : {}),
      evidence,
    },
  };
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
  const outputText = nonEmptyString(turnRec['outputText']) ?? nonEmptyString(params['outputText']);
  const status = nonEmptyString(turnRec['status']) ?? nonEmptyString(params['status']) ?? 'completed';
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

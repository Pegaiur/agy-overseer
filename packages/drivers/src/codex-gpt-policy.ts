// packages/drivers/src/codex-gpt-policy.ts — Codex 零提权策略门禁、只读单向收窄降级与单源 configDiagnostics（零环叶模块）

import {
  normalizeCodexSandboxMode,
  type ConfigDiagnosticEntry,
  type ConfigDiagnosticsSnapshot,
  type ConfigVerificationStatus,
  type DriverRunOutcomePort,
  type RunAccess,
} from '@ovsr/protocol';
import { JsonRpcError, type JsonRpcTransport } from './json-rpc-transport.ts';
import {
  extractTurnIdFromStartResponse,
  isCodexActiveWriterError,
  nonEmptyString,
  type CodexObservedState,
} from './codex-gpt-protocol.ts';
import { buildCodexThreadStartParams } from './codex-gpt-connection.ts';

const SANDBOX_REJECT_RE =
  /(?:(?:unknown|unrecognized|unexpected|unsupported|invalid|disallowed)\s+(?:(?:field|param(?:eter)?|option|property|key|argument|value)\s+)?['"`]?sandbox(?:_mode)?['"`]?(?![a-z0-9_])|(?<![a-z0-9_])['"`]?sandbox(?:_mode)?['"`]?(?![a-z0-9_])\s*(?:[:=]\s*['"`]?[^'"`,.;]{1,64}['"`]?\s*)?(?:is\s+)?(?:not\s+supported|not\s+allowed|unsupported|unknown|invalid|unrecognized|unexpected|disallowed))/;
const SANDBOX_POLICY_REJECT_RE =
  /(?:(?:unknown|unrecognized|unexpected|unsupported|invalid|disallowed)\s+(?:(?:field|param(?:eter)?|option|property|key|argument|value)\s+)?['"`]?(?:sandboxpolicy|sandbox_policy)['"`]?(?![a-z0-9_])|(?<![a-z0-9_])['"`]?(?:sandboxpolicy|sandbox_policy)['"`]?(?![a-z0-9_])\s*(?:[:=]\s*['"`]?[^'"`,.;]{1,64}['"`]?\s*)?(?:is\s+)?(?:not\s+supported|not\s+allowed|unsupported|unknown|invalid|unrecognized|unexpected|disallowed))/;
const MODEL_REJECT_RE =
  /(?:(?:unknown|unrecognized|unexpected|unsupported|unavailable|invalid|disallowed|rejected|denied)\s+(?:(?:field|param(?:eter)?|option|value)\s+)?['"`]?model['"`]?(?![a-z0-9_])|(?<![a-z0-9_])['"`]?model['"`]?(?![a-z0-9_])\s+(?:['"`][^'"`]{1,128}['"`]\s+)?(?:is\s+)?(?:not\s+supported|not\s+found|not\s+available|not\s+allowed|unsupported|unavailable|unknown|invalid|disallowed|rejected|denied|does\s+not\s+exist))/;
const EFFORT_REJECT_RE =
  /(?:(?:unknown|unrecognized|unexpected|unsupported|invalid|disallowed)\s+(?:(?:field|param(?:eter)?|option|value)\s+)?['"`]?effort['"`]?(?![a-z0-9_])|(?<![a-z0-9_])['"`]?effort['"`]?(?![a-z0-9_])\s+(?:['"`][^'"`]{1,64}['"`]\s+)?(?:is\s+)?(?:not\s+supported|not\s+allowed|unsupported|unknown|invalid|disallowed))/;

function combineCodexErrorText(err: JsonRpcError): string {
  const msg = err.message.toLowerCase();
  const data = err.rpcData;
  const dataStr =
    typeof data === 'string' ? data.toLowerCase() : JSON.stringify(data ?? '').toLowerCase();
  return `${msg} ${dataStr}`;
}

/**
 * 仅当 RPC 明确将拒绝原因指向目标只读参数（sandbox 或 sandboxPolicy）本身时返回 true：
 * 严禁把无关参数报错的枚举提示（如 `unknown field 'effort', expected one of 'threadId', 'input', 'sandboxPolicy'`）
 * 误判为只读参数不支持并去掉只读参数重发。
 */
export function isCodexParamUnsupportedError(
  err: unknown,
  targetParam: 'sandbox' | 'sandboxPolicy',
): boolean {
  if (!(err instanceof JsonRpcError) || typeof err.code !== 'number') return false;
  if (isCodexActiveWriterError(err)) return false;
  const combined = combineCodexErrorText(err);
  return targetParam === 'sandboxPolicy'
    ? SANDBOX_POLICY_REJECT_RE.test(combined)
    : SANDBOX_REJECT_RE.test(combined);
}

/**
 * 判断 thread/settings/update 失败是否属于宿主明确拒绝指定模型（区别于老桩 -32601 缺接口、网络超时或仅 effort 参数错误）：
 * - 显式匹配 `model 'foo' is not supported` / `unsupported model` 等直接拒绝模型表述；
 * - 精准排除 `Invalid effort 'high' for model 'foo'` 等仅拒绝 effort 的报错。
 */
export function isCodexModelRejectedError(
  err: unknown,
  options: { readonly requestedEffort?: string | null } = {},
): boolean {
  if (!(err instanceof JsonRpcError) || typeof err.code !== 'number') return false;
  if (err.code === -32601 || isCodexActiveWriterError(err)) return false;
  const combined = combineCodexErrorText(err);
  if (MODEL_REJECT_RE.test(combined)) {
    return true;
  }
  if (EFFORT_REJECT_RE.test(combined)) {
    return false;
  }
  if (err.code === -32602 && !options.requestedEffort) {
    return true;
  }
  return false;
}

/** 判断 Codex 已观测沙箱是否确证为只读（read-only / readOnly）；绝不拦截 workspaceWrite + on-request + user。 */
export function isCodexObservedSandboxReadOnly(observed: CodexObservedState): boolean {
  if (observed.sandboxDetail?.mode === 'read-only') return true;
  if (typeof observed.sandbox === 'string' && observed.sandbox.trim().length > 0) {
    return normalizeCodexSandboxMode(observed.sandbox) === 'read-only';
  }
  return false;
}

/** 构造 Codex 唯一权威配置诊断快照（单源落盘于 binding_json.configDiagnostics，绝不双写 result_json）。 */
export function buildCodexConfigDiagnostics(params: {
  readonly access: RunAccess;
  readonly requestedModel: string | null;
  readonly requestedEffort: string | null;
  readonly observed: CodexObservedState;
  readonly modelSettingsUpdateFailed?: boolean;
  readonly modelSettingsRejected?: boolean;
  readonly isResumedThread?: boolean;
  readonly readonlySandboxDowngraded?: boolean;
}): ConfigDiagnosticsSnapshot | undefined {
  const obsModel = nonEmptyString(params.observed.model);
  const obsEffort = nonEmptyString(params.observed.effort);
  const obsSandboxRaw =
    nonEmptyString(params.observed.sandbox) ??
    nonEmptyString(params.observed.sandboxDetail?.rawType) ??
    nonEmptyString(params.observed.sandboxDetail?.mode);
  const obsSandboxMode =
    nonEmptyString(params.observed.sandboxDetail?.mode) ??
    (obsSandboxRaw !== null ? normalizeCodexSandboxMode(obsSandboxRaw) : null);

  let modelEntry: ConfigDiagnosticEntry | undefined;
  if (params.requestedModel !== null || obsModel !== null) {
    let status: ConfigVerificationStatus;
    if (params.requestedModel !== null && obsModel !== null) {
      status =
        obsModel === params.requestedModel
          ? 'confirmed'
          : params.modelSettingsRejected || params.modelSettingsUpdateFailed
            ? 'unsupported'
            : 'mismatch';
    } else if (params.requestedModel !== null && params.modelSettingsRejected) {
      status = 'unsupported';
    } else if (params.requestedModel === null && obsModel !== null) {
      status = 'confirmed';
    } else {
      status = 'unverified';
    }
    modelEntry = { requested: params.requestedModel, observed: obsModel, status };
  }

  let effortEntry: ConfigDiagnosticEntry | undefined;
  if (params.requestedEffort !== null || obsEffort !== null) {
    const status: ConfigVerificationStatus =
      params.requestedEffort !== null && obsEffort !== null
        ? obsEffort === params.requestedEffort
          ? 'confirmed'
          : 'mismatch'
        : obsEffort !== null
          ? 'confirmed'
          : 'unverified';
    effortEntry = { requested: params.requestedEffort, observed: obsEffort, status };
  }

  let sandboxEntry: ConfigDiagnosticEntry | undefined;
  if (obsSandboxRaw !== null) {
    const requestedSandbox = params.access === 'write' ? 'workspace-write' : 'read-only';
    let status: ConfigVerificationStatus;
    if (params.access === 'write') {
      status = obsSandboxMode === 'read-only' ? 'mismatch' : 'confirmed';
    } else if (obsSandboxMode === 'read-only') {
      status = 'confirmed';
    } else if (params.readonlySandboxDowngraded) {
      status = 'unsupported';
    } else if (params.isResumedThread) {
      // 续聊可写线程保留线程级基线、经单轮 turn/start sandboxPolicy 收窄，不记为漂移 mismatch
      status = 'unverified';
    } else {
      status = 'mismatch';
    }
    sandboxEntry = { requested: requestedSandbox, observed: obsSandboxRaw, status };
  }

  if (!modelEntry && !effortEntry && !sandboxEntry) return undefined;
  return {
    ...(modelEntry ? { model: modelEntry } : {}),
    ...(effortEntry ? { effort: effortEntry } : {}),
    ...(sandboxEntry ? { sandbox: sandboxEntry } : {}),
  };
}

/**
 * Codex 发送 turn/start 前策略终核（零提权、零误杀）：
 * - 写任务仅在确证 observed 沙箱为 read-only 时启前阻断 blocked/sandbox_readonly + preStartBlocked:true；
 * - 新建只读线程（非续聊、未经确证参数不支持降级）若服务端明确回传非 read-only 沙箱，禁止静默以可写沙箱投递，启前阻断 blocked/readonly_policy_downgrade_failed；
 * - 显式指定模型且服务端已观测不符，或 thread/settings/update 明确拒绝指定模型时，启前阻断 blocked/model_unavailable + preStartBlocked:true（不误杀缺少观测/接口的老桩）。
 */
export function evaluateCodexPreSendPolicyGate(params: {
  readonly access: RunAccess;
  readonly requestedModel: string | null;
  readonly observed: CodexObservedState;
  readonly modelSettingsUpdateFailed?: boolean;
  readonly modelSettingsRejected?: boolean;
  readonly isResumedThread?: boolean;
  readonly readonlySandboxDowngraded?: boolean;
  readonly bindingPatch: Readonly<Record<string, unknown>>;
}): { readonly ok: true } | { readonly ok: false; readonly outcome: DriverRunOutcomePort; readonly stopCause: string } {
  const obsSandboxRaw =
    nonEmptyString(params.observed.sandbox) ??
    nonEmptyString(params.observed.sandboxDetail?.rawType) ??
    nonEmptyString(params.observed.sandboxDetail?.mode);
  const obsSandboxMode =
    nonEmptyString(params.observed.sandboxDetail?.mode) ??
    (obsSandboxRaw !== null ? normalizeCodexSandboxMode(obsSandboxRaw) : null);

  if (params.access === 'write' && isCodexObservedSandboxReadOnly(params.observed)) {
    const obsLabel = obsSandboxRaw ?? 'read-only';
    return {
      ok: false,
      stopCause: 'sandbox_readonly',
      outcome: {
        status: 'blocked',
        reason: 'sandbox_readonly',
        message: `Codex 写任务观测到只读沙箱（${obsLabel}），已启前阻断；请在 Codex 配置中调整沙箱为 workspace-write（严禁自动提权或修改 ~/.codex）。`,
        preStartBlocked: true,
        bindingPatch: params.bindingPatch,
      },
    };
  }

  if (
    params.access === 'read' &&
    !params.isResumedThread &&
    !params.readonlySandboxDowngraded &&
    obsSandboxMode !== null &&
    obsSandboxMode !== 'read-only'
  ) {
    return {
      ok: false,
      stopCause: 'readonly_policy_downgrade_failed',
      outcome: {
        status: 'blocked',
        reason: 'readonly_policy_downgrade_failed',
        message: `Codex 新建只读线程请求 sandbox="read-only"，但宿主实测返回非只读沙箱（${obsSandboxRaw ?? obsSandboxMode}），已启前阻断并禁止静默按可写沙箱投递。`,
        preStartBlocked: true,
        bindingPatch: params.bindingPatch,
      },
    };
  }

  const obsModel = nonEmptyString(params.observed.model);
  if (
    params.requestedModel !== null &&
    ((obsModel !== null && obsModel !== params.requestedModel) ||
      (params.modelSettingsRejected === true && obsModel !== params.requestedModel))
  ) {
    return {
      ok: false,
      stopCause: 'model_unavailable',
      outcome: {
        status: 'blocked',
        reason: 'model_unavailable',
        message:
          params.modelSettingsRejected || params.modelSettingsUpdateFailed
            ? `Codex 续聊显式切换模型 "${params.requestedModel}" 遭宿主拒绝${obsModel ? `（当前会话实测模型为 "${obsModel}"）` : ''}，已启前阻断并禁止静默降档。`
            : `Codex 请求的模型 "${params.requestedModel}" 未生效（服务端实测模型为 "${obsModel}"），已启前阻断并禁止静默降档。`,
        preStartBlocked: true,
        bindingPatch: params.bindingPatch,
      },
    };
  }

  return { ok: true };
}

/** 新线程 thread/start 封装：只读任务传 sandbox:'read-only'，仅确证参数不支持时降级重发一次并记告警。 */
export async function requestCodexThreadStart(params: {
  readonly transport: JsonRpcTransport;
  readonly access: RunAccess;
  readonly cwd: string;
  readonly ephemeral: boolean;
  readonly desktopProjectId: string | null;
  readonly requestedModel: string | null;
  readonly requestedEffort: string | null;
  readonly preSendRpcTimeoutMs: () => number;
  readonly isPreSendExternalTimeout: (err: unknown) => boolean;
  readonly onReadonlyDowngraded: () => void;
}): Promise<{ readonly kind: 'ok'; readonly raw: unknown } | { readonly kind: 'deadline' }> {
  const startTimeoutMs = params.preSendRpcTimeoutMs();
  if (startTimeoutMs <= 0) return { kind: 'deadline' };
  const readonlySandbox = params.access === 'read' ? 'read-only' : undefined;
  const startParams = buildCodexThreadStartParams({
    cwd: params.cwd,
    ephemeral: params.ephemeral,
    desktopProjectId: params.desktopProjectId,
    requestedModel: params.requestedModel,
    requestedEffort: params.requestedEffort,
    sandbox: readonlySandbox,
  });
  try {
    const raw = await params.transport.request<unknown>('thread/start', startParams, {
      timeoutMs: startTimeoutMs,
    });
    return { kind: 'ok', raw };
  } catch (err) {
    if (
      readonlySandbox &&
      !params.isPreSendExternalTimeout(err) &&
      isCodexParamUnsupportedError(err, 'sandbox')
    ) {
      params.onReadonlyDowngraded();
      const retryTimeoutMs = params.preSendRpcTimeoutMs();
      if (retryTimeoutMs <= 0) return { kind: 'deadline' };
      const fallbackParams = buildCodexThreadStartParams({
        cwd: params.cwd,
        ephemeral: params.ephemeral,
        desktopProjectId: params.desktopProjectId,
        requestedModel: params.requestedModel,
        requestedEffort: params.requestedEffort,
      });
      const raw = await params.transport.request<unknown>('thread/start', fallbackParams, {
        timeoutMs: retryTimeoutMs,
      });
      return { kind: 'ok', raw };
    }
    throw err;
  }
}

/**
 * 投递 turn/start 封装：
 * - 续聊只读单轮附加 sandboxPolicy:{type:'readOnly'}；
 * - 仅当 RPC 明确返回参数不支持错误且请求未受理（无 turn/started、无 turnId、未断线）时降级重发一次；
 * - 超时、断线、非参数错误或已见 turn/started 严禁重发，原样抛出由外层落 unknown 留锁。
 */
export async function requestCodexTurnStart(params: {
  readonly transport: JsonRpcTransport;
  readonly threadId: string;
  readonly promptText: string;
  readonly requestedModel: string | null;
  readonly requestedEffort: string | null;
  readonly useReadonlyTurnPolicy: boolean;
  readonly initialTimeoutMs: number;
  readonly preSendRpcTimeoutMs: () => number;
  readonly hasSawTurnStarted: () => boolean;
  readonly hasConfirmedTurnId: () => boolean;
  readonly isDisconnected: () => boolean;
  readonly onResponseTurnId: (turnId: string) => void;
  readonly onReadonlyDowngraded: () => void;
}): Promise<unknown> {
  const sendOnce = (withReadonlySandboxPolicy: boolean, timeoutMs: number): Promise<unknown> =>
    params.transport.request(
      'turn/start',
      {
        threadId: params.threadId,
        input: [{ type: 'text', text: params.promptText }],
        ...(params.requestedModel ? { model: params.requestedModel } : {}),
        ...(params.requestedEffort ? { effort: params.requestedEffort } : {}),
        ...(withReadonlySandboxPolicy ? { sandboxPolicy: { type: 'readOnly' } } : {}),
      },
      {
        timeoutMs,
        onResponse: (rawRes) => {
          const cid = extractTurnIdFromStartResponse(rawRes);
          if (cid) params.onResponseTurnId(cid);
        },
      },
    );

  try {
    return await sendOnce(params.useReadonlyTurnPolicy, params.initialTimeoutMs);
  } catch (firstErr) {
    if (
      params.useReadonlyTurnPolicy &&
      !params.hasSawTurnStarted() &&
      !params.hasConfirmedTurnId() &&
      !params.isDisconnected() &&
      isCodexParamUnsupportedError(firstErr, 'sandboxPolicy')
    ) {
      params.onReadonlyDowngraded();
      const retryTimeoutMs = params.preSendRpcTimeoutMs();
      if (retryTimeoutMs <= 0) throw firstErr;
      return await sendOnce(false, retryTimeoutMs);
    }
    throw firstErr;
  }
}

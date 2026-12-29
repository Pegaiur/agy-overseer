// packages/mcp/src/validation.ts — MCP 外部边界封闭校验、salon. 前缀拦截与 v4.3.0 兼容别名归一化

import {
  ContractError,
  ERROR_CODES,
  LEGACY_MAX_CASE_RUNS,
  MAX_CASE_RUNS,
  QUERY_ALL_KEYS,
  QUERY_VIEW_LIMIT_BOUNDS,
  RESUME_MESSAGE_MAX_CHARS,
  assertOptionalConversationId,
  findDisallowedQueryKeys,
  inferDispatchDefaultPurpose,
  isQueryViewName,
  isResumeHistoryScope,
  isResumeMessageScope,
  normalizeValidatedEntryPaths,
  normalizeValidatedImagePaths,
  normalizeValidatedScope,
  normalizeValidatedSourceSelection,
  normalizeValidatedSources,
} from '@ovsr/protocol';
import { assertAbsoluteLocalPathOrFileUri } from '@ovsr/platform';
import {
  InvalidParamsError,
  assertClosedKeys,
  assertCrossLayerSourceSelection,
  assertExclusiveWorkspaceSelectors,
  assertExternalWriteRequestId,
  assertOptionalAllowEmptyString,
  assertOptionalBoolean,
  assertOptionalPositiveInt,
  assertOptionalString,
  assertOptionalStringArray,
  assertPlainObject,
  assertRequiredString,
  buildMcpErrorResult,
  buildMcpSuccessResult,
  defaultNextActionForError,
  projectErrorToMcpBranch,
  wrapBusinessError,
  type McpToolCallResult,
  type McpToolErrorEnvelope,
  type McpToolSuccessEnvelope,
  type WrapBusinessErrorOptions,
} from './validation-primitives.ts';

export {
  InvalidParamsError,
  assertClosedKeys,
  assertExternalWriteRequestId,
  assertOptionalAllowEmptyString,
  assertOptionalBoolean,
  assertOptionalPositiveInt,
  assertOptionalString,
  assertOptionalStringArray,
  assertPlainObject,
  assertRequiredString,
  buildMcpErrorResult,
  buildMcpSuccessResult,
  defaultNextActionForError,
  projectErrorToMcpBranch,
  wrapBusinessError,
  type McpToolCallResult,
  type McpToolErrorEnvelope,
  type McpToolSuccessEnvelope,
  type WrapBusinessErrorOptions,
};

const WORKSPACE_OPTION_KEYS = new Set(['mode', 'workspaceId', 'scope']);
const RESERVED_WAIT_MODE_WORDS = new Set(['any', 'all']);

/** 校验顶层驱动 mode（非空字符串，显式拒收等待模式保留字 any/all，严禁与 workspace.mode 混淆）。 */
function assertOptionalDriverMode(value: unknown, fieldName = 'mode'): string | undefined {
  const mode = assertOptionalString(value, fieldName);
  if (mode !== undefined && RESERVED_WAIT_MODE_WORDS.has(mode.toLowerCase())) {
    throw new InvalidParamsError(
      `字段 ${fieldName} 仅用于驱动运行模式覆盖，禁止传入等待模式保留字 "${mode}"（overseer_submit_wait 固定等待 mode="any"；工作区模式请使用 workspace.mode）。`,
      { code: ERROR_CODES.INVALID_INPUT, reason: 'reserved_wait_mode' },
    );
  }
  return mode;
}

function wrapProtocolValidation<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof ContractError) {
      throw new InvalidParamsError(err.message, {
        code: err.code,
        ...(err.reason ? { reason: err.reason } : {}),
      });
    }
    throw err;
  }
}

function assertValidatedEntryPaths(value: unknown): void {
  const arr = assertOptionalStringArray(value, 'entryPaths');
  if (arr === undefined) return;
  wrapProtocolValidation(() => normalizeValidatedEntryPaths(arr));
}

function assertValidatedImagePaths(value: unknown): void {
  const arr = assertOptionalStringArray(value, 'imagePaths');
  if (arr === undefined) return;
  wrapProtocolValidation(() => normalizeValidatedImagePaths(arr));
}

function assertValidatedScope(value: unknown, fieldName = 'scope'): readonly string[] | undefined {
  const arr = assertOptionalStringArray(value, fieldName);
  if (arr === undefined) return undefined;
  return wrapProtocolValidation(() => normalizeValidatedScope(arr, fieldName));
}

function assertValidatedWorkspaceAndSource(
  obj: Record<string, unknown>,
  enforceSinglePurpose: boolean,
  skipSourceCheck = false,
): void {
  assertValidatedEntryPaths(obj['entryPaths']);
  assertValidatedImagePaths(obj['imagePaths']);
  const topScope = assertValidatedScope(obj['scope'], 'scope');
  if (!skipSourceCheck) {
    const sourceRunId = assertOptionalString(obj['sourceRunId'], 'sourceRunId');
    const sourceMode = assertOptionalString(obj['sourceMode'], 'sourceMode');
    wrapProtocolValidation(() => normalizeValidatedSourceSelection(sourceRunId, sourceMode));
    if (obj['sources'] !== undefined) {
      wrapProtocolValidation(() => normalizeValidatedSources(obj['sources'], { sourceRunId, sourceMode }));
    }
  }

  const isolation = assertOptionalString(obj['isolation'], 'isolation');
  if (isolation !== undefined && isolation !== 'direct' && isolation !== 'worktree') {
    throw new InvalidParamsError('字段 isolation 仅允许 direct 或 worktree。');
  }

  let effectiveWorkspaceMode: string = isolation ?? 'direct';
  if (obj['workspace'] !== undefined) {
    if (!obj['workspace'] || typeof obj['workspace'] !== 'object' || Array.isArray(obj['workspace'])) {
      throw new InvalidParamsError('字段 workspace 必须为 JSON 对象。');
    }
    const wsObj = obj['workspace'] as Record<string, unknown>;
    assertClosedKeys(wsObj, WORKSPACE_OPTION_KEYS, 'workspace');
    const rawWsMode = assertOptionalString(wsObj['mode'], 'workspace.mode');
    if (
      rawWsMode !== undefined &&
      rawWsMode !== 'direct' &&
      rawWsMode !== 'worktree' &&
      rawWsMode !== 'reuse'
    ) {
      throw new InvalidParamsError('字段 workspace.mode 仅允许 direct、worktree 或 reuse。');
    }
    const wsMode = rawWsMode ?? isolation ?? 'direct';
    const wsId = assertOptionalString(wsObj['workspaceId'], 'workspace.workspaceId');
    if (wsMode === 'reuse' && !wsId) {
      throw new InvalidParamsError("workspace.mode='reuse' 必须提供 workspace.workspaceId。");
    }
    if (wsMode !== 'reuse' && wsId !== undefined) {
      throw new InvalidParamsError('仅 reuse 模式允许提供 workspace.workspaceId。');
    }
    if (rawWsMode !== undefined && isolation !== undefined && isolation !== rawWsMode) {
      throw new InvalidParamsError(`isolation=${isolation} 与 workspace.mode=${rawWsMode} 冲突。`);
    }
    effectiveWorkspaceMode = wsMode;
    const wsScope = assertValidatedScope(wsObj['scope'], 'workspace.scope');
    if (
      topScope &&
      wsScope &&
      (topScope.length !== wsScope.length || topScope.some((v, idx) => v !== wsScope[idx]))
    ) {
      throw new InvalidParamsError('scope 与 workspace.scope 冲突，请仅传一处或保持一致。');
    }
  }

  if (enforceSinglePurpose) {
    const explicitPurpose = assertOptionalString(obj['purpose'], 'purpose');
    const slotId =
      assertOptionalString(obj['workerId'], 'workerId') ??
      assertOptionalString(obj['profile'], 'profile');
    const explicitAdapter = assertOptionalString(obj['adapter'], 'adapter');
    const purpose =
      inferDispatchDefaultPurpose({
        explicitPurpose,
        slotId,
        explicitAdapter,
      }) ?? 'consult';
    if (effectiveWorkspaceMode === 'worktree' && purpose !== 'implement') {
      throw new InvalidParamsError(
        "仅显式 worktree 写成员（purpose='implement'）允许新建独立工作树，只读成员请使用 direct 或 reuse。",
      );
    }
  }
}

function assertValidatedDispatchExtras(obj: Record<string, unknown>, skipSourceCheck = false): void {
  assertValidatedWorkspaceAndSource(obj, true, skipSourceCheck);
  assertOptionalString(obj['resumeSessionId'], 'resumeSessionId');
  assertOptionalString(obj['sessionId'], 'sessionId');
  assertOptionalBoolean(obj['keepSessionDir'], 'keepSessionDir');
  assertOptionalString(obj['model'], 'model');
  assertOptionalString(obj['thoughtLevel'], 'thoughtLevel');
  assertOptionalDriverMode(obj['mode'], 'mode');
}

function assertValidatedMultiCaseOptions(
  target: Record<string, unknown>,
  template: string | undefined,
  maxRunsUpperBound = MAX_CASE_RUNS,
  skipSourceCheck = false,
): void {
  assertOptionalPositiveInt(target['maxRuns'], 'maxRuns', 1, maxRunsUpperBound);
  if (target['maxReworks'] !== undefined) assertOptionalPositiveInt(target['maxReworks'], 'maxReworks', 0, 16);
  if (target['maxRounds'] !== undefined && target['maxRounds'] !== null) {
    assertOptionalPositiveInt(target['maxRounds'], 'maxRounds', 1, 32);
  }
  assertOptionalBoolean(target['independentReview'], 'independentReview');
  assertOptionalBoolean(target['codexDefaultEphemeral'], 'codexDefaultEphemeral');
  const startMode = assertOptionalString(target['startMode'], 'startMode');
  if (startMode !== undefined && startMode !== 'sequential' && startMode !== 'blind_parallel') {
    throw new InvalidParamsError(`无效的 startMode：${startMode}`);
  }
  const peerMode = assertOptionalString(target['peerMode'], 'peerMode');
  if (peerMode !== undefined && peerMode !== 'inline' && peerMode !== 'end_turn') {
    throw new InvalidParamsError(`无效的 peerMode：${peerMode}`);
  }
  const salonEnd = assertOptionalString(target['salonEnd'], 'salonEnd');
  if (salonEnd !== undefined) {
    if (template !== 'salon') throw new InvalidParamsError('salonEnd 仅允许 salon 模板使用。');
    if (salonEnd !== 'unanimous' && salonEnd !== 'explicit') {
      throw new InvalidParamsError(`无效的 salonEnd：${salonEnd}`);
    }
  }
  assertValidatedWorkspaceAndSource(target, false, skipSourceCheck);
}

const DISPATCH_KEYS = new Set([
  'brief',
  'prompt',
  'adapter',
  'workerId',
  'profile',
  'purpose',
  'title',
  'ephemeral',
  'threadId',
  'memoryScope',
  'hermesHome',
  'entryPaths',
  'imagePaths',
  'scope',
  'sourceRunId',
  'sourceMode',
  'sources',
  'isolation',
  'workspace',
  'resumeSessionId',
  'sessionId',
  'keepSessionDir',
  'model',
  'thoughtLevel',
  'mode',
  'sessionKey',
  'memoryKey',
  'projectPath',
  'cwd',
  'projectId',
  'requestId',
  'maxRuns',
  'actorSubject',
  'conversationId',
]);

const CASE_KEYS = new Set([
  'action',
  'template',
  'caseId',
  'runId',
  'requestId',
  'expectedRevision',
  'confirmedStopped',
  'reason',
  'brief',
  'members',
  'config',
  'protocolVersion',
  'maxRuns',
  'maxReworks',
  'startMode',
  'independentReview',
  'peerMode',
  'salonEnd',
  'maxRounds',
  'codexDefaultEphemeral',
  'threadId',
  'adapter',
  'workerId',
  'profile',
  'memoryScope',
  'hermesHome',
  'purpose',
  'title',
  'ephemeral',
  'entryPaths',
  'imagePaths',
  'scope',
  'sourceRunId',
  'sourceMode',
  'sources',
  'isolation',
  'workspace',
  'workspaceId',
  'resumeSessionId',
  'sessionId',
  'keepSessionDir',
  'model',
  'thoughtLevel',
  'mode',
  'sessionKey',
  'memoryKey',
  'projectPath',
  'cwd',
  'workspacePath',
  'targetPath',
  'projectId',
  'actorSubject',
  'conversationId',
  'next',
  'message',
  'messageScope',
  'historyScope',
  'extraRuns',
  'targetMembers',
  'summary',
  'acceptVersion',
  'reviewId',
  'note',
]);

const CASE_PAUSE_KEYS = new Set(['action', 'requestId', 'caseId', 'expectedRevision', 'reason']);
const CASE_RESUME_KEYS = new Set([
  'action', 'requestId', 'caseId', 'expectedRevision', 'next', 'message', 'messageScope', 'historyScope', 'extraRuns', 'targetMembers', 'reason',
]);
const CASE_CLOSE_KEYS = new Set([
  'action', 'requestId', 'caseId', 'expectedRevision', 'reason', 'summary', 'acceptVersion', 'reviewId',
]);
const CASE_RELEASE_KEYS = new Set([
  'action', 'requestId', 'caseId', 'runId', 'workspaceId', 'expectedRevision', 'confirmedStopped', 'reason', 'note',
]);
const CASE_START_FORBIDDEN_KEYS = new Set([
  'caseId', 'runId', 'expectedRevision', 'confirmedStopped', 'next', 'message', 'messageScope', 'historyScope', 'extraRuns', 'targetMembers', 'summary', 'acceptVersion', 'reviewId', 'note',
]);

const VALID_CASE_ACTIONS = new Set(['start', 'pause', 'resume', 'close', 'release']);
const VALID_RESUME_NEXT = new Set(['continue', 'retry', 'review', 'rework', 'publish']);

const STOP_KEYS = new Set([
  'requestId',
  'runId',
  'caseId',
  'expectedRevision',
  'reason',
]);

export function validateDispatchInput(raw: unknown): Record<string, unknown> {
  const obj = assertPlainObject(raw, 'overseer_dispatch');
  assertClosedKeys(obj, DISPATCH_KEYS, 'overseer_dispatch');
  const brief = assertOptionalString(obj['brief'], 'brief');
  const prompt = assertOptionalString(obj['prompt'], 'prompt');
  if (!brief && !prompt) {
    throw new InvalidParamsError('缺少必填字符串字段：brief（或兼容别名 prompt）');
  }
  if (brief !== undefined && prompt !== undefined && brief !== prompt) {
    throw new InvalidParamsError('字段 brief 与 prompt 冲突，请仅传其一或保持一致。', {
      code: ERROR_CODES.INVALID_INPUT,
      reason: 'conflicting_brief_prompt',
    });
  }
  const resolvedBrief = brief ?? prompt!;
  const requestId = assertExternalWriteRequestId(obj['requestId']);
  assertOptionalString(obj['adapter'], 'adapter');
  assertOptionalString(obj['workerId'], 'workerId');
  assertOptionalString(obj['profile'], 'profile');
  assertOptionalString(obj['purpose'], 'purpose');
  assertOptionalString(obj['title'], 'title');
  const ephemeral = assertOptionalBoolean(obj['ephemeral'], 'ephemeral');
  const threadId = assertOptionalString(obj['threadId'], 'threadId');
  if (ephemeral === true && threadId !== undefined) {
    throw new InvalidParamsError(
      'ephemeral=true 与显式 threadId 互斥，无法在临时隔离线程上指定续聊线程。',
      { code: ERROR_CODES.INVALID_INPUT, reason: 'ephemeral_with_thread_id' },
    );
  }
  if (obj['memoryScope'] !== null) {
    assertOptionalString(obj['memoryScope'], 'memoryScope');
  }
  assertOptionalString(obj['hermesHome'], 'hermesHome');
  assertValidatedDispatchExtras(obj);
  assertOptionalString(obj['sessionKey'], 'sessionKey');
  assertOptionalString(obj['memoryKey'], 'memoryKey');
  const projectPath = assertOptionalString(obj['projectPath'], 'projectPath');
  if (projectPath !== undefined) {
    wrapProtocolValidation(() => assertAbsoluteLocalPathOrFileUri(projectPath, 'projectPath'));
  }
  const cwd = assertOptionalString(obj['cwd'], 'cwd');
  if (cwd !== undefined) {
    wrapProtocolValidation(() => assertAbsoluteLocalPathOrFileUri(cwd, 'cwd'));
  }
  const projectId = assertOptionalString(obj['projectId'], 'projectId');
  assertExclusiveWorkspaceSelectors(projectPath, cwd, projectId);
  // 携带 requestId 时允许历史 65..100 抵达 Sidecar/Store 幂等查询；无 requestId 或 >100 入口直接拒收
  assertOptionalPositiveInt(
    obj['maxRuns'],
    'maxRuns',
    1,
    requestId !== undefined ? LEGACY_MAX_CASE_RUNS : MAX_CASE_RUNS,
  );
  assertOptionalString(obj['actorSubject'], 'actorSubject');
  wrapProtocolValidation(() => assertOptionalConversationId(obj['conversationId'], 'conversationId'));

  if (obj['prompt'] === undefined) {
    return obj;
  }
  const normalized: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'prompt') continue;
    normalized[k] = v;
  }
  normalized['brief'] = resolvedBrief;
  return normalized;
}

export function validateCaseInput(raw: unknown): Record<string, unknown> {
  const obj = assertPlainObject(raw, 'overseer_case');
  assertClosedKeys(obj, CASE_KEYS, 'overseer_case');
  const action = assertRequiredString(obj['action'], 'action');
  if (!VALID_CASE_ACTIONS.has(action)) {
    throw new InvalidParamsError(`无效的 overseer_case.action：${action}`);
  }
  assertRequiredString(obj['requestId'], 'requestId');
  const requestId = assertExternalWriteRequestId(obj['requestId']);
  const template = assertOptionalString(obj['template'], 'template');
  assertOptionalString(obj['caseId'], 'caseId');
  assertOptionalString(obj['runId'], 'runId');
  assertOptionalPositiveInt(obj['expectedRevision'], 'expectedRevision', 1);
  assertOptionalBoolean(obj['confirmedStopped'], 'confirmedStopped');
  // pause / close / release 的可选说明字段允许空串与纯空白串，其余 action（如 start / resume）维持严格非空校验
  if (action === 'pause' || action === 'close' || action === 'release') {
    assertOptionalAllowEmptyString(obj['reason'], 'reason');
  } else {
    assertOptionalString(obj['reason'], 'reason');
  }
  const projectPath = assertOptionalString(obj['projectPath'], 'projectPath');
  if (projectPath !== undefined) {
    wrapProtocolValidation(() => assertAbsoluteLocalPathOrFileUri(projectPath, 'projectPath'));
  }
  const cwd = assertOptionalString(obj['cwd'], 'cwd');
  if (cwd !== undefined) {
    wrapProtocolValidation(() => assertAbsoluteLocalPathOrFileUri(cwd, 'cwd'));
  }
  const workspacePath = assertOptionalString(obj['workspacePath'], 'workspacePath');
  if (workspacePath !== undefined) {
    wrapProtocolValidation(() => assertAbsoluteLocalPathOrFileUri(workspacePath, 'workspacePath'));
  }
  const targetPath = assertOptionalString(obj['targetPath'], 'targetPath');
  if (targetPath !== undefined) {
    wrapProtocolValidation(() => assertAbsoluteLocalPathOrFileUri(targetPath, 'targetPath'));
  }
  const projectId = assertOptionalString(obj['projectId'], 'projectId');
  assertExclusiveWorkspaceSelectors(projectPath ?? workspacePath ?? targetPath, cwd, projectId);

  if (action === 'start') {
    for (const k of Object.keys(obj)) {
      if (CASE_START_FORBIDDEN_KEYS.has(k)) {
        throw new InvalidParamsError(`overseer_case(start) 禁止传入字段：${k}`, {
          unknownKeys: [k],
        });
      }
    }
    assertRequiredString(obj['brief'], 'brief');
    const topEphemeral = assertOptionalBoolean(obj['ephemeral'], 'ephemeral');
    const topThreadId = assertOptionalString(obj['threadId'], 'threadId');
    if (topEphemeral === true && topThreadId !== undefined) {
      throw new InvalidParamsError(
        'ephemeral=true 与显式 threadId 互斥，无法在临时隔离线程上指定续聊线程。',
        { code: ERROR_CODES.INVALID_INPUT, reason: 'ephemeral_with_thread_id' },
      );
    }
    const hasMembersField = obj['members'] !== undefined;
    if (hasMembersField) {
      if (!Array.isArray(obj['members']) || obj['members'].length < 1 || obj['members'].length > 8) {
        throw new InvalidParamsError('overseer_case(start) 传入 members 时必须为 1–8 项对象数组。');
      }
      for (let i = 0; i < obj['members'].length; i += 1) {
        const m = obj['members'][i];
        if (!m || typeof m !== 'object' || Array.isArray(m)) {
          throw new InvalidParamsError(`members[${i}] 必须为 JSON 对象。`);
        }
        const mObj = m as Record<string, unknown>;
        const mEph = assertOptionalBoolean(mObj['ephemeral'], `members[${i}].ephemeral`);
        const mTid = assertOptionalString(mObj['threadId'], `members[${i}].threadId`);
        const mAcc = assertOptionalString(mObj['access'], `members[${i}].access`);
        assertOptionalString(mObj['mode'], `members[${i}].mode`);
        if (mAcc !== undefined && mAcc !== 'read' && mAcc !== 'write') {
          throw new InvalidParamsError(`members[${i}].access 仅允许 read 或 write。`);
        }
        if (mEph === true && mTid !== undefined) {
          throw new InvalidParamsError(
            `members[${i}] 的 ephemeral=true 与显式 threadId 互斥。`,
            { code: ERROR_CODES.INVALID_INPUT, reason: 'ephemeral_with_thread_id' },
          );
        }
      }
    }
    const isMembersStart = (template && template !== 'single') || hasMembersField;
    if (isMembersStart) {
      if (obj['mode'] !== undefined) {
        throw new InvalidParamsError(
          '含 members 的 case(start) 禁止传入顶层 mode（防止静默丢弃），请在对应成员的 members[i].mode 中指定驱动运行模式。',
          { code: ERROR_CODES.INVALID_INPUT, reason: 'top_level_mode_forbidden_with_members' },
        );
      }
      if (
        template &&
        template !== 'single' &&
        template !== 'consult' &&
        template !== 'review_loop' &&
        template !== 'salon'
      ) {
        throw new InvalidParamsError(`无效的 template：${template}`);
      }
      if (!Array.isArray(obj['members']) || obj['members'].length < 1 || obj['members'].length > 8) {
        throw new InvalidParamsError('模板 start 传入 members 时必须提供 1–8 项数组。');
      }
      assertOptionalString(obj['title'], 'title');
      const hasConfig = obj['config'] !== undefined;
      // action='start' 必带 requestId：放行历史 65..100 至 Sidecar/Store 幂等查询（非重放新建由 Sidecar/Store 严格拒收 >64）
      assertValidatedMultiCaseOptions(obj, template, LEGACY_MAX_CASE_RUNS, hasConfig);
      if (hasConfig) {
        if (!obj['config'] || typeof obj['config'] !== 'object' || Array.isArray(obj['config'])) {
          throw new InvalidParamsError('字段 config 必须为 JSON 对象。');
        }
        const cfgObj = obj['config'] as Record<string, unknown>;
        assertCrossLayerSourceSelection(obj, cfgObj);
        assertValidatedMultiCaseOptions(cfgObj, template, LEGACY_MAX_CASE_RUNS, true);
      }
    } else {
      assertOptionalString(obj['adapter'], 'adapter');
      assertOptionalString(obj['workerId'], 'workerId');
      assertOptionalString(obj['purpose'], 'purpose');
      assertOptionalString(obj['title'], 'title');
      const hasConfig = obj['config'] !== undefined;
      assertValidatedDispatchExtras(obj, hasConfig);
      if (hasConfig) {
        if (!obj['config'] || typeof obj['config'] !== 'object' || Array.isArray(obj['config'])) {
          throw new InvalidParamsError('字段 config 必须为 JSON 对象。');
        }
        const cfgObj = obj['config'] as Record<string, unknown>;
        assertCrossLayerSourceSelection(obj, cfgObj);
        assertValidatedMultiCaseOptions(cfgObj, template, LEGACY_MAX_CASE_RUNS, true);
      }
      assertOptionalString(obj['sessionKey'], 'sessionKey');
      assertOptionalString(obj['memoryKey'], 'memoryKey');
      assertOptionalPositiveInt(obj['maxRuns'], 'maxRuns', 1, LEGACY_MAX_CASE_RUNS);
    }
    assertOptionalString(obj['actorSubject'], 'actorSubject');
    wrapProtocolValidation(() =>
      assertOptionalConversationId(obj['conversationId'], 'conversationId'),
    );
  } else if (action === 'pause') {
    assertClosedKeys(obj, CASE_PAUSE_KEYS, 'overseer_case(pause)');
    assertRequiredString(obj['caseId'], 'caseId');
    if (obj['expectedRevision'] === undefined) {
      throw new InvalidParamsError('case pause 必须提供 expectedRevision >= 1。');
    }
  } else if (action === 'resume') {
    assertClosedKeys(obj, CASE_RESUME_KEYS, 'overseer_case(resume)');
    assertRequiredString(obj['caseId'], 'caseId');
    if (obj['expectedRevision'] === undefined) {
      throw new InvalidParamsError('case resume 必须提供 expectedRevision >= 1。');
    }
    const next = assertOptionalString(obj['next'], 'next');
    if (next !== undefined && !VALID_RESUME_NEXT.has(next)) {
      throw new InvalidParamsError(`无效的 resume.next：${next}`);
    }
    if (obj['message'] !== undefined) {
      if (
        typeof obj['message'] !== 'string' ||
        obj['message'].length < 1 ||
        obj['message'].length > RESUME_MESSAGE_MAX_CHARS ||
        obj['message'].trim().length === 0
      ) {
        throw new InvalidParamsError(
          `resume.message 长度必须为 1–${RESUME_MESSAGE_MAX_CHARS} 字符且不能为空白。`,
          { code: ERROR_CODES.INVALID_INPUT, reason: 'invalid_message' },
        );
      }
    }
    if (obj['messageScope'] !== undefined) {
      if (!isResumeMessageScope(obj['messageScope'])) {
        throw new InvalidParamsError('无效的 resume.messageScope（仅允许 turn / public / brief）。', {
          code: ERROR_CODES.INVALID_INPUT,
          reason: 'invalid_message_scope',
        });
      }
      if (obj['message'] === undefined) {
        throw new InvalidParamsError('未提供 resume.message 时禁止传入 messageScope。', {
          code: ERROR_CODES.INVALID_INPUT,
          reason: 'message_scope_requires_message',
        });
      }
    }
    if (next === 'publish' && (obj['message'] !== undefined || obj['messageScope'] !== undefined)) {
      throw new InvalidParamsError(
        'next="publish" 仅用于公开广播既有盲审答卷，禁止传入 message 或 messageScope。',
        { code: ERROR_CODES.INVALID_INPUT, reason: 'publish_forbids_message' },
      );
    }
    if (obj['extraRuns'] !== undefined) {
      assertOptionalPositiveInt(obj['extraRuns'], 'extraRuns', 0, 32);
    }
    const targetMembers = assertOptionalStringArray(obj['targetMembers'], 'targetMembers');
    if (targetMembers !== undefined && (targetMembers.length < 1 || targetMembers.length > 8)) {
      throw new InvalidParamsError('resume.targetMembers 长度必须为 1–8 项。');
    }
    if (obj['historyScope'] !== undefined) {
      if (!isResumeHistoryScope(obj['historyScope'])) {
        throw new InvalidParamsError("无效的 resume.historyScope（仅允许 'self_only'）。", {
          code: ERROR_CODES.INVALID_INPUT,
          reason: 'invalid_history_scope',
        });
      }
      if (!targetMembers || targetMembers.length === 0) {
        throw new InvalidParamsError("historyScope='self_only' 必须显式提供 targetMembers。", {
          code: ERROR_CODES.INVALID_INPUT,
          reason: 'self_only_requires_target_members',
        });
      }
      if (obj['messageScope'] === 'public') {
        throw new InvalidParamsError("historyScope='self_only' 严禁使用 messageScope='public'。", {
          code: ERROR_CODES.INVALID_INPUT,
          reason: 'self_only_forbids_public_message_scope',
        });
      }
      if (next !== undefined && next !== 'continue') {
        throw new InvalidParamsError("historyScope='self_only' 仅允许 next='continue' 或省略 next。", {
          code: ERROR_CODES.INVALID_INPUT,
          reason: 'self_only_requires_continue',
        });
      }
    }
  } else if (action === 'close') {
    assertClosedKeys(obj, CASE_CLOSE_KEYS, 'overseer_case(close)');
    assertRequiredString(obj['caseId'], 'caseId');
    if (obj['expectedRevision'] === undefined) {
      throw new InvalidParamsError('case close 必须提供 expectedRevision >= 1。');
    }
    assertOptionalAllowEmptyString(obj['summary'], 'summary');
    if (obj['acceptVersion'] !== undefined) {
      const av = obj['acceptVersion'];
      const validNum = typeof av === 'number' && Number.isSafeInteger(av) && av >= 1;
      const validStr = typeof av === 'string' && av.trim().length > 0;
      if (!validNum && !validStr) {
        throw new InvalidParamsError('acceptVersion 必须为正整数 Post ID 或非空 Run ID。');
      }
    }
    if (obj['reviewId'] !== undefined) {
      const rv = obj['reviewId'];
      const validNum = typeof rv === 'number' && Number.isSafeInteger(rv) && rv >= 1;
      const validStr = typeof rv === 'string' && rv.trim().length > 0;
      if (!validNum && !validStr) {
        throw new InvalidParamsError('reviewId 必须为正整数 Post ID 或非空 Run ID。');
      }
    }
  } else if (action === 'release') {
    assertClosedKeys(obj, CASE_RELEASE_KEYS, 'overseer_case(release)');
    assertRequiredString(obj['caseId'], 'caseId');
    assertRequiredString(obj['runId'], 'runId');
    if (obj['expectedRevision'] === undefined) {
      throw new InvalidParamsError('case release 必须提供 expectedRevision >= 1。');
    }
    assertOptionalString(obj['workspaceId'], 'workspaceId');
    assertOptionalAllowEmptyString(obj['note'], 'note');
  }
  return obj;
}

export function validateQueryInput(raw: unknown): Record<string, unknown> {
  const obj = assertPlainObject(raw, 'overseer_query');
  assertClosedKeys(obj, QUERY_ALL_KEYS, 'overseer_query');
  const rawView = assertOptionalString(obj['view'], 'view') ?? 'projects';
  if (!isQueryViewName(rawView)) {
    throw new InvalidParamsError(`无效的 overseer_query.view：${rawView}`);
  }
  const view = rawView;
  const disallowedKeys = findDisallowedQueryKeys(view, obj);
  if (disallowedKeys.length > 0) {
    throw new InvalidParamsError(
      `overseer_query(${view}) 不支持参数：${disallowedKeys.join(', ')}`,
      {
        code: ERROR_CODES.INVALID_INPUT,
        reason: 'unsupported_query_param',
        unknownKeys: disallowedKeys,
      },
    );
  }
  for (const k of [
    'requestId', 'runId', 'caseId', 'projectId', 'projectPath', 'conversationId',
    'adapter', 'status', 'state', 'template', 'threadId', 'cursor',
  ] as const) {
    assertOptionalString(obj[k], k);
  }
  const projectId = assertOptionalString(obj['projectId'], 'projectId');
  const projectPath = assertOptionalString(obj['projectPath'], 'projectPath');
  if (projectPath !== undefined) {
    wrapProtocolValidation(() => assertAbsoluteLocalPathOrFileUri(projectPath, 'projectPath'));
  }
  assertExclusiveWorkspaceSelectors(projectPath, undefined, projectId);
  assertOptionalPositiveInt(obj['postId'], 'postId', 1);
  assertOptionalBoolean(obj['includeActivity'], 'includeActivity');
  assertOptionalBoolean(obj['includeWorkers'], 'includeWorkers');

  const detail = assertOptionalString(obj['detail'], 'detail');
  if (detail !== undefined && detail !== 'compact' && detail !== 'full') {
    throw new InvalidParamsError("字段 detail 仅允许 'compact' 或 'full'。");
  }
  const projection = assertOptionalString(obj['projection'], 'projection');
  if (projection !== undefined && projection !== 'compact' && projection !== 'full') {
    throw new InvalidParamsError("字段 projection 仅允许 'compact' 或 'full'。");
  }
  if (detail !== undefined && projection !== undefined && detail !== projection) {
    throw new InvalidParamsError('字段 detail 与 projection 冲突，请仅传其一或保持一致。', {
      code: ERROR_CODES.INVALID_INPUT,
      reason: 'conflicting_projection_detail',
    });
  }
  if (obj['afterPostId'] !== undefined) {
    assertOptionalPositiveInt(obj['afterPostId'], 'afterPostId', 0);
  }
  if (obj['offset'] !== undefined) {
    assertOptionalPositiveInt(obj['offset'], 'offset', 0);
  }

  const limitBounds = QUERY_VIEW_LIMIT_BOUNDS[view];
  if (limitBounds) {
    assertOptionalPositiveInt(obj['limit'], 'limit', limitBounds.min, limitBounds.max);
  }

  if (view === 'artifact') {
    const hasRun = obj['runId'] !== undefined;
    const hasPost = obj['postId'] !== undefined;
    if (hasRun === hasPost) {
      throw new InvalidParamsError('query(artifact) 必须且仅能提供 runId 或 postId 之一。');
    }
    const kind = assertOptionalString(obj['kind'], 'kind');
    if (kind !== undefined && kind !== 'report' && kind !== 'diff') {
      throw new InvalidParamsError("query(artifact).kind 仅允许 'report' 或 'diff'。");
    }
  } else if (view === 'case_detail' || view === 'case_status') {
    assertRequiredString(obj['caseId'], 'caseId');
  } else if (view === 'request') {
    assertRequiredString(obj['requestId'], 'requestId');
  } else if (view === 'status' || view === 'detail' || view === 'reconcile') {
    assertRequiredString(obj['runId'], 'runId');
  }

  if (projection === undefined) {
    return obj;
  }
  const normalized: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'projection') continue;
    normalized[k] = v;
  }
  normalized['detail'] = detail ?? projection;
  return normalized;
}

export function validateStopInput(raw: unknown): Record<string, unknown> {
  const obj = assertPlainObject(raw, 'overseer_stop');
  assertClosedKeys(obj, STOP_KEYS, 'overseer_stop');
  const requestId = assertExternalWriteRequestId(obj['requestId']);
  const runId = assertOptionalString(obj['runId'], 'runId');
  const caseId = assertOptionalString(obj['caseId'], 'caseId');
  if (!runId && !caseId) {
    throw new InvalidParamsError('overseer_stop 必须指定 runId 或 caseId。');
  }
  assertOptionalPositiveInt(obj['expectedRevision'], 'expectedRevision', 1);
  assertOptionalString(obj['reason'], 'reason');
  return obj;
}

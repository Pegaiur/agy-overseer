// packages/mcp/src/validation.ts — V6 单轨 MCP 外部边界单次权威封闭校验（dispatch / case / query / stop）

import {
  ERROR_CODES,
  MAX_CASE_RUNS,
  MEMBER_ROLES,
  QUERY_ALL_KEYS,
  QUERY_VIEW_LIMIT_BOUNDS,
  STEP_MESSAGE_MAX_CHARS,
  assertOptionalConversationId,
  findDisallowedQueryKeys,
  inferDispatchDefaultPurpose,
  isQueryViewName,
  isV6RoomPolicy,
  isWorkerRuntimeState,
  normalizeValidatedSourceSelection,
  normalizeValidatedSources,
} from '@ovsr/protocol';
import { assertAbsoluteLocalPathOrFileUri } from '@ovsr/platform';
import {
  InvalidParamsError,
  assertClosedKeys,
  assertExclusiveMemberWorkerAndInlineSelectors,
  assertExclusiveWorkspaceSelectors,
  assertExternalWriteRequestId,
  assertOptionalAllowEmptyString,
  assertOptionalBoolean,
  assertOptionalDriverMode,
  assertOptionalPositiveInt,
  assertOptionalString,
  assertOptionalStringArray,
  assertPlainObject,
  assertProfileNotWorkerInstance,
  assertRequiredString,
  assertValidatedEntryPaths,
  assertValidatedImagePaths,
  assertValidatedScope,
  assertWorkerInstanceIdNotSlot,
  buildMcpErrorResult,
  buildMcpSuccessResult,
  defaultNextActionForError,
  projectErrorToMcpBranch,
  wrapBusinessError,
  wrapProtocolValidation,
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
const MEMBER_ROLE_SET: ReadonlySet<string> = new Set(MEMBER_ROLES);
const CASE_STATE_SET: ReadonlySet<string> = new Set(['running', 'waiting', 'closed']);
const VALID_STEP_NEXT = new Set(['continue', 'retry', 'review', 'rework']);
const DEPRECATED_CASE_ACTIONS = new Set(['start', 'pause', 'resume', 'release']);

const DISPATCH_CREATE_KEYS = new Set([
  'brief', 'profile', 'adapter', 'purpose', 'keep', 'workspace', 'isolation', 'scope',
  'entryPaths', 'imagePaths', 'sources', 'sourceRunId', 'sourceMode',
  'model', 'thoughtLevel', 'mode', 'ephemeral', 'threadId',
  'resumeSessionId', 'sessionId', 'sessionKey', 'memoryKey', 'memoryScope', 'hermesHome', 'keepSessionDir',
  'projectPath', 'cwd', 'projectId', 'title', 'actorSubject', 'conversationId', 'requestId',
]);

const DISPATCH_CONTINUE_KEYS = new Set([
  'workerId', 'brief', 'keep', 'entryPaths', 'imagePaths', 'sources', 'scope',
  'model', 'thoughtLevel', 'mode', 'threadId', 'sessionKey', 'memoryKey', 'memoryScope',
  'requestId', 'actorSubject', 'conversationId',
]);

const DISPATCH_RETIRE_KEYS = new Set(['action', 'requestId', 'workerId', 'reason']);
const DISPATCH_RELEASE_KEYS = new Set(['action', 'requestId', 'runId', 'reason', 'note']);

const CASE_MEMBER_KEYS = new Set([
  'id', 'alias', 'role', 'access', 'purpose', 'profile', 'adapter', 'workerId', 'borrowWorkerId',
  'canAsk', 'inlinePeer', 'model', 'thoughtLevel', 'mode', 'ephemeral', 'threadId',
  'sessionKey', 'memoryKey', 'memoryScope', 'hermesHome',
]);

const CASE_OPEN_KEYS = new Set([
  'action', 'requestId', 'brief', 'members', 'policy', 'blind', 'end',
  'maxRounds', 'maxReworks', 'maxRuns', 'peerMode',
  'workspace', 'isolation', 'scope', 'entryPaths', 'imagePaths', 'sources', 'sourceRunId', 'sourceMode',
  'ephemeral', 'threadId',
  'projectPath', 'cwd', 'projectId', 'targetPath', 'workspacePath',
  'title', 'actorSubject', 'conversationId',
]);

const CASE_STEP_KEYS = new Set([
  'action', 'requestId', 'caseId', 'expectedRevision',
  'addMembers', 'removeMembers', 'extraRuns', 'publish', 'blind',
  'next', 'message', 'targetMembers', 'reason',
]);

const CASE_CLOSE_KEYS = new Set(['action', 'requestId', 'caseId', 'expectedRevision', 'reason', 'summary']);

const STOP_KEYS = new Set(['requestId', 'runId', 'workerId', 'caseId', 'expectedRevision', 'reason']);

function assertValidatedWorkspaceAndSource(
  obj: Record<string, unknown>,
  enforceSinglePurpose: boolean,
): void {
  assertValidatedEntryPaths(obj['entryPaths']);
  assertValidatedImagePaths(obj['imagePaths']);
  const topScope = assertValidatedScope(obj['scope'], 'scope');
  const sourceRunId = assertOptionalString(obj['sourceRunId'], 'sourceRunId');
  const sourceMode = assertOptionalString(obj['sourceMode'], 'sourceMode');
  wrapProtocolValidation(() => normalizeValidatedSourceSelection(sourceRunId, sourceMode));
  if (obj['sources'] !== undefined) {
    wrapProtocolValidation(() => normalizeValidatedSources(obj['sources'], { sourceRunId, sourceMode }));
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
    if (rawWsMode !== undefined && rawWsMode !== 'direct' && rawWsMode !== 'worktree' && rawWsMode !== 'reuse') {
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
    const slotId = assertOptionalString(obj['profile'], 'profile');
    const explicitAdapter = assertOptionalString(obj['adapter'], 'adapter');
    const purpose =
      inferDispatchDefaultPurpose({ explicitPurpose, slotId, explicitAdapter }) ?? 'consult';
    if (effectiveWorkspaceMode === 'worktree' && purpose !== 'implement') {
      throw new InvalidParamsError(
        "仅显式 worktree 写成员（purpose='implement'）允许新建独立工作树，只读成员请使用 direct 或 reuse。",
      );
    }
  }
}

function validateV6MemberObject(raw: unknown, index: number, listLabel: string): void {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new InvalidParamsError(`${listLabel}[${index}] 必须为 JSON 对象。`);
  }
  const m = raw as Record<string, unknown>;
  const prefix = `${listLabel}[${index}]`;
  if (Object.prototype.hasOwnProperty.call(m, 'canHandover') && m['canHandover'] !== undefined) {
    throw new InvalidParamsError(`${prefix} 已废弃 canHandover 字段（V6 已移除 handover 机制）。`, {
      code: ERROR_CODES.INVALID_INPUT,
      reason: 'deprecated_field',
      field: 'canHandover',
    });
  }
  assertClosedKeys(m, CASE_MEMBER_KEYS, prefix);
  assertOptionalString(m['id'], `${prefix}.id`);
  assertOptionalString(m['alias'], `${prefix}.alias`);
  const role = assertOptionalString(m['role'], `${prefix}.role`);
  if (role !== undefined && !MEMBER_ROLE_SET.has(role)) {
    throw new InvalidParamsError(`${prefix}.role 无效：${role}`);
  }
  const access = assertOptionalString(m['access'], `${prefix}.access`);
  if (access !== undefined && access !== 'read' && access !== 'write') {
    throw new InvalidParamsError(`${prefix}.access 仅允许 read 或 write。`);
  }
  assertOptionalString(m['purpose'], `${prefix}.purpose`);
  const profile = assertOptionalString(m['profile'], `${prefix}.profile`);
  assertProfileNotWorkerInstance(profile, `${prefix}.profile`);
  const adapter = assertOptionalString(m['adapter'], `${prefix}.adapter`);
  const workerId = assertOptionalString(m['workerId'], `${prefix}.workerId`);
  const borrowWorkerId = assertOptionalString(m['borrowWorkerId'], `${prefix}.borrowWorkerId`);
  assertExclusiveMemberWorkerAndInlineSelectors({
    prefix,
    workerId,
    borrowWorkerId,
    profile,
    adapter,
  });
  if (m['canAsk'] !== undefined && typeof m['canAsk'] !== 'boolean') {
    assertOptionalStringArray(m['canAsk'], `${prefix}.canAsk`);
  }
  assertOptionalBoolean(m['inlinePeer'], `${prefix}.inlinePeer`);
  assertOptionalString(m['model'], `${prefix}.model`);
  assertOptionalString(m['thoughtLevel'], `${prefix}.thoughtLevel`);
  assertOptionalDriverMode(m['mode'], `${prefix}.mode`);
  const ephemeral = assertOptionalBoolean(m['ephemeral'], `${prefix}.ephemeral`);
  const threadId = assertOptionalString(m['threadId'], `${prefix}.threadId`);
  if (ephemeral === true && threadId !== undefined) {
    throw new InvalidParamsError(`${prefix} 的 ephemeral=true 与显式 threadId 互斥。`, {
      code: ERROR_CODES.INVALID_INPUT,
      reason: 'ephemeral_with_thread_id',
    });
  }
  assertOptionalString(m['sessionKey'], `${prefix}.sessionKey`);
  assertOptionalString(m['memoryKey'], `${prefix}.memoryKey`);
  if (m['memoryScope'] !== null) {
    assertOptionalString(m['memoryScope'], `${prefix}.memoryScope`);
  }
  assertOptionalString(m['hermesHome'], `${prefix}.hermesHome`);
}

export function validateDispatchInput(raw: unknown): Record<string, unknown> {
  const obj = assertPlainObject(raw, 'overseer_dispatch');

  if (Object.prototype.hasOwnProperty.call(obj, 'retention') && obj['retention'] !== undefined) {
    throw new InvalidParamsError('overseer_dispatch 已废弃 retention 字段，请使用 keep: true 创建持久 Worker。', {
      code: ERROR_CODES.INVALID_INPUT,
      reason: 'deprecated_field',
      field: 'retention',
    });
  }
  if (Object.prototype.hasOwnProperty.call(obj, 'prompt') && obj['prompt'] !== undefined) {
    throw new InvalidParamsError('overseer_dispatch 已废弃 prompt 别名，请使用 brief。', {
      code: ERROR_CODES.INVALID_INPUT,
      reason: 'deprecated_field',
      field: 'prompt',
    });
  }
  if (Object.prototype.hasOwnProperty.call(obj, 'confirmedStopped') && obj['confirmedStopped'] !== undefined) {
    throw new InvalidParamsError('overseer_dispatch(release) 已移除 confirmedStopped 参数，请直接按 runId 释放。', {
      code: ERROR_CODES.INVALID_INPUT,
      reason: 'deprecated_field',
      field: 'confirmedStopped',
    });
  }

  // 分支 3 & 4：action === 'retire' | 'release'
  if (Object.prototype.hasOwnProperty.call(obj, 'action') && obj['action'] !== undefined) {
    const action = assertRequiredString(obj['action'], 'action');
    if (action === 'retire') {
      assertClosedKeys(obj, DISPATCH_RETIRE_KEYS, 'overseer_dispatch(retire)');
      assertRequiredString(obj['requestId'], 'requestId');
      assertExternalWriteRequestId(obj['requestId']);
      const workerId = assertRequiredString(obj['workerId'], 'workerId');
      assertWorkerInstanceIdNotSlot(workerId, 'workerId');
      assertOptionalAllowEmptyString(obj['reason'], 'reason');
      return obj;
    }
    if (action === 'release') {
      assertClosedKeys(obj, DISPATCH_RELEASE_KEYS, 'overseer_dispatch(release)');
      assertRequiredString(obj['requestId'], 'requestId');
      assertExternalWriteRequestId(obj['requestId']);
      assertRequiredString(obj['runId'], 'runId');
      assertOptionalAllowEmptyString(obj['reason'], 'reason');
      assertOptionalAllowEmptyString(obj['note'], 'note');
      return obj;
    }
    throw new InvalidParamsError(`无效的 overseer_dispatch.action：${action}（仅支持 'retire' 或 'release'）。`);
  }

  // 分支 2：按运行期 workerId 房外续问
  if (Object.prototype.hasOwnProperty.call(obj, 'workerId') && obj['workerId'] !== undefined) {
    const workerId = assertRequiredString(obj['workerId'], 'workerId');
    assertWorkerInstanceIdNotSlot(workerId, 'workerId');
    assertClosedKeys(obj, DISPATCH_CONTINUE_KEYS, 'overseer_dispatch(continue)');
    assertRequiredString(obj['brief'], 'brief');
    assertOptionalBoolean(obj['keep'], 'keep');
    assertExternalWriteRequestId(obj['requestId']);
    assertValidatedEntryPaths(obj['entryPaths']);
    assertValidatedImagePaths(obj['imagePaths']);
    assertValidatedScope(obj['scope'], 'scope');
    if (obj['sources'] !== undefined) {
      wrapProtocolValidation(() => normalizeValidatedSources(obj['sources']));
    }
    assertOptionalString(obj['model'], 'model');
    assertOptionalString(obj['thoughtLevel'], 'thoughtLevel');
    assertOptionalDriverMode(obj['mode'], 'mode');
    assertOptionalString(obj['threadId'], 'threadId');
    assertOptionalString(obj['sessionKey'], 'sessionKey');
    assertOptionalString(obj['memoryKey'], 'memoryKey');
    if (obj['memoryScope'] !== null) {
      assertOptionalString(obj['memoryScope'], 'memoryScope');
    }
    assertOptionalString(obj['actorSubject'], 'actorSubject');
    wrapProtocolValidation(() => assertOptionalConversationId(obj['conversationId'], 'conversationId'));
    return obj;
  }

  // 分支 1：新建单发 / 持久 Worker（显式补齐 keep: false 以单轨路由至 V6 Worker 编排）
  assertClosedKeys(obj, DISPATCH_CREATE_KEYS, 'overseer_dispatch');
  assertRequiredString(obj['brief'], 'brief');
  assertExternalWriteRequestId(obj['requestId']);
  const profile = assertOptionalString(obj['profile'], 'profile');
  assertProfileNotWorkerInstance(profile, 'profile');
  assertOptionalString(obj['adapter'], 'adapter');
  assertOptionalString(obj['purpose'], 'purpose');
  assertOptionalString(obj['title'], 'title');
  const keep = assertOptionalBoolean(obj['keep'], 'keep') ?? false;
  const ephemeral = assertOptionalBoolean(obj['ephemeral'], 'ephemeral');
  const threadId = assertOptionalString(obj['threadId'], 'threadId');
  if (ephemeral === true && threadId !== undefined) {
    throw new InvalidParamsError(
      'ephemeral=true 与显式 threadId 互斥，无法在临时隔离线程上指定续聊线程。',
      { code: ERROR_CODES.INVALID_INPUT, reason: 'ephemeral_with_thread_id' },
    );
  }
  if (keep === true && ephemeral === true) {
    throw new InvalidParamsError(
      'keep=true 持久 Worker 依赖持久会话复用，禁止与 ephemeral=true 同时传入。',
      { code: ERROR_CODES.INVALID_INPUT, reason: 'keep_forbids_ephemeral' },
    );
  }
  if (obj['memoryScope'] !== null) {
    assertOptionalString(obj['memoryScope'], 'memoryScope');
  }
  assertOptionalString(obj['hermesHome'], 'hermesHome');
  assertValidatedWorkspaceAndSource(obj, true);
  assertOptionalString(obj['resumeSessionId'], 'resumeSessionId');
  assertOptionalString(obj['sessionId'], 'sessionId');
  assertOptionalBoolean(obj['keepSessionDir'], 'keepSessionDir');
  assertOptionalString(obj['model'], 'model');
  assertOptionalString(obj['thoughtLevel'], 'thoughtLevel');
  assertOptionalDriverMode(obj['mode'], 'mode');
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
  assertOptionalString(obj['actorSubject'], 'actorSubject');
  wrapProtocolValidation(() => assertOptionalConversationId(obj['conversationId'], 'conversationId'));

  return { ...obj, keep };
}

export function validateCaseInput(raw: unknown): Record<string, unknown> {
  const obj = assertPlainObject(raw, 'overseer_case');
  const action = assertRequiredString(obj['action'], 'action');

  if (DEPRECATED_CASE_ACTIONS.has(action)) {
    throw new InvalidParamsError(
      `overseer_case 已废弃 action="${action}"（V6 仅支持 open / step / close；释放占位请改用 overseer_dispatch(action:"release", runId)）。`,
      { code: ERROR_CODES.INVALID_INPUT, reason: 'deprecated_case_action', action },
    );
  }
  if (action !== 'open' && action !== 'step' && action !== 'close') {
    throw new InvalidParamsError(`无效的 overseer_case.action：${action}（仅支持 open / step / close）。`);
  }

  assertRequiredString(obj['requestId'], 'requestId');
  assertExternalWriteRequestId(obj['requestId']);

  if (action === 'open') {
    for (const deprecated of ['template', 'retention', 'startMode', 'independentReview', 'salonEnd'] as const) {
      if (Object.prototype.hasOwnProperty.call(obj, deprecated) && obj[deprecated] !== undefined) {
        throw new InvalidParamsError(`overseer_case(open) 已废弃参数 "${deprecated}"，请使用 V6 契约字段（policy / blind / end）。`, {
          code: ERROR_CODES.INVALID_INPUT,
          reason: 'deprecated_field',
          field: deprecated,
        });
      }
    }
    assertClosedKeys(obj, CASE_OPEN_KEYS, 'overseer_case(open)');
    assertRequiredString(obj['brief'], 'brief');

    const policy = assertOptionalString(obj['policy'], 'policy');
    if (policy !== undefined && !isV6RoomPolicy(policy)) {
      throw new InvalidParamsError(`无效的 overseer_case(open).policy：${policy}（仅支持 round_robin / verify_loop 或省略）。`);
    }
    assertOptionalBoolean(obj['blind'], 'blind');
    const end = assertOptionalString(obj['end'], 'end');
    if (end !== undefined) {
      if (policy !== 'round_robin') {
        throw new InvalidParamsError('end 仅允许 policy="round_robin" 使用。');
      }
      if (end !== 'unanimous' && end !== 'explicit') {
        throw new InvalidParamsError(`无效的 overseer_case(open).end：${end}`);
      }
    }
    if (obj['maxRounds'] !== undefined && obj['maxRounds'] !== null) {
      assertOptionalPositiveInt(obj['maxRounds'], 'maxRounds', 1, 32);
    }
    if (obj['maxReworks'] !== undefined) {
      assertOptionalPositiveInt(obj['maxReworks'], 'maxReworks', 0, 16);
    }
    assertOptionalPositiveInt(obj['maxRuns'], 'maxRuns', 1, MAX_CASE_RUNS);
    const peerMode = assertOptionalString(obj['peerMode'], 'peerMode');
    if (peerMode !== undefined && peerMode !== 'inline' && peerMode !== 'end_turn') {
      throw new InvalidParamsError(`无效的 peerMode：${peerMode}`);
    }
    const topEphemeral = assertOptionalBoolean(obj['ephemeral'], 'ephemeral');
    const topThreadId = assertOptionalString(obj['threadId'], 'threadId');
    if (topEphemeral === true && topThreadId !== undefined) {
      throw new InvalidParamsError('ephemeral=true 与显式 threadId 互斥。', {
        code: ERROR_CODES.INVALID_INPUT,
        reason: 'ephemeral_with_thread_id',
      });
    }

    if (!Array.isArray(obj['members']) || obj['members'].length < 1 || obj['members'].length > 8) {
      throw new InvalidParamsError('overseer_case(open) 必须提供 1–8 项 members 数组。');
    }
    for (let i = 0; i < obj['members'].length; i += 1) {
      validateV6MemberObject(obj['members'][i], i, 'members');
    }

    assertValidatedWorkspaceAndSource(obj, false);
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
    assertOptionalString(obj['title'], 'title');
    assertOptionalString(obj['actorSubject'], 'actorSubject');
    wrapProtocolValidation(() => assertOptionalConversationId(obj['conversationId'], 'conversationId'));
    return obj;
  }

  if (action === 'step') {
    for (const deprecated of ['messageScope', 'historyScope'] as const) {
      if (Object.prototype.hasOwnProperty.call(obj, deprecated) && obj[deprecated] !== undefined) {
        throw new InvalidParamsError(`overseer_case(step) 已废弃参数 "${deprecated}"。`, {
          code: ERROR_CODES.INVALID_INPUT,
          reason: 'deprecated_field',
          field: deprecated,
        });
      }
    }
    assertClosedKeys(obj, CASE_STEP_KEYS, 'overseer_case(step)');
    assertRequiredString(obj['caseId'], 'caseId');
    if (obj['expectedRevision'] === undefined) {
      throw new InvalidParamsError('case step 必须提供 expectedRevision >= 1。');
    }
    assertOptionalPositiveInt(obj['expectedRevision'], 'expectedRevision', 1);

    if (obj['addMembers'] !== undefined) {
      if (!Array.isArray(obj['addMembers']) || obj['addMembers'].length < 1 || obj['addMembers'].length > 8) {
        throw new InvalidParamsError('step.addMembers 必须为 1–8 项对象数组。');
      }
      for (let i = 0; i < obj['addMembers'].length; i += 1) {
        validateV6MemberObject(obj['addMembers'][i], i, 'addMembers');
      }
    }
    const removeMembers = assertOptionalStringArray(obj['removeMembers'], 'removeMembers');
    if (removeMembers !== undefined && (removeMembers.length < 1 || removeMembers.length > 8)) {
      throw new InvalidParamsError('step.removeMembers 长度必须为 1–8 项。');
    }
    if (obj['extraRuns'] !== undefined) {
      assertOptionalPositiveInt(obj['extraRuns'], 'extraRuns', 0, 32);
    }
    assertOptionalBoolean(obj['publish'], 'publish');
    const blind = assertOptionalBoolean(obj['blind'], 'blind');
    const next = assertOptionalString(obj['next'], 'next');
    if (next === 'publish') {
      throw new InvalidParamsError('overseer_case(step) 已废弃 next="publish"，请改用布尔字段 publish: true。', {
        code: ERROR_CODES.INVALID_INPUT,
        reason: 'deprecated_step_next',
      });
    }
    if (next !== undefined && !VALID_STEP_NEXT.has(next)) {
      throw new InvalidParamsError(`无效的 step.next：${next}（仅支持 continue / retry / review / rework）。`);
    }
    if (blind === true && (next === 'retry' || next === 'rework')) {
      throw new InvalidParamsError(`blind=true 与 next="${next}" 冲突，无法同时开启盲审与写操作。`, {
        code: ERROR_CODES.INVALID_INPUT,
        reason: 'conflicting_step_options',
      });
    }
    if (obj['message'] !== undefined) {
      if (
        typeof obj['message'] !== 'string' ||
        obj['message'].length < 1 ||
        obj['message'].length > STEP_MESSAGE_MAX_CHARS ||
        obj['message'].trim().length === 0
      ) {
        throw new InvalidParamsError(
          `step.message 长度必须为 1–${STEP_MESSAGE_MAX_CHARS} 字符且不能为空白。`,
          { code: ERROR_CODES.INVALID_INPUT, reason: 'invalid_message' },
        );
      }
    }
    const targetMembers = assertOptionalStringArray(obj['targetMembers'], 'targetMembers');
    if (targetMembers !== undefined && (targetMembers.length < 1 || targetMembers.length > 8)) {
      throw new InvalidParamsError('step.targetMembers 长度必须为 1–8 项。');
    }
    assertOptionalString(obj['reason'], 'reason');
    return obj;
  }

  // action === 'close'
  for (const deprecated of ['acceptVersion', 'reviewId'] as const) {
    if (Object.prototype.hasOwnProperty.call(obj, deprecated) && obj[deprecated] !== undefined) {
      throw new InvalidParamsError(`overseer_case(close) 已废弃参数 "${deprecated}"。`, {
        code: ERROR_CODES.INVALID_INPUT,
        reason: 'deprecated_field',
        field: deprecated,
      });
    }
  }
  assertClosedKeys(obj, CASE_CLOSE_KEYS, 'overseer_case(close)');
  assertRequiredString(obj['caseId'], 'caseId');
  if (obj['expectedRevision'] === undefined) {
    throw new InvalidParamsError('case close 必须提供 expectedRevision >= 1。');
  }
  assertOptionalPositiveInt(obj['expectedRevision'], 'expectedRevision', 1);
  assertOptionalAllowEmptyString(obj['reason'], 'reason');
  assertOptionalAllowEmptyString(obj['summary'], 'summary');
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
  assertOptionalBoolean(obj['keep'], 'keep');
  assertOptionalBoolean(obj['leased'], 'leased');

  const state = assertOptionalString(obj['state'], 'state');
  if (view === 'workers' && state !== undefined && !isWorkerRuntimeState(state)) {
    throw new InvalidParamsError(`无效的 query(workers).state：${state}（仅允许 idle / busy / unresolved / retired）。`);
  }
  if (view === 'case_list' && state !== undefined && !CASE_STATE_SET.has(state)) {
    throw new InvalidParamsError(`无效的 query(case_list).state：${state}（仅允许 running / waiting / closed）。`);
  }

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
  assertExternalWriteRequestId(obj['requestId']);
  const runId = assertOptionalString(obj['runId'], 'runId');
  const workerId = assertOptionalString(obj['workerId'], 'workerId');
  const caseId = assertOptionalString(obj['caseId'], 'caseId');
  if (workerId !== undefined) {
    assertWorkerInstanceIdNotSlot(workerId, 'workerId');
    if (runId !== undefined || caseId !== undefined) {
      throw new InvalidParamsError(
        'overseer_stop 的 workerId 与 runId / caseId 互斥，禁止同时传入。',
        { code: ERROR_CODES.INVALID_INPUT, reason: 'conflicting_stop_targets' },
      );
    }
  }
  if (!runId && !workerId && !caseId) {
    throw new InvalidParamsError('overseer_stop 必须指定 runId、workerId 或 caseId。');
  }
  assertOptionalPositiveInt(obj['expectedRevision'], 'expectedRevision', 1);
  assertOptionalString(obj['reason'], 'reason');
  return obj;
}

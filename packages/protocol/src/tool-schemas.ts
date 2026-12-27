// packages/protocol/src/tool-schemas.ts — 5 个无头核心 MCP 工具的规范 JSON Schema（仅由 tools.ts 消费，严禁 UI 导入）

import { CONVERSATION_ID_PATTERN } from './conversation-id.ts';
import { CANONICAL_DRIVER_IDS } from './drivers.ts';
import { QUERY_VIEWS, QUERY_VIEW_LIMIT_BOUNDS } from './query-views.ts';

/** 外部写入口（dispatch / case(start) / submit_wait）共享的 conversationId Schema 片段（与运行时共享单源 pattern）。 */
export const CONVERSATION_ID_WRITE_SCHEMA = Object.freeze({
  type: 'string',
  pattern: CONVERSATION_ID_PATTERN,
});

const DRIVER_ADAPTER_ENUM = Object.freeze([...CANONICAL_DRIVER_IDS]);

const QUERY_LIMIT_BOUNDS_LIST = Object.values(QUERY_VIEW_LIMIT_BOUNDS).filter(
  (b): b is NonNullable<typeof b> => b !== undefined,
);
const QUERY_LIMIT_OVERALL_MIN = Math.min(...QUERY_LIMIT_BOUNDS_LIST.map((b) => b.min));
const QUERY_LIMIT_OVERALL_MAX = Math.max(...QUERY_LIMIT_BOUNDS_LIST.map((b) => b.max));

export interface CoreToolInputSchema {
  readonly type: 'object';
  readonly properties?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
  readonly oneOf?: readonly Readonly<Record<string, unknown>>[];
  readonly anyOf?: readonly Readonly<Record<string, unknown>>[];
}

export const WORKSPACE_OPTION_SCHEMA = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    mode: Object.freeze({ type: 'string', enum: ['direct', 'worktree', 'reuse'], default: 'direct' }),
    workspaceId: Object.freeze({ type: 'string', minLength: 1 }),
    scope: Object.freeze({ type: 'array', items: Object.freeze({ type: 'string', minLength: 1 }) }),
  }),
  additionalProperties: false,
});

export const CASE_MEMBER_SCHEMA = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    id: Object.freeze({ type: 'string', minLength: 1, maxLength: 64 }),
    alias: Object.freeze({ type: 'string', minLength: 1, maxLength: 32 }),
    role: Object.freeze({ type: 'string', enum: ['worker', 'author', 'reviewer', 'peer', 'advisor', 'expert'] }),
    access: Object.freeze({ type: 'string', enum: ['read', 'write'] }),
    purpose: Object.freeze({ type: 'string', minLength: 1 }),
    adapter: Object.freeze({ type: 'string', enum: DRIVER_ADAPTER_ENUM }),
    profile: Object.freeze({ type: 'string', minLength: 1 }),
    workerId: Object.freeze({ type: 'string', minLength: 1 }),
    ephemeral: Object.freeze({ type: 'boolean' }),
    ephemeralTriState: Object.freeze({ type: 'string', enum: ['ephemeral', 'persistent', 'unspecified'] }),
    threadId: Object.freeze({ type: 'string', minLength: 1, maxLength: 128 }),
    inlinePeer: Object.freeze({ type: 'boolean' }),
    model: Object.freeze({ type: 'string', minLength: 1 }),
    thoughtLevel: Object.freeze({ type: 'string', minLength: 1 }),
    mode: Object.freeze({ type: 'string', minLength: 1 }),
    resumeSessionId: Object.freeze({ type: 'string', minLength: 1 }),
    sessionId: Object.freeze({ type: 'string', minLength: 1 }),
    memoryScope: Object.freeze({ type: ['string', 'null'] }),
    memoryKey: Object.freeze({ type: 'string', minLength: 1, maxLength: 256 }),
    sessionKey: Object.freeze({ type: 'string', minLength: 1, maxLength: 256 }),
    hermesHome: Object.freeze({ type: 'string', minLength: 1 }),
    canAsk: Object.freeze({
      anyOf: Object.freeze([
        Object.freeze({ type: 'boolean' }),
        Object.freeze({ type: 'array', items: Object.freeze({ type: 'string', minLength: 1 }) }),
      ]),
    }),
    canHandover: Object.freeze({
      anyOf: Object.freeze([
        Object.freeze({ type: 'boolean' }),
        Object.freeze({ type: 'array', items: Object.freeze({ type: 'string', minLength: 1 }) }),
      ]),
    }),
  }),
  additionalProperties: false,
});

export const DISPATCH_TOOL_SCHEMA: CoreToolInputSchema = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    brief: Object.freeze({ type: 'string', minLength: 1, description: '任务简报（与 prompt 二选一，语义等价）。' }),
    prompt: Object.freeze({ type: 'string', minLength: 1, description: '任务提示词（v4.3 兼容别名，与 brief 二选一）。' }),
    requestId: Object.freeze({ type: 'string', minLength: 1, description: '全局唯一幂等请求号（禁止以 salon. 开头）。' }),
    profile: Object.freeze({ type: 'string', description: 'Worker 预设槽位（worker/heavy-worker/agy-expert/gpt-expert/custom-*）。' }),
    workerId: Object.freeze({ type: 'string', description: 'Worker 预设槽位（与 profile 等价）。' }),
    adapter: Object.freeze({ type: 'string', enum: DRIVER_ADAPTER_ENUM }),
    purpose: Object.freeze({ type: 'string', description: '任务目的（consult/research/review/implement）。' }),
    title: Object.freeze({ type: 'string', description: '短标题。' }),
    projectPath: Object.freeze({ type: 'string', description: '目标工作区绝对路径或 file:// URI（与 projectId 互斥）。' }),
    cwd: Object.freeze({ type: 'string', description: '目标工作目录绝对路径（与 projectId 互斥）。' }),
    projectId: Object.freeze({ type: 'string', description: '已登记项目短 ID（与 projectPath/cwd 互斥）。' }),
    ephemeral: Object.freeze({ type: 'boolean', description: '仅 codex-gpt 生效（ephemeral: true 与 threadId 互斥，ephemeral: false 可与 threadId 同传）；single 默认 true。' }),
    threadId: Object.freeze({ type: 'string', description: 'Codex 续聊线程 ID（与 ephemeral=true 互斥）。' }),
    memoryScope: Object.freeze({ type: ['string', 'null'] }),
    hermesHome: Object.freeze({ type: 'string' }),
    entryPaths: Object.freeze({ type: 'array', items: Object.freeze({ type: 'string' }) }),
    imagePaths: Object.freeze({ type: 'array', items: Object.freeze({ type: 'string' }) }),
    scope: Object.freeze({ type: 'array', items: Object.freeze({ type: 'string' }) }),
    sourceRunId: Object.freeze({ type: 'string' }),
    sourceMode: Object.freeze({ type: 'string', enum: ['default', 'changes'] }),
    isolation: Object.freeze({ type: 'string', enum: ['direct', 'worktree'] }),
    workspace: WORKSPACE_OPTION_SCHEMA,
    resumeSessionId: Object.freeze({ type: 'string' }),
    sessionId: Object.freeze({ type: 'string' }),
    keepSessionDir: Object.freeze({ type: 'boolean' }),
    model: Object.freeze({ type: 'string' }),
    thoughtLevel: Object.freeze({ type: 'string' }),
    mode: Object.freeze({ type: 'string' }),
    sessionKey: Object.freeze({ type: 'string' }),
    memoryKey: Object.freeze({ type: 'string' }),
    maxRuns: Object.freeze({ type: 'integer', minimum: 1, maximum: 100 }),
    actorSubject: Object.freeze({ type: 'string' }),
    conversationId: CONVERSATION_ID_WRITE_SCHEMA,
  }),
  anyOf: Object.freeze([
    Object.freeze({ required: Object.freeze(['brief']) }),
    Object.freeze({ required: Object.freeze(['prompt']) }),
  ]),
  additionalProperties: false,
});

/** case(start) 与 submit_wait(case start) 共用的多成员协作配置属性片段（防止枚举与范围漂移）。 */
export const CASE_START_COLLAB_PROPERTIES = Object.freeze({
  template: Object.freeze({ type: 'string', enum: ['single', 'consult', 'review_loop', 'salon'] }),
  members: Object.freeze({ type: 'array', minItems: 1, maxItems: 8, items: CASE_MEMBER_SCHEMA }),
  config: Object.freeze({ type: 'object' }),
  protocolVersion: Object.freeze({ type: ['integer', 'null'] }),
  startMode: Object.freeze({ type: 'string', enum: ['blind_parallel', 'sequential'] }),
  independentReview: Object.freeze({ type: 'boolean' }),
  peerMode: Object.freeze({ type: 'string', enum: ['inline', 'end_turn'] }),
  salonEnd: Object.freeze({ type: 'string', enum: ['unanimous', 'explicit'] }),
  maxReworks: Object.freeze({ type: 'integer', minimum: 0, maximum: 16 }),
  maxRounds: Object.freeze({ type: ['integer', 'null'], minimum: 1, maximum: 32 }),
  codexDefaultEphemeral: Object.freeze({ type: 'boolean' }),
});

/** case(resume) 与 submit_wait(case resume) 共用的续轮属性片段。 */
export const CASE_RESUME_PROPERTIES = Object.freeze({
  action: Object.freeze({ const: 'resume' }),
  requestId: Object.freeze({ type: 'string', minLength: 1 }),
  caseId: Object.freeze({ type: 'string', minLength: 1 }),
  expectedRevision: Object.freeze({ type: 'integer', minimum: 1 }),
  next: Object.freeze({ type: 'string', enum: ['continue', 'review', 'rework', 'publish'] }),
  message: Object.freeze({ type: 'string', minLength: 1, maxLength: 16384 }),
  extraRuns: Object.freeze({ type: 'integer', minimum: 0, maximum: 32 }),
  targetMembers: Object.freeze({ type: 'array', minItems: 1, maxItems: 8, items: Object.freeze({ type: 'string' }) }),
  reason: Object.freeze({
    type: 'string',
    description: '可选续轮原因说明（非空字符串，保存前仅去首尾空白；补充指令正文请填 message）。',
  }),
});

export const CASE_TOOL_SCHEMA: CoreToolInputSchema = Object.freeze({
  type: 'object',
  oneOf: Object.freeze([
    Object.freeze({
      type: 'object',
      properties: Object.freeze({
        action: Object.freeze({ const: 'start' }),
        requestId: Object.freeze({ type: 'string', minLength: 1 }),
        brief: Object.freeze({ type: 'string', minLength: 1 }),
        ...CASE_START_COLLAB_PROPERTIES,
        title: Object.freeze({ type: 'string' }),
        projectPath: Object.freeze({ type: 'string' }),
        cwd: Object.freeze({ type: 'string' }),
        workspacePath: Object.freeze({ type: 'string' }),
        targetPath: Object.freeze({ type: 'string' }),
        projectId: Object.freeze({ type: 'string' }),
        workspace: WORKSPACE_OPTION_SCHEMA,
        isolation: Object.freeze({ type: 'string', enum: ['direct', 'worktree'] }),
        scope: Object.freeze({ type: 'array', items: Object.freeze({ type: 'string' }) }),
        entryPaths: Object.freeze({ type: 'array', items: Object.freeze({ type: 'string' }) }),
        imagePaths: Object.freeze({ type: 'array', items: Object.freeze({ type: 'string' }) }),
        sourceRunId: Object.freeze({ type: 'string' }),
        sourceMode: Object.freeze({ type: 'string', enum: ['default', 'changes'] }),
        ephemeral: Object.freeze({ type: 'boolean' }),
        threadId: Object.freeze({ type: 'string' }),
        maxRuns: Object.freeze({ type: 'integer', minimum: 1, maximum: 64 }),
        adapter: Object.freeze({ type: 'string' }),
        workerId: Object.freeze({ type: 'string' }),
        profile: Object.freeze({ type: 'string' }),
        purpose: Object.freeze({ type: 'string' }),
        memoryScope: Object.freeze({ type: ['string', 'null'] }),
        hermesHome: Object.freeze({ type: 'string' }),
        resumeSessionId: Object.freeze({ type: 'string' }),
        sessionId: Object.freeze({ type: 'string' }),
        keepSessionDir: Object.freeze({ type: 'boolean' }),
        model: Object.freeze({ type: 'string' }),
        thoughtLevel: Object.freeze({ type: 'string' }),
        mode: Object.freeze({ type: 'string' }),
        sessionKey: Object.freeze({ type: 'string' }),
        memoryKey: Object.freeze({ type: 'string' }),
        actorSubject: Object.freeze({ type: 'string' }),
        conversationId: CONVERSATION_ID_WRITE_SCHEMA,
      }),
      required: Object.freeze(['action', 'requestId', 'brief']),
      additionalProperties: false,
    }),
    Object.freeze({
      type: 'object',
      properties: Object.freeze({
        action: Object.freeze({ const: 'pause' }),
        requestId: Object.freeze({ type: 'string', minLength: 1 }),
        caseId: Object.freeze({ type: 'string', minLength: 1 }),
        expectedRevision: Object.freeze({ type: 'integer', minimum: 1 }),
        reason: Object.freeze({
          type: 'string',
          description: '可选暂停原因短令牌（去首尾空白后须为 1–128 字符、无内部空白与控制字符，如 manual_pause；省略或纯空白默认 manual_pause，其他非法值归一为 paused）。',
        }),
      }),
      required: Object.freeze(['action', 'requestId', 'caseId', 'expectedRevision']),
      additionalProperties: false,
    }),
    Object.freeze({
      type: 'object',
      properties: CASE_RESUME_PROPERTIES,
      required: Object.freeze(['action', 'requestId', 'caseId', 'expectedRevision']),
      additionalProperties: false,
    }),
    Object.freeze({
      type: 'object',
      properties: Object.freeze({
        action: Object.freeze({ const: 'close' }),
        requestId: Object.freeze({ type: 'string', minLength: 1 }),
        caseId: Object.freeze({ type: 'string', minLength: 1 }),
        expectedRevision: Object.freeze({ type: 'integer', minimum: 1 }),
        reason: Object.freeze({
          type: 'string',
          description: '可选闭案原因短令牌（去首尾空白后须为 1–128 字符、无内部空白与控制字符，如 manual_close、review_complete；非法或省略将归一为 manual_close；自然语言闭案说明请写入 summary）。',
        }),
        summary: Object.freeze({
          type: 'string',
          description: '可选自然语言闭案总结与交付结论说明（自由文本，记录于控制回执与闭案帖子中）。',
        }),
        acceptVersion: Object.freeze({ anyOf: Object.freeze([{ type: 'integer', minimum: 1 }, { type: 'string', minLength: 1 }]) }),
        reviewId: Object.freeze({ anyOf: Object.freeze([{ type: 'integer', minimum: 1 }, { type: 'string', minLength: 1 }]) }),
      }),
      required: Object.freeze(['action', 'requestId', 'caseId', 'expectedRevision']),
      additionalProperties: false,
    }),
    Object.freeze({
      type: 'object',
      properties: Object.freeze({
        action: Object.freeze({ const: 'release' }),
        requestId: Object.freeze({ type: 'string', minLength: 1 }),
        caseId: Object.freeze({ type: 'string', minLength: 1 }),
        runId: Object.freeze({ type: 'string', minLength: 1 }),
        expectedRevision: Object.freeze({ type: 'integer', minimum: 1 }),
        workspaceId: Object.freeze({ type: 'string' }),
        confirmedStopped: Object.freeze({ type: 'boolean' }),
        reason: Object.freeze({ type: 'string' }),
        note: Object.freeze({ type: 'string' }),
      }),
      required: Object.freeze(['action', 'requestId', 'caseId', 'runId', 'expectedRevision']),
      additionalProperties: false,
    }),
  ]),
});

const PROJECTION_ENUM = Object.freeze({
  type: 'string',
  enum: ['compact', 'full'],
  description: '返回投影级别（compact 紧凑摘要 / full 完整摘要；projection 与 detail 语义等价；适用视图：projects / list / case_list / case_detail；projects 默认 full，compact 省略 workspaces 明细）。',
});

export const QUERY_TOOL_SCHEMA: CoreToolInputSchema = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    view: Object.freeze({
      type: 'string',
      enum: Object.freeze([...QUERY_VIEWS]),
      description: '查询视图（默认 projects）。',
    }),
    projectPath: Object.freeze({ type: 'string', description: '按工作区本地绝对路径或 file:// URI 筛选（适用视图：projects / list / case_list，与 projectId 互斥）。' }),
    projectId: Object.freeze({ type: 'string', description: '按项目短 ID 筛选（适用视图：projects / list / case_list，与 projectPath 互斥）。' }),
    projection: PROJECTION_ENUM,
    detail: PROJECTION_ENUM,
    requestId: Object.freeze({ type: 'string', description: '幂等请求号（适用视图：request）。' }),
    runId: Object.freeze({ type: 'string', description: '运行 ID（适用视图：status / detail / reconcile / artifact）。' }),
    postId: Object.freeze({ type: 'integer', minimum: 1, description: '帖子 ID（适用视图：artifact，与 runId 二选一）。' }),
    caseId: Object.freeze({ type: 'string', description: '协作 Case ID（适用视图：case_status / case_detail / list）。' }),
    conversationId: Object.freeze({ type: 'string', description: '按对话 ID 筛选（适用视图：list / case_list）。' }),
    adapter: Object.freeze({ type: 'string', enum: DRIVER_ADAPTER_ENUM, description: '按驱动适配器筛选（适用视图：list）。' }),
    status: Object.freeze({ type: 'string', enum: ['starting', 'running', 'stopping', 'completed', 'blocked', 'failed', 'cancelled', 'unknown'], description: '按运行状态筛选（适用视图：list）。' }),
    state: Object.freeze({ type: 'string', enum: ['running', 'waiting', 'closed'], description: '按 Case 状态筛选（适用视图：case_list）。' }),
    template: Object.freeze({ type: 'string', enum: ['single', 'consult', 'review_loop', 'salon'], description: '按模板筛选（适用视图：case_list）。' }),
    threadId: Object.freeze({ type: 'string', description: '按持久 Codex 线程 ID 筛选（适用视图：list）。' }),
    kind: Object.freeze({ type: 'string', enum: ['report', 'diff'], description: '产物类型（适用视图：artifact，默认 report）。' }),
    offset: Object.freeze({ type: 'integer', minimum: 0, description: '产物 UTF-8 字节偏移量（适用视图：artifact）。' }),
    limit: Object.freeze({
      type: 'integer',
      minimum: QUERY_LIMIT_OVERALL_MIN,
      maximum: QUERY_LIMIT_OVERALL_MAX,
      description: `返回条数或字节上限（适用视图：list/case_list ${QUERY_VIEW_LIMIT_BOUNDS.list!.min}..${QUERY_VIEW_LIMIT_BOUNDS.list!.max}、case_detail ${QUERY_VIEW_LIMIT_BOUNDS.case_detail!.min}..${QUERY_VIEW_LIMIT_BOUNDS.case_detail!.max}、artifact ${QUERY_VIEW_LIMIT_BOUNDS.artifact!.min}..${QUERY_VIEW_LIMIT_BOUNDS.artifact!.max}）。`,
    }),
    cursor: Object.freeze({ type: 'string', description: '键集分页游标（适用视图：list / case_list）。' }),
    afterPostId: Object.freeze({ type: 'integer', minimum: 0, description: '增量拉取该 postId 之后的帖子（适用视图：case_detail）。' }),
    includeActivity: Object.freeze({ type: 'boolean', description: '是否附带活跃运行/Case/工作树计数（适用视图：projects）。' }),
    includeWorkers: Object.freeze({ type: 'boolean', description: '是否附带 workers.json 能力目录快照（适用视图：projects）。' }),
  }),
  additionalProperties: false,
});

export const STOP_TOOL_SCHEMA: CoreToolInputSchema = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    requestId: Object.freeze({ type: 'string', minLength: 1 }),
    runId: Object.freeze({ type: 'string', minLength: 1 }),
    caseId: Object.freeze({ type: 'string', minLength: 1 }),
    expectedRevision: Object.freeze({ type: 'integer', minimum: 1 }),
    reason: Object.freeze({ type: 'string' }),
  }),
  anyOf: Object.freeze([
    Object.freeze({ required: Object.freeze(['runId']) }),
    Object.freeze({ required: Object.freeze(['caseId']) }),
  ]),
  additionalProperties: false,
});

export const WAIT_TOOL_SCHEMA: CoreToolInputSchema = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    mode: Object.freeze({ type: 'string', enum: ['any', 'all'], default: 'any' }),
    timeoutSec: Object.freeze({ type: 'integer', minimum: 1, maximum: 600, default: 300 }),
    requestIds: Object.freeze({
      type: 'array',
      minItems: 1,
      maxItems: 64,
      items: Object.freeze({ type: 'string', minLength: 1, maxLength: 256 }),
    }),
    targets: Object.freeze({
      type: 'array',
      minItems: 1,
      maxItems: 64,
      items: Object.freeze({
        type: 'object',
        properties: Object.freeze({
          kind: Object.freeze({ type: 'string', enum: ['run', 'case'] }),
          runId: Object.freeze({ type: 'string', minLength: 1, maxLength: 256 }),
          caseId: Object.freeze({ type: 'string', minLength: 1, maxLength: 256 }),
          segment: Object.freeze({ type: 'integer', minimum: 1 }),
          waitId: Object.freeze({ type: 'string', minLength: 1, maxLength: 280 }),
        }),
        required: Object.freeze(['kind']),
        additionalProperties: false,
      }),
    }),
  }),
  anyOf: Object.freeze([
    Object.freeze({ required: Object.freeze(['targets']) }),
    Object.freeze({ required: Object.freeze(['requestIds']) }),
  ]),
  additionalProperties: false,
});

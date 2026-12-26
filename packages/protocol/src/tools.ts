// packages/protocol/src/tools.ts — 10 个规范 MCP 工具权威定义与 _meta（仅服务端与 MCP 层消费，严禁 UI 导入）

import { CANONICAL_DRIVER_IDS } from './drivers.ts';
import { resolvePluginIdentity, type PluginProfile } from './identity.ts';
import {
  CASE_MEMBER_SCHEMA,
  CASE_TOOL_SCHEMA,
  DISPATCH_TOOL_SCHEMA,
  QUERY_TOOL_SCHEMA,
  STOP_TOOL_SCHEMA,
  WAIT_TOOL_SCHEMA,
  WORKSPACE_OPTION_SCHEMA,
} from './tool-schemas.ts';

/** 5 个无头核心工具 + 5 个 Desktop 增配工具 = 精确 10 个规范 MCP 工具。 */
export const CANONICAL_TOOL_NAMES = Object.freeze([
  'overseer_dispatch',
  'overseer_case',
  'overseer_query',
  'overseer_stop',
  'overseer_wait',
  'overseer_open_board',
  'overseer_submit_wait',
  'overseer_board_list',
  'overseer_board_detail',
  'overseer_open_scene',
] as const);

export type CanonicalToolName = (typeof CANONICAL_TOOL_NAMES)[number];

/** 严禁泄露到浏览器看板 bundle 的 5 个主持编排工具令牌（含历史退役令牌 overseer_salon）。 */
export const HOST_ONLY_TOOL_NAMES = Object.freeze([
  'overseer_dispatch',
  'overseer_case',
  'overseer_wait',
  'overseer_submit_wait',
  'overseer_salon',
] as const);

export type HostOnlyToolName = (typeof HOST_ONLY_TOOL_NAMES)[number];

export type ToolUiVisibility = 'model' | 'app';

export interface AntigravityUiEntrypoint {
  readonly type: 'global' | 'aux_pane';
  readonly title: 'Overseer';
  readonly hideFloatingComposer?: true;
}

export interface ToolDefinitionMeta {
  readonly ui?: {
    readonly visibility?: readonly ToolUiVisibility[];
    readonly resourceUri?: string;
  };
  readonly 'com.google.antigravity/ui'?: {
    readonly entrypoints?: readonly AntigravityUiEntrypoint[];
  };
}

export interface ToolInputSchema {
  readonly type: 'object';
  readonly properties?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
  readonly oneOf?: readonly Readonly<Record<string, unknown>>[];
  readonly anyOf?: readonly Readonly<Record<string, unknown>>[];
}

export interface CanonicalToolDefinition {
  readonly name: CanonicalToolName;
  readonly description: string;
  readonly inputSchema: ToolInputSchema;
  readonly _meta?: ToolDefinitionMeta;
}

const STRICT_EMPTY_SCHEMA: ToolInputSchema = Object.freeze({
  type: 'object',
  properties: Object.freeze({}),
  additionalProperties: false,
});

const BOARD_LIST_SCHEMA: ToolInputSchema = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    scope: Object.freeze({ type: 'string', enum: ['all', 'conversation'] }),
    projectId: Object.freeze({ type: 'string' }),
    projectPath: Object.freeze({ type: 'string' }),
    adapter: Object.freeze({ type: 'string', enum: Object.freeze([...CANONICAL_DRIVER_IDS]) }),
    threadId: Object.freeze({ type: 'string', minLength: 1, maxLength: 128 }),
    status: Object.freeze({ type: 'string' }),
    cursor: Object.freeze({ type: 'string', minLength: 1, maxLength: 512 }),
    casesCursor: Object.freeze({ type: 'string', minLength: 1, maxLength: 512 }),
    limit: Object.freeze({ type: 'integer', minimum: 1, maximum: 50 }),
    includeCatalog: Object.freeze({ type: 'boolean' }),
  }),
  additionalProperties: false,
});

const BOARD_DETAIL_SCHEMA: ToolInputSchema = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    runId: Object.freeze({ type: 'string', minLength: 1, maxLength: 256 }),
    caseId: Object.freeze({ type: 'string', minLength: 1, maxLength: 256 }),
    artifactKind: Object.freeze({ type: 'string', enum: ['report', 'diff'] }),
    offset: Object.freeze({ type: 'integer', minimum: 0 }),
    afterPostId: Object.freeze({ type: 'integer', minimum: 0 }),
    limit: Object.freeze({ type: 'integer', minimum: 1, maximum: 65536 }),
  }),
  additionalProperties: false,
});

const TIMEOUT_SEC_PROP = Object.freeze({
  type: 'integer',
  minimum: 1,
  maximum: 600,
});

const SUBMIT_WAIT_SHARED_PROPS = Object.freeze({
  brief: Object.freeze({ type: 'string', minLength: 1 }),
  adapter: Object.freeze({ type: 'string' }),
  workerId: Object.freeze({ type: 'string' }),
  profile: Object.freeze({ type: 'string' }),
  purpose: Object.freeze({ type: 'string' }),
  title: Object.freeze({ type: 'string' }),
  ephemeral: Object.freeze({ type: 'boolean' }),
  threadId: Object.freeze({ type: 'string' }),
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
  sessionKey: Object.freeze({ type: 'string' }),
  memoryKey: Object.freeze({ type: 'string' }),
  requestId: Object.freeze({ type: 'string' }),
  maxRuns: Object.freeze({ type: 'integer', minimum: 1, maximum: 64 }),
  actorSubject: Object.freeze({ type: 'string' }),
  conversationId: Object.freeze({ type: 'string' }),
  timeoutSec: TIMEOUT_SEC_PROP,
});

const SUBMIT_WAIT_DISPATCH_COMMON_PROPS = Object.freeze({
  ...SUBMIT_WAIT_SHARED_PROPS,
  prompt: Object.freeze({ type: 'string', minLength: 1 }),
  maxRuns: Object.freeze({ type: 'integer', minimum: 1, maximum: 100 }),
});

const DISPATCH_BRIEF_OR_PROMPT_ANY_OF = Object.freeze([
  Object.freeze({ required: Object.freeze(['brief']) }),
  Object.freeze({ required: Object.freeze(['prompt']) }),
]);

const SUBMIT_WAIT_SCHEMA: ToolInputSchema = Object.freeze({
  type: 'object',
  oneOf: Object.freeze([
    // 1. dispatch + projectPath
    Object.freeze({
      type: 'object',
      properties: Object.freeze({
        ...SUBMIT_WAIT_DISPATCH_COMMON_PROPS,
        projectPath: Object.freeze({ type: 'string', minLength: 1 }),
      }),
      required: Object.freeze(['projectPath']),
      anyOf: DISPATCH_BRIEF_OR_PROMPT_ANY_OF,
      additionalProperties: false,
    }),
    // 2. dispatch + cwd
    Object.freeze({
      type: 'object',
      properties: Object.freeze({
        ...SUBMIT_WAIT_DISPATCH_COMMON_PROPS,
        cwd: Object.freeze({ type: 'string', minLength: 1 }),
      }),
      required: Object.freeze(['cwd']),
      anyOf: DISPATCH_BRIEF_OR_PROMPT_ANY_OF,
      additionalProperties: false,
    }),
    // 3. dispatch + projectId
    Object.freeze({
      type: 'object',
      properties: Object.freeze({
        ...SUBMIT_WAIT_DISPATCH_COMMON_PROPS,
        projectId: Object.freeze({ type: 'string', minLength: 1 }),
      }),
      required: Object.freeze(['projectId']),
      anyOf: DISPATCH_BRIEF_OR_PROMPT_ANY_OF,
      additionalProperties: false,
    }),
    // 4. dispatch（缺工作区由唯一 roots/list 或 reuse.workspaceId 解析）
    Object.freeze({
      type: 'object',
      properties: SUBMIT_WAIT_DISPATCH_COMMON_PROPS,
      anyOf: DISPATCH_BRIEF_OR_PROMPT_ANY_OF,
      additionalProperties: false,
    }),
    // 5. case start（不含 dispatch 专属别名 prompt，members 复用 CASE_MEMBER_SCHEMA）
    Object.freeze({
      type: 'object',
      properties: Object.freeze({
        ...SUBMIT_WAIT_SHARED_PROPS,
        action: Object.freeze({ const: 'start' }),
        template: Object.freeze({ type: 'string', enum: ['single', 'consult', 'review_loop', 'salon'] }),
        members: Object.freeze({ type: 'array', minItems: 1, maxItems: 8, items: CASE_MEMBER_SCHEMA }),
        config: Object.freeze({ type: 'object' }),
        protocolVersion: Object.freeze({ type: ['integer', 'null'] }),
        maxReworks: Object.freeze({ type: 'integer', minimum: 0, maximum: 16 }),
        startMode: Object.freeze({ type: 'string' }),
        independentReview: Object.freeze({ type: 'boolean' }),
        peerMode: Object.freeze({ type: 'string' }),
        salonEnd: Object.freeze({ type: 'string' }),
        maxRounds: Object.freeze({ type: ['integer', 'null'] }),
        codexDefaultEphemeral: Object.freeze({ type: 'boolean' }),
        projectPath: Object.freeze({ type: 'string' }),
        cwd: Object.freeze({ type: 'string' }),
        workspacePath: Object.freeze({ type: 'string' }),
        targetPath: Object.freeze({ type: 'string' }),
        projectId: Object.freeze({ type: 'string' }),
      }),
      required: Object.freeze(['action', 'requestId', 'brief']),
      additionalProperties: false,
    }),
    // 6. case resume
    Object.freeze({
      type: 'object',
      properties: Object.freeze({
        action: Object.freeze({ const: 'resume' }),
        requestId: Object.freeze({ type: 'string', minLength: 1 }),
        caseId: Object.freeze({ type: 'string', minLength: 1 }),
        expectedRevision: Object.freeze({ type: 'integer', minimum: 1 }),
        next: Object.freeze({ type: 'string', enum: ['continue', 'review', 'rework', 'publish'] }),
        message: Object.freeze({ type: 'string', minLength: 1, maxLength: 16384 }),
        extraRuns: Object.freeze({ type: 'integer', minimum: 0, maximum: 32 }),
        targetMembers: Object.freeze({ type: 'array', minItems: 1, maxItems: 8, items: Object.freeze({ type: 'string' }) }),
        reason: Object.freeze({ type: 'string' }),
        timeoutSec: TIMEOUT_SEC_PROP,
      }),
      required: Object.freeze(['action', 'requestId', 'caseId', 'expectedRevision']),
      additionalProperties: false,
    }),
  ]),
});

const OPEN_SCENE_SCHEMA: ToolInputSchema = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    runId: Object.freeze({ type: 'string', minLength: 1, maxLength: 256 }),
    caseId: Object.freeze({ type: 'string', minLength: 1, maxLength: 256 }),
  }),
  additionalProperties: false,
});

/** 按 PluginProfile 构造全部 10 个规范 MCP 工具定义（含精确 _meta.ui 与 Antigravity 入口声明）。 */
export function buildCanonicalToolDefinitions(
  profile: PluginProfile = 'next',
): readonly CanonicalToolDefinition[] {
  const identity = resolvePluginIdentity(profile);
  return Object.freeze([
    {
      name: 'overseer_dispatch',
      description: '派发单次 Worker 运行并返回运行标识（兼容 brief 与 prompt 字段）。',
      inputSchema: DISPATCH_TOOL_SCHEMA,
    },
    {
      name: 'overseer_case',
      description: '管理多代理协作 Case（single / consult / review_loop / salon）的 start / pause / resume / close / release 生命周期。',
      inputSchema: CASE_TOOL_SCHEMA,
    },
    {
      name: 'overseer_query',
      description: '只读查询 10 视图（projects/list/detail/status/artifact/request/reconcile/case_list/case_detail/case_status；支持 projectPath 与 projection/detail）。',
      inputSchema: QUERY_TOOL_SCHEMA,
    },
    {
      name: 'overseer_stop',
      description: '请求停止运行中的 Worker 或 Case 并执行停稳流程。',
      inputSchema: STOP_TOOL_SCHEMA,
      _meta: Object.freeze({
        ui: Object.freeze({
          visibility: Object.freeze(['model', 'app'] as const),
        }),
      }),
    },
    {
      name: 'overseer_wait',
      description: '阻塞等待指定运行、Case 阶段或请求 ID 的状态变化（5 态结果）。',
      inputSchema: WAIT_TOOL_SCHEMA,
    },
    {
      name: 'overseer_open_board',
      description: '打开多代理协作看板并加载轻量启动快照（MCP App）。',
      inputSchema: STRICT_EMPTY_SCHEMA,
      _meta: Object.freeze({
        ui: Object.freeze({
          resourceUri: identity.boardResourceUri,
          visibility: Object.freeze(['model', 'app'] as const),
        }),
        'com.google.antigravity/ui': Object.freeze({
          entrypoints: Object.freeze([
            Object.freeze({ type: 'global' as const, title: 'Overseer' as const }),
            Object.freeze({
              type: 'aux_pane' as const,
              title: 'Overseer' as const,
              hideFloatingComposer: true as const,
            }),
          ]),
        }),
      }),
    },
    {
      name: 'overseer_submit_wait',
      description: '单次提交派发或 Case start/resume 并阻塞等待收敛或超时。',
      inputSchema: SUBMIT_WAIT_SCHEMA,
      _meta: Object.freeze({
        ui: Object.freeze({
          visibility: Object.freeze(['model'] as const),
        }),
      }),
    },
    {
      name: 'overseer_board_list',
      description: '按双游标分页读取看板 Run 与 Case 列表快照（仅看板应用调用）。',
      inputSchema: BOARD_LIST_SCHEMA,
      _meta: Object.freeze({
        ui: Object.freeze({
          visibility: Object.freeze(['app'] as const),
        }),
      }),
    },
    {
      name: 'overseer_board_detail',
      description: '读取看板 Run 详情、产物切片或 Case 详情（仅看板应用调用）。',
      inputSchema: BOARD_DETAIL_SCHEMA,
      _meta: Object.freeze({
        ui: Object.freeze({
          visibility: Object.freeze(['app'] as const),
        }),
      }),
    },
    {
      name: 'overseer_open_scene',
      description: '在本地打开 Run 对应 Codex 线程或 Worktree/项目目录现场（仅看板应用调用）。',
      inputSchema: OPEN_SCENE_SCHEMA,
      _meta: Object.freeze({
        ui: Object.freeze({
          visibility: Object.freeze(['app'] as const),
        }),
      }),
    },
  ]);
}

export const CANONICAL_TOOL_DEFINITIONS: readonly CanonicalToolDefinition[] =
  buildCanonicalToolDefinitions('next');

export function isCanonicalToolName(value: unknown): value is CanonicalToolName {
  return typeof value === 'string' && (CANONICAL_TOOL_NAMES as readonly string[]).includes(value);
}

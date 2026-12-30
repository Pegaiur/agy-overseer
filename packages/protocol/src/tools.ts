// packages/protocol/src/tools.ts — 10 个规范 MCP 工具权威定义与 _meta（V6 单轨；仅服务端与 MCP 层消费，严禁 UI 导入）

import { CANONICAL_DRIVER_IDS } from './drivers.ts';
import { resolvePluginIdentity, type PluginProfile } from './identity.ts';
import { QUERY_VIEW_LIMIT_BOUNDS } from './query-views.ts';
import {
  CASE_OPEN_PROPERTIES,
  CASE_STEP_PROPERTIES,
  CASE_TOOL_SCHEMA,
  DISPATCH_CONTINUE_PROPERTIES,
  DISPATCH_CREATE_PROPERTIES,
  DISPATCH_TOOL_SCHEMA,
  QUERY_TOOL_SCHEMA,
  STOP_TOOL_SCHEMA,
  WAIT_TOOL_SCHEMA,
  WORKSPACE_SELECTOR_FIELD_PROPS,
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
    limit: Object.freeze({
      type: 'integer',
      minimum: QUERY_VIEW_LIMIT_BOUNDS.list!.min,
      maximum: QUERY_VIEW_LIMIT_BOUNDS.list!.max,
    }),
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
    limit: Object.freeze({
      type: 'integer',
      minimum: QUERY_VIEW_LIMIT_BOUNDS.case_detail!.min,
      maximum: QUERY_VIEW_LIMIT_BOUNDS.artifact!.max,
    }),
  }),
  additionalProperties: false,
});

const TIMEOUT_SEC_PROP = Object.freeze({
  type: 'integer',
  minimum: 1,
  maximum: 600,
  description: '等待超时秒数（1..600）。',
});

const SUBMIT_WAIT_SCHEMA: ToolInputSchema = Object.freeze({
  type: 'object',
  oneOf: Object.freeze([
    // 1. dispatch 新建（projectPath/cwd/projectId 可选且两两互斥，接受集合与原 4 份选择器分支等价）
    Object.freeze({
      type: 'object',
      properties: Object.freeze({
        ...DISPATCH_CREATE_PROPERTIES,
        projectPath: Object.freeze({ ...WORKSPACE_SELECTOR_FIELD_PROPS.projectPath, minLength: 1 }),
        cwd: Object.freeze({ ...WORKSPACE_SELECTOR_FIELD_PROPS.cwd, minLength: 1 }),
        projectId: Object.freeze({ ...WORKSPACE_SELECTOR_FIELD_PROPS.projectId, minLength: 1 }),
        timeoutSec: TIMEOUT_SEC_PROP,
      }),
      required: Object.freeze(['brief']),
      not: Object.freeze({
        anyOf: Object.freeze([
          Object.freeze({ required: Object.freeze(['projectPath', 'cwd']) }),
          Object.freeze({ required: Object.freeze(['projectPath', 'projectId']) }),
          Object.freeze({ required: Object.freeze(['cwd', 'projectId']) }),
        ]),
      }),
      additionalProperties: false,
    }),
    // 2. dispatch 按 workerId 房外续问
    Object.freeze({
      type: 'object',
      properties: Object.freeze({
        ...DISPATCH_CONTINUE_PROPERTIES,
        timeoutSec: TIMEOUT_SEC_PROP,
      }),
      required: Object.freeze(['workerId', 'brief']),
      additionalProperties: false,
    }),
    // 3. case open
    Object.freeze({
      type: 'object',
      properties: Object.freeze({
        ...CASE_OPEN_PROPERTIES,
        timeoutSec: TIMEOUT_SEC_PROP,
      }),
      required: Object.freeze(['action', 'requestId', 'brief', 'members']),
      additionalProperties: false,
    }),
    // 4. case step（executed:false 纯调席/公开同步直返，executed:true 阻塞等待新段）
    Object.freeze({
      type: 'object',
      properties: Object.freeze({
        ...CASE_STEP_PROPERTIES,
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
      description:
        '派发/续问 Worker、退役（retire）或按 runId 统一释放占位（release）。查询/调研优先复用本会话同仓只读空闲 access:"read" 常驻 workerId 或新建 keep:true（purpose:"research"）；新建默认 keep:false 仅宜一次性任务。',
      inputSchema: DISPATCH_TOOL_SCHEMA,
    },
    {
      name: 'overseer_case',
      description:
        '管理 V6 协作房间（收集/round_robin/verify_loop）open/step/close；支持借入常驻 Worker 当公开席或 advisor 及动态调席。',
      inputSchema: CASE_TOOL_SCHEMA,
    },
    {
      name: 'overseer_query',
      description:
        '只读查询 11 视图（含 workers；支持 projectPath 与 projection/detail）。注意：projects 为历史登记项目列表（非当前工作区，勿凭首项猜当前仓），可配 includeWorkers:true 查实时目录，用 workers 查空闲 workerId。',
      inputSchema: QUERY_TOOL_SCHEMA,
    },
    {
      name: 'overseer_stop',
      description: '停止运行中 Run（runId）、Worker（workerId）或房间（caseId）并停稳。',
      inputSchema: STOP_TOOL_SCHEMA,
      _meta: Object.freeze({
        ui: Object.freeze({
          visibility: Object.freeze(['model', 'app'] as const),
        }),
      }),
    },
    {
      name: 'overseer_wait',
      description: '阻塞等待 Run、房间阶段或 requestId 状态变化（5 态）。',
      inputSchema: WAIT_TOOL_SCHEMA,
    },
    {
      name: 'overseer_open_board',
      description: '打开协作看板并加载启动快照（MCP App）。',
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
      description:
        '提交 Worker 派发/续问或房间 open/step 并等待收敛/超时（调研优先复用本会话同仓只读空闲 access:"read" workerId 或传 keep:true；纯变更 step 同步直返）。',
      inputSchema: SUBMIT_WAIT_SCHEMA,
      _meta: Object.freeze({
        ui: Object.freeze({
          visibility: Object.freeze(['model'] as const),
        }),
      }),
    },
    {
      name: 'overseer_board_list',
      description: '分页读取看板 Run/Case 列表（仅看板调用）。',
      inputSchema: BOARD_LIST_SCHEMA,
      _meta: Object.freeze({
        ui: Object.freeze({
          visibility: Object.freeze(['app'] as const),
        }),
      }),
    },
    {
      name: 'overseer_board_detail',
      description: '读取看板 Run/产物切片/Case 详情（仅看板调用）。',
      inputSchema: BOARD_DETAIL_SCHEMA,
      _meta: Object.freeze({
        ui: Object.freeze({
          visibility: Object.freeze(['app'] as const),
        }),
      }),
    },
    {
      name: 'overseer_open_scene',
      description: '打开本地 Codex 线程或工作目录现场（仅看板调用）。',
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

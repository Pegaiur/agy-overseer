// packages/protocol/src/tools.ts — 10 个规范 MCP 工具名清单（仅服务端与 MCP 层消费，严禁 UI 导入）

export const CANONICAL_TOOL_NAMES = Object.freeze([
  'overseer_dispatch',
  'overseer_submit_wait',
  'overseer_wait',
  'overseer_query',
  'overseer_stop',
  'overseer_release',
  'overseer_case',
  'overseer_salon',
  'overseer_workers',
  'overseer_board',
] as const);

export type CanonicalToolName = (typeof CANONICAL_TOOL_NAMES)[number];

/** 严禁泄露到浏览器看板 bundle 的 5 个主持编排工具令牌。 */
export const HOST_ONLY_TOOL_NAMES = Object.freeze([
  'overseer_dispatch',
  'overseer_case',
  'overseer_wait',
  'overseer_submit_wait',
  'overseer_salon',
] as const);

export type HostOnlyToolName = (typeof HOST_ONLY_TOOL_NAMES)[number];

export interface ToolInputSchema {
  readonly type: 'object';
  readonly properties: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
}

export interface CanonicalToolDefinition {
  readonly name: CanonicalToolName;
  readonly description: string;
  readonly inputSchema: ToolInputSchema;
}

const EMPTY_OBJECT_SCHEMA: ToolInputSchema = Object.freeze({
  type: 'object',
  properties: Object.freeze({}),
  additionalProperties: true,
});

export const CANONICAL_TOOL_DEFINITIONS: readonly CanonicalToolDefinition[] = Object.freeze([
  {
    name: 'overseer_dispatch',
    description: '派发单次 Worker 运行并返回运行标识。',
    inputSchema: EMPTY_OBJECT_SCHEMA,
  },
  {
    name: 'overseer_submit_wait',
    description: '提交任务并阻塞等待运行收敛或超时。',
    inputSchema: EMPTY_OBJECT_SCHEMA,
  },
  {
    name: 'overseer_wait',
    description: '阻塞等待指定运行或 Case 的状态变化。',
    inputSchema: EMPTY_OBJECT_SCHEMA,
  },
  {
    name: 'overseer_query',
    description: '只读查询运行、Case、请求或系统诊断视图。',
    inputSchema: EMPTY_OBJECT_SCHEMA,
  },
  {
    name: 'overseer_stop',
    description: '请求停止运行中的 Worker 并执行停稳流程。',
    inputSchema: EMPTY_OBJECT_SCHEMA,
  },
  {
    name: 'overseer_release',
    description: '显式释放处于 unknown 状态的写锁占位。',
    inputSchema: EMPTY_OBJECT_SCHEMA,
  },
  {
    name: 'overseer_case',
    description: '管理多代理协作 Case（consult / review_loop / salon）的生命周期。',
    inputSchema: EMPTY_OBJECT_SCHEMA,
  },
  {
    name: 'overseer_salon',
    description: '主持多代理沙龙协作轮次与收敛。',
    inputSchema: EMPTY_OBJECT_SCHEMA,
  },
  {
    name: 'overseer_workers',
    description: '只读查询已配置的 Worker 列表与驱动能力。',
    inputSchema: EMPTY_OBJECT_SCHEMA,
  },
  {
    name: 'overseer_board',
    description: '打开或刷新只读多代理协作看板（MCP App）。',
    inputSchema: EMPTY_OBJECT_SCHEMA,
  },
]);

export function isCanonicalToolName(value: unknown): value is CanonicalToolName {
  return typeof value === 'string' && (CANONICAL_TOOL_NAMES as readonly string[]).includes(value);
}

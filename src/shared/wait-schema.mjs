// v3.0 回执等待闭环纯常量与 Schema 构造器：零导入、零副作用，消除 contract.mjs ↔ wait.mjs 反向绑定。

export const MCP_WAIT_READ_OPS = Object.freeze(['wait']);
export const MCP_WAIT_WRITE_OPS = Object.freeze(['submit_wait']);
export const MCP_WAIT_OPS = Object.freeze(['wait', 'submit_wait']);

export const WAIT_MODES = Object.freeze(['any', 'all']);
export const WAIT_STATES = Object.freeze([
  'pending',
  'settled',
  'awaiting_human',
  'superseded',
  'error',
]);

export const ADVISORY_CODES = Object.freeze([
  'active_case_overlap',
  'worktree_buffer_full',
]);

const EXIT_CLASS_ENUM = Object.freeze([
  'converged',
  'needs_ruling',
  'fault',
  'interrupted',
]);

const EXIT_STAGE_ENUM = Object.freeze([
  'single',
  'consult',
  'implement',
  'review',
  'rework',
  'salon_blind',
  'salon_turn',
]);

const EXIT_SUGGESTED_ACTION_ENUM = Object.freeze([
  'close',
  'resume',
  'resume:rework',
  'resume:review',
  'resume:publish',
  'release',
]);

export const WAIT_MIN_TIMEOUT_SEC = 1;
export const WAIT_MAX_TIMEOUT_SEC = 600;
export const WAIT_DEFAULT_TIMEOUT_SEC = 300;
export const WAIT_HARD_BUDGET_MS = 640_000;
export const WAIT_FINAL_VERIFY_GRACE_MS = 30_000;
export const WAIT_SLOW_TICK_MS = 15_000;
export const WAIT_MAX_RAW_REFS = 64;
export const WAIT_MAX_UNIQUE_TARGETS = 32;
export const WAIT_MAX_ALIASES = 64;
export const WAIT_MAX_RESPONSE_BYTES = 512 * 1024;

export function buildWaitTimeoutSchema() {
  return {
    type: 'integer',
    minimum: WAIT_MIN_TIMEOUT_SEC,
    maximum: WAIT_MAX_TIMEOUT_SEC,
    default: WAIT_DEFAULT_TIMEOUT_SEC,
  };
}

/**
 * 构造 MCP 工具统一失败响应分支 Schema（13 字段，供 tool-defs.mjs 与 wait-schema.mjs 共用）。
 */
export function buildMcpErrorResultBranch(nextHints) {
  const idSchema = { type: 'string', minLength: 1, maxLength: 256 };
  return {
    type: 'object',
    properties: {
      ok: { const: false },
      error: {
        type: 'object',
        properties: {
          code: { type: 'string' },
          message: { type: 'string' },
          requestId: idSchema,
          reason: { type: 'string' },
          projectId: { type: 'string', minLength: 1, maxLength: 128 },
          checkoutRoot: { type: 'string' },
          accepted: { type: 'boolean' },
          candidates: { type: 'array', items: {} },
          conflictingRunIds: { type: 'array', items: idSchema },
          alternatives: { type: 'array', items: { type: 'string' } },
          suggestedActions: {
            type: 'array',
            items: { type: 'string', enum: [...EXIT_SUGGESTED_ACTION_ENUM] },
            maxItems: 3,
          },
          unresolvedRunIds: {
            type: 'array',
            items: idSchema,
          },
          next: { type: 'string', enum: [...nextHints] },
        },
        required: ['code', 'message', 'next'],
        additionalProperties: false,
      },
    },
    required: ['ok', 'error'],
    additionalProperties: false,
  };
}

export function buildWaitInputSchema() {
  const idSchema = { type: 'string', minLength: 1, maxLength: 256 };
  return {
    type: 'object',
    properties: {
      targets: {
        type: 'array',
        minItems: 1,
        maxItems: WAIT_MAX_RAW_REFS,
        description: '目标列表（与 requestIds 至少传其一；原始总数 1..64，去重 1..32）。',
        items: {
          type: 'object',
          properties: {
            kind: {
              type: 'string',
              enum: ['run', 'case'],
              description: '目标类型：run 需传 runId；case 需传 caseId（可选 segment/waitId）。',
            },
            runId: {
              ...idSchema,
              description: 'Run ID（kind="run" 必填，禁与委托字段混传）。',
            },
            caseId: {
              ...idSchema,
              description: '委托 Case ID（kind="case" 必填，禁与 runId 混传）。',
            },
            waitId: {
              type: 'string',
              minLength: 1,
              maxLength: 280,
              description: '可选委托阶段 ID（<caseId>.s<segment>，与 segment 同传须一致）。',
            },
            segment: {
              type: 'integer',
              minimum: 1,
              description: '可选委托阶段号（>=1，每次 resume 递增；省略时锁定当前阶段）。',
            },
          },
          required: ['kind'],
          additionalProperties: false,
        },
      },
      requestIds: {
        type: 'array',
        minItems: 1,
        maxItems: WAIT_MAX_RAW_REFS,
        description: '已提交请求 ID 列表（与 targets 至少传其一；原始总数 1..64，去重 1..32）。',
        items: idSchema,
      },
      mode: {
        type: 'string',
        enum: [...WAIT_MODES],
        default: 'any',
        description: '等待模式：any 任一结束返回（默认）；all 全部结束返回。',
      },
      timeoutSec: {
        ...buildWaitTimeoutSchema(),
        description: '等待超时秒数（整数 1..600，默认 300）。',
      },
    },
    anyOf: [
      { required: ['targets'] },
      { required: ['requestIds'] },
    ],
    additionalProperties: false,
  };
}

export function buildWaitResultSchemaForTool(toolName, nextHints) {
  const idSchema = { type: 'string', minLength: 1, maxLength: 256 };
  const postRefOrIdSchema = {
    anyOf: [
      { type: 'integer', minimum: 1 },
      idSchema,
    ],
  };
  return {
    type: 'object',
    oneOf: [
      {
        type: 'object',
        properties: {
          ok: { const: true },
          data: {
            type: 'object',
            properties: {
              tool: { const: toolName },
              mode: { type: 'string', enum: [...WAIT_MODES] },
              timedOut: { type: 'boolean' },
              cancelled: { type: 'boolean' },
              items: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    ref: { type: 'string', minLength: 1, maxLength: 512 },
                    kind: { type: 'string', enum: ['run', 'case', 'request'] },
                    state: { type: 'string', enum: [...WAIT_STATES] },
                    status: { type: 'string' },
                    caseState: { type: 'string', enum: ['running', 'waiting', 'closed'] },
                    targetSegment: { type: 'integer', minimum: 1 },
                    currentSegment: { type: 'integer', minimum: 1 },
                    waitId: { type: 'string' },
                    summary: { type: 'string' },
                    reason: { type: 'string' },
                    errorCode: { type: 'string' },
                    exit: {
                      type: 'object',
                      properties: {
                        class: { type: 'string', enum: [...EXIT_CLASS_ENUM] },
                        reason: { type: 'string', minLength: 1, maxLength: 128 },
                        anchor: {
                          type: 'object',
                          properties: {
                            stage: { type: 'string', enum: [...EXIT_STAGE_ENUM] },
                            cycle: { type: 'integer', minimum: 0 },
                            sourceRunId: idSchema,
                            deliveryPostId: postRefOrIdSchema,
                            solicitPostId: postRefOrIdSchema,
                            broadcastPostId: postRefOrIdSchema,
                            questionPostIds: { type: 'array', items: postRefOrIdSchema },
                            askerMemberIds: {
                              type: 'array',
                              items: { type: 'string', minLength: 1, maxLength: 64 },
                            },
                          },
                          required: ['stage'],
                          additionalProperties: false,
                        },
                        suggestedActions: {
                          type: 'array',
                          items: { type: 'string', enum: [...EXIT_SUGGESTED_ACTION_ENUM] },
                          maxItems: 3,
                        },
                      },
                      required: ['class', 'reason'],
                      additionalProperties: false,
                    },
                    unresolvedRunIds: {
                      type: 'array',
                      items: idSchema,
                    },
                  },
                  required: ['ref', 'kind', 'state'],
                  additionalProperties: false,
                },
              },
              aliases: {
                type: 'array',
                maxItems: WAIT_MAX_ALIASES,
                items: {
                  type: 'object',
                  properties: {
                    ref: { type: 'string', minLength: 1, maxLength: 512 },
                    targetKey: { type: 'string' },
                    runId: idSchema,
                    caseId: idSchema,
                    waitId: { type: 'string' },
                    segment: { type: 'integer', minimum: 1 },
                  },
                  required: ['ref'],
                  additionalProperties: false,
                },
              },
              counts: {
                type: 'object',
                properties: {
                  total: { type: 'integer', minimum: 0 },
                  pending: { type: 'integer', minimum: 0 },
                  settled: { type: 'integer', minimum: 0 },
                  awaiting_human: { type: 'integer', minimum: 0 },
                  superseded: { type: 'integer', minimum: 0 },
                  error: { type: 'integer', minimum: 0 },
                },
                required: ['total', 'pending', 'settled', 'awaiting_human', 'superseded', 'error'],
                additionalProperties: false,
              },
              nextWait: {
                anyOf: [
                  { type: 'null' },
                  {
                    type: 'object',
                    properties: {
                      tool: { const: 'overseer_wait' },
                      arguments: { type: 'object' },
                    },
                    required: ['tool', 'arguments'],
                    additionalProperties: false,
                  },
                ],
              },
              receipt: { type: 'object' },
              advisories: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    code: { type: 'string', enum: [...ADVISORY_CODES] },
                    projectIds: {
                      type: 'array',
                      items: { type: 'string', minLength: 1, maxLength: 128 },
                      minItems: 1,
                    },
                  },
                  required: ['code', 'projectIds'],
                  additionalProperties: false,
                },
              },
              truncated: { type: 'boolean' },
            },
            required: ['tool', 'mode', 'timedOut', 'cancelled', 'items', 'aliases', 'counts', 'nextWait'],
            additionalProperties: false,
          },
        },
        required: ['ok', 'data'],
        additionalProperties: false,
      },
      buildMcpErrorResultBranch(nextHints),
    ],
  };
}

function cloneBranchWithTimeout(branch) {
  return {
    type: 'object',
    properties: {
      ...structuredClone(branch.properties),
      timeoutSec: buildWaitTimeoutSchema(),
    },
    required: [...branch.required],
    additionalProperties: false,
    ...(branch.if ? { if: structuredClone(branch.if) } : {}),
    ...(branch.then ? { then: structuredClone(branch.then) } : {}),
    ...(branch.else ? { else: structuredClone(branch.else) } : {}),
  };
}

/**
 * 基于既有 dispatch（4 分支）与 case（仅保留 start / resume 2 分支）Schema 单向构造双等待工具定义。
 */
export function buildWaitToolDefs({
  dispatchInputSchema,
  caseInputSchema,
  waitInputSchema,
  waitResultSchema,
  submitWaitResultSchema,
}) {
  const dispatchBranches = dispatchInputSchema.oneOf.map(cloneBranchWithTimeout);
  const caseBranches = caseInputSchema.oneOf
    .filter((b) => b?.properties?.action?.const === 'start' || b?.properties?.action?.const === 'resume')
    .map(cloneBranchWithTimeout);

  return Object.freeze([
    {
      name: 'overseer_wait',
      title: '等待运行或委托阶段完成',
      description: '前台或后台单次/批量等待已提交 Run 或委托 Case 阶段（默认 mode="any"、timeoutSec=300，整数 1..600）；Case 进入 waiting 映射为 awaiting_human 唤醒并返回 caseState、superseded 判定及合法 nextWait。长任务请按 nextWait 续等。',
      inputSchema: waitInputSchema,
      outputSchema: waitResultSchema,
      _meta: { ui: { visibility: ['model'] } },
    },
    {
      name: 'overseer_submit_wait',
      title: '提交任务并等待回执闭环',
      description: '单次提交并等待（1..600 秒，默认 300）。直接传 dispatch 或 case start/resume 字段（支持 projectPath、兼容 projectId 或单根工作区自动解析），禁 pause/close/release。派前查项目、并发与 Worker；新建 worktree 始终须先经用户明确授权，严禁静默建树。新任务写清读写边界。',
      inputSchema: {
        type: 'object',
        oneOf: [...dispatchBranches, ...caseBranches],
      },
      outputSchema: submitWaitResultSchema,
      _meta: { ui: { visibility: ['model'] } },
    },
  ]);
}

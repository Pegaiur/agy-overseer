// packages/protocol/src/tool-schemas.ts — 5 个无头核心 MCP 工具的 V6 单轨规范 JSON Schema（仅由 tools.ts 消费，严禁 UI 导入）

import { CONVERSATION_ID_PATTERN } from './conversation-id.ts';
import { CANONICAL_DRIVER_IDS } from './drivers.ts';
import { QUERY_VIEWS, QUERY_VIEW_LIMIT_BOUNDS } from './query-views.ts';

/** 外部写入口（dispatch / case(open) / submit_wait）共享的 conversationId Schema 片段（与运行时共享单源 pattern）。 */
export const CONVERSATION_ID_WRITE_SCHEMA = Object.freeze({
  type: 'string',
  pattern: CONVERSATION_ID_PATTERN,
  description: '可选调用方会话 ID（去首尾空白后 1–256 码点，无内空白/控制字符，仅作账本归属）。',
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

/** 工作区路径与项目选择器共享字段（dispatch / case(open) / submit_wait 单源防漂移）。 */
export const WORKSPACE_SELECTOR_FIELD_PROPS = Object.freeze({
  projectPath: Object.freeze({
    type: 'string',
    description: '目标业务仓绝对路径或 file:// URI（与 projectId 互斥；多仓根下必传，勿猜 query(projects) 首项）。',
  }),
  cwd: Object.freeze({
    type: 'string',
    description: '工作目录绝对路径或 file:// URI（与 projectId 互斥；子目录可定 cwdRel）。',
  }),
  workspacePath: Object.freeze({
    type: 'string',
    description: '同 projectPath 别名。',
  }),
  targetPath: Object.freeze({
    type: 'string',
    description: '同 projectPath 别名。',
  }),
  projectId: Object.freeze({
    type: 'string',
    description: '已登记项目短 ID（与路径互斥）。',
  }),
});

/** 顶层驱动运行模式覆盖字段（仅 dispatch 新建与按 workerId 续问允许；协作房间请在 members[i].mode 指定）。 */
export const DRIVER_MODE_FIELD_PROP = Object.freeze({
  type: Object.freeze(['string', 'null']),
  minLength: 1,
  pattern: '^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$',
  not: Object.freeze({ enum: Object.freeze(['any', 'all']) }),
  description:
    '驱动模式覆盖（如 auto/plan；null 沿用宿主默认，AGY 不切换且 Hermes 等同省略；省略默认 auto；禁传 any/all，勿混 workspace.mode）。',
});

export const WORKSPACE_OPTION_SCHEMA = Object.freeze({
  type: 'object',
  description: '工作区模式（direct 原地 / worktree 隔离树 / reuse 复挂；坐标优先级：显式子目录 > "." > 冻结坐标）。',
  properties: Object.freeze({
    mode: Object.freeze({
      type: 'string',
      enum: ['direct', 'worktree', 'reuse'],
      default: 'direct',
      description: 'direct 原地；worktree 新建隔离树（须先获用户授权）；reuse 复挂既有树。',
    }),
    workspaceId: Object.freeze({
      type: 'string',
      minLength: 1,
      description: 'mode="reuse" 必填工作区 ID。',
    }),
    scope: Object.freeze({
      type: 'array',
      items: Object.freeze({ type: 'string', minLength: 1 }),
      description: '相对路径白名单（仅裁 diff/提示，非文件权限）。',
    }),
  }),
  additionalProperties: false,
});

const REQUEST_ID_PROP = Object.freeze({
  type: 'string',
  minLength: 1,
  description: '全局唯一幂等请求号（禁 salon. 开头；跨会话同号重放旧回执，断线重查凭据）。',
});

const WORKER_INSTANCE_ID_PROP = Object.freeze({
  type: 'string',
  minLength: 1,
  description: '运行期 Worker 实例 ID（wrk-<uuid>，非 profile 槽位）。',
});

const KEEP_PROP = Object.freeze({
  type: 'boolean',
  description:
    '持久留存：新建默认 false（干净完成即退役保工件）；调研设 true（先查 workers 复用本会话同仓只读空闲 access:"read"）；续问省略保留、传 false 干净终态后退役，借用他窗禁传 false。',
});

const SOURCES_PROP = Object.freeze({
  type: 'array',
  minItems: 1,
  maxItems: 8,
  description:
    '1–8 项跨案交接（互斥 sourceRunId/sourceMode，首次受理即冻结）：{caseId}/{runId,mode?}/{postId} 可带 label；verify_loop 仅生产席消费，ask_reply 不继承；单件≤64KiB/合计≤128KiB。',
  items: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      caseId: Object.freeze({
        type: 'string',
        minLength: 1,
        maxLength: 128,
        description: '同检出已停靠上游 Case/Worker ID（互斥 runId/postId）。',
      }),
      runId: Object.freeze({
        type: 'string',
        minLength: 1,
        maxLength: 128,
        description: '同检出非盲上游 Run ID（互斥 caseId/postId）。',
      }),
      mode: Object.freeze({
        type: 'string',
        enum: ['default', 'changes'],
        description: '仅配 runId：default 完整归档报告 / changes worktree 冻结变更。',
      }),
      postId: Object.freeze({
        type: 'integer',
        minimum: 1,
        description: '同检出非盲上游帖子 ID（互斥 caseId/runId）。',
      }),
      label: Object.freeze({
        type: 'string',
        minLength: 1,
        maxLength: 128,
        description: '可选展示标签（1–128 字）。',
      }),
    }),
    additionalProperties: false,
  }),
});

/** dispatch 新建、case(open) 与 submit_wait 共享的基础输入交接字段（单源防漂移）。 */
export const SHARED_RUN_INPUT_PROPERTIES = Object.freeze({
  brief: Object.freeze({
    type: 'string',
    minLength: 1,
    description: '任务简报（目标、验收与输出骨架）。',
  }),
  requestId: REQUEST_ID_PROP,
  title: Object.freeze({
    type: 'string',
    minLength: 1,
    description: '短标题（盲审不透出给 Worker）。',
  }),
  ephemeral: Object.freeze({
    type: 'boolean',
    description: '仅 codex-gpt（true 互斥 threadId/keep:true；单发默认 true）。',
  }),
  threadId: Object.freeze({
    type: 'string',
    minLength: 1,
    description: 'Codex 续聊线程 ID（互斥 ephemeral:true）。',
  }),
  entryPaths: Object.freeze({
    type: 'array',
    items: Object.freeze({ type: 'string' }),
    description: '0–16 条仓内相对必读路径（纯指针，不扩 scope）。',
  }),
  imagePaths: Object.freeze({
    type: 'array',
    items: Object.freeze({ type: 'string' }),
    description: '0–4 张本地 PNG/JPEG（单发或主流程参与席全不支持则拒收，仅待命 advisor 支持不算；混排至少 1 参与席支持时，不支持席剥离并附 [未附图片附件说明]）。',
  }),
  scope: Object.freeze({
    type: 'array',
    items: Object.freeze({ type: 'string' }),
    description: '相对路径范围（worktree 交付按此裁 diff 并披露 outOfScope）。',
  }),
  sourceRunId: Object.freeze({
    type: 'string',
    minLength: 1,
    description: '同检出非盲上游 Run ID（default 摘录报告 / changes worktree 冻结变更；盲审勿传带作者结论报告）。',
  }),
  sourceMode: Object.freeze({
    type: 'string',
    enum: ['default', 'changes'],
    description: '配 sourceRunId：default 上游报告摘录（按驱动限长截断）/ changes 仅 worktree 冻结变更（无作者报告）。',
  }),
  sources: SOURCES_PROP,
  isolation: Object.freeze({
    type: 'string',
    enum: ['direct', 'worktree'],
    description: '隔离简写：direct / worktree（冲突 workspace.mode 拒收）。',
  }),
  workspace: WORKSPACE_OPTION_SCHEMA,
  actorSubject: Object.freeze({ type: 'string', description: '可选调用主体标识。' }),
  conversationId: CONVERSATION_ID_WRITE_SCHEMA,
});

/** overseer_dispatch 新建单发/持久 Worker 共享属性（与 submit_wait 对应分支同源）。 */
export const DISPATCH_CREATE_PROPERTIES = Object.freeze({
  ...SHARED_RUN_INPUT_PROPERTIES,
  profile: Object.freeze({
    type: 'string',
    minLength: 1,
    description: 'Worker 配置槽位（非运行期 workerId；优先按 includeWorkers:true 选）。',
  }),
  adapter: Object.freeze({
    type: 'string',
    enum: DRIVER_ADAPTER_ENUM,
    description: '显式驱动（缺省随 profile 解析）。',
  }),
  purpose: Object.freeze({
    type: 'string',
    minLength: 1,
    description: 'research/review/consult 只读，implement 写；profile:"worker" 省略 purpose 默认可写，查代码必传 research。',
  }),
  keep: KEEP_PROP,
  model: Object.freeze({ type: 'string', minLength: 1, description: '可选模型覆盖。' }),
  thoughtLevel: Object.freeze({ type: 'string', minLength: 1, description: '可选思考强度覆盖。' }),
  mode: DRIVER_MODE_FIELD_PROP,
  resumeSessionId: Object.freeze({
    type: 'string',
    minLength: 1,
    description: 'ACP 既有会话 ID（仅 session/resume，不降级）。',
  }),
  sessionId: Object.freeze({
    type: 'string',
    minLength: 1,
    description: '同 resumeSessionId 别名。',
  }),
  keepSessionDir: Object.freeze({ type: 'boolean', description: '是否保留 ACP 会话目录。' }),
  sessionKey: Object.freeze({ type: 'string', minLength: 1, description: '会话互斥键。' }),
  memoryKey: Object.freeze({ type: 'string', minLength: 1, description: '逻辑记忆互斥键。' }),
  memoryScope: Object.freeze({
    type: ['string', 'null'],
    description: 'Hermes 记忆隔离域（run/case/project/worker）。',
  }),
  hermesHome: Object.freeze({ type: 'string', minLength: 1, description: '可选 Hermes CLI 主目录覆盖。' }),
});

/** overseer_dispatch 按 workerId 房外续问共享属性（与 submit_wait 对应分支同源）。 */
export const DISPATCH_CONTINUE_PROPERTIES = Object.freeze({
  workerId: WORKER_INSTANCE_ID_PROP,
  brief: Object.freeze({
    type: 'string',
    minLength: 1,
    description: '续问指令（优先 delta，冷启回退 full；封闭键集不含路径/profile）。',
  }),
  keep: KEEP_PROP,
  entryPaths: SHARED_RUN_INPUT_PROPERTIES.entryPaths,
  imagePaths: SHARED_RUN_INPUT_PROPERTIES.imagePaths,
  sources: SOURCES_PROP,
  scope: SHARED_RUN_INPUT_PROPERTIES.scope,
  model: DISPATCH_CREATE_PROPERTIES.model,
  thoughtLevel: DISPATCH_CREATE_PROPERTIES.thoughtLevel,
  mode: DRIVER_MODE_FIELD_PROP,
  threadId: SHARED_RUN_INPUT_PROPERTIES.threadId,
  sessionKey: DISPATCH_CREATE_PROPERTIES.sessionKey,
  memoryKey: DISPATCH_CREATE_PROPERTIES.memoryKey,
  memoryScope: DISPATCH_CREATE_PROPERTIES.memoryScope,
  requestId: REQUEST_ID_PROP,
  actorSubject: SHARED_RUN_INPUT_PROPERTIES.actorSubject,
  conversationId: CONVERSATION_ID_WRITE_SCHEMA,
});

export const DISPATCH_TOOL_SCHEMA: CoreToolInputSchema = Object.freeze({
  type: 'object',
  oneOf: Object.freeze([
    // 1. 新建单发 / 持久 Worker
    Object.freeze({
      type: 'object',
      properties: Object.freeze({
        ...DISPATCH_CREATE_PROPERTIES,
        projectPath: WORKSPACE_SELECTOR_FIELD_PROPS.projectPath,
        cwd: WORKSPACE_SELECTOR_FIELD_PROPS.cwd,
        projectId: WORKSPACE_SELECTOR_FIELD_PROPS.projectId,
      }),
      required: Object.freeze(['brief']),
      additionalProperties: false,
    }),
    // 2. 按 workerId 房外续问
    Object.freeze({
      type: 'object',
      properties: DISPATCH_CONTINUE_PROPERTIES,
      required: Object.freeze(['workerId', 'brief']),
      additionalProperties: false,
    }),
    // 3. 退役 Worker
    Object.freeze({
      type: 'object',
      properties: Object.freeze({
        action: Object.freeze({ const: 'retire', description: '退役空闲未借入持久 Worker 并清会话目录（保产物账本）。' }),
        requestId: REQUEST_ID_PROP,
        workerId: WORKER_INSTANCE_ID_PROP,
        reason: Object.freeze({ type: 'string', description: '可选退役原因（默认 manual_retire）。' }),
      }),
      required: Object.freeze(['action', 'requestId', 'workerId']),
      additionalProperties: false,
    }),
    // 4. 房内房外统一释放 Run 占位
    Object.freeze({
      type: 'object',
      properties: Object.freeze({
        action: Object.freeze({ const: 'release', description: '统一释放已停稳未释放 Run（如 unknown）占位。' }),
        requestId: REQUEST_ID_PROP,
        runId: Object.freeze({ type: 'string', minLength: 1, description: '已停稳非在途 Run ID（须先人工确认进程停稳）。' }),
        reason: Object.freeze({ type: 'string', description: '可选释放原因。' }),
        note: Object.freeze({ type: 'string', description: '可选人工核查备注。' }),
      }),
      required: Object.freeze(['action', 'requestId', 'runId']),
      additionalProperties: false,
    }),
  ]),
});

export const CASE_MEMBER_SCHEMA = Object.freeze({
  type: 'object',
  description: '房间席位（内联传 profile/adapter，借入传 workerId/borrowWorkerId，勿混）。',
  properties: Object.freeze({
    id: Object.freeze({ type: 'string', minLength: 1, maxLength: 64, description: '房内唯一席位 ID（禁复用已移除 ID）。' }),
    alias: Object.freeze({ type: 'string', minLength: 1, maxLength: 32, description: '展示别名。' }),
    role: Object.freeze({
      type: 'string',
      enum: ['worker', 'author', 'reviewer', 'peer', 'advisor', 'expert'],
      description: 'verify_loop: author(写)/reviewer(盲审)；round_robin: peer/expert 参轮转计票，advisor/read 仅答 ask_peer（全顾问则全员参与）。',
    }),
    access: Object.freeze({ type: 'string', enum: ['read', 'write'], description: 'read 只读 / write 仅 verify_loop 写席（借入席首波限只读）。' }),
    purpose: Object.freeze({
      type: 'string',
      minLength: 1,
      description: '省略 access 时内联席 role="author"/purpose="implement" 为 write、其余 read（verify_loop 生产席恒 write/implement）；省略 purpose 时 author→implement、reviewer→review、expert→research、其余→consult；借入席首波只读，advisor 默认 consult、其余沿用原 Worker purpose。',
    }),
    profile: Object.freeze({ type: 'string', minLength: 1, description: '内联席配置槽位（worker/heavy-worker/agy-expert/gpt-expert/custom-*）。' }),
    adapter: Object.freeze({ type: 'string', enum: DRIVER_ADAPTER_ENUM, description: '内联席显式驱动（缺省随 profile）。' }),
    workerId: Object.freeze({
      type: 'string',
      minLength: 1,
      description: '借入空闲持久 Worker（wrk-<uuid>，非槽位；首波限只读或 ask_peer 顾问）。',
    }),
    borrowWorkerId: Object.freeze({
      type: 'string',
      minLength: 1,
      description: '同 workerId 别名。',
    }),
    canAsk: Object.freeze({
      description: 'ask_peer 目标范围（bool 或 memberId[]）；仅 round_robin 默认可问其余席，非 round_robin 须在 open.members 或 step.addMembers 显式配置；调席按最终名册重解析（true 自动含新席，白名单仅含所列）。',
      anyOf: Object.freeze([
        Object.freeze({ type: 'boolean' }),
        Object.freeze({ type: 'array', items: Object.freeze({ type: 'string', minLength: 1 }) }),
      ]),
    }),
    inlinePeer: Object.freeze({
      type: 'boolean',
      description: '内联席是否启用轮内 ask_peer 直连（借入席固定回合末）。',
    }),
    model: Object.freeze({ type: 'string', minLength: 1, description: '模型覆盖。' }),
    thoughtLevel: Object.freeze({ type: 'string', minLength: 1, description: '思考强度覆盖。' }),
    mode: Object.freeze({
      type: Object.freeze(['string', 'null']),
      minLength: 1,
      pattern: '^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$',
      not: Object.freeze({ enum: Object.freeze(['any', 'all']) }),
      description:
        '驱动模式覆盖（null 沿用宿主默认，AGY 不切换且 Hermes 等同省略；省略默认 auto；禁传 any/all）。',
    }),
    ephemeral: Object.freeze({ type: 'boolean', description: '临时会话（仅 codex-gpt 内联席）。' }),
    threadId: Object.freeze({ type: 'string', minLength: 1, maxLength: 128, description: 'Codex 续聊线程（互斥 ephemeral:true）。' }),
    sessionKey: Object.freeze({ type: 'string', minLength: 1, maxLength: 256, description: '会话互斥键。' }),
    memoryKey: Object.freeze({ type: 'string', minLength: 1, maxLength: 256, description: '记忆互斥键。' }),
    memoryScope: Object.freeze({ type: ['string', 'null'], description: 'Hermes 记忆域（盲审强制 run）。' }),
    hermesHome: Object.freeze({ type: 'string', minLength: 1, description: 'Hermes 主目录覆盖。' }),
  }),
  additionalProperties: false,
});

/** overseer_case(open) 与 submit_wait(case open) 共用的完整属性片段。 */
export const CASE_OPEN_PROPERTIES = Object.freeze({
  action: Object.freeze({ const: 'open', description: '新建并启动 V6 协作房间。' }),
  ...SHARED_RUN_INPUT_PROPERTIES,
  members: Object.freeze({
    type: 'array',
    minItems: 1,
    maxItems: 8,
    items: CASE_MEMBER_SCHEMA,
    description: '1–8 席位配置（内联或借入空闲持久 workerId）。',
  }),
  policy: Object.freeze({
    type: 'string',
    enum: ['round_robin', 'verify_loop'],
    description: '省略=一次收集；round_robin=轮转收敛；verify_loop=写审闭环。',
  }),
  blind: Object.freeze({
    type: 'boolean',
    description: '首轮盲审/盲写隔离（收集默认 false、round_robin true、verify_loop 评审恒 true；借入席禁盲审）。',
  }),
  end: Object.freeze({
    type: 'string',
    enum: ['unanimous', 'explicit'],
    description: 'round_robin 收敛：默认 unanimous（默认盲轮后须入公开轮，同公开轮参与席全员显式 complete，隐式完成清票）/ explicit（任一参与席显式 complete）。',
  }),
  maxRounds: Object.freeze({
    type: ['integer', 'null'],
    minimum: 1,
    maximum: 32,
    description: 'round_robin 轮转上限（1..32，null 不限）。',
  }),
  maxReworks: Object.freeze({
    type: 'integer',
    minimum: 0,
    maximum: 16,
    description: 'verify_loop 自动返工上限（默认 0）。',
  }),
  maxRuns: Object.freeze({
    type: 'integer',
    minimum: 1,
    maximum: 64,
    description: '房间最大运行预算（1..64）。',
  }),
  peerMode: Object.freeze({
    type: 'string',
    enum: ['inline', 'end_turn'],
    description: '默认 inline（按实探走轮内 ask_peer，借入席固定回合末）；end_turn 全员回合末。',
  }),
  projectPath: WORKSPACE_SELECTOR_FIELD_PROPS.projectPath,
  cwd: WORKSPACE_SELECTOR_FIELD_PROPS.cwd,
  projectId: WORKSPACE_SELECTOR_FIELD_PROPS.projectId,
  targetPath: WORKSPACE_SELECTOR_FIELD_PROPS.targetPath,
  workspacePath: WORKSPACE_SELECTOR_FIELD_PROPS.workspacePath,
});

/** overseer_case(step) 与 submit_wait(case step) 共用的单事务推进属性片段。 */
export const CASE_STEP_PROPERTIES = Object.freeze({
  action: Object.freeze({ const: 'step', description: '在 waiting 房间单事务调席、公开盲卷、补预算或推进。' }),
  requestId: REQUEST_ID_PROP,
  caseId: Object.freeze({ type: 'string', minLength: 1, description: '目标 V6 协作房间 ID。' }),
  expectedRevision: Object.freeze({ type: 'integer', minimum: 1, description: '乐观锁版本号（取回执或 case_status.revision）。' }),
  addMembers: Object.freeze({
    type: 'array',
    minItems: 1,
    maxItems: 8,
    items: CASE_MEMBER_SCHEMA,
    description: '新增席位（内联或借入空闲持久 workerId；禁复用已移除 ID）。',
  }),
  removeMembers: Object.freeze({
    type: 'array',
    minItems: 1,
    maxItems: 8,
    items: Object.freeze({ type: 'string', minLength: 1 }),
    description: '移出席位 ID（借入席原子归还租约）。',
  }),
  extraRuns: Object.freeze({
    type: 'integer',
    minimum: 0,
    maximum: 32,
    description: '追加预算（0..32；写后耗尽补预算直评 current_v）。',
  }),
  publish: Object.freeze({
    type: 'boolean',
    description: '对未公开盲审 Q 执行唯一 gather 广播（已公开禁再 publish）。',
  }),
  blind: Object.freeze({
    type: 'boolean',
    description: '新开独立盲审 Q（禁冲突 retry/rework，零借入席）。',
  }),
  next: Object.freeze({
    type: 'string',
    enum: ['continue', 'retry', 'review', 'rework'],
    description: 'continue 推进/补跑、retry 重试写、review 盲审、rework 原树返工。',
  }),
  message: Object.freeze({
    type: 'string',
    minLength: 1,
    maxLength: 16384,
    description: '补充指令（1–16384 字；补跑禁注；round_robin 清旧票）。',
  }),
  targetMembers: Object.freeze({
    type: 'array',
    minItems: 1,
    maxItems: 8,
    items: Object.freeze({ type: 'string', minLength: 1 }),
    description: '定向唤醒席位 ID（1–8 项）。',
  }),
  reason: Object.freeze({
    type: 'string',
    description: '可选推进原因（补充指令填 message）。',
  }),
});

export const CASE_TOOL_SCHEMA: CoreToolInputSchema = Object.freeze({
  type: 'object',
  oneOf: Object.freeze([
    Object.freeze({
      type: 'object',
      properties: CASE_OPEN_PROPERTIES,
      required: Object.freeze(['action', 'requestId', 'brief', 'members']),
      additionalProperties: false,
    }),
    Object.freeze({
      type: 'object',
      properties: CASE_STEP_PROPERTIES,
      required: Object.freeze(['action', 'requestId', 'caseId', 'expectedRevision']),
      additionalProperties: false,
    }),
    Object.freeze({
      type: 'object',
      properties: Object.freeze({
        action: Object.freeze({ const: 'close', description: '核验零未释放 Run 后归还借入席并关房（兼历史 V5 Case）。' }),
        requestId: REQUEST_ID_PROP,
        caseId: Object.freeze({ type: 'string', minLength: 1, description: '待关闭房间或历史 Case ID。' }),
        expectedRevision: CASE_STEP_PROPERTIES.expectedRevision,
        reason: Object.freeze({
          type: 'string',
          description: '闭案原因短令牌（1–128 字无空白，如 manual_close；自然语言填 summary）。',
        }),
        summary: Object.freeze({
          type: 'string',
          description: '可选自然语言闭案总结。',
        }),
      }),
      required: Object.freeze(['action', 'requestId', 'caseId', 'expectedRevision']),
      additionalProperties: false,
    }),
  ]),
});

const PROJECTION_PROP = Object.freeze({
  type: 'string',
  enum: ['compact', 'full'],
  description: '投影级别（projects/list/case_list/case_detail；projects 默认 full，compact 省 workspaces）。',
});

const DETAIL_ALIAS_PROP = Object.freeze({
  type: 'string',
  enum: ['compact', 'full'],
  description: '同 projection 别名。',
});

export const QUERY_TOOL_SCHEMA: CoreToolInputSchema = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    view: Object.freeze({
      type: 'string',
      enum: Object.freeze([...QUERY_VIEWS]),
      description: '查询视图（11 项含 workers，默认 projects）。',
    }),
    projectPath: Object.freeze({
      type: 'string',
      description: '按绝对路径或 file:// URI 筛选（互斥 projectId）。',
    }),
    projectId: Object.freeze({ type: 'string', description: '按已登记项目短 ID 筛选（互斥 projectPath）。' }),
    projection: PROJECTION_PROP,
    detail: DETAIL_ALIAS_PROP,
    requestId: Object.freeze({ type: 'string', description: '幂等请求号（request）。' }),
    runId: Object.freeze({ type: 'string', description: '运行 ID（status/detail/reconcile/artifact）。' }),
    postId: Object.freeze({ type: 'integer', minimum: 1, description: '帖子 ID（artifact，二选一 runId）。' }),
    caseId: Object.freeze({ type: 'string', description: 'Case/Worker ID（case_status/case_detail/list）。' }),
    conversationId: Object.freeze({ type: 'string', description: '按归属对话 ID 筛选（仅账本线索）。' }),
    adapter: Object.freeze({ type: 'string', enum: DRIVER_ADAPTER_ENUM, description: '按驱动筛选（workers/list）。' }),
    status: Object.freeze({ type: 'string', enum: ['starting', 'running', 'stopping', 'completed', 'blocked', 'failed', 'cancelled', 'unknown'], description: '按运行状态筛选（list）。' }),
    state: Object.freeze({
      type: 'string',
      enum: ['running', 'waiting', 'closed', 'idle', 'busy', 'unresolved', 'retired'],
      description: 'case_list: running/waiting/closed；workers: idle/busy/unresolved/retired。',
    }),
    keep: Object.freeze({
      type: 'boolean',
      description: '按是否持久筛选（workers）。',
    }),
    leased: Object.freeze({
      type: 'boolean',
      description: '按是否已借入筛选（workers）。',
    }),
    template: Object.freeze({ type: 'string', enum: ['single', 'consult', 'review_loop', 'salon'], description: '按底层模板筛选（case_list）。' }),
    threadId: Object.freeze({ type: 'string', description: '按 Codex 线程 ID 筛选（list）。' }),
    kind: Object.freeze({ type: 'string', enum: ['report', 'diff'], description: '产物类型（artifact，默认 report）。' }),
    offset: Object.freeze({ type: 'integer', minimum: 0, description: '产物字节偏移（artifact）。' }),
    limit: Object.freeze({
      type: 'integer',
      minimum: QUERY_LIMIT_OVERALL_MIN,
      maximum: QUERY_LIMIT_OVERALL_MAX,
      description: `返回上限（workers/list/case_list ${QUERY_VIEW_LIMIT_BOUNDS.list!.min}..${QUERY_VIEW_LIMIT_BOUNDS.list!.max}、case_detail ${QUERY_VIEW_LIMIT_BOUNDS.case_detail!.min}..${QUERY_VIEW_LIMIT_BOUNDS.case_detail!.max}、artifact ${QUERY_VIEW_LIMIT_BOUNDS.artifact!.min}..${QUERY_VIEW_LIMIT_BOUNDS.artifact!.max}）。`,
    }),
    cursor: Object.freeze({ type: 'string', description: '分页游标（workers/list/case_list）。' }),
    afterPostId: Object.freeze({ type: 'integer', minimum: 0, description: '增量拉取该 postId 后帖子（case_detail）。' }),
    includeActivity: Object.freeze({ type: 'boolean', description: '附带活跃计数（projects）。' }),
    includeWorkers: Object.freeze({ type: 'boolean', description: '附带实时能力目录（projects）。' }),
  }),
  additionalProperties: false,
});

export const STOP_TOOL_SCHEMA: CoreToolInputSchema = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    requestId: REQUEST_ID_PROP,
    runId: Object.freeze({ type: 'string', minLength: 1, description: '待停在途 Run ID（可配 caseId，互斥 workerId）。' }),
    workerId: Object.freeze({ type: 'string', minLength: 1, description: '精准停止的 Worker 实例（wrk-<uuid>，互斥 runId/caseId）。' }),
    caseId: Object.freeze({ type: 'string', minLength: 1, description: '待停房间/Case ID（互斥 workerId）。' }),
    expectedRevision: Object.freeze({ type: 'integer', minimum: 1, description: '可选乐观锁版本号。' }),
    reason: Object.freeze({ type: 'string', description: '可选停机原因。' }),
  }),
  oneOf: Object.freeze([
    Object.freeze({
      required: Object.freeze(['workerId']),
      not: Object.freeze({
        anyOf: Object.freeze([
          Object.freeze({ required: Object.freeze(['runId']) }),
          Object.freeze({ required: Object.freeze(['caseId']) }),
        ]),
      }),
    }),
    Object.freeze({
      anyOf: Object.freeze([
        Object.freeze({ required: Object.freeze(['runId']) }),
        Object.freeze({ required: Object.freeze(['caseId']) }),
      ]),
      not: Object.freeze({ required: Object.freeze(['workerId']) }),
    }),
  ]),
  additionalProperties: false,
});

export const WAIT_TOOL_SCHEMA: CoreToolInputSchema = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    mode: Object.freeze({ type: 'string', enum: ['any', 'all'], default: 'any', description: 'any 任一退出 pending 即返；all 全部退出才返。' }),
    timeoutSec: Object.freeze({ type: 'integer', minimum: 1, maximum: 600, default: 300, description: '等待超时秒数（1..600，默认 300）。' }),
    requestIds: Object.freeze({
      type: 'array',
      minItems: 1,
      maxItems: 64,
      items: Object.freeze({ type: 'string', minLength: 1, maxLength: 256 }),
      description: '按 requestId 列表追踪。',
    }),
    targets: Object.freeze({
      type: 'array',
      minItems: 1,
      maxItems: 64,
      description: '显式等待目标（run 按 runId，case 按 caseId/segment/waitId）。',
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

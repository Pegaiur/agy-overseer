// packages/protocol/src/tool-schemas.ts — 5 个无头核心 MCP 工具的 V6 单轨规范 JSON Schema（仅由 tools.ts 消费，严禁 UI 导入）

import { CONVERSATION_ID_PATTERN } from './conversation-id.ts';
import { CANONICAL_DRIVER_IDS } from './drivers.ts';
import { QUERY_VIEWS, QUERY_VIEW_LIMIT_BOUNDS } from './query-views.ts';

/** 外部写入口（dispatch / case(open) / submit_wait）共享的 conversationId Schema 片段（与运行时共享单源 pattern）。 */
export const CONVERSATION_ID_WRITE_SCHEMA = Object.freeze({
  type: 'string',
  pattern: CONVERSATION_ID_PATTERN,
  description: '可选调用方会话归属 ID（1–256 Unicode 码点、无内部空白与控制字符，仅作账本归属线索）。',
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
    description:
      '目标业务仓本地绝对路径或本地 file:// URI（与 projectId 互斥；多仓容器根下派具体业务仓必传，切勿把 query(projects) 历史列表首项当作当前仓）。',
  }),
  cwd: Object.freeze({
    type: 'string',
    description:
      '目标工作目录本地绝对路径或本地 file:// URI（与 projectId 互斥；可指向仓内子目录以确定相对检出偏移 cwdRel）。',
  }),
  workspacePath: Object.freeze({
    type: 'string',
    description: '协作房间兼容工作区本地绝对路径选择器（与 projectPath/cwd 等价，仅允许本地绝对路径或 file:// URI）。',
  }),
  targetPath: Object.freeze({
    type: 'string',
    description: '协作房间兼容目标本地绝对路径选择器（与 projectPath/cwd 等价，仅允许本地绝对路径或 file:// URI）。',
  }),
  projectId: Object.freeze({
    type: 'string',
    description: '已登记项目短 ID（与 projectPath/cwd 互斥；仅用于已登记项目精确复查或指定复用）。',
  }),
});

/** 顶层驱动运行模式覆盖字段（仅 dispatch 新建与按 workerId 续问允许；协作房间请在 members[i].mode 指定）。 */
export const DRIVER_MODE_FIELD_PROP = Object.freeze({
  type: 'string',
  minLength: 1,
  not: Object.freeze({ enum: Object.freeze(['any', 'all']) }),
  description:
    '可选驱动运行模式覆盖（如 agy-acp 的 auto/plan；严禁传入等待模式保留字 any/all 或与 workspace.mode 混淆；协作房间请在 members[i].mode 指定）。',
});

export const WORKSPACE_OPTION_SCHEMA = Object.freeze({
  type: 'object',
  description:
    '工作区执行模式配置（direct 原地 / worktree 经用户授权新建隔离树 / reuse 复挂既有 workspaceId；复挂坐标优先级：显式子目录 > 显式仓根 "." > 省略路径回落冻结坐标）。',
  properties: Object.freeze({
    mode: Object.freeze({
      type: 'string',
      enum: ['direct', 'worktree', 'reuse'],
      default: 'direct',
      description: '工作区模式：direct 原地执行，worktree 新建隔离树（须先获用户授权），reuse 复挂既有工作树。',
    }),
    workspaceId: Object.freeze({
      type: 'string',
      minLength: 1,
      description: 'mode="reuse" 时必填的既有工作区/工作树 ID。',
    }),
    scope: Object.freeze({
      type: 'array',
      items: Object.freeze({ type: 'string', minLength: 1 }),
      description: '相对路径白名单（仅裁剪交付 diff 与提示边界，不替代宿主文件系统权限）。',
    }),
  }),
  additionalProperties: false,
});

const REQUEST_ID_PROP = Object.freeze({
  type: 'string',
  minLength: 1,
  description: '全局唯一幂等请求号（禁止以 salon. 开头；断线重查凭据）。',
});

const WORKER_INSTANCE_ID_PROP = Object.freeze({
  type: 'string',
  minLength: 1,
  description:
    '运行期 Worker 实例 ID（格式 wrk-<uuid>，由 overseer_dispatch 返回或经 overseer_query(view:"workers") 发现；切勿与配置槽位 profile 混淆）。',
});

const KEEP_PROP = Object.freeze({
  type: 'boolean',
  description:
    '是否持久留存 Worker 会话（显式查询/调研推荐先查 workers 复用本会话同仓只读空闲 access:"read" 实例，无则传 true 建无预算池常驻席供房外续问与借入进房；新建默认 false 仅宜用于一次性任务，干净完成后自动退役保工件；按 workerId 续问时省略表示不退役、传 false 表示本轮干净完成后退役，协商借用他窗实例禁擅传 false）。',
});

const SOURCES_PROP = Object.freeze({
  type: 'array',
  minItems: 1,
  maxItems: 8,
  description:
    '1–8 项跨案多源确定性交接清单（与 sourceRunId / sourceMode 互斥）：每项三选一指定 { caseId, label? }（仅已停靠同检出 Case，首次受理即冻结）、{ runId, mode?, label? } 或 { postId, label? }；verify_loop 下固定仅生产席消费，非 verify_loop 由参与席消费，深度 1 ask_reply 不继承；单件上限 64 KiB、本轮必需工件去重合计上限 128 KiB。',
  items: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      caseId: Object.freeze({
        type: 'string',
        minLength: 1,
        maxLength: 128,
        description: '同检出已停靠上游 Case/Worker ID（与 runId / postId 互斥）。',
      }),
      runId: Object.freeze({
        type: 'string',
        minLength: 1,
        maxLength: 128,
        description: '同检出非盲上游 Run ID（与 caseId / postId 互斥；可配 mode="default"|"changes"）。',
      }),
      mode: Object.freeze({
        type: 'string',
        enum: ['default', 'changes'],
        description: '仅与 runId 配合使用：default 交接完整归档报告，changes 交接 worktree 冻结变更。',
      }),
      postId: Object.freeze({
        type: 'integer',
        minimum: 1,
        description: '同检出非盲上游帖子 ID（与 caseId / runId 互斥）。',
      }),
      label: Object.freeze({
        type: 'string',
        minLength: 1,
        maxLength: 128,
        description: '可选来源展示标签（1–128 字符）。',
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
    description: '任务简报（含目标、验收标准与输出骨架）。',
  }),
  requestId: REQUEST_ID_PROP,
  title: Object.freeze({
    type: 'string',
    minLength: 1,
    description: '短标题（用于看板与会话展示，盲审轮不透出给 Worker）。',
  }),
  ephemeral: Object.freeze({
    type: 'boolean',
    description:
      '仅 codex-gpt 生效（ephemeral:true 与 threadId / keep:true 互斥，ephemeral:false 可同传）；单发默认 true，keep:true 持久 Worker 默认持久且禁传 true。',
  }),
  threadId: Object.freeze({
    type: 'string',
    minLength: 1,
    description: 'Codex 持久续聊线程 ID（与 ephemeral=true 互斥）。',
  }),
  entryPaths: Object.freeze({
    type: 'array',
    items: Object.freeze({ type: 'string' }),
    description: '0–16 条仓内相对必读入口路径（纯路径指针瘦身简报，不读文件内容、不扩 scope）。',
  }),
  imagePaths: Object.freeze({
    type: 'array',
    items: Object.freeze({ type: 'string' }),
    description:
      '0–4 张本地 PNG/JPEG 图片路径（按实探能力投递：单发或主流程参与席全不支持时 Fail-Closed 拒收；多席混排至少 1 席支持时，支持席收图片附件、不支持席自动剥离并收到 [未附图片附件说明]）。',
  }),
  scope: Object.freeze({
    type: 'array',
    items: Object.freeze({ type: 'string' }),
    description: '相对路径关注范围列表（worktree 交付按 scope 裁剪 diff 并披露 outOfScope）。',
  }),
  sourceRunId: Object.freeze({
    type: 'string',
    minLength: 1,
    description:
      '同检出非盲上游 Run ID，用于交接上游报告（sourceMode="default"）或隔离 worktree 冻结变更（sourceMode="changes"）；独立盲审避免传入带作者结论的上游报告。',
  }),
  sourceMode: Object.freeze({
    type: 'string',
    enum: ['default', 'changes'],
    description:
      '配合 sourceRunId 使用：default 交接上游报告摘录，changes 仅交接 worktree 冻结变更清单与 diff（不附作者报告，且必配 sourceRunId）。',
  }),
  sources: SOURCES_PROP,
  isolation: Object.freeze({
    type: 'string',
    enum: ['direct', 'worktree'],
    description: '工作区隔离简写（direct 原地 / worktree 新建隔离树；与 workspace.mode 冲突时拒收）。',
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
    description:
      'Worker 配置槽位（worker/heavy-worker/agy-expert/gpt-expert/custom-*，优先按 query(projects, includeWorkers:true) 实时目录选择，切勿与运行期 workerId 混淆）。',
  }),
  adapter: Object.freeze({
    type: 'string',
    enum: DRIVER_ADAPTER_ENUM,
    description: '显式驱动适配器（缺省随 profile 配置槽位解析）。',
  }),
  purpose: Object.freeze({
    type: 'string',
    minLength: 1,
    description: '任务目的（research/review/consult 为只读，implement 为写改动；注意 profile:"worker" 查代码须显式传 research，否则默认可写）。',
  }),
  keep: KEEP_PROP,
  model: Object.freeze({ type: 'string', minLength: 1, description: '可选模型覆盖（缺省沿用槽位或驱动默认）。' }),
  thoughtLevel: Object.freeze({ type: 'string', minLength: 1, description: '可选思考强度/推理档位覆盖。' }),
  mode: DRIVER_MODE_FIELD_PROP,
  resumeSessionId: Object.freeze({
    type: 'string',
    minLength: 1,
    description: 'ACP 既有会话 ID（仅走 session/resume，失败不降级 session/new）。',
  }),
  sessionId: Object.freeze({
    type: 'string',
    minLength: 1,
    description: 'ACP 会话 ID 别名（与 resumeSessionId 等价）。',
  }),
  keepSessionDir: Object.freeze({ type: 'boolean', description: '是否保留 ACP 会话目录。' }),
  sessionKey: Object.freeze({ type: 'string', minLength: 1, description: '显式会话互斥资源键。' }),
  memoryKey: Object.freeze({ type: 'string', minLength: 1, description: '显式逻辑记忆互斥资源键。' }),
  memoryScope: Object.freeze({
    type: ['string', 'null'],
    description: 'Hermes 逻辑记忆隔离域（run/case/project/worker）。',
  }),
  hermesHome: Object.freeze({ type: 'string', minLength: 1, description: '可选 Hermes CLI 主目录覆盖路径。' }),
});

/** overseer_dispatch 按 workerId 房外续问共享属性（与 submit_wait 对应分支同源）。 */
export const DISPATCH_CONTINUE_PROPERTIES = Object.freeze({
  workerId: WORKER_INSTANCE_ID_PROP,
  brief: Object.freeze({
    type: 'string',
    minLength: 1,
    description: '本轮房外续问指令（沿原 Worker 连续会话链投递，优先 delta、冷启回退 full；续问分支仅传 workerId 与本轮增量参数，禁传 projectPath/profile）。',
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
        action: Object.freeze({ const: 'retire', description: '退役指定空闲且未借入房间的持久 Worker 并清理其持久会话目录（保留全部产物与账本）。' }),
        requestId: REQUEST_ID_PROP,
        workerId: WORKER_INSTANCE_ID_PROP,
        reason: Object.freeze({ type: 'string', description: '可选退役原因说明（省略默认 manual_retire）。' }),
      }),
      required: Object.freeze(['action', 'requestId', 'workerId']),
      additionalProperties: false,
    }),
    // 4. 房内房外统一释放 Run 占位
    Object.freeze({
      type: 'object',
      properties: Object.freeze({
        action: Object.freeze({ const: 'release', description: '房内房外统一释放已停稳的未释放 Run（如 unknown）占位，无需 caseId/expectedRevision/confirmedStopped。' }),
        requestId: REQUEST_ID_PROP,
        runId: Object.freeze({ type: 'string', minLength: 1, description: '待释放的已停稳非在途 Run ID（须先人工核实底层进程彻底停稳）。' }),
        reason: Object.freeze({ type: 'string', description: '可选释放原因说明。' }),
        note: Object.freeze({ type: 'string', description: '可选人工核查备注说明。' }),
      }),
      required: Object.freeze(['action', 'requestId', 'runId']),
      additionalProperties: false,
    }),
  ]),
});

export const CASE_MEMBER_SCHEMA = Object.freeze({
  type: 'object',
  description: 'V6 协作房间席位定义（内联新建传 profile/adapter，借入持久 Worker 传 workerId/borrowWorkerId；严禁混淆配置槽位与运行期实例）。',
  properties: Object.freeze({
    id: Object.freeze({ type: 'string', minLength: 1, maxLength: 64, description: '房内席位唯一 ID（同房不可重复且禁复用已移除 ID，用于引用与 ask_peer 目标）。' }),
    alias: Object.freeze({ type: 'string', minLength: 1, maxLength: 32, description: '可选展示别名。' }),
    role: Object.freeze({
      type: 'string',
      enum: ['worker', 'author', 'reviewer', 'peer', 'advisor', 'expert'],
      description:
        '成员角色：verify_loop 使用 author(写)/reviewer(盲审)；round_robin 中 peer/expert 为正席参与轮转与收敛计票，存在非顾问正席时 advisor/read 为待命顾问（仅答回合末或轮内 ask_peer；全顾问则全员参与）。',
    }),
    access: Object.freeze({ type: 'string', enum: ['read', 'write'], description: '成员读写权限（read 只读 / write 仅限 verify_loop 写席；借入持久 Worker 首波限只读）。' }),
    purpose: Object.freeze({
      type: 'string',
      minLength: 1,
      description:
        '成员任务目的（research/review/consult/implement）；省略 access 时内联席 role="author" 或 purpose="implement" 为 write，其余为 read（verify_loop 首轮生产席恒为 write/implement，不因 purpose="research" 变只读）；省略 purpose 时内联席按 role 默认（author→implement、reviewer→review、expert→research、其余→consult）；借入席首波恒只读，省略 purpose 时 advisor 默认 consult、其余角色沿用原 Worker purpose。',
    }),
    profile: Object.freeze({ type: 'string', minLength: 1, description: '内联席 Worker 配置槽位（worker/heavy-worker/agy-expert/gpt-expert/custom-*）。' }),
    adapter: Object.freeze({ type: 'string', enum: DRIVER_ADAPTER_ENUM, description: '内联席显式驱动适配器（缺省随 profile 槽位解析）。' }),
    workerId: Object.freeze({
      type: 'string',
      minLength: 1,
      description: '借入既有空闲持久 Worker 实例 ID（仅指 wrk-<uuid> 实例，切勿传配置槽位名；首波限只读非盲席或回合末 ask_peer 顾问）。',
    }),
    borrowWorkerId: Object.freeze({
      type: 'string',
      minLength: 1,
      description: '显式借入既有空闲持久 Worker 实例 ID（与 workerId 等价，仅指 wrk-<uuid> 实例）。',
    }),
    canAsk: Object.freeze({
      description:
        '允许该成员经 ask_peer 发起只读问询的目标范围（true 允许全部可问成员、false 禁止、或显式目标 memberId 白名单数组；省略时仅 round_robin 默认可问其余席位，非 round_robin 房间提问席须在 open.members 或 step.addMembers 显式配置 canAsk；调席时按最终名册动态重解析）。',
      anyOf: Object.freeze([
        Object.freeze({ type: 'boolean' }),
        Object.freeze({ type: 'array', items: Object.freeze({ type: 'string', minLength: 1 }) }),
      ]),
    }),
    inlinePeer: Object.freeze({
      type: 'boolean',
      description: '是否允许该内联席在满足实探能力时启用轮内 ovsr-peer/ask_peer 直连（借入持久 Worker 首波固定走回合末 ask_peer）。',
    }),
    model: Object.freeze({ type: 'string', minLength: 1, description: '成员级模型覆盖。' }),
    thoughtLevel: Object.freeze({ type: 'string', minLength: 1, description: '成员级思考强度覆盖。' }),
    mode: Object.freeze({ type: 'string', minLength: 1, description: '成员级驱动运行模式覆盖。' }),
    ephemeral: Object.freeze({ type: 'boolean', description: '成员级 Codex 临时会话开关（仅 codex-gpt 内联席生效）。' }),
    threadId: Object.freeze({ type: 'string', minLength: 1, maxLength: 128, description: '成员级 Codex 续聊线程 ID（与 ephemeral=true 互斥）。' }),
    sessionKey: Object.freeze({ type: 'string', minLength: 1, maxLength: 256, description: '成员级显式会话互斥资源键。' }),
    memoryKey: Object.freeze({ type: 'string', minLength: 1, maxLength: 256, description: '成员级显式逻辑记忆互斥资源键。' }),
    memoryScope: Object.freeze({ type: ['string', 'null'], description: '成员级 Hermes 逻辑记忆隔离域（run/case/project/worker，独立盲审强制 run）。' }),
    hermesHome: Object.freeze({ type: 'string', minLength: 1, description: '成员级可选 Hermes CLI 主目录覆盖路径。' }),
  }),
  additionalProperties: false,
});

/** overseer_case(open) 与 submit_wait(case open) 共用的完整属性片段。 */
export const CASE_OPEN_PROPERTIES = Object.freeze({
  action: Object.freeze({ const: 'open', description: '新建并启动 V6 协作房间（省略 policy 为默认一次收集，可选 round_robin 或 verify_loop）。' }),
  ...SHARED_RUN_INPUT_PROPERTIES,
  members: Object.freeze({
    type: 'array',
    minItems: 1,
    maxItems: 8,
    items: CASE_MEMBER_SCHEMA,
    description: '1–8 名协作成员配置（支持内联 profile/adapter 与借入空闲持久 workerId）。',
  }),
  policy: Object.freeze({
    type: 'string',
    enum: ['round_robin', 'verify_loop'],
    description: '协作循环策略：省略为默认一次收集（可配 blind:true 独立盲审）；round_robin 为异构轮转收敛；verify_loop 为写审闭环（author 写 + 强制盲审 reviewer）。',
  }),
  blind: Object.freeze({
    type: 'boolean',
    description: '是否启用首轮盲审/盲写隔离（默认收集默认 false，round_robin 默认 true，verify_loop 评审恒为 true；借入持久 Worker 禁止进入正式盲审席）。',
  }),
  end: Object.freeze({
    type: 'string',
    enum: ['unanimous', 'explicit'],
    description: 'round_robin 收敛条件：默认 unanimous（同公开轮参与席全员显式 complete 收敛），explicit 为任一参与席显式 complete 收敛。',
  }),
  maxRounds: Object.freeze({
    type: ['integer', 'null'],
    minimum: 1,
    maximum: 32,
    description: 'round_robin 公开轮转上限（可选 1..32，null 表示不设固定轮次上限，仍受 maxRuns 预算约束）。',
  }),
  maxReworks: Object.freeze({
    type: 'integer',
    minimum: 0,
    maximum: 16,
    description: 'verify_loop 自动返工次数上限（默认 0，需自动返工时显式传 >0）。',
  }),
  maxRuns: Object.freeze({
    type: 'integer',
    minimum: 1,
    maximum: 64,
    description: '协作房间最大运行预算（1..64）。',
  }),
  peerMode: Object.freeze({
    type: 'string',
    enum: ['inline', 'end_turn'],
    description:
      '成员互通模式（默认 inline）：inline 对内联席按实探能力启用轮内 ovsr-peer/ask_peer，借入持久顾问自动走回合末 ovsr-action: ask_peer；end_turn 强制全员走回合末动作。',
  }),
  projectPath: WORKSPACE_SELECTOR_FIELD_PROPS.projectPath,
  cwd: WORKSPACE_SELECTOR_FIELD_PROPS.cwd,
  projectId: WORKSPACE_SELECTOR_FIELD_PROPS.projectId,
  targetPath: WORKSPACE_SELECTOR_FIELD_PROPS.targetPath,
  workspacePath: WORKSPACE_SELECTOR_FIELD_PROPS.workspacePath,
});

/** overseer_case(step) 与 submit_wait(case step) 共用的单事务推进属性片段。 */
export const CASE_STEP_PROPERTIES = Object.freeze({
  action: Object.freeze({ const: 'step', description: '在 waiting 房间单事务执行调席、局部公开盲卷、补预算或推进下一执行段。' }),
  requestId: REQUEST_ID_PROP,
  caseId: Object.freeze({ type: 'string', minLength: 1, description: '目标 V6 协作房间 ID。' }),
  expectedRevision: Object.freeze({ type: 'integer', minimum: 1, description: '乐观锁版本号（取终核回执或刷新 case_status.revision）。' }),
  addMembers: Object.freeze({
    type: 'array',
    minItems: 1,
    maxItems: 8,
    items: CASE_MEMBER_SCHEMA,
    description: '可选新增成员列表（支持内联席或借入空闲常驻 workerId 当公开只读席/advisor 免带话；禁止复用本房已移除 memberId）。',
  }),
  removeMembers: Object.freeze({
    type: 'array',
    minItems: 1,
    maxItems: 8,
    items: Object.freeze({ type: 'string', minLength: 1 }),
    description: '可选移出席位 ID 列表（移出借入持久 Worker 时原子归还租约、不删其持久目录）。',
  }),
  extraRuns: Object.freeze({
    type: 'integer',
    minimum: 0,
    maximum: 32,
    description: '可选追加运行预算（0..32；verify_loop 写后预算耗尽时补预算自动直评 current_v 不重复写）。',
  }),
  publish: Object.freeze({
    type: 'boolean',
    description: '是否对当前未公开盲审 Q 执行唯一 gather 广播（局部公开要求 >=1 有效回复，已公开 Q 禁止二次 publish）。',
  }),
  blind: Object.freeze({
    type: 'boolean',
    description: '是否新开独立盲审征询 Q（禁与 next="retry"|"rework" 冲突，且按调席后最终目标集核验零借入持久 Worker）。',
  }),
  next: Object.freeze({
    type: 'string',
    enum: ['continue', 'retry', 'review', 'rework'],
    description: '显式推进方向：continue 公开推进/缺卷原 Q 补跑、retry 重试当前写阶段、review 新开盲审、rework 仅 verify_loop 原树返工。',
  }),
  message: Object.freeze({
    type: 'string',
    minLength: 1,
    maxLength: 16384,
    description: '可选协调者补充指令正文（1–16,384 字符；缺卷原 Q 补跑禁注新 message；round_robin 附非空 message 自动清本轮旧票）。',
  }),
  targetMembers: Object.freeze({
    type: 'array',
    minItems: 1,
    maxItems: 8,
    items: Object.freeze({ type: 'string', minLength: 1 }),
    description: '可选定向唤醒的房内席位 ID 列表（1–8 项）。',
  }),
  reason: Object.freeze({
    type: 'string',
    description: '可选推进原因说明（补充指令正文请填 message）。',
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
        action: Object.freeze({ const: 'close', description: '核验全房零未释放 Run 占位后原子归还借入持久 Worker 并关闭房间（兼支持历史 V5 Case 闭案）。' }),
        requestId: REQUEST_ID_PROP,
        caseId: Object.freeze({ type: 'string', minLength: 1, description: '待关闭的协作房间或历史 V5 Case ID。' }),
        expectedRevision: CASE_STEP_PROPERTIES.expectedRevision,
        reason: Object.freeze({
          type: 'string',
          description: '可选闭案原因短令牌（1–128 字符、无内部空白与控制字符，如 manual_close、review_complete；自然语言总结请写入 summary）。',
        }),
        summary: Object.freeze({
          type: 'string',
          description: '可选自然语言闭案总结与交付结论说明（记录于控制回执与闭案帖子中）。',
        }),
      }),
      required: Object.freeze(['action', 'requestId', 'caseId', 'expectedRevision']),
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
      description:
        '查询视图（默认 projects，共 11 视图含 workers）。注意：projects 返回的是历史登记项目列表（非当前工作区，切勿把历史首项误当当前仓），可配 includeWorkers:true 读取实时能力目录，用 workers 视图发现空闲持久 workerId。',
    }),
    projectPath: Object.freeze({
      type: 'string',
      description: '按目标业务仓本地绝对路径或 file:// URI 筛选（适用视图：projects / workers / list / case_list，与 projectId 互斥）。',
    }),
    projectId: Object.freeze({ type: 'string', description: '按已登记项目短 ID 筛选（适用视图：projects / workers / list / case_list，与 projectPath 互斥）。' }),
    projection: PROJECTION_ENUM,
    detail: PROJECTION_ENUM,
    requestId: Object.freeze({ type: 'string', description: '幂等请求号（适用视图：request）。' }),
    runId: Object.freeze({ type: 'string', description: '运行 ID（适用视图：status / detail / reconcile / artifact）。' }),
    postId: Object.freeze({ type: 'integer', minimum: 1, description: '帖子 ID（适用视图：artifact，与 runId 二选一）。' }),
    caseId: Object.freeze({ type: 'string', description: '协作 Case/Worker ID（适用视图：case_status / case_detail / list）。' }),
    conversationId: Object.freeze({ type: 'string', description: '按建案归属对话 ID 筛选（适用视图：workers / list / case_list；仅作账本归属线索，不代表写锁授权）。' }),
    adapter: Object.freeze({ type: 'string', enum: DRIVER_ADAPTER_ENUM, description: '按驱动适配器筛选（适用视图：workers / list）。' }),
    status: Object.freeze({ type: 'string', enum: ['starting', 'running', 'stopping', 'completed', 'blocked', 'failed', 'cancelled', 'unknown'], description: '按运行状态筛选（适用视图：list）。' }),
    state: Object.freeze({
      type: 'string',
      enum: ['running', 'waiting', 'closed', 'idle', 'busy', 'unresolved', 'retired'],
      description: '按状态筛选（case_list 支持 Case 3 态 running/waiting/closed；workers 支持 Worker 4 态 idle/busy/unresolved/retired）。',
    }),
    keep: Object.freeze({
      type: 'boolean',
      description: '按是否持久留存筛选运行期 Worker（适用视图：workers）。',
    }),
    leased: Object.freeze({
      type: 'boolean',
      description: '按是否已借入协作房间筛选运行期 Worker（适用视图：workers）。',
    }),
    template: Object.freeze({ type: 'string', enum: ['single', 'consult', 'review_loop', 'salon'], description: '按底层模板筛选（适用视图：case_list）。' }),
    threadId: Object.freeze({ type: 'string', description: '按持久 Codex 线程 ID 筛选（适用视图：list）。' }),
    kind: Object.freeze({ type: 'string', enum: ['report', 'diff'], description: '产物类型（适用视图：artifact，默认 report）。' }),
    offset: Object.freeze({ type: 'integer', minimum: 0, description: '产物 UTF-8 字节偏移量（适用视图：artifact）。' }),
    limit: Object.freeze({
      type: 'integer',
      minimum: QUERY_LIMIT_OVERALL_MIN,
      maximum: QUERY_LIMIT_OVERALL_MAX,
      description: `返回条数或字节上限（适用视图：workers/list/case_list ${QUERY_VIEW_LIMIT_BOUNDS.list!.min}..${QUERY_VIEW_LIMIT_BOUNDS.list!.max}、case_detail ${QUERY_VIEW_LIMIT_BOUNDS.case_detail!.min}..${QUERY_VIEW_LIMIT_BOUNDS.case_detail!.max}、artifact ${QUERY_VIEW_LIMIT_BOUNDS.artifact!.min}..${QUERY_VIEW_LIMIT_BOUNDS.artifact!.max}）。`,
    }),
    cursor: Object.freeze({ type: 'string', description: '键集分页游标（适用视图：workers / list / case_list）。' }),
    afterPostId: Object.freeze({ type: 'integer', minimum: 0, description: '增量拉取该 postId 之后的帖子（适用视图：case_detail）。' }),
    includeActivity: Object.freeze({ type: 'boolean', description: '是否附带活跃运行/Case/工作树计数（适用视图：projects）。' }),
    includeWorkers: Object.freeze({ type: 'boolean', description: '是否附带 workers.json 实时能力目录快照（适用视图：projects）。' }),
  }),
  additionalProperties: false,
});

export const STOP_TOOL_SCHEMA: CoreToolInputSchema = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    requestId: REQUEST_ID_PROP,
    runId: Object.freeze({ type: 'string', minLength: 1, description: '待停止的在途 Run ID（可与 caseId 组合，与 workerId 互斥）。' }),
    workerId: Object.freeze({ type: 'string', minLength: 1, description: '待精准停止的运行期 Worker 实例 ID（wrk-<uuid>，仅停该 Worker 当前在途 Run，不波及同房其他成员；与 runId/caseId 互斥）。' }),
    caseId: Object.freeze({ type: 'string', minLength: 1, description: '待停止的协作房间或历史 Case ID（停稳全房在途 Run；与 workerId 互斥）。' }),
    expectedRevision: Object.freeze({ type: 'integer', minimum: 1, description: '可选乐观锁版本号。' }),
    reason: Object.freeze({ type: 'string', description: '可选停机原因说明。' }),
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
    mode: Object.freeze({ type: 'string', enum: ['any', 'all'], default: 'any', description: '多目标收敛条件：any 任一退出 pending 即返，all 全部退出 pending 才返。' }),
    timeoutSec: Object.freeze({ type: 'integer', minimum: 1, maximum: 600, default: 300, description: '阻塞等待超时秒数（1..600，默认 300）。' }),
    requestIds: Object.freeze({
      type: 'array',
      minItems: 1,
      maxItems: 64,
      items: Object.freeze({ type: 'string', minLength: 1, maxLength: 256 }),
      description: '按幂等 requestId 列表追踪（独立 Worker 自动追踪 runId，协作房间自动追踪 <caseId>.s<segment>）。',
    }),
    targets: Object.freeze({
      type: 'array',
      minItems: 1,
      maxItems: 64,
      description: '显式等待目标列表（kind="run" 按 runId 追踪，kind="case" 按 caseId 与可选 segment/waitId 追踪）。',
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

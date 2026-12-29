// packages/protocol/src/tool-schemas.ts — 5 个无头核心 MCP 工具的规范 JSON Schema（仅由 tools.ts 消费，严禁 UI 导入）

import { CONVERSATION_ID_PATTERN } from './conversation-id.ts';
import { CANONICAL_DRIVER_IDS } from './drivers.ts';
import { QUERY_VIEWS, QUERY_VIEW_LIMIT_BOUNDS } from './query-views.ts';

/** 外部写入口（dispatch / case(start) / submit_wait）共享的 conversationId Schema 片段（与运行时共享单源 pattern）。 */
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

/** 工作区路径与项目选择器共享字段（dispatch / case / submit_wait 单源防漂移）。 */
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
    description: 'Case 兼容工作区本地绝对路径选择器（与 projectPath/cwd 等价，仅允许本地绝对路径或 file:// URI）。',
  }),
  targetPath: Object.freeze({
    type: 'string',
    description: 'Case 兼容目标本地绝对路径选择器（与 projectPath/cwd 等价，仅允许本地绝对路径或 file:// URI）。',
  }),
  projectId: Object.freeze({
    type: 'string',
    description: '已登记项目短 ID（与 projectPath/cwd 互斥；仅用于已登记项目精确复查或指定复用）。',
  }),
});

/** 顶层驱动运行模式覆盖字段（dispatch / 无 members 单发 case(start) / submit_wait 对应分支单源共享）。 */
export const DRIVER_MODE_FIELD_PROP = Object.freeze({
  type: 'string',
  minLength: 1,
  not: Object.freeze({ enum: Object.freeze(['any', 'all']) }),
  description:
    '可选驱动运行模式覆盖（如 agy-acp 的 auto/plan；仅单发无 members 时允许，严禁传入等待模式保留字 any/all 或与 workspace.mode 混淆；含 members 时请在 members[i].mode 指定）。',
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

/** dispatch / case(start) / submit_wait 共用的执行与输入交接字段描述（消除三入口漂移）。 */
export const SHARED_RUN_INPUT_PROPERTIES = Object.freeze({
  brief: Object.freeze({ type: 'string', minLength: 1, description: '任务简报（含目标、验收标准与输出骨架；单发与 prompt 二选一）。' }),
  requestId: Object.freeze({ type: 'string', minLength: 1, description: '全局唯一幂等请求号（禁止以 salon. 开头；断线重查凭据）。' }),
  profile: Object.freeze({ type: 'string', description: 'Worker 预设槽位（worker/heavy-worker/agy-expert/gpt-expert/custom-*，与 workerId 等价）。' }),
  workerId: Object.freeze({ type: 'string', description: 'Worker 预设槽位（与 profile 等价，优先按 query(projects, includeWorkers:true) 实时目录选择）。' }),
  purpose: Object.freeze({ type: 'string', description: '任务目的（research/review/consult 为只读，implement 为写改动）。' }),
  title: Object.freeze({ type: 'string', description: '短标题（用于看板与会话展示，盲审轮不透出给 Worker）。' }),
  retention: Object.freeze({
    type: 'string',
    enum: ['close', 'standby'],
    description:
      '可选单席只读查询席留席策略（缺省 close 完成后闭案；standby 仅限 template="single" 且只读 access="read"、非 worktree 且生效驱动为 agy-acp/codex-gpt 且未传 ephemeral:true 时可用，默认 maxRuns=16，有效完成后落 waiting/converged/standby_ready 保留会话供多轮 delta 续问，阶段结束显式 close；越权入参 Fail-Closed 拒收，严禁静默降级）。',
  }),
  ephemeral: Object.freeze({
    type: 'boolean',
    description:
      '仅 codex-gpt 生效（ephemeral:true 与 threadId 互斥，ephemeral:false 可同传）；普通 single（retention:"close"）与非盲 consult 默认 true，retention:"standby" 默认持久（false 且禁传 true），持久续聊或 reconcile 传 false。',
  }),
  threadId: Object.freeze({ type: 'string', description: 'Codex 持久续聊线程 ID（与 ephemeral=true 互斥）。' }),
  memoryScope: Object.freeze({ type: ['string', 'null'], description: 'Hermes 逻辑记忆隔离域（run/case/project/worker，独立盲审强制 run）。' }),
  hermesHome: Object.freeze({ type: 'string', description: '可选 Hermes CLI 主目录覆盖路径。' }),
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
    description:
      '同检出非盲上游 Run ID，用于交接上游报告（sourceMode="default"）或隔离 worktree 冻结变更（sourceMode="changes"）；独立盲审避免传入带作者结论的上游报告。',
  }),
  sourceMode: Object.freeze({
    type: 'string',
    enum: ['default', 'changes'],
    description:
      '配合 sourceRunId 使用：default 交接上游报告摘录，changes 仅交接 worktree 冻结变更清单与 diff（不附作者报告，且必配 sourceRunId）。',
  }),
  sources: Object.freeze({
    type: 'array',
    minItems: 1,
    maxItems: 8,
    description:
      '1–8 项跨案多源确定性交接清单（与 sourceRunId / sourceMode 互斥，Phase 1 不开放 audience）：每项三选一指定 { caseId, label? }（仅已停靠同检出 Case，首次受理即冻结展开结果供同号重放复用）、{ runId, mode?, label? } 或 { postId, label? }；review_loop 下固定仅生产席消费，非 review_loop 由参与席消费，深度 1 ask_reply 不继承；单件上限 64 KiB、本轮必需工件去重合计上限 128 KiB，缺档/未公开盲卷/越界/超限在建树与占锁前 Fail-Closed 拒收。',
    items: Object.freeze({
      type: 'object',
      properties: Object.freeze({
        caseId: Object.freeze({
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: '同检出已停靠上游 Case ID（与 runId / postId 互斥；salon 展开收敛公开轮参与席发言，盲审展开 gather.replyPostIds，single/写交付展开最新有效交付）。',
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
  }),
  isolation: Object.freeze({
    type: 'string',
    enum: ['direct', 'worktree'],
    description: '工作区隔离简写（direct 原地 / worktree 新建隔离树；与 workspace.mode 冲突时拒收）。',
  }),
  workspace: WORKSPACE_OPTION_SCHEMA,
  resumeSessionId: Object.freeze({ type: 'string', description: 'ACP 既有会话 ID（仅走 session/resume，失败不降级 session/new）。' }),
  sessionId: Object.freeze({ type: 'string', description: 'ACP 会话 ID 别名（与 resumeSessionId 等价）。' }),
  keepSessionDir: Object.freeze({ type: 'boolean', description: '是否保留 ACP 会话目录。' }),
  model: Object.freeze({ type: 'string', description: '可选模型覆盖（缺省沿用槽位或驱动默认）。' }),
  thoughtLevel: Object.freeze({ type: 'string', description: '可选思考强度/推理档位覆盖。' }),
  sessionKey: Object.freeze({ type: 'string', description: '显式会话互斥资源键。' }),
  memoryKey: Object.freeze({ type: 'string', description: '显式逻辑记忆互斥资源键。' }),
  actorSubject: Object.freeze({ type: 'string', description: '可选调用主体标识。' }),
  conversationId: CONVERSATION_ID_WRITE_SCHEMA,
});

export const CASE_MEMBER_SCHEMA = Object.freeze({
  type: 'object',
  description: '多成员协作席位定义（按角色、读写权限、驱动/槽位与问询白名单配置）。',
  properties: Object.freeze({
    id: Object.freeze({ type: 'string', minLength: 1, maxLength: 64, description: '成员唯一 ID（同案不可重复，用于引用与 ask_peer 目标）。' }),
    alias: Object.freeze({ type: 'string', minLength: 1, maxLength: 32, description: '可选展示别名。' }),
    role: Object.freeze({
      type: 'string',
      enum: ['worker', 'author', 'reviewer', 'peer', 'advisor', 'expert'],
      description:
        '成员角色：author(写)/reviewer(盲审) 用于 review_loop；salon 中 peer/expert 为正席参与轮转与收敛计票，存在非顾问正席时 advisor/read 为待命顾问（不参与正席轮转与计票、仅响应正席经 ask_peer 按需问询；全顾问 salon 全员纳入参与席）。',
    }),
    access: Object.freeze({ type: 'string', enum: ['read', 'write'], description: '成员读写权限（read 只读 / write 可改动工作区）。' }),
    purpose: Object.freeze({ type: 'string', minLength: 1, description: '成员任务目的（research/review/consult/implement）。' }),
    adapter: Object.freeze({ type: 'string', enum: DRIVER_ADAPTER_ENUM, description: '显式驱动适配器（缺省随 workerId/profile 槽位解析）。' }),
    profile: Object.freeze({ type: 'string', minLength: 1, description: 'Worker 预设槽位（与 workerId 等价）。' }),
    workerId: Object.freeze({ type: 'string', minLength: 1, description: 'Worker 预设槽位（优先从实时目录选择可用槽位）。' }),
    ephemeral: Object.freeze({ type: 'boolean', description: '成员级 Codex 临时会话开关（仅 codex-gpt 生效）。' }),
    ephemeralTriState: Object.freeze({ type: 'string', enum: ['ephemeral', 'persistent', 'unspecified'] }),
    threadId: Object.freeze({ type: 'string', minLength: 1, maxLength: 128, description: '成员级 Codex 续聊线程 ID。' }),
    inlinePeer: Object.freeze({ type: 'boolean', description: '是否允许该成员在满足实探有效能力时启用轮内 ovsr-peer/ask_peer 直连。' }),
    model: Object.freeze({ type: 'string', minLength: 1, description: '成员级模型覆盖。' }),
    thoughtLevel: Object.freeze({ type: 'string', minLength: 1, description: '成员级思考强度覆盖。' }),
    mode: Object.freeze({ type: 'string', minLength: 1, description: '成员级驱动模式覆盖。' }),
    resumeSessionId: Object.freeze({ type: 'string', minLength: 1 }),
    sessionId: Object.freeze({ type: 'string', minLength: 1 }),
    memoryScope: Object.freeze({ type: ['string', 'null'] }),
    memoryKey: Object.freeze({ type: 'string', minLength: 1, maxLength: 256 }),
    sessionKey: Object.freeze({ type: 'string', minLength: 1, maxLength: 256 }),
    hermesHome: Object.freeze({ type: 'string', minLength: 1 }),
    canAsk: Object.freeze({
      description: '允许该成员经 ask_peer 发起只读问询的目标范围（true 允许全部可问成员、false 禁止、或显式目标 memberId 白名单数组）。',
      anyOf: Object.freeze([
        Object.freeze({ type: 'boolean' }),
        Object.freeze({ type: 'array', items: Object.freeze({ type: 'string', minLength: 1 }) }),
      ]),
    }),
    canHandover: Object.freeze({
      description: '允许该成员经 handover 移交执行权的目标范围（布尔或目标 memberId 数组，严禁只读升写）。',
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
    ...SHARED_RUN_INPUT_PROPERTIES,
    prompt: Object.freeze({ type: 'string', minLength: 1, description: '任务提示词（v4.3 兼容别名，与 brief 二选一）。' }),
    adapter: Object.freeze({ type: 'string', enum: DRIVER_ADAPTER_ENUM, description: '显式驱动适配器（缺省随 workerId/profile 槽位解析）。' }),
    projectPath: WORKSPACE_SELECTOR_FIELD_PROPS.projectPath,
    cwd: WORKSPACE_SELECTOR_FIELD_PROPS.cwd,
    projectId: WORKSPACE_SELECTOR_FIELD_PROPS.projectId,
    mode: DRIVER_MODE_FIELD_PROP,
    maxRuns: Object.freeze({ type: 'integer', minimum: 1, maximum: 64, description: '本次单发 Case 最大运行预算（1..64）。' }),
  }),
  anyOf: Object.freeze([
    Object.freeze({ required: Object.freeze(['brief']) }),
    Object.freeze({ required: Object.freeze(['prompt']) }),
  ]),
  additionalProperties: false,
});

/** case(start) 与 submit_wait(case start) 共用的多成员协作配置属性片段（防止枚举与范围漂移）。 */
export const CASE_START_COLLAB_PROPERTIES = Object.freeze({
  template: Object.freeze({
    type: 'string',
    enum: ['single', 'consult', 'review_loop', 'salon'],
    description: '协作模式：single 单席 / consult 多席只读核验 / review_loop 写审闭环 / salon 异构圆桌讨论。',
  }),
  members: Object.freeze({
    type: 'array',
    minItems: 1,
    maxItems: 8,
    items: CASE_MEMBER_SCHEMA,
    description:
      '1–8 名协作成员配置（salon 含非顾问正席时 role="advisor" 为待命顾问，不参与正席轮转且仅响应 ask_peer 问询；全顾问 salon 全员参与）。',
  }),
  config: Object.freeze({
    type: 'object',
    description: '可选扩展配置对象（其中 config.workspace 优先级高于顶层 workspace）。',
  }),
  protocolVersion: Object.freeze({ type: ['integer', 'null'] }),
  startMode: Object.freeze({
    type: 'string',
    enum: ['blind_parallel', 'sequential'],
    description: '起始调度模式：blind_parallel 并行盲写/并行核验，sequential 顺序起跑。',
  }),
  independentReview: Object.freeze({
    type: 'boolean',
    description: 'consult 是否启用独立只读盲审（true 时齐卷广播前对 Worker 侧实施物理隔离；review_loop 评审默认强制盲审）。',
  }),
  peerMode: Object.freeze({
    type: 'string',
    enum: ['inline', 'end_turn'],
    description:
      '成员互通模式（多成员默认 inline）：inline 在满足实探能力时启用轮内 ovsr-peer/ask_peer 直连，不满足时回落回合末 ovsr-action；end_turn 强制仅走回合末动作。',
  }),
  salonEnd: Object.freeze({
    type: 'string',
    enum: ['unanimous', 'explicit'],
    description:
      'salon 收敛条件：默认 unanimous（同公开轮参与席全员显式 complete 收敛），explicit 在任一参与席有效显式 complete 时自动收敛（salon_completed）。',
  }),
  maxReworks: Object.freeze({
    type: 'integer',
    minimum: 0,
    maximum: 16,
    description: 'review_loop 自动返工次数上限（默认 0，需自动返工时显式传 >0）。',
  }),
  maxRounds: Object.freeze({
    type: ['integer', 'null'],
    minimum: 1,
    maximum: 32,
    description: 'salon 公开轮转上限（可选，null 表示不设固定轮次上限，仍受所选收敛策略与 maxRuns 预算约束）。',
  }),
  codexDefaultEphemeral: Object.freeze({
    type: 'boolean',
    description: '是否将本案未显式指定 ephemeral 的 Codex 席位默认设为临时会话。',
  }),
});

/** case(resume) 与 submit_wait(case resume) 共用的续轮属性片段。 */
export const CASE_RESUME_PROPERTIES = Object.freeze({
  action: Object.freeze({ const: 'resume' }),
  requestId: SHARED_RUN_INPUT_PROPERTIES.requestId,
  caseId: Object.freeze({ type: 'string', minLength: 1, description: '待恢复的 Case ID。' }),
  expectedRevision: Object.freeze({ type: 'integer', minimum: 1, description: '乐观锁版本号（取终核回执或刷新 case_status.revision）。' }),
  next: Object.freeze({
    type: 'string',
    enum: ['continue', 'retry', 'review', 'rework', 'publish'],
    description:
      '显式恢复方向：continue 续推/缺卷原 Q 补跑、retry 重试当前写阶段（仅限 write_delivery_unverified）、review 重开盲审、rework 原树返工、publish 局部公开盲卷。',
  }),
  message: Object.freeze({ type: 'string', minLength: 1, maxLength: 16384, description: '补充给下一轮成员的指令正文。' }),
  messageScope: Object.freeze({
    type: 'string',
    enum: ['turn', 'public', 'brief'],
    description:
      '协调者指令作用域（仅在提供 message 时允许传入，next="publish" 禁传）：turn 仅本轮直接唤醒成员可见；public 投递给后续非盲公开链全部合资格席位（盲审与 self_only 禁传，salon 公开轮触发清旧票屏障）；brief 作为中性共同约束附加段进入新开阶段含新建盲审（不覆写 cases.brief、不污染既有盲审补卷）。省略时 salon 公开轮与非 salon 非待命无定向非盲恢复默认 public，retention:"standby"/standby_ready/answer_human/定向/盲审恢复默认 turn。',
  }),
  historyScope: Object.freeze({
    type: 'string',
    enum: ['self_only'],
    description:
      '可选历史可见范围覆盖：传入 "self_only" 时仅续聊目标审席原隔离持久盲审 seed 执行同席增量复核（必须显式指定 targetMembers；严格守住完整广播、非局部公开、原答卷被选中未替代、广播后无公开历史污染、驱动支持自动复用且会话链未断 5 类 Fail-Closed 拒链；严禁注入他席答卷、开放同伴通信或传 messageScope="public"）。',
  }),
  extraRuns: Object.freeze({ type: 'integer', minimum: 0, maximum: 32, description: '可选追加运行预算（0..32）。' }),
  targetMembers: Object.freeze({
    type: 'array',
    minItems: 1,
    maxItems: 8,
    items: Object.freeze({ type: 'string' }),
    description: '可选定向唤醒的成员 ID 列表。',
  }),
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
        ...SHARED_RUN_INPUT_PROPERTIES,
        ...CASE_START_COLLAB_PROPERTIES,
        projectPath: WORKSPACE_SELECTOR_FIELD_PROPS.projectPath,
        cwd: WORKSPACE_SELECTOR_FIELD_PROPS.cwd,
        workspacePath: WORKSPACE_SELECTOR_FIELD_PROPS.workspacePath,
        targetPath: WORKSPACE_SELECTOR_FIELD_PROPS.targetPath,
        projectId: WORKSPACE_SELECTOR_FIELD_PROPS.projectId,
        maxRuns: Object.freeze({ type: 'integer', minimum: 1, maximum: 64, description: 'Case 最大运行预算（1..64）。' }),
        adapter: Object.freeze({ type: 'string', description: '单席/默认驱动适配器覆盖。' }),
        mode: DRIVER_MODE_FIELD_PROP,
      }),
      required: Object.freeze(['action', 'requestId', 'brief']),
      not: Object.freeze({ required: Object.freeze(['members', 'mode']) }),
      additionalProperties: false,
    }),
    Object.freeze({
      type: 'object',
      properties: Object.freeze({
        action: Object.freeze({ const: 'pause' }),
        requestId: SHARED_RUN_INPUT_PROPERTIES.requestId,
        caseId: Object.freeze({ type: 'string', minLength: 1, description: '待暂停的 Case ID。' }),
        expectedRevision: CASE_RESUME_PROPERTIES.expectedRevision,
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
        requestId: SHARED_RUN_INPUT_PROPERTIES.requestId,
        caseId: Object.freeze({ type: 'string', minLength: 1, description: '待关闭的 Case ID。' }),
        expectedRevision: CASE_RESUME_PROPERTIES.expectedRevision,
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
        requestId: SHARED_RUN_INPUT_PROPERTIES.requestId,
        caseId: Object.freeze({ type: 'string', minLength: 1, description: '待释放 unknown 占位的 Case ID。' }),
        runId: Object.freeze({ type: 'string', minLength: 1, description: '待释放的已停稳 unknown 占位原 Run ID。' }),
        expectedRevision: CASE_RESUME_PROPERTIES.expectedRevision,
        workspaceId: Object.freeze({ type: 'string' }),
        confirmedStopped: Object.freeze({ type: 'boolean', description: '是否已人工确认底层进程彻底停稳（仅显式 false 拒收）。' }),
        reason: Object.freeze({ type: 'string', description: '可选释放原因说明。' }),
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
      description:
        '查询视图（默认 projects）。注意：projects 返回的是历史登记项目列表（非当前工作区，切勿把历史首项误当当前仓），可配 includeWorkers:true 读取实时能力目录。',
    }),
    projectPath: Object.freeze({
      type: 'string',
      description: '按目标业务仓本地绝对路径或 file:// URI 筛选（适用视图：projects / list / case_list，与 projectId 互斥）。',
    }),
    projectId: Object.freeze({ type: 'string', description: '按已登记项目短 ID 筛选（适用视图：projects / list / case_list，与 projectPath 互斥）。' }),
    projection: PROJECTION_ENUM,
    detail: PROJECTION_ENUM,
    requestId: Object.freeze({ type: 'string', description: '幂等请求号（适用视图：request）。' }),
    runId: Object.freeze({ type: 'string', description: '运行 ID（适用视图：status / detail / reconcile / artifact）。' }),
    postId: Object.freeze({ type: 'integer', minimum: 1, description: '帖子 ID（适用视图：artifact，与 runId 二选一）。' }),
    caseId: Object.freeze({ type: 'string', description: '协作 Case ID（适用视图：case_status / case_detail / list）。' }),
    conversationId: Object.freeze({ type: 'string', description: '按建案归属对话 ID 筛选（适用视图：list / case_list；仅作账本归属线索，不代表写锁授权）。' }),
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
    includeActivity: Object.freeze({ type: 'boolean', description: '是否附带活跃运行/Case/工作树计数及有界只读待命席清单 standbySeats（上限 8 席；适用视图：projects）。' }),
    includeWorkers: Object.freeze({ type: 'boolean', description: '是否附带 workers.json 实时能力目录快照（适用视图：projects）。' }),
  }),
  additionalProperties: false,
});

export const STOP_TOOL_SCHEMA: CoreToolInputSchema = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    requestId: SHARED_RUN_INPUT_PROPERTIES.requestId,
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

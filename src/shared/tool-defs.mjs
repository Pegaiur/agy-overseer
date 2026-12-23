// MCP 工具声明式 Schema 构造模块（v4）：零 Node 内置依赖、零副作用（供 esbuild browser 打包看板与服务端共用）。
import { buildMcpErrorResultBranch } from './wait-schema.mjs';

/**
 * 构造基础 8 个 MCP 工具定义（恒列 10 工具 = 8 基础 + 2 wait，overseer_case 原位替代 overseer_salon）。
 */
export function buildBaseToolDefs({
  boardUri,
  acpWorkerSelectorPattern,
  caseMemberProfilePattern,
  isolations,
  sourceModes,
  adapters,
  runStatuses,
  caseStates,
  caseTemplates,
  caseStartModes,
  caseWorkspaceModes,
  caseResumeNext,
  casePeerModes,
  salonEndModes,
  caseMemberRoles,
  casePurposes,
  caseAccessLevels,
  memoryScopes,
  projections,
  artifactKinds,
  nextHints,
  maxPromptLen,
  maxCaseBriefLen,
  maxCaseMessageLen,
  maxCaseNoteLen,
  maxArtifactSliceBytes,
  modelDefaultArtifactSliceBytes,
  boardDefaultArtifactSliceBytes,
}) {
  const ID_SCHEMA = { type: 'string', minLength: 1, maxLength: 256 };
  const PROJECT_ID_SCHEMA = {
    type: 'string',
    minLength: 1,
    maxLength: 128,
    description: '可选兼容旧调用的工作区短 ID；与 projectPath 互斥。',
  };
  const PROJECT_PATH_SCHEMA = {
    type: 'string',
    minLength: 1,
    maxLength: 4096,
    description: '可选目标工作区本地绝对路径或 file:// URI；与 projectId 互斥。省略时优先由当前单根工作区自动解析。',
  };
  const IMAGE_PATH_SCHEMA = {
    type: 'string',
    minLength: 1,
    maxLength: 4096,
    description: '本地图片绝对路径（含 file:// URI）或相对当前工作目录的路径。',
  };
  const CONVERSATION_ID_SCHEMA = { type: 'string', minLength: 1, maxLength: 128 };
  const CURSOR_SCHEMA = { type: 'string', minLength: 1, maxLength: 512 };
  const TITLE_SCHEMA = { type: 'string', minLength: 1, maxLength: 120 };
  const EXPECTED_REVISION_SCHEMA = { type: 'integer', minimum: 1 };
  const REL_SCHEMA = { type: 'string', minLength: 1, maxLength: 512 };
  const PROMPT_SCHEMA = { type: 'string', minLength: 1, maxLength: maxPromptLen };
  const POST_ID_SCHEMA = { type: 'integer', minimum: 1 };

  const GPT_TITLE_SCHEMA = {
    ...TITLE_SCHEMA,
    description: '短标题，首轮兼作线程名。',
  };
  const GPT_THREAD_ID_SCHEMA = {
    type: 'string',
    minLength: 1,
    maxLength: 128,
    description: '仅续聊填（可复用回执 threadId）。跨根或独立盲审省略。',
  };
  const GPT_EPHEMERAL_SCHEMA = {
    type: 'boolean',
    description: '仅 codex-gpt 生效（ephemeral: true 与 threadId 互斥；ephemeral: false 可与 threadId 同传）。single 与普通非盲 consult 未传 threadId 时默认 true（不落 Codex 列表，放弃离线 reconcile、手动 threadId 续聊、15 分钟静默探活、断线补读与空终稿补读）；长时复杂查证或需核实续聊时显式传 false。salon 与作者主线程默认持久且不会自动归档，短平快讨论可显式传 true。强制隔离轮（review_loop.review/盲咨/salon_blind 显式重试/ask_reply）恒为 true。',
  };
  const SOURCE_MODE_SCHEMA = {
    type: 'string',
    enum: [...sourceModes],
    description: '须配 sourceRunId，限终态 ACP worktree。引入冻结变更摘录，不附报告，不清线程历史。',
  };
  const PROJECTION_LIST_SCHEMA = {
    type: 'string',
    enum: [...projections],
    default: 'compact',
    description: '返回投影：compact（默认，紧凑摘要且受 6144 B 页预算约束）或 full（完整摘要）。',
  };
  const PAGED_LIMIT_SCHEMA = {
    type: 'integer',
    minimum: 1,
    maximum: 50,
    description: '每页条数上限（1..50）；省略时 projection="compact" 默认 12，projection="full" 默认 30。',
  };
  const BOARD_STATUS_ENUM = [...new Set([...runStatuses, ...caseStates])];

  const PERM_LIST_SCHEMA = {
    anyOf: [
      { type: 'boolean' },
      { type: 'array', items: { type: 'string', minLength: 1, maxLength: 64 }, maxItems: 8 },
    ],
  };

  const REF_ID_OR_POST_ID_SCHEMA = {
    anyOf: [
      POST_ID_SCHEMA,
      ID_SCHEMA,
    ],
  };

  const CASE_MEMBER_SCHEMA = {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, maxLength: 64 },
      alias: { type: 'string', minLength: 1, maxLength: 32 },
      profile: { type: 'string', pattern: caseMemberProfilePattern },
      workerId: { type: 'string', pattern: caseMemberProfilePattern },
      role: { type: 'string', enum: [...caseMemberRoles] },
      purpose: { type: 'string', enum: [...casePurposes] },
      access: { type: 'string', enum: [...caseAccessLevels] },
      adapter: { type: 'string', enum: [...adapters] },
      memoryScope: { type: 'string', enum: [...memoryScopes] },
      inlinePeer: { type: 'boolean' },
      canAsk: PERM_LIST_SCHEMA,
      canHandover: PERM_LIST_SCHEMA,
      sessionKey: ID_SCHEMA,
      memoryKey: ID_SCHEMA,
    },
    additionalProperties: false,
  };

  const CASE_WORKSPACE_SCHEMA = {
    type: 'object',
    properties: {
      mode: { type: 'string', enum: [...caseWorkspaceModes], default: 'direct' },
      workspaceId: ID_SCHEMA,
      scope: { type: 'array', items: REL_SCHEMA, minItems: 1, maxItems: 32 },
    },
    additionalProperties: false,
  };

  const RESULT_SCHEMA = {
    type: 'object',
    oneOf: [
      {
        type: 'object',
        properties: { ok: { const: true }, data: { type: 'object' } },
        required: ['ok', 'data'],
        additionalProperties: false,
      },
      buildMcpErrorResultBranch(nextHints),
    ],
  };

  return Object.freeze([
    {
      name: 'overseer_open_board',
      title: 'Overseer 实况面板',
      description: '打开异步调度实况面板并返回轻量启动快照（工作区索引、活跃委托/运行计数与最近摘要）。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: RESULT_SCHEMA,
      _meta: {
        ui: {
          resourceUri: boardUri,
          visibility: ['model', 'app'],
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'global', title: 'Overseer' },
            { type: 'aux_pane', title: 'Overseer', hideFloatingComposer: true },
          ],
        },
      },
    },
    {
      name: 'overseer_dispatch',
      title: '派发执行任务',
      description: '归一化为 single Case 最小 3 行写入并派发执行。先查 projects(includeActivity:true,includeWorkers:true)，选可用 profile（内置槽位可经 workers.json 改绑驱动，运行期按生效驱动校验 purpose 与专属参数）。工作区支持 projectPath、兼容 projectId 或单根工作区自动解析（均省略时由会话单根确定，缺根返回 WORKSPACE_REQUIRED）。同检出写冲突返回 BUSY；新建 worktree 始终须先经用户明确授权，严禁静默建树。',
      inputSchema: {
        type: 'object',
        oneOf: [
          {
            type: 'object',
            properties: {
              requestId: ID_SCHEMA,
              projectId: PROJECT_ID_SCHEMA,
              projectPath: PROJECT_PATH_SCHEMA,
              profile: { const: 'gpt-expert' },
              prompt: PROMPT_SCHEMA,
              title: GPT_TITLE_SCHEMA,
              sourceRunId: ID_SCHEMA,
              sourceMode: SOURCE_MODE_SCHEMA,
              threadId: GPT_THREAD_ID_SCHEMA,
              ephemeral: GPT_EPHEMERAL_SCHEMA,
              isolation: { type: 'string', enum: [...isolations] },
              scope: { type: 'array', items: REL_SCHEMA, minItems: 1, maxItems: 32 },
              imagePaths: { type: 'array', items: IMAGE_PATH_SCHEMA, minItems: 0, maxItems: 4 },
            },
            required: ['requestId', 'profile', 'prompt'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              requestId: ID_SCHEMA,
              projectId: PROJECT_ID_SCHEMA,
              projectPath: PROJECT_PATH_SCHEMA,
              purpose: { type: 'string', enum: ['research', 'review', 'implement'] },
              profile: { const: 'gpt-expert' },
              prompt: PROMPT_SCHEMA,
              title: GPT_TITLE_SCHEMA,
              sourceRunId: ID_SCHEMA,
              sourceMode: SOURCE_MODE_SCHEMA,
              threadId: GPT_THREAD_ID_SCHEMA,
              ephemeral: GPT_EPHEMERAL_SCHEMA,
              isolation: { type: 'string', enum: [...isolations] },
              scope: { type: 'array', items: REL_SCHEMA, minItems: 1, maxItems: 32 },
              imagePaths: { type: 'array', items: IMAGE_PATH_SCHEMA, minItems: 0, maxItems: 4 },
            },
            required: ['requestId', 'purpose', 'prompt'],
            additionalProperties: false,
            if: {
              properties: { purpose: { const: 'implement' } },
              required: ['purpose'],
            },
            then: {
              required: ['profile'],
            },
          },
          {
            type: 'object',
            properties: {
              requestId: ID_SCHEMA,
              projectId: PROJECT_ID_SCHEMA,
              projectPath: PROJECT_PATH_SCHEMA,
              purpose: {
                type: 'string',
                enum: ['research', 'implement', 'review'],
                description: '可选；运行期按 workers.json 生效驱动校验（默认 agy-acp 槽位未改绑时拒收 review，改绑 codex-gpt 时拒收 implement）。',
              },
              profile: { type: 'string', pattern: acpWorkerSelectorPattern },
              isolation: { type: 'string', enum: [...isolations] },
              prompt: PROMPT_SCHEMA,
              title: TITLE_SCHEMA,
              scope: { type: 'array', items: REL_SCHEMA, minItems: 1, maxItems: 32 },
              sourceRunId: ID_SCHEMA,
              sourceMode: SOURCE_MODE_SCHEMA,
              imagePaths: { type: 'array', items: IMAGE_PATH_SCHEMA, minItems: 0, maxItems: 4 },
              threadId: GPT_THREAD_ID_SCHEMA,
              ephemeral: GPT_EPHEMERAL_SCHEMA,
            },
            required: ['requestId', 'profile', 'prompt'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              requestId: ID_SCHEMA,
              projectId: PROJECT_ID_SCHEMA,
              projectPath: PROJECT_PATH_SCHEMA,
              purpose: { const: 'implement' },
              isolation: { type: 'string', enum: [...isolations] },
              prompt: PROMPT_SCHEMA,
              title: TITLE_SCHEMA,
              scope: { type: 'array', items: REL_SCHEMA, minItems: 1, maxItems: 32 },
              sourceRunId: ID_SCHEMA,
              sourceMode: SOURCE_MODE_SCHEMA,
              imagePaths: { type: 'array', items: IMAGE_PATH_SCHEMA, minItems: 0, maxItems: 4 },
            },
            required: ['requestId', 'purpose', 'prompt'],
            additionalProperties: false,
          },
        ],
      },
      outputSchema: RESULT_SCHEMA,
      _meta: { ui: { visibility: ['model'] } },
    },
    {
      name: 'overseer_case',
      title: '统一委托协作控制',
      description: '统一编排 single / consult / review_loop / salon 四模板委托：支持 start、pause、resume（推进 segment）、close 结案与 release（显式释放 unknown 遗留写/会话/记忆占位）。新建 worktree 始终须先经用户明确授权。',
      inputSchema: {
        type: 'object',
        oneOf: [
          {
            type: 'object',
            properties: {
              action: { const: 'start' },
              requestId: ID_SCHEMA,
              template: { type: 'string', enum: [...caseTemplates] },
              brief: { type: 'string', minLength: 1, maxLength: maxCaseBriefLen },
              members: {
                type: 'array',
                minItems: 1,
                maxItems: 8,
                items: CASE_MEMBER_SCHEMA,
              },
              projectPath: PROJECT_PATH_SCHEMA,
              projectId: PROJECT_ID_SCHEMA,
              title: TITLE_SCHEMA,
              workspace: CASE_WORKSPACE_SCHEMA,
              scope: { type: 'array', items: REL_SCHEMA, minItems: 1, maxItems: 32 },
              maxRuns: { type: 'integer', minimum: 1, maximum: 64 },
              maxReworks: { type: 'integer', minimum: 0, maximum: 16, default: 0 },
              startMode: { type: 'string', enum: [...caseStartModes] },
              independentReview: { type: 'boolean' },
              peerMode: {
                type: 'string',
                enum: [...casePeerModes],
                description: '同伴直连模式：多成员模板（consult/review_loop/salon）默认 inline，single 默认 end_turn；驱动不支持 inlinePeer 时静默回落回合末 ovsr-action。',
              },
              salonEnd: {
                type: 'string',
                enum: [...salonEndModes],
                description: '仅适用于 template="salon"：圆桌结束模式（默认 unanimous 同一公开轮活跃参与席全体显式 complete 收敛，顾问不计票；explicit 显式指令结束）。',
              },
              maxRounds: {
                type: 'integer',
                minimum: 1,
                maximum: 32,
                description: '仅适用于 template="salon"：最大讨论轮数（1..32）。',
              },
              entryPaths: { type: 'array', items: REL_SCHEMA, minItems: 0, maxItems: 16 },
              sourceRunId: ID_SCHEMA,
              sourceMode: SOURCE_MODE_SCHEMA,
              threadId: GPT_THREAD_ID_SCHEMA,
              ephemeral: GPT_EPHEMERAL_SCHEMA,
              imagePaths: { type: 'array', items: IMAGE_PATH_SCHEMA, minItems: 0, maxItems: 4 },
            },
            required: ['action', 'requestId', 'template', 'brief', 'members'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              action: { const: 'pause' },
              requestId: ID_SCHEMA,
              caseId: ID_SCHEMA,
              expectedRevision: EXPECTED_REVISION_SCHEMA,
              reason: { type: 'string', minLength: 0, maxLength: maxCaseNoteLen },
            },
            required: ['action', 'requestId', 'caseId', 'expectedRevision'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              action: { const: 'resume' },
              requestId: ID_SCHEMA,
              caseId: ID_SCHEMA,
              expectedRevision: EXPECTED_REVISION_SCHEMA,
              message: { type: 'string', minLength: 1, maxLength: maxCaseMessageLen },
              next: {
                type: 'string',
                enum: [...caseResumeNext],
                description: '可选恢复方向：省略时仅在存在唯一合法后继时自动解析；歧义出点须显式传入 continue / review / rework / publish。',
              },
              extraRuns: { type: 'integer', minimum: 0, maximum: 32, default: 0 },
              targetMembers: {
                type: 'array',
                minItems: 1,
                maxItems: 8,
                items: { type: 'string', minLength: 1, maxLength: 64 },
              },
            },
            required: ['action', 'requestId', 'caseId', 'expectedRevision'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              action: { const: 'close' },
              requestId: ID_SCHEMA,
              caseId: ID_SCHEMA,
              expectedRevision: EXPECTED_REVISION_SCHEMA,
              summary: { type: 'string', minLength: 0, maxLength: maxCaseNoteLen },
              acceptVersion: REF_ID_OR_POST_ID_SCHEMA,
              reviewId: REF_ID_OR_POST_ID_SCHEMA,
            },
            required: ['action', 'requestId', 'caseId', 'expectedRevision'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              action: { const: 'release' },
              requestId: ID_SCHEMA,
              caseId: ID_SCHEMA,
              expectedRevision: EXPECTED_REVISION_SCHEMA,
              runId: ID_SCHEMA,
              workspaceId: ID_SCHEMA,
              confirmedStopped: { type: 'boolean' },
              note: { type: 'string', minLength: 0, maxLength: maxCaseNoteLen },
            },
            required: ['action', 'requestId', 'caseId', 'expectedRevision', 'runId'],
            additionalProperties: false,
          },
        ],
      },
      outputSchema: RESULT_SCHEMA,
      _meta: { ui: { visibility: ['model'] } },
    },
    {
      name: 'overseer_query',
      title: '查询运行与委托状态及产物',
      description: '支持 10 视图：projects（含 activeRunCount/activeCaseCount/waitingCaseCount 与可用 Worker 目录）、list、detail、status、artifact（支持 runId 或 postId）、request、reconcile、case_list、case_detail（支持 afterPostId/limit/projection）、case_status。未公开独立盲审内容统一经单一可见性投影屏蔽。',
      inputSchema: {
        type: 'object',
        oneOf: [
          {
            type: 'object',
            properties: {
              view: { const: 'list' },
              projection: PROJECTION_LIST_SCHEMA,
              projectId: PROJECT_ID_SCHEMA,
              projectPath: PROJECT_PATH_SCHEMA,
              conversationId: CONVERSATION_ID_SCHEMA,
              adapter: { type: 'string', enum: [...adapters] },
              threadId: {
                type: 'string',
                minLength: 1,
                maxLength: 128,
                description: '按 Codex GPT 线程 ID 精确筛选运行。',
              },
              status: { type: 'string', enum: [...runStatuses] },
              cursor: CURSOR_SCHEMA,
              limit: PAGED_LIMIT_SCHEMA,
            },
            required: ['view'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              view: { const: 'detail' },
              runId: ID_SCHEMA,
              projection: {
                type: 'string',
                enum: [...projections],
                default: 'compact',
              },
            },
            required: ['view', 'runId'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              view: { const: 'status' },
              runId: ID_SCHEMA,
            },
            required: ['view', 'runId'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              view: { const: 'artifact' },
              runId: ID_SCHEMA,
              kind: { type: 'string', enum: [...artifactKinds] },
              offset: { type: 'integer', minimum: 0, default: 0 },
              limit: {
                type: 'integer',
                minimum: 4,
                maximum: maxArtifactSliceBytes,
                default: modelDefaultArtifactSliceBytes,
              },
            },
            required: ['view', 'runId', 'kind'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              view: { const: 'artifact' },
              postId: POST_ID_SCHEMA,
              kind: { type: 'string', enum: [...artifactKinds] },
              offset: { type: 'integer', minimum: 0, default: 0 },
              limit: {
                type: 'integer',
                minimum: 4,
                maximum: maxArtifactSliceBytes,
                default: modelDefaultArtifactSliceBytes,
              },
            },
            required: ['view', 'postId', 'kind'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              view: { const: 'request' },
              requestId: ID_SCHEMA,
            },
            required: ['view', 'requestId'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              view: { const: 'projects' },
              projectPath: PROJECT_PATH_SCHEMA,
              includeActivity: {
                type: 'boolean',
                description: '为 true 时补充 asOf 及各工作区的 activeRunCount、activeCaseCount、waitingCaseCount 与轻量 worktreeBuffer 容量。',
              },
              includeWorkers: {
                type: 'boolean',
                description: '为 true 时顶层补充 workersRevision、workersSource、workersStatus、driverPriority 及按 driverPriority 稳定排序的可用 workers[] 目录。',
              },
            },
            required: ['view'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              view: { const: 'reconcile' },
              runId: ID_SCHEMA,
            },
            required: ['view', 'runId'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              view: { const: 'case_status' },
              caseId: ID_SCHEMA,
            },
            required: ['view', 'caseId'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              view: { const: 'case_detail' },
              caseId: ID_SCHEMA,
              afterPostId: { type: 'integer', minimum: 0, default: 0 },
              limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
              projection: {
                type: 'string',
                enum: [...projections],
                default: 'compact',
              },
            },
            required: ['view', 'caseId'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              view: { const: 'case_list' },
              projection: PROJECTION_LIST_SCHEMA,
              projectId: PROJECT_ID_SCHEMA,
              projectPath: PROJECT_PATH_SCHEMA,
              conversationId: CONVERSATION_ID_SCHEMA,
              state: { type: 'string', enum: [...caseStates] },
              template: { type: 'string', enum: [...caseTemplates] },
              cursor: CURSOR_SCHEMA,
              limit: PAGED_LIMIT_SCHEMA,
            },
            required: ['view'],
            additionalProperties: false,
          },
        ],
      },
      outputSchema: RESULT_SCHEMA,
      _meta: { ui: { visibility: ['model'] } },
    },
    {
      name: 'overseer_stop',
      title: '停止任务或委托',
      description: '安全停止正在运行的任务或冻结活跃委托 Case（两条分支均必填 requestId 以便幂等落账防重试误停新段；先冻结推进再按驱动能力中断在途子 Run，诚实返回 unresolvedRunIds；委托支持可选 expectedRevision 乐观锁）。',
      inputSchema: {
        type: 'object',
        oneOf: [
          {
            type: 'object',
            properties: {
              requestId: ID_SCHEMA,
              runId: ID_SCHEMA,
            },
            required: ['requestId', 'runId'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              requestId: ID_SCHEMA,
              caseId: ID_SCHEMA,
              expectedRevision: {
                ...EXPECTED_REVISION_SCHEMA,
                description: '可选乐观锁版本号（>=1 整数）；传值时版本不匹配返回 STALE_CONTROL。',
              },
            },
            required: ['requestId', 'caseId'],
            additionalProperties: false,
          },
        ],
      },
      outputSchema: RESULT_SCHEMA,
      _meta: { ui: { visibility: ['model', 'app'] } },
    },
    {
      name: 'overseer_board_list',
      title: '刷新运行与委托列表',
      description: '供看板按当前对话/工作区/执行器筛选分页拉取运行与委托摘要列表（支持运行 cursor 与委托 casesCursor 独立分页）。',
      inputSchema: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['conversation', 'all'] },
          projectId: PROJECT_ID_SCHEMA,
          projectPath: PROJECT_PATH_SCHEMA,
          adapter: { type: 'string', enum: [...adapters] },
          threadId: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            description: '按 Codex GPT 线程 ID 精确筛选运行。',
          },
          status: { type: 'string', enum: BOARD_STATUS_ENUM },
          cursor: CURSOR_SCHEMA,
          casesCursor: {
            ...CURSOR_SCHEMA,
            description: '可选委托列表独立分页游标。',
          },
          limit: { type: 'integer', minimum: 1, maximum: 50, default: 30 },
        },
        additionalProperties: false,
      },
      outputSchema: RESULT_SCHEMA,
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'overseer_board_detail',
      title: '查看运行或委托详情与产物',
      description: '供看板展开单次运行的详情、报告、Diff 与证据定位，或展开委托 Case 的帖子时间线、工作树与成员状态。',
      inputSchema: {
        type: 'object',
        oneOf: [
          {
            type: 'object',
            properties: {
              runId: ID_SCHEMA,
              artifactKind: { type: 'string', enum: [...artifactKinds] },
              offset: { type: 'integer', minimum: 0, default: 0 },
              limit: { type: 'integer', minimum: 4, maximum: maxArtifactSliceBytes, default: boardDefaultArtifactSliceBytes },
            },
            required: ['runId'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              caseId: ID_SCHEMA,
              afterPostId: { type: 'integer', minimum: 0, default: 0 },
              limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
            },
            required: ['caseId'],
            additionalProperties: false,
          },
        ],
      },
      outputSchema: RESULT_SCHEMA,
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'overseer_open_scene',
      title: '打开原生现场',
      description: '在看板中唤起 Codex Desktop 线程、工作区根目录（direct）或隔离工作树目录（worktree，支持 runId 或 caseId），失败时提供可复制定位。',
      inputSchema: {
        type: 'object',
        oneOf: [
          {
            type: 'object',
            properties: { runId: ID_SCHEMA },
            required: ['runId'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: { caseId: ID_SCHEMA },
            required: ['caseId'],
            additionalProperties: false,
          },
        ],
      },
      outputSchema: RESULT_SCHEMA,
      _meta: { ui: { visibility: ['app'] } },
    },
  ]);
}

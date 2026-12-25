// packages/ui/src/host-context.ts — 纯自然语言宿主上下文草稿构造、三条铁律安全守卫与 updateModelContext 挂载/清除封装（零 DOM/JSX）

import {
  SUGGESTED_ACTION_LABELS,
  type BoardCaseDetailProjection,
  type BoardCompactCaseProjection,
  type BoardRunProjection,
  type BoardSuggestedAction,
} from '@ovsr/protocol/ui';
import {
  computeBlindHiddenSets,
  extractLatestVisibleAskHuman,
  extractVisibleAskHumanFromPost,
  isPostBlindHidden,
  isRunBlindHiddenWithDetail,
} from './blind-visibility.ts';
import {
  formatCaseTemplateLabel,
  formatRunStatusLabel,
  resolveCaseExitDisplay,
  resolveCaseOccupancySummary,
  resolveRunExecutionSpecs,
  resolveUnresolvedRunIds,
} from './formatters.ts';
import {
  hasUpdateModelContextCapability,
  type McpAppLike,
} from './host-bridge.ts';

export interface HostContextDraft {
  readonly key: string;
  readonly label: string;
  readonly description: string;
  readonly text: string;
  readonly sourceCaseId?: string;
  readonly sourceRevision?: number;
  readonly sourceSegment?: number;
}

export interface AttachedModelContextCapsule {
  readonly key: string;
  readonly label: string;
  readonly description: string;
  readonly text: string;
  readonly attachedAt: string;
}

export type HostContextBuildResult =
  | { readonly ok: true; readonly draft: HostContextDraft }
  | { readonly ok: false; readonly reason: string };

export type HostModelContextOpResult =
  | { readonly ok: true; readonly capsule?: AttachedModelContextCapsule }
  | { readonly ok: false; readonly reason: string };

/** 内部 MCP 工具名通用正则自检：同时拦截裸名与 MCP 命名空间前缀（如 mcp__overseer__overseer_case）。 */
const INTERNAL_TOOL_TOKEN_RE = /(?:[a-z0-9_.:/-]*__)?overseer_[a-z0-9_]+/i;
const INTERNAL_TOOL_TOKEN_GLOBAL_RE = /(?:[a-z0-9_.:/-]*__)?overseer_[a-z0-9_]+/gi;

/** 检测文本是否包含受禁的内部工具标识符（overseer_*）。 */
export function containsInternalToolToken(text: string): boolean {
  return INTERNAL_TOOL_TOKEN_RE.test(text);
}

/** 清理不可信业务字段中的内部工具名与冗余空白，避免动态标题/摘要破坏零工具名红线。 */
function sanitizeNaturalSnippet(raw: string | null | undefined, maxLen = 280): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(INTERNAL_TOOL_TOKEN_GLOBAL_RE, '「协作指令」')
    .replace(/\r\n?/g, '\n')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen).trimEnd()}…`;
}

/** 校验最终上下文草稿：必须非空且 label / description / text 均零内部工具名。 */
export function validateHostContextDraft(
  draft: HostContextDraft | null | undefined,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (!draft || typeof draft !== 'object') {
    return { ok: false, reason: '上下文草稿无效。' };
  }
  const label = typeof draft.label === 'string' ? draft.label.trim() : '';
  const description = typeof draft.description === 'string' ? draft.description.trim() : '';
  const text = typeof draft.text === 'string' ? draft.text.trim() : '';
  if (label.length === 0 || text.length === 0) {
    return { ok: false, reason: '上下文草稿缺少标题或正文。' };
  }
  if (
    containsInternalToolToken(label) ||
    containsInternalToolToken(description) ||
    containsInternalToolToken(text)
  ) {
    return { ok: false, reason: '上下文草稿包含受禁内部工具名，已拦截生成与挂载。' };
  }
  return { ok: true };
}

function finalizeDraft(draft: HostContextDraft): HostContextBuildResult {
  const checked = validateHostContextDraft(draft);
  if (!checked.ok) {
    return checked;
  }
  return { ok: true, draft };
}

/**
 * 构造 Case 建议动作的纯自然语言上下文草稿：
 * - 支持 close / resume / resume:rework / resume:review / resume:publish / release；
 * - release 强制使用停稳核查清单专用文案（列明未停稳 runId 与遗留 writerRunId，绝不自动清除或跳过停稳核查）；
 * - 严禁包含内部工具名，绝不读取盲审隐藏正文。
 */
export function buildCaseActionContextDraft(params: {
  readonly caseItem: BoardCompactCaseProjection;
  readonly action: BoardSuggestedAction;
  readonly caseDetail?: BoardCaseDetailProjection | null;
  readonly globalRuns?: readonly Pick<BoardRunProjection, 'runId' | 'status'>[];
}): HostContextBuildResult {
  const { caseItem, action, caseDetail, globalRuns } = params;
  const safeTitle = sanitizeNaturalSnippet(caseItem.title || caseItem.caseId, 120) || caseItem.caseId;
  const templateLabel = formatCaseTemplateLabel(caseItem.template);
  const exitDisplay = resolveCaseExitDisplay(caseItem);
  const reasonText = sanitizeNaturalSnippet(exitDisplay?.reason ?? caseItem.reason ?? '', 120);
  const actionLabel = SUGGESTED_ACTION_LABELS[action];

  if (action === 'release') {
    const unresolvedIds = resolveUnresolvedRunIds(caseItem);
    const occupancy = resolveCaseOccupancySummary({
      caseId: caseItem.caseId,
      unresolvedRunIds: unresolvedIds,
      caseRuns: caseDetail ? caseDetail.runs : [],
      caseWorkspaces: caseDetail ? caseDetail.workspaces : [],
      globalRuns,
    });

    const checklistLines: string[] = [
      `【停稳核查清单】协作 ${caseItem.caseId}（${safeTitle}）`,
      `- 协作信息：${templateLabel} · 当前状态 ${caseItem.state} · revision=${caseItem.revision} · segment=${caseItem.segment}`,
      `- 停稳核查要求：请先确认对应进程已彻底停稳，核实无误后再在主对话显式释放占用（切勿跳过停稳核查，看板绝不自动清除写锁）。`,
    ];

    if (occupancy.unknownRuns.length > 0) {
      checklistLines.push(
        `- 未释放 unknown 运行：${occupancy.unknownRuns.map((r) => `${r.runId}（成员 ${r.memberId}）`).join('、')}`,
      );
    }
    if (occupancy.extraUnresolvedIds.length > 0) {
      checklistLines.push(`- 其他未停稳占位运行：${occupancy.extraUnresolvedIds.join('、')}`);
    }
    if (occupancy.legacyWriterWorkspaces.length > 0) {
      checklistLines.push(
        `- 遗留工作区写锁：${occupancy.legacyWriterWorkspaces
          .map((w) => `${w.id}（writerRunId=${w.writerRunId}）`)
          .join('、')}`,
      );
    }
    if (!occupancy.hasOccupancy) {
      checklistLines.push('- 当前已加载视图暂未发现活跃遗留写锁，仍请核对最新运行状态后再确认释放。');
    }

    checklistLines.push(
      '核查步骤：',
      '1. 确认上述运行对应子进程已完全退出且不再写入工作区文件；',
      '2. 核对目标协作 ID 与当前修订号（revision）是否与最新状态一致；',
      '3. 确认停稳无误后，在主对话中显式说明确认结果并释放对应占用。',
    );

    return finalizeDraft({
      key: `case:${caseItem.caseId}:release:r${caseItem.revision}`,
      label: `停稳核查清单 · ${caseItem.caseId}`,
      description: `人工核实未停稳运行与写锁占用后再显式释放（rev=${caseItem.revision}）`,
      text: checklistLines.join('\n'),
      sourceCaseId: caseItem.caseId,
      sourceRevision: caseItem.revision,
      sourceSegment: caseItem.segment,
    });
  }

  const intentByAction: Readonly<Record<Exclude<BoardSuggestedAction, 'release'>, string>> = {
    close: '请结合当前收敛结果与评审结论，在主对话中确认是否正式结案并记录结案说明。',
    resume: '请在主对话中补充下一步指示，并基于当前修订号继续恢复该协作流程。',
    'resume:rework': '请基于已公开的评审意见，在主对话中指明返工要点并在原工作树继续修改。',
    'resume:review': '请在主对话中确认本轮修改范围，并安排新一轮独立评审复核。',
    'resume:publish': '请先确认独立盲审答卷是否齐卷，核实后在主对话中公开本轮盲审结果。',
  };

  const lines: string[] = [
    `【协作决策参考】${actionLabel}`,
    `- 协作 ID：${caseItem.caseId}（${safeTitle}）`,
    `- 模板与状态：${templateLabel} · ${caseItem.state} · revision=${caseItem.revision} · segment=${caseItem.segment}`,
  ];
  if (reasonText.length > 0) {
    lines.push(`- 当前出点说明：${reasonText}`);
  }
  lines.push(`- 建议下一步：${intentByAction[action]}`);

  return finalizeDraft({
    key: `case:${caseItem.caseId}:${action}:r${caseItem.revision}`,
    label: `${actionLabel} · ${caseItem.caseId}`,
    description: `${safeTitle}（rev=${caseItem.revision} · seg=${caseItem.segment}）`,
    text: lines.join('\n'),
    sourceCaseId: caseItem.caseId,
    sourceRevision: caseItem.revision,
    sourceSegment: caseItem.segment,
  });
}

/**
 * 构造可见 ask_human 人工回复草稿：
 * - 若续页不完整（postsIncomplete=true）或对应提问处于盲审未公开态，严格拒绝返回 { ok: false, reason }；
 * - 可选携带用户点选的只读选项标签。
 */
export function buildAskHumanContextDraft(params: {
  readonly caseItem: BoardCompactCaseProjection;
  readonly caseDetail: BoardCaseDetailProjection;
  readonly postsIncomplete: boolean;
  readonly detailStale?: boolean;
  readonly postId?: number;
  readonly selectedOption?: string;
}): HostContextBuildResult {
  const { caseItem, caseDetail, postsIncomplete, detailStale = false, postId, selectedOption } = params;
  if (postsIncomplete) {
    return {
      ok: false,
      reason: '协作时间线续页未完整加载，暂禁止基于可能过期的提问构造上下文草稿。',
    };
  }
  if (
    detailStale ||
    caseDetail.revision !== caseItem.revision ||
    caseDetail.segment !== caseItem.segment
  ) {
    return {
      ok: false,
      reason: '协作详情尚未同步至最新版本，暂禁止基于可能过期的历史提问构造上下文草稿。',
    };
  }

  const blindSets = computeBlindHiddenSets(caseDetail.posts, caseDetail.runs, caseItem);
  let visibleInfo = null;
  if (typeof postId === 'number') {
    const targetPost = caseDetail.posts.find((p) => p.id === postId) ?? null;
    if (!targetPost) {
      return { ok: false, reason: `未找到指定提问记录 #${postId}。` };
    }
    const blind = isPostBlindHidden(
      targetPost,
      caseItem,
      blindSets.unpublishedSolicitIds,
      blindSets.hiddenRunIds,
      blindSets.hiddenPostIds,
    );
    if (blind) {
      return { ok: false, reason: '该提问归属盲审未公开范围，齐卷公开前严禁注入上下文或复制。' };
    }
    visibleInfo = extractVisibleAskHumanFromPost(targetPost, false);
  } else {
    visibleInfo = extractLatestVisibleAskHuman(caseDetail.posts, caseItem, caseDetail.runs);
  }

  if (!visibleInfo) {
    return {
      ok: false,
      reason: '当前没有已公开可见的人工提问，无法构造回复草稿。',
    };
  }

  const safeTitle = sanitizeNaturalSnippet(caseItem.title || caseItem.caseId, 120) || caseItem.caseId;
  const safeQuestion = sanitizeNaturalSnippet(visibleInfo.question, 400);
  const safeOption = sanitizeNaturalSnippet(selectedOption, 200);

  const lines: string[] = [
    `【待人工回复参考】协作 ${caseItem.caseId}（${safeTitle}）`,
    `- 协作版本：revision=${caseItem.revision} · segment=${caseItem.segment} · 提问记录 #${visibleInfo.postId}`,
    `- 提问内容：${safeQuestion}`,
  ];
  if (safeOption.length > 0) {
    lines.push(`- 倾向选择：${safeOption}`);
    lines.push(`- 说明：我倾向选择「${safeOption}」，请在主对话中结合此决策继续推进该协作。`);
  } else {
    lines.push('- 说明：请结合以上待决问题，在主对话中补充最终人工答复并推进该协作。');
  }

  return finalizeDraft({
    key: `ask:${caseItem.caseId}:${visibleInfo.postId}:${safeOption || 'reply'}`,
    label: safeOption
      ? `回复选项「${safeOption}」 · ${caseItem.caseId}`
      : `人工回复草稿 · ${caseItem.caseId}`,
    description: `回应协作 ${caseItem.caseId}（rev=${caseItem.revision}）提问 #${visibleInfo.postId}`,
    text: lines.join('\n'),
    sourceCaseId: caseItem.caseId,
    sourceRevision: caseItem.revision,
    sourceSegment: caseItem.segment,
  });
}

/**
 * 构造非盲审 Run 摘要参考草稿：
 * - 严格经 isRunBlindHiddenWithDetail 拦截盲审隐藏运行，绝不泄露任何正文/路径/摘要。
 */
export function buildRunSummaryContextDraft(params: {
  readonly run: BoardRunProjection;
  readonly parentCase?: BoardCompactCaseProjection | null;
  readonly parentCaseDetail?: BoardCaseDetailProjection | null;
}): HostContextBuildResult {
  const { run, parentCase, parentCaseDetail } = params;
  if (isRunBlindHiddenWithDetail(run, parentCase, parentCaseDetail)) {
    return {
      ok: false,
      reason: '该运行处于盲审保护期，齐卷公开前严禁注入对话上下文或复制摘要。',
    };
  }

  const specs = resolveRunExecutionSpecs(run);
  const statusLabel = formatRunStatusLabel(run.status);
  const summary = sanitizeNaturalSnippet(run.preview ?? run.activityText ?? '', 360);

  const reqModelLine = `${specs.requestedModel}${specs.requestedEffort ? ` (${specs.requestedEffort})` : ''}`;
  const obsModelLine = `${specs.observedModel}${specs.observedEffort ? ` (${specs.observedEffort})` : ''}`;

  const lines: string[] = [
    `【运行摘要参考】${run.runId}`,
    `- 所属协作：${run.caseId}（segment=${run.segment}）`,
    `- 成员与驱动：${run.memberId} / ${run.adapter}（${run.purpose}/${run.access}）`,
    `- 当前状态：${statusLabel}${run.reason ? `（${sanitizeNaturalSnippet(run.reason, 80)}）` : ''}`,
    `- 模型规格：Requested ${reqModelLine} · Observed ${obsModelLine}`,
  ];
  if (summary.length > 0) {
    lines.push(`- 安全摘要：${summary}`);
  }
  lines.push('- 说明：以上为只读运行状态参考，供本次主对话研判与后续沟通使用。');

  return finalizeDraft({
    key: `run:${run.runId}:${run.status}`,
    label: `运行摘要 · ${run.runId}`,
    description: `${run.memberId}（${statusLabel}）· 所属协作 ${run.caseId}`,
    text: lines.join('\n'),
  });
}

/**
 * 将已通过守卫校验的上下文草稿显式挂载到宿主下次对话上下文（带 Antigravity UI 胶囊元数据）。
 */
export async function attachHostModelContext(
  app: McpAppLike | null | undefined,
  draft: HostContextDraft,
): Promise<HostModelContextOpResult> {
  const checked = validateHostContextDraft(draft);
  if (!checked.ok) {
    return checked;
  }
  if (!hasUpdateModelContextCapability(app)) {
    return {
      ok: false,
      reason: '当前宿主视图不支持挂载对话上下文，已降级为纯文本复制模式。',
    };
  }

  try {
    await app!.updateModelContext!({
      content: [
        {
          type: 'text',
          text: draft.text,
          _meta: {
            'com.google.antigravity/ui': {
              label: draft.label,
              description: draft.description,
            },
          },
        },
      ],
    });
    return {
      ok: true,
      capsule: {
        ...draft,
        attachedAt: new Date().toISOString(),
      },
    };
  } catch (err) {
    return {
      ok: false,
      reason: `挂载对话上下文失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** 显式清除已挂载的宿主对话上下文（发送 content: []）。 */
export async function clearHostModelContext(
  app: McpAppLike | null | undefined,
): Promise<HostModelContextOpResult> {
  if (!hasUpdateModelContextCapability(app)) {
    return {
      ok: false,
      reason: '当前宿主视图不支持清除对话上下文。',
    };
  }
  try {
    await app!.updateModelContext!({ content: [] });
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      reason: `清除对话上下文失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

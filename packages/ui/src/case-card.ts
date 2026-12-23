// packages/ui/src/case-card.ts — Case 卡片与详情（4 类 data-exit-class、建议动作、等待面板、独立占位区与盲审屏蔽时间线）

import {
  isTerminalRunStatus,
  type BoardCaseDetailProjection,
  type BoardCompactCaseProjection,
  type BoardEmbeddedCaseRun,
  type BoardPostProjection,
} from '@ovsr/protocol/ui';
import { renderSafeMarkdown } from './markdown.ts';
import {
  BLIND_MASK_NOTICE,
  computeBlindHiddenSets,
  createEl,
  extractSuggestedActions,
  formatCaseTemplateLabel,
  formatClockOrDate,
  formatRunStatusLabel,
  isPostBlindHidden,
  isRunBlindHidden,
  resolveCaseExitDisplay,
  resolveUnresolvedRunIds,
  type UiDocumentLike,
  type UiElementLike,
} from './primitives.ts';

export interface CaseCardCallbacks {
  readonly onSelectCase: (caseId: string) => void;
  readonly onSelectRun: (runId: string) => void;
  readonly onStopCase: (caseId: string) => void;
  readonly onOpenSceneCase: (caseId: string) => void;
}

/** 收集未公开盲审集合关联的全部隐藏 Run ID（含沿隐藏帖/子 Run 传递闭包的派生 Run）。 */
export function collectBlindHiddenRunIds(
  runs: readonly BoardEmbeddedCaseRun[],
  posts: readonly BoardPostProjection[],
  caseItem: Pick<BoardCompactCaseProjection, 'blindReviewPending' | 'blockingBlind'>,
  _blindSolicitIds?: ReadonlySet<number>,
): ReadonlySet<string> {
  return computeBlindHiddenSets(posts, runs, caseItem).hiddenRunIds;
}

function readAskHumanQuestionFromPayload(payload: Readonly<Record<string, unknown>>): string | null {
  // 1. 真实后端 buildReplyPayload 落账结构：payload.parsedAction.action
  const parsedAction =
    payload['parsedAction'] && typeof payload['parsedAction'] === 'object'
      ? (payload['parsedAction'] as Record<string, unknown>)
      : null;
  if (parsedAction && parsedAction['ok'] !== false) {
    const inner =
      parsedAction['action'] && typeof parsedAction['action'] === 'object'
        ? (parsedAction['action'] as Record<string, unknown>)
        : null;
    if (inner?.['action'] === 'ask_human' && typeof inner['question'] === 'string') {
      const q = inner['question'].trim();
      if (q.length > 0) return q;
    }
  }

  // 2. 真实后端 ask_human 独立 question 帖：payload.kind === 'ask_human' + payload.question
  if (payload['kind'] === 'ask_human' && typeof payload['question'] === 'string') {
    const q = payload['question'].trim();
    if (q.length > 0) return q;
  }

  // 3. 兼容直接 action / ask_human 载荷形状
  const action =
    payload['action'] && typeof payload['action'] === 'object'
      ? (payload['action'] as Record<string, unknown>)
      : null;
  if (action?.['action'] === 'ask_human' && typeof action['question'] === 'string') {
    const q = action['question'].trim();
    if (q.length > 0) return q;
  }
  const askHuman =
    payload['ask_human'] && typeof payload['ask_human'] === 'object'
      ? (payload['ask_human'] as Record<string, unknown>)
      : null;
  if (typeof askHuman?.['question'] === 'string' && askHuman['question'].trim().length > 0) {
    return askHuman['question'].trim();
  }
  return null;
}

/** 提取最新可见的 ask_human.question（严格跳过一切盲审隐藏帖及传递关联答卷/派生帖）。 */
export function extractLatestVisibleAskHumanQuestion(
  posts: readonly BoardPostProjection[],
  caseItem: Pick<BoardCompactCaseProjection, 'blindReviewPending' | 'blockingBlind'>,
  runs: readonly BoardEmbeddedCaseRun[] = [],
): string | null {
  const { unpublishedSolicitIds, hiddenPostIds, hiddenRunIds } = computeBlindHiddenSets(
    posts,
    runs,
    caseItem,
  );
  for (let i = posts.length - 1; i >= 0; i -= 1) {
    const post = posts[i]!;
    if (isPostBlindHidden(post, caseItem, unpublishedSolicitIds, hiddenRunIds, hiddenPostIds)) {
      continue;
    }
    const question = readAskHumanQuestionFromPayload(post.payload);
    if (question) return question;
  }
  return null;
}

function renderCaseCardContent(
  doc: UiDocumentLike,
  card: UiElementLike,
  caseItem: BoardCompactCaseProjection,
  selected: boolean,
  nowMs: number,
  callbacks: CaseCardCallbacks,
): void {
  const exitDisplay = resolveCaseExitDisplay(caseItem);
  const unresolved = resolveUnresolvedRunIds(caseItem);
  const actionsList = extractSuggestedActions(caseItem);

  card.setAttribute(
    'class',
    `ov-card ov-case-card ov-case-state-${caseItem.state}${selected ? ' is-selected' : ''}`,
  );
  card.setAttribute('data-case-id', caseItem.caseId);
  card.setAttribute('data-case-state', caseItem.state);
  card.setAttribute('data-revision', String(caseItem.revision));
  card.setAttribute('tabindex', '0');

  // waiting 卡片必带 data-exit-class；closed 有结构化 exit 才带；running 清除旧出点
  if (exitDisplay) {
    card.setAttribute('data-exit-class', exitDisplay.exitClass);
  } else {
    card.removeAttribute?.('data-exit-class');
  }

  const header = createEl(doc, 'div', { class: 'ov-card-header' });
  const titleWrap = createEl(doc, 'div', { class: 'ov-card-title-wrap' });
  titleWrap.appendChild(createEl(doc, 'span', { class: 'ov-card-title' }, caseItem.title || caseItem.caseId));
  titleWrap.appendChild(
    createEl(doc, 'span', { class: 'ov-badge ov-badge-template' }, formatCaseTemplateLabel(caseItem.template)),
  );

  if (caseItem.state === 'running') {
    titleWrap.appendChild(createEl(doc, 'span', { class: 'ov-badge ov-status-running' }, '运行中'));
  } else if (exitDisplay) {
    titleWrap.appendChild(
      createEl(
        doc,
        'span',
        {
          class: `ov-badge ov-exit-badge ov-tone-${exitDisplay.meta.tone}`,
          'data-exit-class': exitDisplay.exitClass,
        },
        exitDisplay.meta.badge,
      ),
    );
  } else if (caseItem.state === 'closed') {
    titleWrap.appendChild(createEl(doc, 'span', { class: 'ov-badge ov-badge-neutral' }, '已结案'));
  }

  if (caseItem.blindReviewPending) {
    titleWrap.appendChild(createEl(doc, 'span', { class: 'ov-badge ov-badge-blind' }, '盲审保护'));
  }
  header.appendChild(titleWrap);

  const timePrefix =
    caseItem.state === 'closed'
      ? '结案'
      : exitDisplay
        ? exitDisplay.timePrefix
        : '更新';
  const timeIso = caseItem.closedAt ?? caseItem.updatedAt;
  header.appendChild(
    createEl(
      doc,
      'span',
      {
        class: 'ov-time',
        'data-live-time': timeIso,
        'data-time-prefix': timePrefix,
      },
      `${timePrefix} ${formatClockOrDate(timeIso, nowMs)}`,
    ),
  );

  const summary = createEl(doc, 'div', {
    class: 'ov-card-summary',
    ...(exitDisplay && caseItem.state === 'waiting'
      ? { 'data-exit-class': exitDisplay.exitClass }
      : {}),
  });

  if (exitDisplay) {
    summary.appendChild(
      createEl(doc, 'p', { class: 'ov-summary-text' }, `出点原因：${exitDisplay.reason}`),
    );
  } else if (caseItem.reason) {
    summary.appendChild(
      createEl(doc, 'p', { class: 'ov-summary-text' }, `状态说明：${caseItem.reason}`),
    );
  }

  if (unresolved.length > 0) {
    summary.appendChild(
      createEl(
        doc,
        'p',
        { class: 'ov-unresolved-summary', 'data-unresolved-count': String(unresolved.length) },
        `未停稳占位 ${unresolved.length} 项`,
      ),
    );
  }

  if (actionsList.length > 0) {
    const actionsRow = createEl(doc, 'div', { class: 'ov-suggested-actions' });
    for (const act of actionsList) {
      actionsRow.appendChild(
        createEl(
          doc,
          'span',
          {
            class: 'ov-badge ov-suggested-badge',
            'data-suggested-action': act.action,
          },
          act.label,
        ),
      );
    }
    summary.appendChild(actionsRow);
  }

  const cardActions = createEl(doc, 'div', { class: 'ov-card-actions' });
  const selectBtn = createEl(
    doc,
    'button',
    { type: 'button', class: 'ov-btn ov-btn-ghost', 'data-action': 'select-case', 'data-case-id': caseItem.caseId },
    selected ? '已选中' : '查看详情',
  );
  selectBtn.addEventListener?.('click', () => callbacks.onSelectCase(caseItem.caseId));
  cardActions.appendChild(selectBtn);

  const sceneBtn = createEl(
    doc,
    'button',
    { type: 'button', class: 'ov-btn ov-btn-ghost', 'data-action': 'open-scene-case', 'data-case-id': caseItem.caseId },
    '打开现场',
  );
  sceneBtn.addEventListener?.('click', () => callbacks.onOpenSceneCase(caseItem.caseId));
  cardActions.appendChild(sceneBtn);

  if (caseItem.state !== 'closed') {
    const stopBtn = createEl(
      doc,
      'button',
      { type: 'button', class: 'ov-btn ov-btn-danger', 'data-action': 'stop-case', 'data-case-id': caseItem.caseId },
      '停止协作',
    );
    stopBtn.addEventListener?.('click', () => callbacks.onStopCase(caseItem.caseId));
    cardActions.appendChild(stopBtn);
  }

  card.replaceChildren(header, summary, cardActions);
}

/** 渲染或复用 Case 卡片节点。 */
export function renderOrReuseCaseCard(
  doc: UiDocumentLike,
  reusePool: Map<string, UiElementLike>,
  caseItem: BoardCompactCaseProjection,
  selected: boolean,
  nowMs: number,
  callbacks: CaseCardCallbacks,
): UiElementLike {
  let card = reusePool.get(caseItem.caseId);
  if (!card) {
    card = createEl(doc, 'article', { 'data-case-id': caseItem.caseId });
    reusePool.set(caseItem.caseId, card);
  }
  renderCaseCardContent(doc, card, caseItem, selected, nowMs, callbacks);
  return card;
}

/** 渲染独立占位区（.ov-case-occupancy）：未释放 unknown Run、额外 unresolvedRunIds 及归属当前 Case 的遗留非活跃 writerRunId，绝不自动清除。 */
function renderOccupancySection(
  doc: UiDocumentLike,
  caseDetail: BoardCaseDetailProjection | BoardCompactCaseProjection,
  knownActiveRunIds?: ReadonlySet<string>,
): UiElementLike | null {
  const unresolvedIds = resolveUnresolvedRunIds(caseDetail);
  const full = 'runs' in caseDetail ? caseDetail : null;
  const caseRunIdSet = new Set(full ? full.runs.map((r) => r.runId) : []);
  const activeRunIdSet = new Set<string>(knownActiveRunIds ?? []);
  if (full) {
    for (const r of full.runs) {
      if (!isTerminalRunStatus(r.status)) {
        activeRunIdSet.add(r.runId);
      }
    }
  }
  const unknownRuns = full
    ? full.runs.filter((r) => r.status === 'unknown' && !r.releasedAt)
    : [];
  const unknownRunIdSet = new Set(unknownRuns.map((r) => r.runId));
  const unresolvedIdSet = new Set(unresolvedIds);
  const extraUnresolvedIds = unresolvedIds.filter((id) => !unknownRunIdSet.has(id));
  // 仅当写锁属于当前 Case（命中本案 runs / unresolvedRunIds / ownerCaseId === caseId）且非活跃 Run 持锁时才报告遗留写锁，
  // 严禁把共享工作区上其他 Case 正在正常运行的写锁误报为当前 Case 遗留占位！
  const legacyWriterWorkspaces = full
    ? full.workspaces.filter((w) => {
        const wid = typeof w.writerRunId === 'string' ? w.writerRunId.trim() : '';
        if (wid.length === 0) return false;
        if (activeRunIdSet.has(wid)) return false;
        const belongsToCurrentCase =
          caseRunIdSet.has(wid) ||
          unresolvedIdSet.has(wid) ||
          w.ownerCaseId === caseDetail.caseId;
        return belongsToCurrentCase;
      })
    : [];

  if (
    unknownRuns.length === 0 &&
    extraUnresolvedIds.length === 0 &&
    legacyWriterWorkspaces.length === 0
  ) {
    return null;
  }

  const section = createEl(doc, 'section', {
    class: 'ov-detail-section ov-case-occupancy',
    'data-occupancy-section': 'true',
  });
  section.appendChild(createEl(doc, 'h4', undefined, '未停稳 / 写锁占位核查'));
  section.appendChild(
    createEl(
      doc,
      'p',
      { class: 'ov-occupancy-hint' },
      '以下运行或工作区仍存在写锁/未知占位。确认对应进程已彻底停稳后，请在主对话显式执行 release 释放占用（看板绝不自动清除）。',
    ),
  );

  const list = createEl(doc, 'ul', { class: 'ov-occupancy-list' });
  for (const run of unknownRuns) {
    list.appendChild(
      createEl(
        doc,
        'li',
        { 'data-occupancy-run-id': run.runId },
        `未释放 unknown Run：${run.runId}（成员 ${run.memberId}）— 请在主对话执行 release`,
      ),
    );
  }
  for (const id of extraUnresolvedIds) {
    list.appendChild(
      createEl(
        doc,
        'li',
        { 'data-occupancy-run-id': id },
        `未停稳占位 Run：${id} — 请在主对话执行 release 后再恢复`,
      ),
    );
  }
  for (const ws of legacyWriterWorkspaces) {
    list.appendChild(
      createEl(
        doc,
        'li',
        { 'data-occupancy-writer-run-id': ws.writerRunId ?? '' },
        `遗留工作区写锁（${ws.id}）：writerRunId=${ws.writerRunId} — 确认停稳后请在主对话 release`,
      ),
    );
  }
  section.appendChild(list);
  return section;
}

/** 渲染 Case 完整详情面板（含 .ov-case-waiting、.ov-case-occupancy、成员、工作区、.ov-case-post-list 与关联 Run）。 */
export function renderCaseDetailPanel(
  doc: UiDocumentLike,
  caseDetail: BoardCaseDetailProjection | BoardCompactCaseProjection,
  nowMs: number,
  callbacks: CaseCardCallbacks,
  knownActiveRunIds?: ReadonlySet<string>,
  postsIncomplete = false,
): UiElementLike {
  const exitDisplay = resolveCaseExitDisplay(caseDetail);
  const unresolved = resolveUnresolvedRunIds(caseDetail);
  const suggested = extractSuggestedActions(caseDetail);
  const full = 'posts' in caseDetail ? caseDetail : null;

  const panel = createEl(doc, 'div', {
    class: 'ov-detail-panel ov-case-detail',
    'data-detail-case-id': caseDetail.caseId,
    'data-case-state': caseDetail.state,
    ...(exitDisplay ? { 'data-exit-class': exitDisplay.exitClass } : {}),
  });

  const head = createEl(doc, 'div', { class: 'ov-detail-header' });
  const titleBox = createEl(doc, 'div', { class: 'ov-detail-title-box' });
  titleBox.appendChild(createEl(doc, 'h3', undefined, caseDetail.title || caseDetail.caseId));
  if (exitDisplay) {
    titleBox.appendChild(
      createEl(
        doc,
        'span',
        {
          class: `ov-badge ov-exit-badge ov-tone-${exitDisplay.meta.tone}`,
          'data-exit-class': exitDisplay.exitClass,
        },
        exitDisplay.meta.badge,
      ),
    );
  }
  head.appendChild(titleBox);

  const headActions = createEl(doc, 'div', { class: 'ov-detail-actions' });
  const sceneBtn = createEl(
    doc,
    'button',
    { type: 'button', class: 'ov-btn', 'data-action': 'detail-open-scene-case', 'data-case-id': caseDetail.caseId },
    '打开现场',
  );
  sceneBtn.addEventListener?.('click', () => callbacks.onOpenSceneCase(caseDetail.caseId));
  headActions.appendChild(sceneBtn);

  if (caseDetail.state !== 'closed') {
    const stopBtn = createEl(
      doc,
      'button',
      { type: 'button', class: 'ov-btn ov-btn-danger', 'data-action': 'detail-stop-case', 'data-case-id': caseDetail.caseId },
      '停止协作',
    );
    stopBtn.addEventListener?.('click', () => callbacks.onStopCase(caseDetail.caseId));
    headActions.appendChild(stopBtn);
  }
  head.appendChild(headActions);
  panel.appendChild(head);

  // 等待决策面板（.ov-case-waiting）
  if (caseDetail.state === 'waiting' && exitDisplay) {
    const waitingPanel = createEl(doc, 'section', {
      class: `ov-detail-section ov-case-waiting ov-tone-${exitDisplay.meta.tone}`,
      'data-exit-class': exitDisplay.exitClass,
    });
    waitingPanel.appendChild(createEl(doc, 'h4', undefined, exitDisplay.meta.waitingPanelTitle));
    waitingPanel.appendChild(
      createEl(doc, 'p', { class: 'ov-waiting-reason' }, `原因：${exitDisplay.reason}`),
    );

    if (full) {
      if (postsIncomplete) {
        waitingPanel.appendChild(
          createEl(
            doc,
            'p',
            { class: 'ov-waiting-incomplete', 'data-posts-incomplete': 'true' },
            '协作时间线续页未完整加载至末页，暂不展示可能已过期的历史提问，请刷新重试。',
          ),
        );
      } else {
        const askQuestion = extractLatestVisibleAskHumanQuestion(full.posts, caseDetail, full.runs);
        if (askQuestion) {
          const qBox = createEl(doc, 'div', {
            class: 'ov-ask-human-box',
            'data-ask-human-question': 'true',
          });
          qBox.appendChild(createEl(doc, 'strong', undefined, '待人工回复的问题：'));
          qBox.appendChild(renderSafeMarkdown(doc, askQuestion));
          waitingPanel.appendChild(qBox);
        }
      }
    }

    if (unresolved.length > 0) {
      const uWrap = createEl(doc, 'div', { class: 'ov-waiting-unresolved' });
      uWrap.appendChild(
        createEl(doc, 'p', undefined, `未停稳占位 ${unresolved.length} 项（请先在主对话执行 release 再恢复）：`),
      );
      const ul = createEl(doc, 'ul');
      for (const runId of unresolved) {
        ul.appendChild(createEl(doc, 'li', { 'data-unresolved-run-id': runId }, runId));
      }
      uWrap.appendChild(ul);
      waitingPanel.appendChild(uWrap);
    }

    if (suggested.length > 0) {
      const sWrap = createEl(doc, 'div', { class: 'ov-suggested-actions' });
      sWrap.appendChild(createEl(doc, 'span', { class: 'ov-muted' }, '主对话建议动作：'));
      for (const act of suggested) {
        sWrap.appendChild(
          createEl(
            doc,
            'span',
            { class: 'ov-badge ov-suggested-badge', 'data-suggested-action': act.action },
            act.label,
          ),
        );
      }
      waitingPanel.appendChild(sWrap);
    }
    panel.appendChild(waitingPanel);
  }

  // 独立占位区（.ov-case-occupancy）
  const occupancySection = renderOccupancySection(doc, caseDetail, knownActiveRunIds);
  if (occupancySection) {
    panel.appendChild(occupancySection);
  }

  // 基础元信息
  const metaSec = createEl(doc, 'section', { class: 'ov-detail-section' });
  const dl = createEl(doc, 'dl', { class: 'ov-kv-grid' });
  const addKv = (k: string, v: string): void => {
    dl.appendChild(createEl(doc, 'dt', undefined, k));
    dl.appendChild(createEl(doc, 'dd', undefined, v));
  };
  addKv('模板 / 状态', `${formatCaseTemplateLabel(caseDetail.template)} / ${caseDetail.state}`);
  addKv('版本 / 段号', `rev=${caseDetail.revision} · segment=${caseDetail.segment} · 剩余预算=${caseDetail.remainingRuns}`);
  addKv('项目根目录', caseDetail.projectRoot);
  addKv(
    caseDetail.state === 'closed' ? '结案时间' : '更新时间',
    formatClockOrDate(caseDetail.closedAt ?? caseDetail.updatedAt, nowMs),
  );
  metaSec.appendChild(dl);
  panel.appendChild(metaSec);

  if (!full) {
    return panel;
  }

  // 成员列表
  if (full.members.length > 0) {
    const mSec = createEl(doc, 'section', { class: 'ov-detail-section' });
    mSec.appendChild(createEl(doc, 'h4', undefined, `协作席位（${full.members.length}）`));
    const ul = createEl(doc, 'ul', { class: 'ov-member-list' });
    for (const m of full.members) {
      const id = String(m['id'] ?? '');
      const role = String(m['role'] ?? '');
      const adapter = String(m['adapter'] ?? '');
      const access = String(m['access'] ?? 'read');
      ul.appendChild(createEl(doc, 'li', undefined, `${id} · ${role} (${adapter}, ${access})`));
    }
    mSec.appendChild(ul);
    panel.appendChild(mSec);
  }

  // 工作区列表
  if (full.workspaces.length > 0) {
    const wSec = createEl(doc, 'section', { class: 'ov-detail-section' });
    wSec.appendChild(createEl(doc, 'h4', undefined, `关联工作区（${full.workspaces.length}）`));
    const ul = createEl(doc, 'ul', { class: 'ov-workspace-list' });
    for (const w of full.workspaces) {
      const writerTag = w.writerRunId ? ` · writer=${w.writerRunId}` : '';
      ul.appendChild(createEl(doc, 'li', undefined, `[${w.kind}] ${w.checkoutRoot}${writerTag}`));
    }
    wSec.appendChild(ul);
    panel.appendChild(wSec);
  }

  const { unpublishedSolicitIds, hiddenPostIds, hiddenRunIds } = computeBlindHiddenSets(
    full.posts,
    full.runs,
    caseDetail,
  );

  // 关联 Run 列表
  if (full.runs.length > 0) {
    const rSec = createEl(doc, 'section', { class: 'ov-detail-section' });
    rSec.appendChild(createEl(doc, 'h4', undefined, `关联运行（${full.runs.length}）`));
    const ul = createEl(doc, 'ul', { class: 'ov-embedded-run-list' });
    for (const r of full.runs) {
      const blind =
        hiddenRunIds.has(r.runId) || isRunBlindHidden(r, caseDetail, unpublishedSolicitIds);
      const li = createEl(doc, 'li', {
        'data-embedded-run-id': r.runId,
        'data-blind-hidden': String(blind),
      });
      const btn = createEl(
        doc,
        'button',
        { type: 'button', class: 'ov-link-btn', 'data-action': 'select-embedded-run', 'data-run-id': r.runId },
        `${r.runId} (${r.memberId} · ${formatRunStatusLabel(r.status)})${blind ? ' [盲审屏蔽]' : ''}`,
      );
      btn.addEventListener?.('click', () => callbacks.onSelectRun(r.runId));
      li.appendChild(btn);
      ul.appendChild(li);
    }
    rSec.appendChild(ul);
    panel.appendChild(rSec);
  }

  // 帖子时间线（.ov-case-post-list），严格执行盲审防泄屏蔽
  const pSec = createEl(doc, 'section', { class: 'ov-detail-section' });
  pSec.appendChild(createEl(doc, 'h4', undefined, `协作时间线（${full.posts.length}）`));
  const postList = createEl(doc, 'ol', { class: 'ov-case-post-list' });

  for (const post of full.posts) {
    const blind = isPostBlindHidden(
      post,
      caseDetail,
      unpublishedSolicitIds,
      hiddenRunIds,
      hiddenPostIds,
    );
    const li = createEl(doc, 'li', {
      class: `ov-post-item${blind ? ' is-blind-hidden' : ''}`,
      'data-post-id': String(post.id),
      'data-post-kind': post.kind,
      'data-blind-hidden': String(blind),
    });
    const postHead = createEl(doc, 'div', { class: 'ov-post-head' });
    postHead.appendChild(
      createEl(
        doc,
        'span',
        { class: 'ov-post-meta' },
        `#${post.id} · ${post.kind} · ${post.fromMember ?? 'system'} · ${formatClockOrDate(post.createdAt, nowMs)}`,
      ),
    );
    li.appendChild(postHead);

    if (blind) {
      li.appendChild(createEl(doc, 'p', { class: 'ov-blind-notice' }, BLIND_MASK_NOTICE));
    } else {
      const bodyText =
        typeof post.payload['text'] === 'string'
          ? post.payload['text']
          : typeof post.payload['summary'] === 'string'
            ? post.payload['summary']
            : typeof post.payload['question'] === 'string'
              ? post.payload['question']
              : typeof post.payload['message'] === 'string'
                ? post.payload['message']
                : typeof post.payload['activityText'] === 'string'
                  ? post.payload['activityText']
                  : '';
      if (bodyText.length > 0) {
        li.appendChild(renderSafeMarkdown(doc, bodyText));
      }
    }
    postList.appendChild(li);
  }

  pSec.appendChild(postList);
  panel.appendChild(pSec);
  return panel;
}

// packages/ui/src/run-card.ts — Run 列表卡片复用与 Run 详情视图（执行信息、stopEvidence、报告/Diff 切片与盲审屏蔽）

import type {
  BoardCompactCaseProjection,
  BoardRunDetailProjection,
  BoardRunProjection,
} from '@ovsr/protocol/ui';
import { renderSafeMarkdown } from './markdown.ts';
import {
  BLIND_MASK_NOTICE,
  collectRunWarnings,
  createEl,
  formatBytes,
  formatClockOrDate,
  formatElapsed,
  formatRunStatusLabel,
  isEphemeralBoardRun,
  isRunBlindHidden,
  type UiDocumentLike,
  type UiElementLike,
} from './primitives.ts';
import { artifactBufferKey, type ArtifactBufferState } from './state-store.ts';

export interface RunCardCallbacks {
  readonly onSelectRun: (runId: string) => void;
  readonly onStopRun: (runId: string) => void;
  readonly onOpenScene: (runId: string) => void;
  readonly onLoadArtifact: (runId: string, kind: 'report' | 'diff', reset?: boolean) => void;
}

const STOP_EVIDENCE_KEYS = [
  'protocolStop',
  'forced',
  'killExit',
  'exitSeen',
  'closeSeen',
  'residualRisk',
] as const;

function readNestedModel(container: unknown): string | null {
  if (!container || typeof container !== 'object' || Array.isArray(container)) return null;
  const val = (container as Record<string, unknown>)['model'];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
}

function resolveRequestedAndObservedModels(run: BoardRunProjection): {
  readonly requested: string;
  readonly observed: string;
} {
  const bindingCfg =
    run.binding['config'] && typeof run.binding['config'] === 'object'
      ? (run.binding['config'] as Record<string, unknown>)
      : null;

  const requested =
    readNestedModel(run.binding['requested']) ??
    readNestedModel(bindingCfg?.['requested']) ??
    readNestedModel(run.execution) ??
    readNestedModel(run.input) ??
    '默认';

  // observed 严格仅读取真实观测来源，缺失如实显示 "—"，绝不将 requested execution.model 伪造为 observed
  const observed =
    readNestedModel(run.execution['observed']) ??
    readNestedModel(run.binding['observed']) ??
    readNestedModel(bindingCfg?.['observed']) ??
    readNestedModel(run.binding) ??
    '—';

  return { requested, observed };
}

function renderRunCardContent(
  doc: UiDocumentLike,
  card: UiElementLike,
  run: BoardRunProjection,
  parentCase: BoardCompactCaseProjection | undefined,
  selected: boolean,
  nowMs: number,
  callbacks: RunCardCallbacks,
): void {
  const blindHidden = isRunBlindHidden(run, parentCase);
  const ephemeral = isEphemeralBoardRun(run);

  card.setAttribute(
    'class',
    `ov-card ov-run-card${selected ? ' is-selected' : ''}${blindHidden ? ' is-blind-hidden' : ''}`,
  );
  card.setAttribute('data-run-id', run.runId);
  card.setAttribute('data-status', run.status);
  card.setAttribute('data-ephemeral', String(ephemeral));
  card.setAttribute('data-blind-hidden', String(blindHidden));
  card.setAttribute('tabindex', '0');

  const header = createEl(doc, 'div', { class: 'ov-card-header' });
  const titleWrap = createEl(doc, 'div', { class: 'ov-card-title-wrap' });
  titleWrap.appendChild(
    createEl(doc, 'span', { class: 'ov-card-title' }, `${run.memberId} · ${run.adapter}`),
  );
  titleWrap.appendChild(
    createEl(
      doc,
      'span',
      { class: `ov-badge ov-status-${run.status}`, 'data-status-badge': run.status },
      formatRunStatusLabel(run.status),
    ),
  );
  if (ephemeral) {
    titleWrap.appendChild(createEl(doc, 'span', { class: 'ov-badge ov-badge-neutral' }, '临时轮'));
  }
  if (blindHidden) {
    titleWrap.appendChild(createEl(doc, 'span', { class: 'ov-badge ov-badge-blind' }, '盲审屏蔽'));
  }
  header.appendChild(titleWrap);

  const meta = createEl(doc, 'div', { class: 'ov-card-meta' });
  meta.appendChild(
    createEl(
      doc,
      'span',
      {
        class: 'ov-elapsed',
        'data-live-elapsed': run.startedAt ?? '',
        'data-live-ended': run.endedAt ?? '',
      },
      formatElapsed(run.startedAt, run.endedAt, nowMs),
    ),
  );
  meta.appendChild(
    createEl(
      doc,
      'span',
      { class: 'ov-time', 'data-live-time': run.updatedAt },
      formatClockOrDate(run.updatedAt, nowMs),
    ),
  );
  header.appendChild(meta);

  const summary = createEl(doc, 'div', { class: 'ov-card-summary' });
  if (blindHidden) {
    summary.appendChild(createEl(doc, 'p', { class: 'ov-blind-notice' }, BLIND_MASK_NOTICE));
  } else {
    const text = run.activityText ?? run.preview ?? `${run.purpose} (${run.access})`;
    summary.appendChild(createEl(doc, 'p', { class: 'ov-summary-text' }, text));

    const stats = createEl(doc, 'div', { class: 'ov-summary-stats' });
    stats.appendChild(createEl(doc, 'span', { class: 'ov-chip' }, `${run.purpose}/${run.access}`));
    if (typeof run.changedCount === 'number') {
      stats.appendChild(
        createEl(
          doc,
          'span',
          { class: 'ov-chip' },
          `变更 ${run.changedCount} (+${run.addedCount ?? 0}/-${run.deletedCount ?? 0})`,
        ),
      );
    }
    if (run.beforeCount > 0 || run.afterCount > 0) {
      stats.appendChild(
        createEl(doc, 'span', { class: 'ov-chip' }, `证据 ${run.beforeCount}/${run.afterCount}`),
      );
    }
    if (run.worktreeState) {
      stats.appendChild(
        createEl(doc, 'span', { class: 'ov-chip' }, `worktree:${run.worktreeState}`),
      );
    }
    summary.appendChild(stats);
  }

  const actions = createEl(doc, 'div', { class: 'ov-card-actions' });
  const selectBtn = createEl(
    doc,
    'button',
    { type: 'button', class: 'ov-btn ov-btn-ghost', 'data-action': 'select-run', 'data-run-id': run.runId },
    selected ? '已选中' : '查看详情',
  );
  selectBtn.addEventListener?.('click', () => callbacks.onSelectRun(run.runId));
  actions.appendChild(selectBtn);

  if (!blindHidden && !ephemeral && run.canOpenScene) {
    const sceneBtn = createEl(
      doc,
      'button',
      { type: 'button', class: 'ov-btn ov-btn-ghost', 'data-action': 'open-scene-run', 'data-run-id': run.runId },
      '打开现场',
    );
    sceneBtn.addEventListener?.('click', () => callbacks.onOpenScene(run.runId));
    actions.appendChild(sceneBtn);
  }

  if (run.canStop) {
    const stopBtn = createEl(
      doc,
      'button',
      { type: 'button', class: 'ov-btn ov-btn-danger', 'data-action': 'stop-run', 'data-run-id': run.runId },
      '停止',
    );
    stopBtn.addEventListener?.('click', () => callbacks.onStopRun(run.runId));
    actions.appendChild(stopBtn);
  }

  card.replaceChildren(header, summary, actions);
}

/** 渲染或复用 Run 卡片节点，保持卡片实例映射稳定。 */
export function renderOrReuseRunCard(
  doc: UiDocumentLike,
  reusePool: Map<string, UiElementLike>,
  run: BoardRunProjection,
  parentCase: BoardCompactCaseProjection | undefined,
  selected: boolean,
  nowMs: number,
  callbacks: RunCardCallbacks,
): UiElementLike {
  let card = reusePool.get(run.runId);
  if (!card) {
    card = createEl(doc, 'article', { 'data-run-id': run.runId });
    reusePool.set(run.runId, card);
  }
  renderRunCardContent(doc, card, run, parentCase, selected, nowMs, callbacks);
  return card;
}

function appendKeyValueRow(
  doc: UiDocumentLike,
  dl: UiElementLike,
  label: string,
  value: string,
): void {
  dl.appendChild(createEl(doc, 'dt', undefined, label));
  dl.appendChild(createEl(doc, 'dd', undefined, value));
}

function renderArtifactSection(
  doc: UiDocumentLike,
  run: BoardRunProjection,
  kind: 'report' | 'diff',
  buffer: ArtifactBufferState | undefined,
  callbacks: RunCardCallbacks,
): UiElementLike {
  const title = kind === 'report' ? '完整报告' : '变更 Diff';
  const totalBytes =
    buffer?.totalBytes ?? (kind === 'report' ? run.reportBytes : run.diffBytes);

  const section = createEl(doc, 'section', {
    class: 'ov-detail-section ov-artifact-section',
    'data-artifact-kind': kind,
  });
  const head = createEl(doc, 'div', { class: 'ov-section-head' });
  head.appendChild(
    createEl(doc, 'h4', undefined, `${title}（${formatBytes(totalBytes)}）`),
  );

  const loadBtn = createEl(
    doc,
    'button',
    {
      type: 'button',
      class: 'ov-btn ov-btn-ghost',
      'data-action': `load-${kind}`,
      'data-run-id': run.runId,
    },
    buffer?.loading
      ? '加载中…'
      : !buffer
        ? `加载${title}（32 KiB）`
        : buffer.hasMore
          ? '继续追加 32 KiB'
          : '重新加载',
  );
  if (buffer?.loading) {
    loadBtn.disabled = true;
    loadBtn.setAttribute('disabled', 'true');
  }
  loadBtn.addEventListener?.('click', () => {
    const shouldReset = Boolean(buffer && !buffer.hasMore);
    callbacks.onLoadArtifact(run.runId, kind, shouldReset);
  });
  head.appendChild(loadBtn);
  section.appendChild(head);

  if (buffer?.error) {
    section.appendChild(createEl(doc, 'p', { class: 'ov-inline-error' }, buffer.error));
  }

  if (buffer && buffer.content.length > 0) {
    if (kind === 'report') {
      section.appendChild(renderSafeMarkdown(doc, buffer.content));
    } else {
      section.appendChild(createEl(doc, 'pre', { class: 'ov-diff-pre' }, buffer.content));
    }
  } else if (kind === 'report' && run.reportPreview) {
    section.appendChild(renderSafeMarkdown(doc, run.reportPreview));
  } else {
    section.appendChild(createEl(doc, 'p', { class: 'ov-muted' }, '尚未加载切片内容。'));
  }

  return section;
}

/** 渲染 Run 完整详情面板（含盲审防泄、requested/observed、stopEvidence、报告/Diff 切片与证据）。 */
export function renderRunDetailPanel(
  doc: UiDocumentLike,
  run: BoardRunDetailProjection | BoardRunProjection,
  parentCase: BoardCompactCaseProjection | undefined,
  artifactBuffers: ReadonlyMap<string, ArtifactBufferState>,
  nowMs: number,
  callbacks: RunCardCallbacks,
): UiElementLike {
  const blindHidden = isRunBlindHidden(run, parentCase);
  const ephemeral = isEphemeralBoardRun(run);
  const panel = createEl(doc, 'div', {
    class: 'ov-detail-panel ov-run-detail',
    'data-detail-run-id': run.runId,
    'data-blind-hidden': String(blindHidden),
  });

  const head = createEl(doc, 'div', { class: 'ov-detail-header' });
  head.appendChild(createEl(doc, 'h3', undefined, `Run · ${run.runId}`));
  const headActions = createEl(doc, 'div', { class: 'ov-detail-actions' });
  if (!blindHidden && !ephemeral && run.canOpenScene) {
    const btn = createEl(
      doc,
      'button',
      { type: 'button', class: 'ov-btn', 'data-action': 'detail-open-scene', 'data-run-id': run.runId },
      '打开现场',
    );
    btn.addEventListener?.('click', () => callbacks.onOpenScene(run.runId));
    headActions.appendChild(btn);
  }
  if (run.canStop) {
    const btn = createEl(
      doc,
      'button',
      { type: 'button', class: 'ov-btn ov-btn-danger', 'data-action': 'detail-stop-run', 'data-run-id': run.runId },
      '停止运行',
    );
    btn.addEventListener?.('click', () => callbacks.onStopRun(run.runId));
    headActions.appendChild(btn);
  }
  head.appendChild(headActions);
  panel.appendChild(head);

  // 基础进度信息（盲审安全允许展示）
  const infoSection = createEl(doc, 'section', { class: 'ov-detail-section' });
  const dl = createEl(doc, 'dl', { class: 'ov-kv-grid' });
  appendKeyValueRow(doc, dl, '成员 / 驱动', `${run.memberId} / ${run.adapter}`);
  appendKeyValueRow(doc, dl, '状态', `${formatRunStatusLabel(run.status)}${run.reason ? ` (${run.reason})` : ''}`);
  appendKeyValueRow(doc, dl, '所属协作', `${run.caseId} (segment ${run.segment})`);
  appendKeyValueRow(doc, dl, '耗时', formatElapsed(run.startedAt, run.endedAt, nowMs));
  appendKeyValueRow(doc, dl, '投递阶段', run.sendState);
  infoSection.appendChild(dl);
  panel.appendChild(infoSection);

  // 盲审防泄：绝不渲染隐藏 Run 的正文、工具、证据、警告及产物入口
  if (blindHidden) {
    const maskBox = createEl(doc, 'section', {
      class: 'ov-detail-section ov-blind-box',
      'data-blind-masked': 'true',
    });
    maskBox.appendChild(createEl(doc, 'p', { class: 'ov-blind-notice' }, BLIND_MASK_NOTICE));
    panel.appendChild(maskBox);
    return panel;
  }

  // Requested vs Observed 执行详情
  const execSection = createEl(doc, 'section', { class: 'ov-detail-section' });
  execSection.appendChild(createEl(doc, 'h4', undefined, '执行规格（Requested / Observed）'));
  const execDl = createEl(doc, 'dl', { class: 'ov-kv-grid' });
  const { requested: reqModel, observed: obsModel } = resolveRequestedAndObservedModels(run);
  appendKeyValueRow(doc, execDl, '模型', `requested: ${reqModel} / observed: ${obsModel}`);
  appendKeyValueRow(
    doc,
    execDl,
    '隔离与会话',
    `${run.isolation ?? 'direct'} · ${ephemeral ? '临时轮（无持久化现场）' : run.threadId ? `持久线程 ${run.threadId}` : '标准会话'}`,
  );
  if (run.worktreeRetentionItem) {
    appendKeyValueRow(
      doc,
      execDl,
      'Worktree 留存',
      `${run.worktreeRetentionItem.state} (${run.worktreeRetentionItem.group})`,
    );
  }
  execSection.appendChild(execDl);
  panel.appendChild(execSection);

  // stopEvidence（规范 6 键 + 可选 result.endTurnReceived）
  const stopEvidence =
    run.result?.['stopEvidence'] && typeof run.result['stopEvidence'] === 'object'
      ? (run.result['stopEvidence'] as Record<string, unknown>)
      : run.execution['stopEvidence'] && typeof run.execution['stopEvidence'] === 'object'
        ? (run.execution['stopEvidence'] as Record<string, unknown>)
        : null;
  if (stopEvidence) {
    const seSection = createEl(doc, 'section', {
      class: 'ov-detail-section',
      'data-section': 'stop-evidence',
    });
    seSection.appendChild(createEl(doc, 'h4', undefined, '停稳证据（stopEvidence）'));
    const seDl = createEl(doc, 'dl', { class: 'ov-kv-grid' });
    for (const key of STOP_EVIDENCE_KEYS) {
      if (stopEvidence[key] !== undefined) {
        appendKeyValueRow(doc, seDl, key, String(stopEvidence[key]));
      }
    }
    if (run.result?.['endTurnReceived'] !== undefined) {
      appendKeyValueRow(doc, seDl, 'endTurnReceived', String(run.result['endTurnReceived']));
    }
    seSection.appendChild(seDl);
    panel.appendChild(seSection);
  }

  // 运行告警（盲审防泄之后才渲染）
  const warnings = collectRunWarnings(run);
  if (warnings.length > 0) {
    const warnSection = createEl(doc, 'section', {
      class: 'ov-detail-section',
      'data-section': 'warnings',
    });
    warnSection.appendChild(createEl(doc, 'h4', undefined, `告警（${warnings.length}）`));
    const warnList = createEl(doc, 'ul', { class: 'ov-detail-list' });
    for (const w of warnings) {
      warnList.appendChild(createEl(doc, 'li', { class: 'ov-badge ov-badge--warn' }, w));
    }
    warnSection.appendChild(warnList);
    panel.appendChild(warnSection);
  }

  // 工具调用记录（盲审防泄之后才渲染）
  const rawToolEvents = Array.isArray(run.result?.['toolEvents'])
    ? (run.result!['toolEvents'] as readonly unknown[])
    : [];
  if (rawToolEvents.length > 0) {
    const toolSection = createEl(doc, 'section', {
      class: 'ov-detail-section',
      'data-section': 'tool-events',
    });
    toolSection.appendChild(createEl(doc, 'h4', undefined, `工具调用记录（${rawToolEvents.length}）`));
    const toolList = createEl(doc, 'ul', { class: 'ov-detail-list' });
    for (const rawEv of rawToolEvents) {
      if (!rawEv || typeof rawEv !== 'object') continue;
      const ev = rawEv as Record<string, unknown>;
      const title =
        typeof ev['title'] === 'string' && ev['title'].trim().length > 0
          ? ev['title'].trim()
          : typeof ev['toolName'] === 'string' && ev['toolName'].trim().length > 0
            ? ev['toolName'].trim()
            : typeof ev['kind'] === 'string'
              ? ev['kind']
              : 'tool';
      const status = typeof ev['status'] === 'string' && ev['status'].length > 0 ? ` [${ev['status']}]` : '';
      toolList.appendChild(createEl(doc, 'li', undefined, `${title}${status}`));
    }
    toolSection.appendChild(toolList);
    panel.appendChild(toolSection);
  }

  // 证据统计与结构化证据条目（盲审防泄之后才渲染）
  const rawEvidenceItems = Array.isArray(run.result?.['evidence'])
    ? (run.result!['evidence'] as readonly unknown[])
    : [];
  if (run.beforeCount > 0 || run.afterCount > 0 || rawEvidenceItems.length > 0) {
    const evSection = createEl(doc, 'section', {
      class: 'ov-detail-section',
      'data-section': 'evidence',
    });
    const heading =
      run.beforeCount > 0 || run.afterCount > 0
        ? `图像/视觉证据（前 ${run.beforeCount} / 后 ${run.afterCount}${rawEvidenceItems.length > 0 ? ` · 条目 ${rawEvidenceItems.length}` : ''}）`
        : `证据条目（${rawEvidenceItems.length}）`;
    evSection.appendChild(createEl(doc, 'h4', undefined, heading));
    if (rawEvidenceItems.length > 0) {
      const evList = createEl(doc, 'ul', { class: 'ov-detail-list' });
      for (const rawItem of rawEvidenceItems) {
        if (!rawItem || typeof rawItem !== 'object') continue;
        const item = rawItem as Record<string, unknown>;
        const kind = typeof item['kind'] === 'string' ? item['kind'] : 'evidence';
        const label =
          typeof item['uri'] === 'string'
            ? item['uri']
            : typeof item['label'] === 'string'
              ? item['label']
              : typeof item['path'] === 'string'
                ? item['path']
                : '';
        evList.appendChild(createEl(doc, 'li', undefined, label ? `${kind}: ${label}` : kind));
      }
      evSection.appendChild(evList);
    }
    panel.appendChild(evSection);
  }

  // 报告与 Diff 32 KiB 切片入口
  if (run.hasReport || run.reportPreview) {
    panel.appendChild(
      renderArtifactSection(
        doc,
        run,
        'report',
        artifactBuffers.get(artifactBufferKey(run.runId, 'report')),
        callbacks,
      ),
    );
  }
  if (run.hasDiff) {
    panel.appendChild(
      renderArtifactSection(
        doc,
        run,
        'diff',
        artifactBuffers.get(artifactBufferKey(run.runId, 'diff')),
        callbacks,
      ),
    );
  }

  return panel;
}

// packages/ui/src/components/CaseTimeline.tsx — Case 协作时间线（按 segment 分组、默认折叠 control 帖、结构化 parsedAction/actionError 与可见 ask_human.options）

import { useMemo, useState } from 'react';
import type { BoardCaseDetailProjection, BoardPostProjection } from '@ovsr/protocol/ui';
import {
  BLIND_MASK_NOTICE,
  extractVisibleAskHumanFromPost,
  isPostBlindHidden,
  type UiBlindHiddenSets,
} from '../blind-visibility.ts';
import { LiveTime } from './live-clock.tsx';
import { SafeMarkdown } from './SafeMarkdown.tsx';

export interface CaseTimelineProps {
  readonly caseItem: BoardCaseDetailProjection;
  readonly blindSets: UiBlindHiddenSets;
  readonly postsIncomplete: boolean;
  readonly detailStale?: boolean;
  readonly canUpdateModelContext: boolean;
  readonly onSelectRun: (runId: string) => void;
  readonly onSelectAskOption: (postId: number, optionLabel?: string) => void;
}

interface ParsedActionDisplay {
  readonly actionName: string | null;
  readonly outcome: string | null;
  readonly implicit: boolean;
}

interface SegmentGroup {
  readonly segment: number;
  readonly posts: readonly BoardPostProjection[];
  readonly controlCount: number;
}

function readControlSummary(payload: Readonly<Record<string, unknown>>): string {
  const parts: string[] = [];
  if (typeof payload['action'] === 'string' && payload['action'].trim().length > 0) {
    parts.push(`控制动作：${payload['action'].trim()}`);
  }
  if (typeof payload['next'] === 'string' && payload['next'].trim().length > 0) {
    parts.push(`next=${payload['next'].trim()}`);
  }
  if (typeof payload['source'] === 'string' && payload['source'].trim().length > 0) {
    parts.push(`来源：${payload['source'].trim()}`);
  }
  const exitObj =
    payload['exit'] && typeof payload['exit'] === 'object' && !Array.isArray(payload['exit'])
      ? (payload['exit'] as Record<string, unknown>)
      : null;
  const reason =
    typeof payload['reason'] === 'string' && payload['reason'].trim().length > 0
      ? payload['reason'].trim()
      : typeof exitObj?.['reason'] === 'string' && exitObj['reason'].trim().length > 0
        ? exitObj['reason'].trim()
        : '';
  if (typeof exitObj?.['class'] === 'string' && exitObj['class'].trim().length > 0) {
    parts.push(`出点：${exitObj['class'].trim()}`);
  }
  if (reason.length > 0) {
    parts.push(`原因：${reason}`);
  }
  return parts.join(' · ');
}

function readPostBodyText(post: BoardPostProjection): string {
  const payload = post.payload;
  for (const key of ['text', 'summary', 'question', 'message', 'activityText'] as const) {
    const val = payload[key];
    if (typeof val === 'string' && val.trim().length > 0) return val;
  }
  if (post.kind === 'control') {
    return readControlSummary(payload);
  }
  return '';
}

function extractParsedActionDisplay(payload: Readonly<Record<string, unknown>>): ParsedActionDisplay | null {
  const parsedAction =
    payload['parsedAction'] && typeof payload['parsedAction'] === 'object' && !Array.isArray(payload['parsedAction'])
      ? (payload['parsedAction'] as Record<string, unknown>)
      : null;
  const rawInner =
    parsedAction?.['action'] && typeof parsedAction['action'] === 'object' && !Array.isArray(parsedAction['action'])
      ? (parsedAction['action'] as Record<string, unknown>)
      : payload['action'] && typeof payload['action'] === 'object' && !Array.isArray(payload['action'])
        ? (payload['action'] as Record<string, unknown>)
        : null;

  const actionName =
    typeof rawInner?.['action'] === 'string' && rawInner['action'].trim().length > 0
      ? rawInner['action'].trim()
      : typeof payload['action'] === 'string' && payload['action'].trim().length > 0
        ? payload['action'].trim()
        : null;
  const rawOutcome =
    typeof rawInner?.['outcome'] === 'string' && rawInner['outcome'].trim().length > 0
      ? rawInner['outcome'].trim()
      : typeof payload['outcome'] === 'string' && payload['outcome'].trim().length > 0
        ? payload['outcome'].trim()
        : null;
  const implicit = parsedAction?.['implicit'] === true;

  if (!actionName && !rawOutcome && !implicit) {
    return null;
  }
  return { actionName, outcome: rawOutcome, implicit };
}

function extractActionErrorText(payload: Readonly<Record<string, unknown>>): string | null {
  const formatErr = (raw: unknown): string | null => {
    if (typeof raw === 'string' && raw.trim().length > 0) {
      return raw.trim();
    }
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const obj = raw as Record<string, unknown>;
      const code = typeof obj['code'] === 'string' && obj['code'].trim() ? `[${obj['code'].trim()}] ` : '';
      const msg =
        typeof obj['message'] === 'string' && obj['message'].trim()
          ? obj['message'].trim()
          : typeof obj['reason'] === 'string' && obj['reason'].trim()
            ? obj['reason'].trim()
            : '';
      if (code || msg) return `${code}${msg}`.trim();
    }
    return null;
  };

  const direct = formatErr(payload['actionError']);
  if (direct) return direct;

  const parsedAction =
    payload['parsedAction'] && typeof payload['parsedAction'] === 'object' && !Array.isArray(payload['parsedAction'])
      ? (payload['parsedAction'] as Record<string, unknown>)
      : null;
  if (parsedAction && parsedAction['ok'] === false) {
    return formatErr(parsedAction['error']) ?? '协作动作解析失败';
  }
  return null;
}

function outcomeToneClass(outcome: string): string {
  switch (outcome) {
    case 'approve':
    case 'approved':
      return 'ov-tone-green';
    case 'changes_requested':
      return 'ov-tone-amber';
    case 'blocked':
      return 'ov-tone-red';
    default:
      return 'ov-tone-neutral';
  }
}

export function CaseTimeline({
  caseItem,
  blindSets,
  postsIncomplete,
  detailStale = false,
  canUpdateModelContext,
  onSelectRun,
  onSelectAskOption,
}: CaseTimelineProps) {
  const [showControlPosts, setShowControlPosts] = useState(false);

  const { groups, totalControlCount } = useMemo(() => {
    const bySeg = new Map<number, BoardPostProjection[]>();
    let controlCount = 0;
    for (const post of caseItem.posts) {
      if (post.kind === 'control') controlCount += 1;
      const seg = Number.isFinite(post.segment) ? post.segment : 0;
      const bucket = bySeg.get(seg);
      if (bucket) bucket.push(post);
      else bySeg.set(seg, [post]);
    }
    const sortedSegs = [...bySeg.keys()].sort((a, b) => a - b);
    const segGroups: SegmentGroup[] = sortedSegs.map((seg) => {
      const segPosts = bySeg.get(seg)!;
      const segControls = segPosts.filter((p) => p.kind === 'control').length;
      return { segment: seg, posts: segPosts, controlCount: segControls };
    });
    return { groups: segGroups, totalControlCount: controlCount };
  }, [caseItem.posts]);

  return (
    <section className="ov-section" data-timeline-section="true">
      <div className="ov-section-head">
        <h4>协作时间线（{caseItem.posts.length}）</h4>
        {totalControlCount > 0 ? (
          <button
            type="button"
            className="ov-btn ov-btn-ghost"
            data-action="toggle-control-posts"
            aria-expanded={showControlPosts}
            onClick={() => setShowControlPosts((prev) => !prev)}
          >
            {showControlPosts
              ? `收起系统控制帖（${totalControlCount}）`
              : `显示 ${totalControlCount} 条系统控制帖`}
          </button>
        ) : null}
      </div>

      {caseItem.posts.length === 0 ? (
        <p className="ov-muted">暂无时间线记录。</p>
      ) : (
        <div className="ov-timeline-segments">
          {groups.map((group) => {
            const visiblePosts = showControlPosts
              ? group.posts
              : group.posts.filter((p) => p.kind !== 'control');
            const hiddenControls = showControlPosts ? 0 : group.controlCount;

            return (
              <div
                key={`seg-${group.segment}`}
                className="ov-timeline-segment"
                data-timeline-segment={String(group.segment)}
              >
                <div className="ov-timeline-seg-head">
                  <span className="ov-timeline-seg-title">
                    Segment #{group.segment} · {group.posts.length} 条记录
                  </span>
                  {hiddenControls > 0 ? (
                    <span className="ov-subtle">已折叠 {hiddenControls} 条控制帖</span>
                  ) : null}
                </div>

                {visiblePosts.length === 0 ? (
                  <p className="ov-muted ov-timeline-seg-collapsed">
                    本段仅包含 {hiddenControls} 条系统控制帖（已默认折叠，点击上方按钮展开审计）。
                  </p>
                ) : (
                  <ol className="ov-case-post-list">
                    {visiblePosts.map((post) => {
                      const blind = isPostBlindHidden(
                        post,
                        caseItem,
                        blindSets.unpublishedSolicitIds,
                        blindSets.hiddenRunIds,
                        blindSets.hiddenPostIds,
                      );

                      // 盲审隐藏帖严格短路：绝不读取 parsedAction / actionError / options / 正文
                      if (blind) {
                        return (
                          <li
                            key={post.id}
                            className="ov-post-item is-blind-hidden"
                            data-post-id={String(post.id)}
                            data-post-kind={post.kind}
                            data-blind-hidden="true"
                          >
                            <div className="ov-post-head">
                              <span className="ov-post-meta">
                                #{post.id} · seg {post.segment} · {post.kind} · {post.fromMember ?? 'system'}
                              </span>
                              <div className="ov-chips">
                                {post.sourceRunId ? (
                                  <button
                                    type="button"
                                    className="ov-link-btn"
                                    onClick={() => onSelectRun(post.sourceRunId!)}
                                  >
                                    {post.sourceRunId}
                                  </button>
                                ) : null}
                                <LiveTime iso={post.createdAt} className="ov-post-meta" />
                              </div>
                            </div>
                            <p className="ov-blind-notice">{BLIND_MASK_NOTICE}</p>
                          </li>
                        );
                      }

                      const bodyText = readPostBodyText(post);
                      const parsed = extractParsedActionDisplay(post.payload);
                      const actionError = extractActionErrorText(post.payload);
                      const visibleAsk =
                        postsIncomplete || detailStale
                          ? null
                          : extractVisibleAskHumanFromPost(post, false);
                      const isControl = post.kind === 'control';

                      return (
                        <li
                          key={post.id}
                          className={`ov-post-item${isControl ? ' is-control-post' : ''}`}
                          data-post-id={String(post.id)}
                          data-post-kind={post.kind}
                          data-blind-hidden="false"
                        >
                          <div className="ov-post-head">
                            <div className="ov-chips">
                              <span className="ov-post-meta">
                                #{post.id} · seg {post.segment} · {post.kind} · {post.fromMember ?? 'system'}
                              </span>
                              {parsed?.actionName ? (
                                <span
                                  className="ov-badge ov-tone-info"
                                  data-post-action={parsed.actionName}
                                >
                                  action: {parsed.actionName}
                                </span>
                              ) : null}
                              {parsed?.implicit ? (
                                <span className="ov-badge ov-tone-neutral" data-post-implicit="true">
                                  隐式动作
                                </span>
                              ) : null}
                              {parsed?.outcome ? (
                                <span
                                  className={`ov-badge ${outcomeToneClass(parsed.outcome)}`}
                                  data-post-outcome={parsed.outcome}
                                >
                                  outcome: {parsed.outcome}
                                </span>
                              ) : null}
                            </div>
                            <div className="ov-chips">
                              {post.sourceRunId ? (
                                <button
                                  type="button"
                                  className="ov-link-btn"
                                  onClick={() => onSelectRun(post.sourceRunId!)}
                                >
                                  {post.sourceRunId}
                                </button>
                              ) : null}
                              <LiveTime iso={post.createdAt} className="ov-post-meta" />
                            </div>
                          </div>

                          {actionError ? (
                            <div
                              className="ov-post-action-error"
                              data-post-action-error="true"
                              role="alert"
                            >
                              动作告警：{actionError}
                            </div>
                          ) : null}

                          {bodyText.length > 0 ? <SafeMarkdown source={bodyText} /> : null}

                          {visibleAsk && visibleAsk.options.length > 0 ? (
                            <div className="ov-ask-options" data-ask-human-options="true">
                              <span className="ov-subtle">
                                可选方案（只读草稿，点击{canUpdateModelContext ? '预览挂载' : '复制纯文本'}）：
                              </span>
                              <div className="ov-ask-option-list">
                                {visibleAsk.options.map((opt) => (
                                  <button
                                    key={opt.label}
                                    type="button"
                                    className="ov-ask-option-btn"
                                    data-ask-option-post-id={String(post.id)}
                                    data-ask-option-label={opt.label}
                                    onClick={() => onSelectAskOption(post.id, opt.label)}
                                  >
                                    <strong>{opt.label}</strong>
                                    {opt.description ? (
                                      <span className="ov-subtle">{opt.description}</span>
                                    ) : null}
                                  </button>
                                ))}
                              </div>
                            </div>
                          ) : null}
                        </li>
                      );
                    })}
                  </ol>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

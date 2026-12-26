// packages/ui/src/components/ReviewBasisSection.tsx — ReviewBasis 三态展示条/概览卡、Diff 空态分流面板与 Case 交付摘要共享组件

import { BLIND_MASK_NOTICE } from '../blind-visibility.ts';
import { formatAddedFileEntry, type ManifestDisclosure } from '../diff-manifest.ts';
import {
  formatDeliveryAttemptReason,
  type ReviewBasisDisplay,
  type ReviewBasisTone,
  type RunDiffTabMode,
} from '../review-basis.ts';
import type {
  CaseDeliveryAttemptInfo,
  CaseDeliverySummary,
} from '../review-basis-delivery.ts';

function toneBadgeClass(tone: ReviewBasisTone): string {
  switch (tone) {
    case 'green':
      return 'ov-tone-green';
    case 'amber':
      return 'ov-tone-amber';
    case 'red':
      return 'ov-tone-red';
    case 'info':
      return 'ov-tone-info';
    default:
      return 'ov-tone-neutral';
  }
}

function toneBannerClass(tone: ReviewBasisTone): string {
  switch (tone) {
    case 'red':
      return 'ov-banner-error';
    case 'amber':
      return 'ov-banner-warn';
    default:
      return 'ov-banner-info';
  }
}

function FrozenChips({ basis }: { readonly basis: ReviewBasisDisplay }) {
  return (
    <div className="ov-chips" data-review-basis-chips="frozen">
      <span className="ov-chip" data-basis-baseline-counts="true">
        相对基线：修改 {basis.changedCount ?? 0} / 新增 {basis.addedCount ?? 0} / 删除{' '}
        {basis.deletedCount ?? 0}
      </span>
      {basis.comparedToRunId ? (
        <span
          className={`ov-badge ${toneBadgeClass(basis.comparisonTone ?? 'neutral')}`}
          data-basis-compared-to={basis.comparedToRunId}
          data-basis-has-changes={String(basis.hasChanges === true)}
        >
          相对上版（{basis.comparedToRunId}）：{basis.comparisonLabel}
        </span>
      ) : null}
      {basis.truncated ? (
        <span className="ov-badge ov-tone-amber" data-basis-truncated="true">
          补丁已截断
        </span>
      ) : null}
      {(basis.scopeGapsCount ?? 0) > 0 ? (
        <span className="ov-badge ov-tone-amber" data-basis-scope-gaps-count={basis.scopeGapsCount}>
          裁剪缺口 {basis.scopeGapsCount}
        </span>
      ) : null}
      {(basis.outOfScopeCount ?? 0) > 0 ? (
        <span className="ov-badge ov-tone-amber" data-basis-out-of-scope-count={basis.outOfScopeCount}>
          越界路径 {basis.outOfScopeCount}
        </span>
      ) : null}
    </div>
  );
}

/** 紧凑常驻 ReviewBasis 状态条（用于 Run Diff Tab 顶部；绝不展开路径明细，不与 DiffViewer 重复）。 */
export function ReviewBasisBadgeBar({
  basis,
  location = 'diff-top',
}: {
  readonly basis: ReviewBasisDisplay;
  readonly location?: string;
}) {
  return (
    <div
      className={`ov-review-basis-strip ov-tone-border-${basis.tone}`}
      data-review-basis-bar={location}
      data-review-basis-kind={basis.kind}
      data-review-basis-access={basis.access}
      data-review-basis-reason={basis.reasonCode}
    >
      <div className="ov-review-basis-strip-head">
        <span className={`ov-badge ${toneBadgeClass(basis.tone)}`}>{basis.badgeLabel}</span>
        <span className="ov-review-basis-summary">{basis.summary}</span>
      </div>

      {basis.kind === 'frozen' ? <FrozenChips basis={basis} /> : null}

      {basis.kind === 'live' ? (
        <div className="ov-chips" data-review-basis-chips="live">
          {basis.workspaceId ? (
            <span className="ov-chip">workspace: {basis.workspaceId}</span>
          ) : null}
          {basis.scope && basis.scope.length > 0 ? (
            <span className="ov-chip">scope: {basis.scope.join(', ')}</span>
          ) : null}
        </div>
      ) : null}

      {basis.kind === 'unavailable' && basis.reasonCode ? (
        <div className="ov-chips" data-review-basis-chips="unavailable">
          <span className="ov-chip ov-mono" data-basis-reason-code={basis.reasonCode}>
            code: {basis.reasonCode}
          </span>
        </div>
      ) : null}
    </div>
  );
}

/** Run 详情概览 Tab 的评审依据区（缺失时诚实标注未记录，绝不伪造推断）。 */
export function ReviewBasisSection({ basis }: { readonly basis: ReviewBasisDisplay | null }) {
  return (
    <section
      className="ov-section ov-review-basis-card"
      data-section="review-basis"
      data-review-basis-kind={basis?.kind ?? 'missing'}
      data-review-basis-access={basis?.access}
      data-review-basis-reason={basis?.reasonCode}
    >
      <div className="ov-section-head">
        <h4>评审依据（ReviewBasis）</h4>
        {basis ? (
          <span className={`ov-badge ${toneBadgeClass(basis.tone)}`}>{basis.badgeLabel}</span>
        ) : (
          <span className="ov-badge ov-tone-neutral">未记录</span>
        )}
      </div>

      {!basis ? (
        <p className="ov-muted" data-review-basis-missing="true">
          当前运行未记录评审依据（ReviewBasis），看板不推断冻结状态或变更文件数。
        </p>
      ) : (
        <>
          <p className="ov-review-basis-summary">{basis.summary}</p>

          {basis.kind === 'live' ? (
            <>
              <div className="ov-chips">
                {basis.workspaceId ? (
                  <span className="ov-chip">workspace: {basis.workspaceId}</span>
                ) : null}
                {basis.scope && basis.scope.length > 0 ? (
                  <span className="ov-chip">scope: {basis.scope.join(', ')}</span>
                ) : null}
              </div>
              {basis.note ? (
                <p className="ov-review-basis-note" data-basis-note="true">
                  说明：{basis.note}
                </p>
              ) : null}
            </>
          ) : null}

          {basis.kind === 'frozen' ? <FrozenChips basis={basis} /> : null}

          {basis.kind === 'unavailable' && basis.reasonCode ? (
            <div className="ov-chips">
              <span className="ov-chip ov-mono" data-basis-reason-code={basis.reasonCode}>
                原因代码：{basis.reasonCode}
              </span>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

function DisclosureDetails({
  disclosure,
  prefix,
}: {
  readonly disclosure: ManifestDisclosure;
  readonly prefix: string;
}) {
  const hasAny =
    disclosure.diffTruncated ||
    disclosure.addedFilesList.length > 0 ||
    disclosure.outOfScope.length > 0 ||
    disclosure.scopeGaps.length > 0;
  if (!hasAny) return null;

  return (
    <div className="ov-review-basis-disclosures" data-disclosure-group={prefix}>
      {disclosure.diffTruncated ? (
        <div className="ov-banner ov-banner-warn" data-empty-disclosure="diff-truncated">
          <span>⚠ 源补丁已截断（diffTruncated），请通过工作区现场核查完整改动。</span>
        </div>
      ) : null}

      {disclosure.addedFilesList.length > 0 ? (
        <div className="ov-banner ov-banner-info" data-empty-disclosure="added-files">
          <div>
            <strong>新增文件清单（未进入 diff.patch，共 {disclosure.addedFilesList.length} 个）：</strong>
            <span className="ov-mono">
              {' '}
              {disclosure.addedFilesList.map(formatAddedFileEntry).join(', ')}
            </span>
          </div>
        </div>
      ) : null}

      {disclosure.outOfScope.length > 0 ? (
        <div className="ov-banner ov-banner-warn" data-empty-disclosure="out-of-scope">
          <span>
            ⚠ 越界变更路径（outOfScope，共 {disclosure.outOfScope.length} 项）：
            <span className="ov-mono">{disclosure.outOfScope.join(', ')}</span>
          </span>
        </div>
      ) : null}

      {disclosure.scopeGaps.length > 0 ? (
        <div className="ov-banner ov-banner-warn" data-empty-disclosure="scope-gaps">
          <span>
            ⚠ 跨范围裁剪缺口（scopeGaps，共 {disclosure.scopeGaps.length} 项）：
            {disclosure.scopeGaps.map((g) => g.label).join('；')}
          </span>
        </div>
      ) : null}
    </div>
  );
}

/** Run Diff Tab 路 B（已证实 0 字节冻结补丁）与路 C（无 Diff 产物）精细展示面板。 */
export function RunDiffEmptyPanel({
  mode,
  reviewBasis,
  disclosure,
}: {
  readonly mode: Exclude<RunDiffTabMode, { readonly mode: 'diff_viewer' }>;
  readonly reviewBasis: ReviewBasisDisplay | null;
  readonly disclosure: ManifestDisclosure | null;
}) {
  if (mode.mode === 'frozen_empty_patch') {
    return (
      <div
        className="ov-diff-empty-panel"
        data-diff-route="frozen_empty_patch"
        data-diff-empty-reason={mode.emptyReason}
      >
        <div className={`ov-banner ${toneBannerClass(mode.tone)}`}>
          <div>
            <strong>{mode.title}</strong>
            <p className="ov-diff-empty-desc">{mode.description}</p>
          </div>
        </div>
        {disclosure ? <DisclosureDetails disclosure={disclosure} prefix="empty-patch" /> : null}
      </div>
    );
  }

  return (
    <div
      className="ov-diff-empty-panel"
      data-diff-route="no_diff_artifact"
      data-diff-no-artifact-reason={mode.reason}
    >
      <div className={`ov-banner ${toneBannerClass(mode.tone)}`}>
        <div>
          <strong>{mode.title}</strong>
          <p className="ov-diff-empty-desc">{mode.description}</p>
        </div>
      </div>
      {reviewBasis?.kind === 'live' && reviewBasis.note ? (
        <p className="ov-review-basis-note" data-basis-note="true">
          说明：{reviewBasis.note}
        </p>
      ) : null}
      {disclosure ? <DisclosureDetails disclosure={disclosure} prefix="no-artifact" /> : null}
    </div>
  );
}

function DeliveryAttemptCard({
  attempt,
  variant,
  onSelectRun,
}: {
  readonly attempt: CaseDeliveryAttemptInfo;
  readonly variant: 'current' | 'ineffective';
  readonly onSelectRun: (runId: string) => void;
}) {
  const isIneffective = variant === 'ineffective';
  const blockAttr = isIneffective
    ? { 'data-delivery-ineffective': 'true' }
    : { 'data-delivery-current': 'true' };

  if (attempt.blindHidden) {
    return (
      <div
        className={`ov-delivery-block${isIneffective ? ' ov-delivery-ineffective' : ''}`}
        {...blockAttr}
        data-blind-masked="true"
      >
        <div className="ov-blind-shield">
          🔒 {BLIND_MASK_NOTICE}（{isIneffective ? '最近一次未生效交付尝试' : '当前交付'}已屏蔽计数、路径与评审依据）
        </div>
      </div>
    );
  }

  const reasonText = formatDeliveryAttemptReason(attempt.reason);
  const stageMeta = [
    `#${attempt.postId}`,
    `s${attempt.segment}`,
    attempt.stage ? attempt.stage : null,
    attempt.cycle !== null ? `c${attempt.cycle}` : null,
    attempt.fromMember ? attempt.fromMember : null,
  ]
    .filter((x): x is string => Boolean(x))
    .join(' · ');

  return (
    <div
      className={`ov-delivery-block${isIneffective ? ' ov-delivery-ineffective' : ''}`}
      {...blockAttr}
      data-delivery-post-id={attempt.postId}
      data-delivery-basis-kind={attempt.basis?.kind ?? 'missing'}
    >
      <div className="ov-delivery-block-head">
        <div className="ov-chips">
          <strong>
            {isIneffective ? '最近一次未生效交付尝试（未推进当前版本）' : '当前有效交付'}
          </strong>
          <span className="ov-chip ov-mono">{stageMeta}</span>
          {attempt.basis ? (
            <span className={`ov-badge ${toneBadgeClass(attempt.basis.tone)}`}>
              {attempt.basis.badgeLabel}
            </span>
          ) : (
            <span className="ov-badge ov-tone-neutral">未记录评审依据</span>
          )}
        </div>
        {attempt.sourceRunId ? (
          <button
            type="button"
            className="ov-btn ov-btn-xs"
            data-action={isIneffective ? 'select-ineffective-delivery-run' : 'select-delivery-run'}
            data-run-id={attempt.sourceRunId}
            onClick={() => onSelectRun(attempt.sourceRunId!)}
          >
            查看来源 Run（{attempt.sourceRunId}）
          </button>
        ) : null}
      </div>

      {isIneffective && reasonText ? (
        <p className="ov-delivery-reason" data-delivery-ineffective-reason={attempt.reason ?? ''}>
          未生效原因：{reasonText}
        </p>
      ) : null}

      {attempt.basis ? (
        <>
          <p className="ov-review-basis-summary">{attempt.basis.summary}</p>
          {attempt.basis.kind === 'frozen' ? <FrozenChips basis={attempt.basis} /> : null}
          {attempt.basis.kind === 'live' ? (
            <>
              <div className="ov-chips">
                {attempt.basis.workspaceId ? (
                  <span className="ov-chip">workspace: {attempt.basis.workspaceId}</span>
                ) : null}
                {attempt.basis.scope && attempt.basis.scope.length > 0 ? (
                  <span className="ov-chip">scope: {attempt.basis.scope.join(', ')}</span>
                ) : null}
              </div>
              {attempt.basis.note ? (
                <p className="ov-review-basis-note">说明：{attempt.basis.note}</p>
              ) : null}
            </>
          ) : null}
          {attempt.basis.kind === 'unavailable' && attempt.basis.reasonCode ? (
            <div className="ov-chips">
              <span className="ov-chip ov-mono" data-basis-reason-code={attempt.basis.reasonCode}>
                code: {attempt.basis.reasonCode}
              </span>
            </div>
          ) : null}
        </>
      ) : (
        <p className="ov-muted" data-delivery-basis-missing="true">
          该交付帖未记录评审依据（ReviewBasis），看板不借用历史版本依据或推断变更计数。
        </p>
      )}

      {attempt.disclosure ? (
        <DisclosureDetails disclosure={attempt.disclosure} prefix={`case-delivery-${attempt.postId}`} />
      ) : null}
    </div>
  );
}

/** Case 详情概览区的「交付摘要」区（仅在存在交付或盲审交付屏蔽时渲染）。 */
export function CaseDeliverySummarySection({
  summary,
  onSelectRun,
}: {
  readonly summary: CaseDeliverySummary;
  readonly onSelectRun: (runId: string) => void;
}) {
  if (!summary.hasAnyDelivery) return null;

  return (
    <section
      className="ov-section ov-delivery-summary"
      data-section="case-delivery-summary"
      data-delivery-incomplete={summary.incompleteOrStale ? 'true' : undefined}
    >
      <div className="ov-section-head">
        <h4>{summary.incompleteOrStale ? '交付摘要（非最新详情）' : '交付摘要'}</h4>
      </div>

      {summary.incompleteNotice ? (
        <div className="ov-banner ov-banner-warn" data-delivery-stale-notice="true">
          <span>⚠ {summary.incompleteNotice}</span>
        </div>
      ) : null}

      {summary.currentDeliveryBlindHidden ? (
        <div className="ov-delivery-block" data-delivery-current="true" data-blind-masked="true">
          <div className="ov-blind-shield">
            🔒 {BLIND_MASK_NOTICE}（当前有效交付已屏蔽计数、路径与评审依据）
          </div>
        </div>
      ) : summary.currentDelivery ? (
        <DeliveryAttemptCard
          attempt={summary.currentDelivery}
          variant="current"
          onSelectRun={onSelectRun}
        />
      ) : (
        <p className="ov-muted" data-delivery-none-effective="true">
          {summary.incompleteOrStale
            ? '当前详情尚未同步至最新，暂不展示当前有效交付或最近交付尝试，请刷新同步最新详情。'
            : summary.currentV === 0
              ? '当前尚未形成生效交付（currentV = 0）。'
              : '当前尚未形成有效的完成态交付。'}
        </p>
      )}

      {summary.latestIneffectiveAttempt ? (
        <DeliveryAttemptCard
          attempt={summary.latestIneffectiveAttempt}
          variant="ineffective"
          onSelectRun={onSelectRun}
        />
      ) : null}
    </section>
  );
}

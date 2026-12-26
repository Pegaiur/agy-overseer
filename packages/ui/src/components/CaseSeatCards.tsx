// packages/ui/src/components/CaseSeatCards.tsx — 协作席位角色卡网格（含角色/模型/思考档位/访问权限/inlinePeer 与最新嵌入运行状态）

import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardEmbeddedCaseRun,
} from '@ovsr/protocol/ui';
import { isRunBlindHidden, type UiBlindHiddenSets } from '../blind-visibility.ts';
import { formatRunStatusLabel, parseTimestampMs } from '../formatters.ts';

export interface CaseSeatCardsProps {
  readonly compact: BoardCompactCaseProjection;
  readonly full: BoardCaseDetailProjection;
  readonly blindSets: UiBlindHiddenSets;
}

function readSeatStr(m: Readonly<Record<string, unknown>>, keys: readonly string[]): string | null {
  for (const k of keys) {
    const val = m[k];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return null;
}

function resolveLatestMemberRun(
  runs: readonly BoardEmbeddedCaseRun[],
  memberId: string,
): BoardEmbeddedCaseRun | null {
  let latest: BoardEmbeddedCaseRun | null = null;
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const r of runs) {
    if (r.memberId !== memberId) continue;
    const rawTs = r.updatedAt ?? r.endedAt ?? r.startedAt ?? r.createdAt;
    const ts = parseTimestampMs(rawTs);
    if (!latest || (Number.isFinite(ts) ? ts >= latestMs : true)) {
      latest = r;
      if (Number.isFinite(ts)) latestMs = ts;
    }
  }
  return latest;
}

function seatStatusDotClass(status: string | null): string {
  if (!status) return 'dot-muted';
  if (status === 'completed') return 'dot-ok';
  if (status === 'running' || status === 'starting' || status === 'stopping' || status === 'blocked') {
    return 'dot-warn';
  }
  if (status === 'failed' || status === 'unknown') return 'dot-err';
  return 'dot-muted';
}

export function CaseSeatCards({ compact, full, blindSets }: CaseSeatCardsProps) {
  if (full.members.length === 0) return null;

  return (
    <section className="ov-section" data-section="seat-cards">
      <h4>协作席位（{full.members.length}）</h4>
      <div className="ov-seat-grid">
        {full.members.map((m, idx) => {
          const id = readSeatStr(m, ['id']) ?? `seat-${idx + 1}`;
          const alias = readSeatStr(m, ['alias', 'label', 'name']);
          const role = readSeatStr(m, ['role']) ?? 'member';
          const workerSlot = readSeatStr(m, ['workerId', 'profile']);
          const adapter = readSeatStr(m, ['adapter']) ?? '默认';
          const model = readSeatStr(m, ['model']);
          const thoughtLevel = readSeatStr(m, ['thoughtLevel', 'thought_level', 'reasoningEffort', 'effort']);
          const access = readSeatStr(m, ['access']) ?? 'read';
          const inlinePeer = m['inlinePeer'] === true;
          const latestRun = resolveLatestMemberRun(full.runs, id);
          const latestStatus = latestRun?.status ?? null;
          const latestBlind = latestRun
            ? blindSets.hiddenRunIds.has(latestRun.runId) ||
              isRunBlindHidden(latestRun, compact, blindSets.unpublishedSolicitIds)
            : false;

          return (
            <div key={id} className="ov-seat-card" data-seat-id={id}>
              <div className="ov-seat-head">
                <div className="ov-seat-title">
                  <strong>{alias && alias !== id ? alias : id}</strong>
                  {alias && alias !== id ? <span className="ov-subtle ov-mono">({id})</span> : null}
                </div>
                <span className="ov-seat-status" data-seat-status={latestStatus ?? 'idle'}>
                  <span className={`ov-status-dot ${seatStatusDotClass(latestStatus)}`} aria-hidden="true" />
                  <span>{latestStatus ? formatRunStatusLabel(latestStatus) : '待命'}</span>
                  {latestBlind ? <span aria-label="盲审屏蔽">🔒</span> : null}
                </span>
              </div>
              <div className="ov-chips">
                <span className="ov-badge ov-tone-info" data-seat-role={role}>{role}</span>
                <span className={`ov-badge ${access === 'write' ? 'ov-tone-amber' : 'ov-tone-neutral'}`}>
                  {access}
                </span>
                {inlinePeer ? <span className="ov-chip">inlinePeer</span> : null}
              </div>
              <div className="ov-subtle ov-mono">
                {workerSlot ? `${workerSlot} · ` : ''}{adapter}
                {model ? ` · ${model}` : ''}
                {thoughtLevel ? ` (${thoughtLevel})` : ''}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

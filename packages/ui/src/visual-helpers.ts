// packages/ui/src/visual-helpers.ts — 模板微图共享纯辅助函数（零 DOM、零 React）

import type { BoardEmbeddedCaseRun } from '@ovsr/protocol/ui';
import { parseTimestampMs } from './formatters.ts';

export type VisualTone = 'green' | 'amber' | 'red' | 'info' | 'neutral';

export const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set([
  'starting',
  'running',
  'stopping',
]);

export const INCOMPLETE_RUN_STATUSES: ReadonlySet<string> = new Set([
  'failed',
  'blocked',
  'cancelled',
  'unknown',
]);

export function asRecordObj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function readMemberStr(
  member: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const val = member[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

export function dedupeStrings(items: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function pickLatestRun(runs: readonly BoardEmbeddedCaseRun[]): BoardEmbeddedCaseRun | null {
  let best: BoardEmbeddedCaseRun | null = null;
  let bestTs = Number.NEGATIVE_INFINITY;
  for (const run of runs) {
    const raw = run.updatedAt ?? run.endedAt ?? run.startedAt ?? run.createdAt;
    const ts = parseTimestampMs(raw);
    if (!best || (Number.isFinite(ts) ? ts >= bestTs : true)) {
      best = run;
      if (Number.isFinite(ts)) bestTs = ts;
    }
  }
  return best;
}

export function readRunTurnContextObj(run: BoardEmbeddedCaseRun): Record<string, unknown> | null {
  const rawInput = (run as { readonly input?: unknown }).input;
  const inp = asRecordObj(rawInput);
  return asRecordObj(inp?.['turnContext']);
}

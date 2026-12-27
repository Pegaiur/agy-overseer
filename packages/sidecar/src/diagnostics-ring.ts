// packages/sidecar/src/diagnostics-ring.ts — Sidecar 无 Run 归属后台异常的轻量内存诊断环（容量 N=16，零敏感文本泄漏）

import type { SidecarDiagnosticEntry } from '@ovsr/platform';

export type { SidecarDiagnosticEntry };

export const DEFAULT_SIDECAR_DIAGNOSTICS_CAPACITY = 16;

const STABLE_DIAGNOSTIC_TOKEN_RE = /^[a-z0-9][a-z0-9_.:-]{0,63}$/;

export type SidecarDiagnosticRecorder = (source: string, reason: string) => void;

export interface SidecarDiagnosticsRingOptions {
  readonly capacity?: number;
  readonly now?: () => number;
  readonly onRecord?: (entry: SidecarDiagnosticEntry) => void;
}

function normalizeDiagnosticToken(raw: string, fallback: string): string {
  const trimmed = raw.trim().toLowerCase();
  return STABLE_DIAGNOSTIC_TOKEN_RE.test(trimmed) ? trimmed : fallback;
}

/**
 * 轻量内存诊断环：
 * - 固定有界容量（默认 N=16），超出时淘汰最久未更新条目；
 * - 同 { source, reason } 聚合递增 count 并刷新 lastAt；
 * - 仅接受稳定标识符令牌，结构性阻断原始 NDJSON、参数、路径、凭据与自由异常文本进入内存或 /v1/health。
 */
export class SidecarDiagnosticsRing {
  readonly #capacity: number;
  readonly #now: () => number;
  readonly #onRecord?: (entry: SidecarDiagnosticEntry) => void;
  readonly #entries = new Map<string, SidecarDiagnosticEntry>();

  constructor(options: SidecarDiagnosticsRingOptions = {}) {
    this.#capacity = Math.max(
      1,
      Math.floor(options.capacity ?? DEFAULT_SIDECAR_DIAGNOSTICS_CAPACITY),
    );
    this.#now = options.now ?? (() => Date.now());
    this.#onRecord = options.onRecord;
  }

  get size(): number {
    return this.#entries.size;
  }

  record(source: string, reason: string): SidecarDiagnosticEntry {
    const safeSource = normalizeDiagnosticToken(source, 'unknown_source');
    const safeReason = normalizeDiagnosticToken(reason, 'unknown_error');
    const key = `${safeSource}\0${safeReason}`;
    const lastAt = new Date(this.#now()).toISOString();

    const existing = this.#entries.get(key);
    let next: SidecarDiagnosticEntry;
    if (existing) {
      this.#entries.delete(key);
      next = {
        source: safeSource,
        reason: safeReason,
        count: existing.count + 1,
        lastAt,
      };
    } else {
      if (this.#entries.size >= this.#capacity) {
        const oldestKey = this.#entries.keys().next().value;
        if (oldestKey !== undefined) {
          this.#entries.delete(oldestKey);
        }
      }
      next = {
        source: safeSource,
        reason: safeReason,
        count: 1,
        lastAt,
      };
    }

    this.#entries.set(key, next);
    if (this.#onRecord) {
      try {
        this.#onRecord({ ...next });
      } catch {
        // 诊断观察回调异常绝不干扰业务主链路
      }
    }
    return { ...next };
  }

  snapshot(): readonly SidecarDiagnosticEntry[] {
    return [...this.#entries.values()].map((entry) => ({
      source: entry.source,
      reason: entry.reason,
      count: entry.count,
      lastAt: entry.lastAt,
    }));
  }

  clear(): void {
    this.#entries.clear();
  }
}

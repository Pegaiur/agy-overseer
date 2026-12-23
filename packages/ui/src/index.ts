// packages/ui/src/index.ts — 纯浏览器只读看板库（仅依赖 @ovsr/protocol/ui 与 zod；零 DOM 原始字符串注入、零 node:*）

import {
  OVERSEER_VERSION,
  isEphemeralRun,
  resolvePluginIdentity,
  type BoardExitClass,
  type BoardRunSummary,
  type BoardSnapshot,
  type PluginProfile,
} from '@ovsr/protocol/ui';
import { z } from 'zod';

export interface BoardElementLike {
  textContent: string | null;
  setAttribute(name: string, value: string): void;
  appendChild(child: BoardElementLike): BoardElementLike;
  replaceChildren(...nodes: BoardElementLike[]): void;
}

export interface BoardDocumentLike {
  createElement(tagName: string): BoardElementLike;
}

const boardRunSchema = z.object({
  runId: z.string().min(1),
  workerId: z.string().min(1),
  status: z.enum(['queued', 'running', 'completed', 'stopped', 'failed', 'unknown']),
  exitClass: z.enum(['completed', 'stopped', 'failed', 'unknown']).optional(),
  ephemeral: z.boolean().nullable().optional(),
  ephemeralTriState: z.enum(['ephemeral', 'persistent', 'unspecified']).optional(),
  summary: z.string().optional(),
});

const boardSnapshotSchema = z.object({
  profile: z.enum(['next', 'release']),
  version: z.string().min(1),
  caseId: z.string().optional(),
  title: z.string(),
  runs: z.array(boardRunSchema),
  unresolvedRunIds: z.array(z.string()),
  generatedAt: z.string(),
});

export function parseBoardSnapshot(input: unknown): BoardSnapshot {
  return boardSnapshotSchema.parse(input);
}

export function createEmptyBoardSnapshot(profile: PluginProfile = 'next'): BoardSnapshot {
  const identity = resolvePluginIdentity(profile);
  return {
    profile,
    version: OVERSEER_VERSION,
    title: identity.displayName,
    runs: [],
    unresolvedRunIds: [],
    generatedAt: new Date().toISOString(),
  };
}

function resolveExitClass(run: BoardRunSummary): BoardExitClass | undefined {
  if (run.exitClass) return run.exitClass;
  if (
    run.status === 'completed' ||
    run.status === 'stopped' ||
    run.status === 'failed' ||
    run.status === 'unknown'
  ) {
    return run.status;
  }
  return undefined;
}

export interface MountedBoardHandle {
  update(snapshot: BoardSnapshot): void;
}

/**
 * 纯 DOM API 挂载只读协作看板：
 * 所有节点仅通过 createElement / setAttribute / textContent 构造，彻底杜绝原始 HTML 拼接。
 */
export function mountBoard(
  root: BoardElementLike,
  initialSnapshot: BoardSnapshot,
  doc?: BoardDocumentLike,
): MountedBoardHandle {
  const activeDoc =
    doc ?? (globalThis as unknown as { document?: BoardDocumentLike }).document;
  if (!activeDoc) {
    throw new Error('mountBoard 需要浏览器 document 或显式传入 BoardDocumentLike。');
  }

  const render = (snapshot: BoardSnapshot): void => {
    const validated = parseBoardSnapshot(snapshot);
    const identity = resolvePluginIdentity(validated.profile);

    const container = activeDoc.createElement('section');
    container.setAttribute('class', 'ovsr-board');
    container.setAttribute('data-profile', validated.profile);
    container.setAttribute('data-resource-uri', identity.boardResourceUri);
    container.setAttribute('data-unresolved-count', String(validated.unresolvedRunIds.length));

    const header = activeDoc.createElement('header');
    header.setAttribute('class', 'ovsr-board-header');

    const titleEl = activeDoc.createElement('h1');
    titleEl.setAttribute('class', 'ovsr-board-title');
    titleEl.textContent = validated.title;
    header.appendChild(titleEl);

    const metaEl = activeDoc.createElement('p');
    metaEl.setAttribute('class', 'ovsr-board-meta');
    metaEl.textContent = `v${validated.version} · ${identity.pluginName} · runs=${validated.runs.length} · unresolved=${validated.unresolvedRunIds.length}`;
    header.appendChild(metaEl);

    container.appendChild(header);

    const listEl = activeDoc.createElement('ul');
    listEl.setAttribute('class', 'ovsr-run-list');

    if (validated.runs.length === 0) {
      const emptyEl = activeDoc.createElement('li');
      emptyEl.setAttribute('class', 'ovsr-run-empty');
      emptyEl.textContent = '暂无运行记录（只读看板已就绪）。';
      listEl.appendChild(emptyEl);
    } else {
      for (const run of validated.runs) {
        const item = activeDoc.createElement('li');
        item.setAttribute('class', 'ovsr-run-item');
        item.setAttribute('data-run-id', run.runId);
        item.setAttribute('data-status', run.status);
        item.setAttribute('data-ephemeral', String(isEphemeralRun(run)));
        const exitClass = resolveExitClass(run);
        if (exitClass) {
          item.setAttribute('data-exit-class', exitClass);
        }

        const label = activeDoc.createElement('span');
        label.setAttribute('class', 'ovsr-run-label');
        label.textContent = `${run.workerId} (${run.runId}) · ${run.status}${isEphemeralRun(run) ? ' · ephemeral' : ''}`;
        item.appendChild(label);

        if (run.summary) {
          const summaryEl = activeDoc.createElement('p');
          summaryEl.setAttribute('class', 'ovsr-run-summary');
          summaryEl.textContent = run.summary;
          item.appendChild(summaryEl);
        }

        listEl.appendChild(item);
      }
    }

    container.appendChild(listEl);
    root.replaceChildren(container);
  };

  render(initialSnapshot);
  return { update: render };
}

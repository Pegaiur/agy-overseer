// packages/mcp/src/board-mcp.ts — Desktop 看板工具校验、MCP App resources/list+read 与 open_board 摘要文本

import fs from 'node:fs';
import { CANONICAL_DRIVER_IDS, CASE_STATES, RUN_STATUSES } from '@ovsr/protocol';
import { assertAbsoluteLocalPathOrFileUri, type RuntimeLayout } from '@ovsr/platform';
import {
  InvalidParamsError,
  assertClosedKeys,
  assertOptionalBoolean,
  assertOptionalPositiveInt,
  assertOptionalString,
  assertPlainObject,
} from './validation.ts';
import { wrapProtocolValidation } from './validation-primitives.ts';

export const MAX_BOARD_HTML_BYTES = 10 * 1024 * 1024; // 10 MiB
export const BOARD_RESOURCE_MIME_TYPE = 'text/html;profile=mcp-app' as const;
export const BOARD_RESOURCE_NAME = 'AGY Overseer' as const;

const BOARD_ID_INVALID_RE = /[\s\x00-\x1f\x7f]/;
const VALID_BOARD_ADAPTERS: ReadonlySet<string> = new Set(CANONICAL_DRIVER_IDS);
const VALID_BOARD_STATUSES = new Set<string>([...RUN_STATUSES, ...CASE_STATES]);

const BOARD_LIST_KEYS = new Set([
  'scope',
  'projectId',
  'projectPath',
  'adapter',
  'threadId',
  'status',
  'cursor',
  'casesCursor',
  'limit',
  'includeCatalog',
]);
const BOARD_DETAIL_RUN_KEYS = new Set(['runId']);
const BOARD_DETAIL_ARTIFACT_KEYS = new Set(['runId', 'artifactKind', 'offset', 'limit']);
const BOARD_DETAIL_CASE_KEYS = new Set(['caseId', 'afterPostId', 'limit']);
const OPEN_SCENE_KEYS = new Set(['runId', 'caseId']);

/** 资源读取内部故障：映射为 JSON-RPC -32603。 */
export class ResourceReadInternalError extends Error {
  readonly code = -32603 as const;

  constructor(message: string) {
    super(message);
    this.name = 'ResourceReadInternalError';
  }
}

export function buildBoardResourcesList(layout: RuntimeLayout): {
  readonly resources: readonly [
    {
      readonly uri: string;
      readonly name: typeof BOARD_RESOURCE_NAME;
      readonly mimeType: typeof BOARD_RESOURCE_MIME_TYPE;
      readonly _meta: { readonly ui: { readonly prefersBorder: false } };
    },
  ];
} {
  return {
    resources: [
      {
        uri: layout.identity.boardResourceUri,
        name: BOARD_RESOURCE_NAME,
        mimeType: BOARD_RESOURCE_MIME_TYPE,
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  };
}

/**
 * 严格从 layout.boardHtmlPath 读取看板内联 HTML（绝不拉起 Sidecar、绝不回退开发仓）：
 * - 未知 URI -> InvalidParamsError (-32602)；
 * - 读取失败、空白内容或超过 10 MiB -> ResourceReadInternalError (-32603)。
 */
export function readBoardHtmlResource(
  layout: RuntimeLayout,
  uri: unknown,
): {
  readonly contents: readonly [
    {
      readonly uri: string;
      readonly mimeType: typeof BOARD_RESOURCE_MIME_TYPE;
      readonly text: string;
    },
  ];
} {
  if (typeof uri !== 'string' || uri !== layout.identity.boardResourceUri) {
    throw new InvalidParamsError(
      `未知资源 URI：${String(uri)}（期望 ${layout.identity.boardResourceUri}）。`,
    );
  }

  let html: string;
  try {
    const st = fs.statSync(layout.boardHtmlPath);
    if (!st.isFile()) {
      throw new ResourceReadInternalError(`看板资源不是普通文件：${layout.boardHtmlPath}`);
    }
    if (st.size > MAX_BOARD_HTML_BYTES) {
      throw new ResourceReadInternalError(
        `看板资源体积超出 10 MiB 上限：${st.size} bytes > ${MAX_BOARD_HTML_BYTES} bytes。`,
      );
    }
    html = fs.readFileSync(layout.boardHtmlPath, 'utf8');
  } catch (err) {
    if (err instanceof ResourceReadInternalError) throw err;
    throw new ResourceReadInternalError(
      `读取看板资源失败（${layout.boardHtmlPath}）：${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (html.trim().length === 0) {
    throw new ResourceReadInternalError(`看板资源内容为空：${layout.boardHtmlPath}`);
  }
  const byteLength = Buffer.byteLength(html, 'utf8');
  if (byteLength > MAX_BOARD_HTML_BYTES) {
    throw new ResourceReadInternalError(
      `看板资源体积超出 10 MiB 上限：${byteLength} bytes > ${MAX_BOARD_HTML_BYTES} bytes。`,
    );
  }

  return {
    contents: [
      {
        uri,
        mimeType: BOARD_RESOURCE_MIME_TYPE,
        text: html,
      },
    ],
  };
}

function assertBoardTargetId(raw: unknown, field: 'runId' | 'caseId'): string {
  if (typeof raw !== 'string' || raw.length < 1 || raw.length > 256 || BOARD_ID_INVALID_RE.test(raw)) {
    throw new InvalidParamsError(`字段 ${field} 必须为 1–256 字符且不含空白或控制字符。`);
  }
  return raw;
}

export function validateOpenBoardInput(raw: unknown): Record<string, unknown> {
  const obj = assertPlainObject(raw, 'overseer_open_board');
  assertClosedKeys(obj, new Set<string>(), 'overseer_open_board');
  return obj;
}

export function validateBoardListInput(raw: unknown): Record<string, unknown> {
  const obj = assertPlainObject(raw, 'overseer_board_list');
  assertClosedKeys(obj, BOARD_LIST_KEYS, 'overseer_board_list');

  const scope = assertOptionalString(obj['scope'], 'scope');
  if (scope !== undefined && scope !== 'all' && scope !== 'conversation') {
    throw new InvalidParamsError("overseer_board_list.scope 仅允许 'all' 或 'conversation'。");
  }
  const projectId = assertOptionalString(obj['projectId'], 'projectId');
  const projectPath = assertOptionalString(obj['projectPath'], 'projectPath');
  if (projectPath !== undefined) {
    wrapProtocolValidation(() => assertAbsoluteLocalPathOrFileUri(projectPath, 'projectPath'));
  }
  if (projectId && projectPath) {
    throw new InvalidParamsError('projectId 与 projectPath 互斥，禁止同时传入。');
  }
  const adapter = assertOptionalString(obj['adapter'], 'adapter');
  if (adapter !== undefined && !VALID_BOARD_ADAPTERS.has(adapter)) {
    throw new InvalidParamsError(`overseer_board_list.adapter 非法：${adapter}`);
  }
  if (obj['threadId'] !== undefined) {
    const tid = assertOptionalString(obj['threadId'], 'threadId');
    if (!tid || tid.length > 128) {
      throw new InvalidParamsError('overseer_board_list.threadId 长度必须为 1–128 字符。');
    }
  }
  const status = assertOptionalString(obj['status'], 'status');
  if (status !== undefined && !VALID_BOARD_STATUSES.has(status)) {
    throw new InvalidParamsError(`overseer_board_list.status 非法：${status}`);
  }
  for (const cKey of ['cursor', 'casesCursor'] as const) {
    if (obj[cKey] !== undefined) {
      if (typeof obj[cKey] !== 'string' || obj[cKey].length < 1 || obj[cKey].length > 512) {
        throw new InvalidParamsError(`overseer_board_list.${cKey} 长度必须为 1–512 字符。`);
      }
    }
  }
  assertOptionalPositiveInt(obj['limit'], 'limit', 1, 50);
  assertOptionalBoolean(obj['includeCatalog'], 'includeCatalog');
  return obj;
}

export function validateBoardDetailInput(raw: unknown): Record<string, unknown> {
  const obj = assertPlainObject(raw, 'overseer_board_detail');
  const hasRunId = obj['runId'] !== undefined;
  const hasCaseId = obj['caseId'] !== undefined;
  if (hasRunId === hasCaseId) {
    throw new InvalidParamsError('overseer_board_detail 必须且仅能提供 runId 或 caseId 之一。');
  }

  if (hasRunId) {
    assertBoardTargetId(obj['runId'], 'runId');
    if (obj['artifactKind'] !== undefined) {
      assertClosedKeys(obj, BOARD_DETAIL_ARTIFACT_KEYS, 'overseer_board_detail(artifact)');
      if (obj['artifactKind'] !== 'report' && obj['artifactKind'] !== 'diff') {
        throw new InvalidParamsError("overseer_board_detail.artifactKind 仅允许 'report' 或 'diff'。");
      }
      if (obj['offset'] !== undefined) {
        assertOptionalPositiveInt(obj['offset'], 'offset', 0);
      }
      assertOptionalPositiveInt(obj['limit'], 'limit', 4, 65536);
      return obj;
    }
    assertClosedKeys(obj, BOARD_DETAIL_RUN_KEYS, 'overseer_board_detail(run)');
    return obj;
  }

  assertClosedKeys(obj, BOARD_DETAIL_CASE_KEYS, 'overseer_board_detail(case)');
  assertBoardTargetId(obj['caseId'], 'caseId');
  if (obj['afterPostId'] !== undefined) {
    assertOptionalPositiveInt(obj['afterPostId'], 'afterPostId', 0);
  }
  assertOptionalPositiveInt(obj['limit'], 'limit', 1, 500);
  return obj;
}

export function validateOpenSceneInput(raw: unknown): Record<string, unknown> {
  const obj = assertPlainObject(raw, 'overseer_open_scene');
  assertClosedKeys(obj, OPEN_SCENE_KEYS, 'overseer_open_scene');
  const hasRunId = obj['runId'] !== undefined;
  const hasCaseId = obj['caseId'] !== undefined;
  if (hasRunId === hasCaseId) {
    throw new InvalidParamsError('overseer_open_scene 必须且仅能提供 runId 或 caseId 之一。');
  }
  if (hasRunId) assertBoardTargetId(obj['runId'], 'runId');
  if (hasCaseId) assertBoardTargetId(obj['caseId'], 'caseId');
  return obj;
}

/** 构造 overseer_open_board 轻量启动摘要文本（完整列表由看板自行通过 overseer_board_list 拉取）。 */
export function formatOpenBoardSummaryText(data: unknown): string {
  const obj = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  const activeCount = typeof obj['activeCount'] === 'number' ? obj['activeCount'] : 0;
  const activeRunCount = typeof obj['activeRunCount'] === 'number' ? obj['activeRunCount'] : 0;
  const activeCaseCount = typeof obj['activeCaseCount'] === 'number' ? obj['activeCaseCount'] : 0;
  const waitingCaseCount = typeof obj['waitingCaseCount'] === 'number' ? obj['waitingCaseCount'] : 0;
  const runs = Array.isArray(obj['runs']) ? (obj['runs'] as Array<Record<string, unknown>>) : [];
  const cases = Array.isArray(obj['cases']) ? (obj['cases'] as Array<Record<string, unknown>>) : [];
  const warnings = Array.isArray(obj['workerWarnings'])
    ? (obj['workerWarnings'] as unknown[]).filter((w): w is string => typeof w === 'string')
    : [];

  const lines: string[] = [
    `AGY Overseer 看板已打开：活跃 ${activeCount}（运行 ${activeRunCount}，协作 ${activeCaseCount}），待人工决策 ${waitingCaseCount}。`,
  ];

  if (cases.length > 0) {
    const recentCases = cases
      .slice(0, 3)
      .map((c) => `${String(c['title'] ?? c['caseId'])}[${String(c['state'] ?? '')}]`)
      .join('；');
    lines.push(`最近协作：${recentCases}`);
  }
  if (runs.length > 0) {
    const recentRuns = runs
      .slice(0, 3)
      .map((r) => `${String(r['runId'] ?? '')}(${String(r['adapter'] ?? '')}:${String(r['status'] ?? '')})`)
      .join('；');
    lines.push(`最近运行：${recentRuns}`);
  }
  if (warnings.length > 0) {
    lines.push(`配置告警：${warnings.join(' | ')}`);
  }
  return lines.join('\n');
}

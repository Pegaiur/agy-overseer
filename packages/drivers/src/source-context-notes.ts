// packages/drivers/src/source-context-notes.ts — 未附图片附件诚实说明与首轮工作区坐标锚点（独立纯模块，严防撑爆 source-context-helpers.ts）

export const OMITTED_IMAGES_SECTION_HEADER = '[未附图片附件说明]';

export interface WorkspaceCoordAnchor {
  readonly cwd: string;
  readonly cwdRel?: string;
}

/** 清理路径中的控制字符与换行，防止提示词段落注入（保留合法空格与盘符路径）。 */
export function sanitizeInlinePathForPrompt(raw: string): string {
  return raw.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
}

/** 规范化并去重被剥离未附的图片路径列表（保序、过滤空项）。 */
export function normalizeOmittedImagePaths(
  raw: readonly string[] | undefined,
): readonly string[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = sanitizeInlinePathForPrompt(item);
    if (cleaned.length === 0 || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

/**
 * 构造不支持图片驱动的诚实披露段落：
 * - 明确列出消毒后的图片路径与视觉证据缺口；
 * - 严禁将图片路径混入 [必读契约与入口]（entryPaths）。
 */
export function buildOmittedImagesNoteSection(
  omittedImagePaths: readonly string[],
): string | null {
  if (omittedImagePaths.length === 0) return null;
  const lines = [
    OMITTED_IMAGES_SECTION_HEADER,
    '本任务附带以下图片附件，但当前成员所用驱动不支持图片输入，已安全剥离未附图片内容（存在视觉证据缺口，请勿臆测画面细节，必要时可向具备识图能力的协作者确认）：',
    ...omittedImagePaths.map((p) => `- ${p}`),
  ];
  return lines.join('\n');
}

/** 统一计算未附图片披露段落与去重状态（供 source-context.ts 调用以控制其容量）。 */
export function resolveOmittedImagesNoteForTurn(params: {
  readonly omittedImagePaths?: readonly string[];
  readonly isDelta?: boolean;
  readonly previouslyDeliveredOmittedImagePaths?: readonly string[];
}): { readonly section: string | null; readonly normalized: readonly string[]; readonly rendered: boolean } {
  const normalized = normalizeOmittedImagePaths(params.omittedImagePaths);
  const prev = params.previouslyDeliveredOmittedImagePaths;
  const unchangedInDelta =
    params.isDelta === true &&
    prev !== undefined &&
    normalized.length === prev.length &&
    normalized.every((v, idx) => v === prev[idx]);
  const rendered = !unchangedInDelta && normalized.length > 0;
  return {
    section: rendered ? buildOmittedImagesNoteSection(normalized) : null,
    normalized,
    rendered,
  };
}

/**
 * 构造 Worker 首轮 [协作上下文] 内的单行路径坐标锚点（纯指针、不读文件、不扩 scope）：
 * - 显式标明实际工作目录、相对检出偏移（cwdRel）与相对路径解析基准；
 * - isDelta 续聊轮由调用方跳过，绝不重复注入。
 */
export function buildWorkspaceCoordAnchorLine(
  anchor: WorkspaceCoordAnchor | undefined,
): string | null {
  if (!anchor || typeof anchor.cwd !== 'string') return null;
  const safeCwd = sanitizeInlinePathForPrompt(anchor.cwd).replaceAll('\\', '/');
  if (safeCwd.length === 0) return null;
  const rawRel =
    typeof anchor.cwdRel === 'string' && anchor.cwdRel.trim().length > 0
      ? sanitizeInlinePathForPrompt(anchor.cwdRel).replaceAll('\\', '/')
      : '.';
  const safeRel = rawRel.length > 0 ? rawRel : '.';
  return `实际工作目录=${safeCwd} · 相对检出偏移=${safeRel} · 路径基准=相对路径均基于当前工作目录解析（纯路径指针）`;
}

// AGY ACP 适配器通道层：图片校验（绝对路径 + 相对 cwd）、best-effort 配置与诚实观测、JSON-RPC 通道与无头交互取消。
import fs from 'node:fs';
import path from 'node:path';
import {
  ContractError,
  ERROR_CODES,
  extractTextPreview,
} from '../shared/contract.mjs';
import { formatEffortDisplayLabel, formatModelDisplayName } from '../shared/workers.mjs';
import { normalizeWinPath } from '../shared/paths.mjs';
import { isHighSurrogate, isPlainObject } from '../shared/primitives.mjs';
import { findConfigOption } from '../platform/agy-exe.mjs';
import {
  MAX_TOOL_EVENTS,
  createAcpLineHandler as createBaseAcpLineHandler,
  snapshotToolEvents,
} from './acp-transport.mjs';
import { sanitizeErrorCode, sanitizeShortText } from './acp-lifecycle.mjs';
import { wrapSourceContextSections } from './source-context.mjs';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_SINGLE_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_IMAGES = 4;
export { MAX_TOOL_EVENTS, snapshotToolEvents };
const ACP_TAIL_PREFIX = '[报告尾摘] ';
export const BLOCKED_REASONS = new Set([
  'interaction_unavailable',
  'image_unsupported',
  'invalid_image',
  'start_record_failed',
  'resume_failed',
]);

function detectImageMagic(buf) {
  if (buf.length >= PNG_MAGIC.length && buf.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  return null;
}

function isAbsoluteImagePath(rawPath) {
  return path.win32.isAbsolute(rawPath) || path.posix.isAbsolute(rawPath);
}

function resolveImageCandidatePath(rawPath, cwd) {
  const trimmed = rawPath.trim();
  if (trimmed.includes('\0')) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `图片路径包含非法空字节：${trimmed}`);
  }
  if (isAbsoluteImagePath(trimmed)) {
    return process.platform === 'win32' || /^[A-Za-z]:[\\/]/.test(trimmed) || /^[/\\]{2}\?[/\\]/.test(trimmed)
      ? normalizeWinPath(trimmed)
      : path.resolve(trimmed);
  }
  if (typeof cwd !== 'string' || !cwd.trim()) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `相对图片路径缺少有效 cwd：${trimmed}`);
  }
  return process.platform === 'win32' || /^[A-Za-z]:[\\/]/.test(cwd.trim())
    ? normalizeWinPath(path.win32.resolve(cwd.trim(), trimmed))
    : path.resolve(cwd.trim(), trimmed);
}

async function readBoundedImageFile(candidatePath, label) {
  let fh;
  try {
    fh = await fs.promises.open(candidatePath, 'r');
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `图片附件不存在或不可读：${label}`);
    }
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `图片附件打开失败（${err?.code || 'IO'}）：${label}`);
  }
  try {
    const st = await fh.stat();
    if (!st || !st.isFile()) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `图片附件不是普通文件：${label}`);
    }
    if (st.size === 0 || st.size > MAX_SINGLE_IMAGE_BYTES) {
      throw new ContractError(ERROR_CODES.TOO_LARGE, `图片大小超出 5 MiB 限制：${label}`);
    }
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const { bytesRead } = await fh.read(buf, offset, st.size - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const actualBuf = offset === buf.length ? buf : buf.subarray(0, offset);
    if (actualBuf.length === 0 || actualBuf.length > MAX_SINGLE_IMAGE_BYTES) {
      throw new ContractError(ERROR_CODES.TOO_LARGE, `图片大小超出 5 MiB 限制：${label}`);
    }
    return actualBuf;
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * 统一归一化运行规格中的图片附件列表：
 * 兼容直接单测传入的 spec.images（对象或字符串数组）与 v4 载荷的 spec.input.imagePaths（字符串路径数组）。
 */
export function resolveSpecImages(spec) {
  const raw =
    Array.isArray(spec?.images) && spec.images.length > 0
      ? spec.images
      : (Array.isArray(spec?.input?.imagePaths) && spec.input.imagePaths.length > 0
          ? spec.input.imagePaths
          : []);
  return raw.map((item) => (typeof item === 'string' ? { path: item } : item));
}

/**
 * 校验并读取图片附件：支持绝对路径与相对 cwd（移除 rootDir 越界与 rejectHardLinks 拦截）；
 * 保留 1–4 张、单张 ≤5 MiB、合计 ≤12 MiB 与 PNG/JPEG 魔数校验。
 */
export async function loadValidatedImages(images, cwd) {
  if (!Array.isArray(images) || images.length === 0) return { blocks: [], validatedImages: [] };
  if (images.length > MAX_IMAGES) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `图片附件数量不能超过 ${MAX_IMAGES} 张。`);
  }

  let totalBytes = 0;
  const blocks = [];
  const validatedImages = [];
  for (const img of images) {
    const rawPath =
      typeof img?.absPath === 'string' && img.absPath.trim().length > 0
        ? img.absPath
        : typeof img?.path === 'string' && img.path.trim().length > 0
          ? img.path
          : '';
    if (!rawPath) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, '图片附件缺少有效路径。');
    }
    const label = img?.assetId || rawPath;
    let candidatePath;
    try {
      candidatePath = resolveImageCandidatePath(rawPath, cwd);
    } catch (err) {
      if (err instanceof ContractError) throw err;
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `图片路径非法：${label}`);
    }

    const buf = await readBoundedImageFile(candidatePath, label);
    totalBytes += buf.length;
    if (totalBytes > MAX_TOTAL_IMAGE_BYTES) {
      throw new ContractError(ERROR_CODES.TOO_LARGE, '图片附件总大小超出 12 MiB 限制。');
    }
    const detectedMime = detectImageMagic(buf);
    if (!detectedMime) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `图片非有效 PNG/JPEG：${label}`);
    }
    if (img?.mimeType && img.mimeType !== detectedMime) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `图片声明类型与文件头不符：${label}`);
    }
    blocks.push({ type: 'image', mimeType: detectedMime, data: buf.toString('base64') });
    validatedImages.push({ assetId: img?.assetId || path.basename(candidatePath), mimeType: detectedMime, buffer: buf });
  }
  return { blocks, validatedImages };
}

export function extractObservedAcpConfig(options) {
  return {
    model: findConfigOption(options, 'model')?.currentValue ?? null,
    thoughtLevel: findConfigOption(options, 'thought_level')?.currentValue ?? null,
    mode: findConfigOption(options, 'mode')?.currentValue ?? null,
  };
}

export { sanitizeErrorCode, sanitizeShortText };

function isLowSurrogate(codeUnit) {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

function protectTrailingEllipsisSurrogate(preview) {
  if (typeof preview !== 'string' || !preview.endsWith('…') || preview.length < 2) {
    return preview;
  }
  if (isHighSurrogate(preview.charCodeAt(preview.length - 2))) {
    return `${preview.slice(0, preview.length - 2)}…`;
  }
  return preview;
}

function formatAcpTailPreview(fullText, maxLen = 180) {
  const collapsed = fullText.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  const noTruncBudget = Math.max(1, maxLen - ACP_TAIL_PREFIX.length);
  if (collapsed.length <= noTruncBudget) {
    return `${ACP_TAIL_PREFIX}${collapsed}`;
  }
  const tailBudget = Math.max(1, maxLen - ACP_TAIL_PREFIX.length - 1);
  let start = Math.max(0, collapsed.length - tailBudget);
  if (start < collapsed.length && isLowSurrogate(collapsed.charCodeAt(start))) {
    start += 1;
  }
  const tail = collapsed.slice(start).trimStart();
  return `${ACP_TAIL_PREFIX}…${tail}`;
}

/**
 * 构建 ACP 诚实展示预览（末次工具活动后截取或标注尾摘，保护 UTF-16 代理对边界）。
 */
export function buildAcpPreview(agentTextChunks, afterToolIndex, maxLen = 180) {
  const chunks = Array.isArray(agentTextChunks) ? agentTextChunks : [];
  const fullText = chunks.join('').replace(/\0/g, '').trim();
  if (!fullText) return '';

  if (Number.isInteger(afterToolIndex) && afterToolIndex >= 0) {
    const postToolText = chunks.slice(afterToolIndex).join('').replace(/\0/g, '').trim();
    if (postToolText) {
      return protectTrailingEllipsisSurrogate(extractTextPreview(postToolText, maxLen));
    }
    return formatAcpTailPreview(fullText, maxLen);
  }

  const isMultiParagraph = /\r?\n\s*\r?\n/.test(fullText);
  const collapsedFull = fullText.replace(/\s+/g, ' ').trim();
  if (!isMultiParagraph && collapsedFull.length <= maxLen) {
    return protectTrailingEllipsisSurrogate(extractTextPreview(fullText, maxLen));
  }
  return formatAcpTailPreview(fullText, maxLen);
}

export function buildPrompt(spec, sourceContext) {
  const wrappedSource = wrapSourceContextSections(sourceContext);
  if (typeof spec.rawPrompt === 'string' && spec.rawPrompt.trim().length > 0) {
    const raw = spec.rawPrompt.trim();
    return wrappedSource ? `${wrappedSource}\n\n${raw}` : raw;
  }
  const input = spec.input || {};
  const parts = [];
  if (Array.isArray(input.scope) && input.scope.length > 0) {
    parts.push(`[参考路径] ${input.scope.join(', ')}`);
  }
  if (wrappedSource) {
    parts.push(wrappedSource);
  }
  parts.push(String(input.prompt || '').trim());
  return parts.join('\n\n');
}

export function buildAcpWorkerLabel(target) {
  if (typeof target?.label === 'string' && target.label.trim().length > 0) {
    return target.label.trim();
  }
  const modelName = formatModelDisplayName(target?.model);
  const effortName = formatEffortDisplayLabel(target?.thoughtLevel);
  if (modelName && effortName) {
    return `${modelName} ${effortName}`;
  }
  return target?.workerId || target?.profile || 'ACP Worker';
}

export function applyAgyConfigUpdate(update, state) {
  // 仅诚实更新 observed 配置观测，绝不因模型/强度/模式/沙盒回显差异触发 config_drift 或 sandbox_unverified 硬阻断
  if (Array.isArray(update.configOptions)) {
    state.currentOptions = update.configOptions;
    state.observedConfig = extractObservedAcpConfig(state.currentOptions);
  } else if (
    Object.hasOwn(update, 'model') ||
    Object.hasOwn(update, 'thought_level') ||
    Object.hasOwn(update, 'mode')
  ) {
    const nextObserved = { ...(state.observedConfig || extractObservedAcpConfig(state.currentOptions)) };
    if (Object.hasOwn(update, 'model') && (typeof update.model === 'string' || update.model === null)) {
      nextObserved.model = update.model;
    }
    if (Object.hasOwn(update, 'thought_level') && (typeof update.thought_level === 'string' || update.thought_level === null)) {
      nextObserved.thoughtLevel = update.thought_level;
    }
    if (Object.hasOwn(update, 'mode') && (typeof update.mode === 'string' || update.mode === null)) {
      nextObserved.mode = update.mode;
    }
    state.observedConfig = nextObserved;
  }
}

function readNonNegInt(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
}

const WIRE_USAGE_FIELDS = Object.freeze([
  'inputTokens',
  'cachedReadTokens',
  'cachedWriteTokens',
  'outputTokens',
  'thoughtTokens',
  'totalTokens',
]);

function parseWireUsageNumbers(raw) {
  if (!isPlainObject(raw)) return null;
  const parsed = {};
  let hasAny = false;
  for (const key of WIRE_USAGE_FIELDS) {
    const val = readNonNegInt(raw[key]);
    parsed[key] = val;
    if (val !== null) hasAny = true;
  }
  return hasAny ? parsed : null;
}

/**
 * 在 session/prompt 接收门控内采集 AGY ACP 原生 usage_update 事件（零文件 I/O，保留字段缺失语义，按可信字段做差还原逐息指标）。
 */
export function recordAgyUsageUpdate(update, state) {
  if (!update || update.sessionUpdate !== 'usage_update' || !state) return;
  if (!state.wireUsage) {
    state.wireUsage = {
      maxContextTokens: null,
      lastTurnUsage: null,
      stepCount: 0,
      cacheEvidenceSteps: 0,
      firstStepCacheHitRate: null,
      cacheDropCount: 0,
      pendingGapPositiveInSteps: 0,
      hasCacheGap: false,
      cacheDropUncertain: false,
    };
  }
  const tracker = state.wireUsage;
  const used = readNonNegInt(update.used);
  if (used !== null) {
    tracker.maxContextTokens = tracker.maxContextTokens === null ? used : Math.max(tracker.maxContextTokens, used);
  }

  const parsed = parseWireUsageNumbers(update?._meta?.antigravity?.turnUsage);
  if (!parsed) return;

  const prev = tracker.lastTurnUsage;
  // 仅对双方均有值的字段校验单调性；严禁把缺失字段补 0 导致误判或覆盖既有可信累计值
  const monotonic =
    !prev ||
    WIRE_USAGE_FIELDS.every((key) => {
      const curVal = parsed[key];
      const prevVal = prev[key];
      return curVal === null || prevVal === null || curVal >= prevVal;
    });

  if (monotonic) {
    const deltaOf = (key) => {
      const curVal = parsed[key];
      if (curVal === null) return null;
      const prevVal = prev ? prev[key] : null;
      if (prev && prevVal === null) return null;
      return prev ? curVal - prevVal : curVal;
    };
    const dIn = deltaOf('inputTokens');
    const dCr = deltaOf('cachedReadTokens');
    const dOut = deltaOf('outputTokens');
    const dTot = deltaOf('totalTokens');
    const hasPositiveStep =
      (dIn !== null && dIn > 0) ||
      (dCr !== null && dCr > 0) ||
      (dOut !== null && dOut > 0) ||
      (dTot !== null && dTot > 0);

    // 独立于 hasPositiveStep 结算既有缓存观测缺口：无新增用量的补齐帧（如 (14,90,12) 确认持平）也能严格补计
    if (dCr !== null && tracker.hasCacheGap) {
      if (dCr === 0) {
        tracker.cacheDropCount += tracker.pendingGapPositiveInSteps;
      } else if (tracker.pendingGapPositiveInSteps > 0 || dIn === null || dIn > 0) {
        // 累计 cachedReadTokens 上升且跨越缺失帧，无法确定增量分布于缺失步还是本步
        tracker.cacheDropUncertain = true;
      }
      tracker.pendingGapPositiveInSteps = 0;
      tracker.hasCacheGap = false;
    }

    if (hasPositiveStep) {
      tracker.stepCount += 1;
      if (tracker.stepCount === 1) {
        if (dIn !== null && dCr !== null) {
          tracker.cacheEvidenceSteps += 1;
          const stepTotIn = dIn + dCr;
          if (stepTotIn > 0) {
            tracker.firstStepCacheHitRate = Number((dCr / stepTotIn).toFixed(4));
          }
        }
      } else {
        // 第 2 步起：仅当累计单调性能够严格证明每步缓存增量时才计入 cacheDropCount，无法确认时置不确定以诚实省略
        if (dCr !== null) {
          if (dIn !== null) {
            tracker.cacheEvidenceSteps += 1;
            if (dIn > 0 && dCr === 0) {
              tracker.cacheDropCount += 1;
            }
          } else {
            tracker.cacheDropUncertain = true;
          }
        } else {
          // 无论 dIn 是否大于 0，缺失 cachedReadTokens 均留下缓存观测缺口，影响下一步做差
          tracker.hasCacheGap = true;
          if (dIn === null || !prev || prev.cachedReadTokens === null) {
            tracker.cacheDropUncertain = true;
          } else if (dIn > 0) {
            tracker.pendingGapPositiveInSteps += 1;
          }
        }
      }
    }
    const mergedLast = {};
    for (const key of WIRE_USAGE_FIELDS) {
      mergedLast[key] = parsed[key] !== null ? parsed[key] : (prev ? prev[key] : null);
    }
    tracker.lastTurnUsage = mergedLast;
  } else {
    if (tracker.stepCount >= 1) {
      tracker.cacheDropUncertain = true;
      tracker.pendingGapPositiveInSteps = 0;
      tracker.hasCacheGap = false;
    }
    tracker.lastTurnUsage = parsed;
  }
}

/**
 * 汇总纯数值 ACP Wire 用量摘要（按字段优先消费 session/prompt 返回的 usage，缺失字段回退 usage_update 已核实累计值；严禁把缺省字段伪造为 0）。
 */
export function buildAgyWireUsageSummary(state) {
  if (!state) return null;
  const promptUsage = parseWireUsageNumbers(state.promptResult?.usage);
  const tracker = state.wireUsage ?? null;
  const lastTurnUsage = tracker?.lastTurnUsage ?? null;
  if (!promptUsage && !lastTurnUsage) return null;

  const totals = {};
  let hasAnyField = false;
  for (const key of WIRE_USAGE_FIELDS) {
    const val = promptUsage?.[key] ?? lastTurnUsage?.[key] ?? null;
    totals[key] = val;
    if (val !== null) hasAnyField = true;
  }
  if (!hasAnyField) return null;

  let resolvedCacheDropCount = null;
  if (tracker && tracker.cacheEvidenceSteps > 0 && !tracker.cacheDropUncertain) {
    const noUnobservedTailStep =
      !promptUsage ||
      !lastTurnUsage ||
      ((promptUsage.inputTokens === null || lastTurnUsage.inputTokens === null || promptUsage.inputTokens === lastTurnUsage.inputTokens) &&
        (promptUsage.outputTokens === null || lastTurnUsage.outputTokens === null || promptUsage.outputTokens === lastTurnUsage.outputTokens) &&
        (promptUsage.totalTokens === null || lastTurnUsage.totalTokens === null || promptUsage.totalTokens === lastTurnUsage.totalTokens));
    if (!tracker.hasCacheGap && tracker.pendingGapPositiveInSteps === 0) {
      // 存在未观测尾步时不得误报 cacheDropCount: 0；已观测到的正数掉缓存保持真实计数
      if (noUnobservedTailStep || tracker.cacheDropCount > 0) {
        resolvedCacheDropCount = tracker.cacheDropCount;
      }
    } else if (tracker.pendingGapPositiveInSteps === 0 && noUnobservedTailStep) {
      // 末尾缺缓存帧自身 dIn === 0 且无后续未观测尾步，不可能构成掉缓存
      resolvedCacheDropCount = tracker.cacheDropCount;
    } else if (
      promptUsage &&
      promptUsage.cachedReadTokens !== null &&
      lastTurnUsage &&
      lastTurnUsage.cachedReadTokens !== null &&
      promptUsage.cachedReadTokens === lastTurnUsage.cachedReadTokens &&
      noUnobservedTailStep
    ) {
      // 终帧确认累计 cachedReadTokens 未增长且无未观测尾步，严格补计待确认掉缓存次数
      resolvedCacheDropCount = tracker.cacheDropCount + tracker.pendingGapPositiveInSteps;
    }
  }

  const canComputeHitRate =
    totals.inputTokens !== null &&
    totals.cachedReadTokens !== null &&
    totals.inputTokens + totals.cachedReadTokens > 0;
  return {
    source: promptUsage ? 'acp_wire' : 'acp_wire_partial',
    ...(tracker && tracker.stepCount > 0 ? { steps: tracker.stepCount } : {}),
    ...(totals.inputTokens !== null ? { inputTokens: totals.inputTokens } : {}),
    ...(totals.cachedReadTokens !== null ? { cachedReadTokens: totals.cachedReadTokens } : {}),
    ...(totals.cachedWriteTokens !== null ? { cachedWriteTokens: totals.cachedWriteTokens } : {}),
    ...(totals.outputTokens !== null ? { outputTokens: totals.outputTokens } : {}),
    ...(totals.thoughtTokens !== null ? { thoughtTokens: totals.thoughtTokens } : {}),
    ...(totals.totalTokens !== null ? { totalTokens: totals.totalTokens } : {}),
    ...(tracker && tracker.maxContextTokens !== null ? { maxContextTokens: tracker.maxContextTokens } : {}),
    ...(canComputeHitRate
      ? { cacheHitRate: Number((totals.cachedReadTokens / (totals.inputTokens + totals.cachedReadTokens)).toFixed(4)) }
      : {}),
    ...(tracker && tracker.firstStepCacheHitRate !== null ? { firstStepCacheHitRate: tracker.firstStepCacheHitRate } : {}),
    ...(resolvedCacheDropCount !== null ? { cacheDropCount: resolvedCacheDropCount } : {}),
  };
}

/** 创建 AGY ACP stdout 行处理器（复用公共 acp-transport.mjs 并挂载 AGY observed 配置钩子）。 */
export function createAcpLineHandler(opts) {
  return createBaseAcpLineHandler({
    ...opts,
    onConfigUpdate: applyAgyConfigUpdate,
  });
}

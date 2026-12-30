// packages/drivers/src/agy-acp-images.ts — AGY ACP 图片校验（0–4 张、魔数+MIME、5 MiB/12 MiB 上限与 raw base64 块）

import fs from 'node:fs';
import path from 'node:path';
import {
  ContractError,
  type BeforeImageEvidence,
  type ImageAttachmentSpec,
} from '@ovsr/protocol';
import { assertSafeLocalPath, realpathSafe, type RealpathResolver } from '@ovsr/platform';
import { AcpSessionError } from './acp-session.ts';
import type { AcpPromptContentBlock } from './acp-lifecycle.ts';

export const MAX_IMAGE_ATTACHMENTS = 4;
export const MAX_SINGLE_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_BYTES = 12 * 1024 * 1024;

export type SupportedImageMime = 'image/png' | 'image/jpeg';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface LoadedImagesResult {
  readonly blocks: readonly AcpPromptContentBlock[];
  readonly beforeImages: readonly BeforeImageEvidence[];
}

/** 检测 PNG / JPEG 魔数，不匹配一律返回 null。 */
export function detectImageMimeFromMagic(buf: Uint8Array): SupportedImageMime | null {
  if (buf.length >= 8) {
    let isPng = true;
    for (let i = 0; i < 8; i += 1) {
      if (buf[i] !== PNG_MAGIC[i]) {
        isPng = false;
        break;
      }
    }
    if (isPng) return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  return null;
}

/** 按契约提取图片输入：优先非空 images，其次 imagePaths（字符串转为 { path }）。 */
export function extractImageSpecs(input: {
  readonly images?: readonly ImageAttachmentSpec[];
  readonly imagePaths?: readonly (string | ImageAttachmentSpec)[];
}): ImageAttachmentSpec[] {
  if (Array.isArray(input.images) && input.images.length > 0) {
    return [...input.images];
  }
  if (Array.isArray(input.imagePaths) && input.imagePaths.length > 0) {
    return input.imagePaths.map((item) =>
      typeof item === 'string' ? { path: item } : item,
    );
  }
  return [];
}

function readSingleImageFile(resolvedPath: string): Buffer {
  let fd: number | null = null;
  try {
    fd = fs.openSync(resolvedPath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new AcpSessionError('invalid_image', `图片路径不是普通文件：${resolvedPath}`);
    }
    if (stat.size <= 0) {
      throw new AcpSessionError('invalid_image', `图片文件为空：${resolvedPath}`);
    }
    if (stat.size > MAX_SINGLE_IMAGE_BYTES) {
      throw new AcpSessionError(
        'invalid_image',
        `单张图片体积 ${stat.size} B 超过上限 ${MAX_SINGLE_IMAGE_BYTES} B：${resolvedPath}`,
      );
    }
    const buf = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const read = fs.readSync(fd, buf, offset, stat.size - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    if (offset !== stat.size) {
      throw new AcpSessionError('invalid_image', `读取图片字节不完整：${resolvedPath}`);
    }
    return buf;
  } catch (err) {
    if (err instanceof AcpSessionError) throw err;
    throw new AcpSessionError(
      'invalid_image',
      `无法读取图片 ${resolvedPath}：${err instanceof Error ? err.message : String(err)}`,
      err,
    );
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略句柄关闭错误
      }
    }
  }
}

export interface ValidateAndLoadAgyImagesOptions {
  readonly resolveReal?: RealpathResolver;
}

function assertSafeImagePath(candidatePath: string, stageLabel: string): void {
  try {
    assertSafeLocalPath(candidatePath, { fieldName: stageLabel });
  } catch (err) {
    if (err instanceof ContractError) {
      throw new AcpSessionError('invalid_image', err.message, err);
    }
    throw new AcpSessionError(
      'invalid_image',
      `图片路径未通过本地安全校验（${stageLabel}）：${candidatePath}`,
      err,
    );
  }
}

/**
 * 校验并加载 AGY ACP 图片附件：
 * - 非空时必须满足 initialize.agentCapabilities.promptCapabilities.image === true，否则抛 image_unsupported；
 * - 限制 0–4 张、普通文件非空、单张 <= 5 MiB、总计 <= 12 MiB、仅 PNG/JPEG 魔数且声明 MIME 一致；
 * - 相对路径锚定 realpathSafe(workspaceDir)，并在原始 rawPath、解析路径与 realpathSafe 后均执行 UNC / 设备路径 / NTFS ADS 守卫；
 * - 保留合法外部绝对路径、本地符号链接与硬链接图片正常加载；
 * - 返回 raw base64 图片块（无 data URI）与 before 图片证据。
 */
export function validateAndLoadAgyImages(
  specs: readonly ImageAttachmentSpec[],
  workspaceDir: string,
  promptCapabilities: Readonly<Record<string, unknown>>,
  options: ValidateAndLoadAgyImagesOptions = {},
): LoadedImagesResult {
  if (specs.length === 0) {
    return { blocks: [], beforeImages: [] };
  }

  if (promptCapabilities['image'] !== true) {
    throw new AcpSessionError(
      'image_unsupported',
      '当前 ACP Agent 未声明 promptCapabilities.image === true，拒绝投递图片附件。',
    );
  }

  if (specs.length > MAX_IMAGE_ATTACHMENTS) {
    throw new AcpSessionError(
      'invalid_image',
      `图片数量 ${specs.length} 超过上限 ${MAX_IMAGE_ATTACHMENTS}。`,
    );
  }

  const { resolveReal } = options;
  let cachedRealWorkspaceDir: string | null = null;
  const getSafeRealWorkspaceDir = (): string => {
    if (cachedRealWorkspaceDir !== null) return cachedRealWorkspaceDir;
    assertSafeImagePath(workspaceDir, 'workspaceDir');
    const realWs = realpathSafe(workspaceDir, resolveReal);
    assertSafeImagePath(realWs, 'workspaceDir');
    cachedRealWorkspaceDir = realWs;
    return realWs;
  };

  const blocks: AcpPromptContentBlock[] = [];
  const beforeImages: BeforeImageEvidence[] = [];
  let totalBytes = 0;

  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i]!;
    const rawPath =
      typeof spec.absPath === 'string' && spec.absPath.trim().length > 0
        ? spec.absPath.trim()
        : typeof spec.path === 'string' && spec.path.trim().length > 0
          ? spec.path.trim()
          : '';
    if (rawPath.length === 0) {
      throw new AcpSessionError('invalid_image', `第 ${i + 1} 张图片缺少有效路径。`);
    }

    assertSafeImagePath(rawPath, 'imagePath');

    if (/^[A-Za-z]:(?![\\/])/.test(rawPath)) {
      throw new AcpSessionError(
        'invalid_image',
        `图片路径不合法（禁止跨盘/驱动器相对路径）：${rawPath}`,
      );
    }

    const resolvedPath = path.isAbsolute(rawPath)
      ? path.resolve(rawPath)
      : path.resolve(getSafeRealWorkspaceDir(), rawPath);
    assertSafeImagePath(resolvedPath, 'resolvedImagePath');

    const realPath = realpathSafe(resolvedPath, resolveReal);
    assertSafeImagePath(realPath, 'realImagePath');

    const buf = readSingleImageFile(realPath);
    totalBytes += buf.length;
    if (totalBytes > MAX_TOTAL_IMAGE_BYTES) {
      throw new AcpSessionError(
        'invalid_image',
        `图片总大小 ${totalBytes} B 超过上限 ${MAX_TOTAL_IMAGE_BYTES} B。`,
      );
    }

    const detectedMime = detectImageMimeFromMagic(buf);
    if (!detectedMime) {
      throw new AcpSessionError(
        'invalid_image',
        `仅支持 PNG/JPEG 魔数图片，文件格式不合规：${realPath}`,
      );
    }

    if (typeof spec.mimeType === 'string' && spec.mimeType.trim().length > 0) {
      const declared = spec.mimeType.trim().toLowerCase();
      if (declared !== detectedMime) {
        throw new AcpSessionError(
          'invalid_image',
          `图片声明 MIME（${declared}）与魔数检测（${detectedMime}）不一致：${realPath}`,
        );
      }
    }

    const assetId =
      typeof spec.assetId === 'string' && spec.assetId.trim().length > 0
        ? spec.assetId.trim()
        : `before-${i + 1}`;

    blocks.push({
      type: 'image',
      mimeType: detectedMime,
      data: buf.toString('base64'),
    });

    beforeImages.push({
      assetId,
      mimeType: detectedMime,
      path: realPath,
      bytes: buf.length,
      data: new Uint8Array(buf),
    });
  }

  return { blocks, beforeImages };
}

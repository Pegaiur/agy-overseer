// scripts/zip.ts — 纯 Node 零外部依赖确定性 ZIP32 单卷打包与严格解析/解压校验器

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;

export const ZIP_METHOD_STORE = 0 as const;
export const ZIP_METHOD_DEFLATE = 8 as const;

const UTF8_FLAG = 0x0800;
const ENCRYPTED_FLAG = 0x0001;
const DATA_DESCRIPTOR_FLAG = 0x0008;

const POSIX_S_IFMT = 0o170000;
const POSIX_S_IFLNK = 0o120000;
const POSIX_S_IFREG = 0o100000;
const DEFAULT_REGULAR_UNIX_MODE = 0o100644;

// 确定性 DOS 时间戳：2026-01-01 00:00:00
const DETERMINISTIC_DOS_TIME = 0x0000;
const DETERMINISTIC_DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

const VERSION_MADE_BY_UNIX = (3 << 8) | 20;
const VERSION_NEEDED_20 = 20;

export const DEFAULT_MAX_ENTRY_UNCOMPRESSED_BYTES = 32 * 1024 * 1024; // 32 MiB
export const DEFAULT_MAX_TOTAL_UNCOMPRESSED_BYTES = 64 * 1024 * 1024; // 64 MiB

const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffffffff;

export interface ZipInputEntry {
  readonly name: string;
  readonly data: Uint8Array;
  readonly compression?: 'store' | 'deflate' | 'auto';
  readonly unixMode?: number;
}

export interface ZipReadOptions {
  readonly maxEntryBytes?: number;
  readonly maxTotalBytes?: number;
}

export interface ZipExtractedEntry {
  readonly name: string;
  readonly method: 0 | 8;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly flags: number;
  readonly unixMode: number;
  readonly data: Buffer;
}

export interface ZipExtractDirectoryOptions extends ZipReadOptions {
  readonly stripTopLevelDir?: string;
}

function toBuffer(input: Uint8Array): Buffer {
  return Buffer.isBuffer(input)
    ? input
    : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
}

/** 计算无符号 32 位 IEEE CRC32。 */
export function computeCrc32(data: Uint8Array): number {
  return zlib.crc32(data) >>> 0;
}

/**
 * 严格校验 ZIP 条目路径：
 * 拒绝空路径、NUL 字节、反斜杠、绝对路径、盘符、空段、`.`、`..` 越界与目录尾斜杠。
 */
export function validateZipEntryPath(rawPath: string): void {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new Error('[zip] 条目路径为空。');
  }
  if (rawPath.includes('\0')) {
    throw new Error(`[zip] 条目路径包含非法 NUL 字节：${JSON.stringify(rawPath)}`);
  }
  if (rawPath.includes('\\')) {
    throw new Error(`[zip] 条目路径禁止包含反斜杠：${rawPath}`);
  }
  if (rawPath.startsWith('/')) {
    throw new Error(`[zip] 条目路径禁止为绝对路径：${rawPath}`);
  }
  if (/^[A-Za-z]:/.test(rawPath)) {
    throw new Error(`[zip] 条目路径禁止包含盘符：${rawPath}`);
  }
  if (rawPath.endsWith('/')) {
    throw new Error(`[zip] 条目路径禁止以斜杠结尾（不允许空段或目录占位条目）：${rawPath}`);
  }

  const segments = rawPath.split('/');
  for (const segment of segments) {
    if (segment.length === 0) {
      throw new Error(`[zip] 条目路径包含空段：${rawPath}`);
    }
    if (segment === '.' || segment === '..') {
      throw new Error(`[zip] 条目路径包含越界或相对段（${segment}）：${rawPath}`);
    }
    if (segment.includes(':')) {
      throw new Error(`[zip] 条目路径段包含非法冒号：${rawPath}`);
    }
  }
}

function assertNotSymlinkMode(unixMode: number, entryName: string, hostOs?: number): void {
  const fileType = unixMode & POSIX_S_IFMT;
  if (fileType === POSIX_S_IFLNK) {
    throw new Error(`[zip] 拒绝包含符号链接属性位（S_IFLNK）的条目：${entryName}`);
  }
  if (hostOs === 3 && fileType !== 0 && fileType !== POSIX_S_IFREG) {
    throw new Error(
      `[zip] 拒绝非常规 Unix 文件类型（0o${fileType.toString(8)}）的条目：${entryName}`,
    );
  }
}

function normalizePosixRel(relPath: string): string {
  return relPath.replaceAll('\\', '/');
}

/**
 * 确定性构建单卷 ZIP32 Buffer：
 * - 强制路径安全校验、大小写折叠去重、禁用符号链接属性；
 * - 按 UTF-8/ASCII 字典序排序并写入固定 DOS 时间戳与 UTF-8 标志位；
 * - 支持 Store / Deflate / Auto（选较小体）。
 */
export function createZipBuffer(entries: readonly ZipInputEntry[]): Buffer {
  if (entries.length >= UINT16_MAX) {
    throw new Error(`[zip] ZIP32 单卷条目数超限（${entries.length} >= ${UINT16_MAX}）。`);
  }

  const seenLower = new Set<string>();
  const validated = entries.map((entry) => {
    validateZipEntryPath(entry.name);
    const lower = entry.name.toLowerCase();
    if (seenLower.has(lower)) {
      throw new Error(`[zip] 存在大小写折叠重复条目路径：${entry.name}`);
    }
    seenLower.add(lower);

    const unixMode = entry.unixMode ?? DEFAULT_REGULAR_UNIX_MODE;
    assertNotSymlinkMode(unixMode, entry.name, 3);
    if ((unixMode & POSIX_S_IFMT) !== POSIX_S_IFREG) {
      throw new Error(`[zip] 打包仅允许常规文件权限（S_IFREG）：${entry.name}`);
    }

    const rawBuf = toBuffer(entry.data);
    if (rawBuf.length >= UINT32_MAX) {
      throw new Error(`[zip] 单文件体积超过 ZIP32 上限：${entry.name}`);
    }
    return {
      name: entry.name,
      nameBuf: Buffer.from(entry.name, 'utf8'),
      rawBuf,
      compression: entry.compression ?? 'auto',
      unixMode,
    };
  });

  validated.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const item of validated) {
    const crc = computeCrc32(item.rawBuf);
    let method: 0 | 8;
    let payload: Buffer;

    if (item.compression === 'store') {
      method = ZIP_METHOD_STORE;
      payload = item.rawBuf;
    } else if (item.compression === 'deflate') {
      method = ZIP_METHOD_DEFLATE;
      payload = zlib.deflateRawSync(item.rawBuf, { level: 9 });
    } else {
      const deflated = zlib.deflateRawSync(item.rawBuf, { level: 9 });
      if (deflated.length < item.rawBuf.length) {
        method = ZIP_METHOD_DEFLATE;
        payload = deflated;
      } else {
        method = ZIP_METHOD_STORE;
        payload = item.rawBuf;
      }
    }

    if (item.nameBuf.length > UINT16_MAX) {
      throw new Error(`[zip] 条目路径字节过长：${item.name}`);
    }
    if (payload.length >= UINT32_MAX || offset >= UINT32_MAX) {
      throw new Error(`[zip] 归档偏移或压缩体积超出 ZIP32 上限：${item.name}`);
    }

    // Local File Header (30 bytes + name)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(LOCAL_FILE_HEADER_SIG, 0);
    lfh.writeUInt16LE(VERSION_NEEDED_20, 4);
    lfh.writeUInt16LE(UTF8_FLAG, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(DETERMINISTIC_DOS_TIME, 10);
    lfh.writeUInt16LE(DETERMINISTIC_DOS_DATE, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(item.rawBuf.length, 22);
    lfh.writeUInt16LE(item.nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28); // extra len

    localParts.push(lfh, item.nameBuf, payload);

    // Central Directory Header (46 bytes + name)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(CENTRAL_DIR_HEADER_SIG, 0);
    cdh.writeUInt16LE(VERSION_MADE_BY_UNIX, 4);
    cdh.writeUInt16LE(VERSION_NEEDED_20, 6);
    cdh.writeUInt16LE(UTF8_FLAG, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(DETERMINISTIC_DOS_TIME, 12);
    cdh.writeUInt16LE(DETERMINISTIC_DOS_DATE, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(item.rawBuf.length, 24);
    cdh.writeUInt16LE(item.nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30); // extra len
    cdh.writeUInt16LE(0, 32); // comment len
    cdh.writeUInt16LE(0, 34); // disk number start
    cdh.writeUInt16LE(0, 36); // internal file attrs
    cdh.writeUInt32LE(((item.unixMode & 0xffff) << 16) >>> 0, 38); // external file attrs
    cdh.writeUInt32LE(offset, 42);

    cdParts.push(cdh, item.nameBuf);
    offset += lfh.length + item.nameBuf.length + payload.length;
  }

  const cdOffset = offset;
  const cdBuffer = Buffer.concat(cdParts);
  const cdSize = cdBuffer.length;

  if (cdOffset >= UINT32_MAX || cdSize >= UINT32_MAX) {
    throw new Error('[zip] 中央目录位置或体积超出 ZIP32 上限。');
  }

  // End of Central Directory Record (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // disk where CD starts
  eocd.writeUInt16LE(validated.length, 8);
  eocd.writeUInt16LE(validated.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20); // comment len

  return Buffer.concat([...localParts, cdBuffer, eocd]);
}

function collectDirectoryFilesStrict(
  rootDir: string,
  currentDir: string = rootDir,
): Array<{ readonly relPath: string; readonly fullPath: string }> {
  const results: Array<{ readonly relPath: string; readonly fullPath: string }> = [];
  const names = fs.readdirSync(currentDir).sort();
  for (const name of names) {
    const fullPath = path.join(currentDir, name);
    const lstat = fs.lstatSync(fullPath);
    if (lstat.isSymbolicLink()) {
      throw new Error(`[zip] 打包目录严禁包含符号链接：${fullPath}`);
    }
    if (lstat.isDirectory()) {
      results.push(...collectDirectoryFilesStrict(rootDir, fullPath));
    } else if (lstat.isFile()) {
      results.push({
        relPath: normalizePosixRel(path.relative(rootDir, fullPath)),
        fullPath,
      });
    } else {
      throw new Error(`[zip] 打包目录包含非常规文件类型：${fullPath}`);
    }
  }
  return results;
}

/** 将指定目录确定性打包为单卷 ZIP32（严禁符号链接），可附加统一顶层目录前缀并可选落盘。 */
export function createZipFromDirectory(
  sourceDir: string,
  rootPrefix: string,
  destZipPath?: string,
  compression: 'store' | 'deflate' | 'auto' = 'auto',
): Buffer {
  const resolvedSource = path.resolve(sourceDir);
  const rootStat = fs.lstatSync(resolvedSource);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`[zip] 源打包目录必须为真实目录且不得为符号链接：${resolvedSource}`);
  }
  if (rootPrefix.length > 0) {
    validateZipEntryPath(rootPrefix);
  }

  const files = collectDirectoryFilesStrict(resolvedSource);
  const entries: ZipInputEntry[] = files.map(({ relPath, fullPath }) => ({
    name: rootPrefix.length > 0 ? `${rootPrefix}/${relPath}` : relPath,
    data: fs.readFileSync(fullPath),
    compression,
    unixMode: DEFAULT_REGULAR_UNIX_MODE,
  }));

  const zipBuf = createZipBuffer(entries);
  if (destZipPath !== undefined) {
    const resolvedDest = path.resolve(destZipPath);
    fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });
    fs.writeFileSync(resolvedDest, zipBuf);
  }
  return zipBuf;
}

function findEocdOffsetStrict(buf: Buffer): number {
  if (buf.length < 22) {
    throw new Error('[zip] 文件体积过小，不是合法 ZIP32 归档。');
  }
  const minOffset = Math.max(0, buf.length - 22 - UINT16_MAX);
  for (let offset = buf.length - 22; offset >= minOffset; offset -= 1) {
    if (buf.readUInt32LE(offset) !== EOCD_SIG) continue;
    const commentLen = buf.readUInt16LE(offset + 20);
    if (offset + 22 + commentLen === buf.length) {
      return offset;
    }
  }
  throw new Error('[zip] 未找到合法的 EOCD（End of Central Directory）记录。');
}

/**
 * 严格解析并解压校验单卷 ZIP32 归档：
 * - 核验 EOCD 与中央目录完整性，拒绝跨卷/ZIP64 多卷/加密/Data Descriptor/非 Store&Deflate；
 * - 核验本地文件头与中央目录（文件名、压缩方式、CRC32、压缩/解压长度、标志位）逐项一致；
 * - 拒绝非法路径、大小写折叠重复、符号链接属性位（S_IFLNK）、重叠或游离本地数据区；
 * - 强制单项 <= 32 MiB、总计 <= 64 MiB 解压上限，核对解压后实际字节长度与 CRC32。
 */
export function readZipEntries(
  zipInput: Uint8Array,
  options: ZipReadOptions = {},
): readonly ZipExtractedEntry[] {
  const buf = toBuffer(zipInput);
  const maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_UNCOMPRESSED_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_UNCOMPRESSED_BYTES;

  const eocdOffset = findEocdOffsetStrict(buf);

  // 显式拒绝 ZIP64 Locator / ZIP64 EOCD
  if (eocdOffset >= 20 && buf.readUInt32LE(eocdOffset - 20) === ZIP64_EOCD_LOCATOR_SIG) {
    throw new Error('[zip] 拒绝 ZIP64 归档（仅允许单卷 ZIP32）。');
  }

  const diskNumber = buf.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = buf.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buf.readUInt16LE(eocdOffset + 8);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (diskNumber !== 0 || cdStartDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new Error('[zip] 拒绝跨卷/多卷 ZIP 归档。');
  }
  if (
    entriesOnDisk === UINT16_MAX ||
    totalEntries === UINT16_MAX ||
    cdSize === UINT32_MAX ||
    cdOffset === UINT32_MAX
  ) {
    throw new Error('[zip] 拒绝 ZIP64 哨兵值归档（仅允许单卷 ZIP32）。');
  }
  if (cdOffset + cdSize !== eocdOffset || cdOffset > eocdOffset) {
    throw new Error('[zip] 中央目录偏移与大小与 EOCD 不一致或越界。');
  }

  const entries: ZipExtractedEntry[] = [];
  const seenLower = new Set<string>();
  const localRanges: Array<{ readonly start: number; readonly end: number }> = [];
  let cdPos = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cdPos + 46 > eocdOffset) {
      throw new Error('[zip] 中央目录记录截断。');
    }
    const cdSig = buf.readUInt32LE(cdPos);
    if (cdSig === ZIP64_EOCD_SIG || cdSig === ZIP64_EOCD_LOCATOR_SIG) {
      throw new Error('[zip] 拒绝 ZIP64 结构记录。');
    }
    if (cdSig !== CENTRAL_DIR_HEADER_SIG) {
      throw new Error(`[zip] 中央目录签名非法（条目 #${i}）：0x${cdSig.toString(16)}`);
    }

    const versionMadeBy = buf.readUInt16LE(cdPos + 4);
    const flags = buf.readUInt16LE(cdPos + 8);
    const method = buf.readUInt16LE(cdPos + 10);
    const crc32 = buf.readUInt32LE(cdPos + 16);
    const compressedSize = buf.readUInt32LE(cdPos + 20);
    const uncompressedSize = buf.readUInt32LE(cdPos + 24);
    const nameLen = buf.readUInt16LE(cdPos + 28);
    const extraLen = buf.readUInt16LE(cdPos + 30);
    const commentLen = buf.readUInt16LE(cdPos + 32);
    const diskStart = buf.readUInt16LE(cdPos + 34);
    const externalAttr = buf.readUInt32LE(cdPos + 38);
    const localHeaderOffset = buf.readUInt32LE(cdPos + 42);

    const nextCdPos = cdPos + 46 + nameLen + extraLen + commentLen;
    if (nextCdPos > eocdOffset) {
      throw new Error(`[zip] 中央目录变长字段越界（条目 #${i}）。`);
    }

    const cdNameBuf = buf.subarray(cdPos + 46, cdPos + 46 + nameLen);
    const name = cdNameBuf.toString('utf8');
    cdPos = nextCdPos;

    if (diskStart !== 0) {
      throw new Error(`[zip] 拒绝跨卷条目：${name}`);
    }
    if (
      compressedSize === UINT32_MAX ||
      uncompressedSize === UINT32_MAX ||
      localHeaderOffset === UINT32_MAX
    ) {
      throw new Error(`[zip] 拒绝 ZIP64 哨兵条目：${name}`);
    }
    if ((flags & ENCRYPTED_FLAG) !== 0) {
      throw new Error(`[zip] 拒绝加密条目：${name}`);
    }
    if ((flags & DATA_DESCRIPTOR_FLAG) !== 0) {
      throw new Error(`[zip] 拒绝携带 Data Descriptor 标志的条目：${name}`);
    }
    if (method !== ZIP_METHOD_STORE && method !== ZIP_METHOD_DEFLATE) {
      throw new Error(`[zip] 拒绝不支持的压缩方式（method=${method}，仅允许 Store/Deflate）：${name}`);
    }

    const hostOs = versionMadeBy >>> 8;
    const unixMode = (externalAttr >>> 16) & 0xffff;
    assertNotSymlinkMode(unixMode, name, hostOs);

    validateZipEntryPath(name);
    const lowerName = name.toLowerCase();
    if (seenLower.has(lowerName)) {
      throw new Error(`[zip] 拒绝大小写折叠重复条目路径：${name}`);
    }
    seenLower.add(lowerName);

    if (uncompressedSize > maxEntryBytes) {
      throw new Error(
        `[zip] 单项声明解压大小超过上限（${uncompressedSize} > ${maxEntryBytes}）：${name}`,
      );
    }
    if (totalUncompressed + uncompressedSize > maxTotalBytes) {
      throw new Error(
        `[zip] 全包声明解压总大小超过上限（>${maxTotalBytes}）：${name}`,
      );
    }

    // 校验本地文件头并与中央目录逐项比对一致性
    if (localHeaderOffset + 30 > cdOffset) {
      throw new Error(`[zip] 本地文件头偏移越界：${name}`);
    }
    if (buf.readUInt32LE(localHeaderOffset) !== LOCAL_FILE_HEADER_SIG) {
      throw new Error(`[zip] 本地文件头签名非法：${name}`);
    }

    const localFlags = buf.readUInt16LE(localHeaderOffset + 6);
    const localMethod = buf.readUInt16LE(localHeaderOffset + 8);
    const localCrc32 = buf.readUInt32LE(localHeaderOffset + 14);
    const localCompressedSize = buf.readUInt32LE(localHeaderOffset + 18);
    const localUncompressedSize = buf.readUInt32LE(localHeaderOffset + 22);
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);

    const localNameStart = localHeaderOffset + 30;
    const localDataStart = localNameStart + localNameLen + localExtraLen;
    const localDataEnd = localDataStart + compressedSize;

    if (localDataStart > cdOffset || localDataEnd > cdOffset) {
      throw new Error(`[zip] 本地文件数据区越界：${name}`);
    }

    const localNameBuf = buf.subarray(localNameStart, localNameStart + localNameLen);
    if (!localNameBuf.equals(cdNameBuf)) {
      throw new Error(`[zip] 本地文件头与中央目录文件名不一致：${name}`);
    }
    if (localFlags !== flags) {
      throw new Error(`[zip] 本地文件头与中央目录标志位不一致：${name}`);
    }
    if (localMethod !== method) {
      throw new Error(`[zip] 本地文件头与中央目录压缩方式不一致：${name}`);
    }
    if (localCrc32 !== crc32) {
      throw new Error(`[zip] 本地文件头与中央目录 CRC32 不一致：${name}`);
    }
    if (localCompressedSize !== compressedSize) {
      throw new Error(`[zip] 本地文件头与中央目录压缩长度不一致：${name}`);
    }
    if (localUncompressedSize !== uncompressedSize) {
      throw new Error(`[zip] 本地文件头与中央目录解压长度不一致：${name}`);
    }

    localRanges.push({ start: localHeaderOffset, end: localDataEnd });

    const compressedSlice = buf.subarray(localDataStart, localDataEnd);
    let data: Buffer;
    if (method === ZIP_METHOD_STORE) {
      if (compressedSize !== uncompressedSize) {
        throw new Error(`[zip] Store 条目压缩长度与解压长度不一致：${name}`);
      }
      data = Buffer.from(compressedSlice);
    } else {
      const remainingBudget = Math.min(maxEntryBytes, maxTotalBytes - totalUncompressed);
      try {
        data = zlib.inflateRawSync(compressedSlice, {
          maxOutputLength: Math.max(1, remainingBudget),
        });
      } catch (err) {
        throw new Error(
          `[zip] Deflate 解压失败或超过解压字节上限（${name}）：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (data.length > maxEntryBytes) {
      throw new Error(`[zip] 解压后实际体积超过单项上限（${data.length} > ${maxEntryBytes}）：${name}`);
    }
    if (data.length !== uncompressedSize) {
      throw new Error(
        `[zip] 解压后实际字节长度与头声明不一致（实际 ${data.length}，声明 ${uncompressedSize}）：${name}`,
      );
    }
    totalUncompressed += data.length;
    if (totalUncompressed > maxTotalBytes) {
      throw new Error(`[zip] 解压后全包总字节超过上限（${totalUncompressed} > ${maxTotalBytes}）。`);
    }

    const actualCrc = computeCrc32(data);
    if (actualCrc !== crc32) {
      throw new Error(
        `[zip] 解压后实际 CRC32 校验失败（实际 0x${actualCrc.toString(16)}，期望 0x${crc32.toString(16)}）：${name}`,
      );
    }

    entries.push({
      name,
      method,
      crc32,
      compressedSize,
      uncompressedSize,
      flags,
      unixMode,
      data,
    });
  }

  if (cdPos !== eocdOffset) {
    throw new Error('[zip] 中央目录存在多余尾部字节，结构不完整。');
  }

  // 校验本地数据区无重叠且不留游离区间
  localRanges.sort((a, b) => a.start - b.start);
  if (localRanges.length === 0) {
    if (cdOffset !== 0) {
      throw new Error('[zip] 空归档包含非法前置字节。');
    }
  } else {
    if (localRanges[0]!.start !== 0) {
      throw new Error('[zip] 归档包含非法前置游离字节。');
    }
    for (let i = 1; i < localRanges.length; i += 1) {
      const prev = localRanges[i - 1]!;
      const curr = localRanges[i]!;
      if (curr.start < prev.end) {
        throw new Error('[zip] 本地文件数据区存在重叠。');
      }
      if (curr.start !== prev.end) {
        throw new Error('[zip] 本地文件数据区存在游离空洞字节。');
      }
    }
    if (localRanges[localRanges.length - 1]!.end !== cdOffset) {
      throw new Error('[zip] 本地文件数据区与中央目录之间存在非法游离字节。');
    }
  }

  return entries;
}

/** 经严格 ZIP32 校验后解压到目标目录（可剥离唯一顶层目录前缀）。 */
export function extractZipToDirectory(
  zipInput: Uint8Array,
  destDir: string,
  options: ZipExtractDirectoryOptions = {},
): readonly string[] {
  const entries = readZipEntries(zipInput, options);
  const resolvedDest = path.resolve(destDir);
  fs.mkdirSync(resolvedDest, { recursive: true });
  const realDest = fs.realpathSync.native(resolvedDest);

  const prefix =
    options.stripTopLevelDir !== undefined && options.stripTopLevelDir.length > 0
      ? `${options.stripTopLevelDir}/`
      : null;

  const writtenFiles: string[] = [];
  for (const entry of entries) {
    let relPath = entry.name;
    if (prefix !== null) {
      if (!relPath.startsWith(prefix)) {
        throw new Error(`[zip] 条目不属于期望顶层目录 ${options.stripTopLevelDir}/：${entry.name}`);
      }
      relPath = relPath.slice(prefix.length);
      validateZipEntryPath(relPath);
    }

    const outPath = path.resolve(realDest, ...relPath.split('/'));
    const relCheck = path.relative(realDest, outPath);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw new Error(`[zip] 解压目标越界：${entry.name}`);
    }

    const parentDir = path.dirname(outPath);
    fs.mkdirSync(parentDir, { recursive: true });
    const realParent = fs.realpathSync.native(parentDir);
    const parentRel = path.relative(realDest, realParent);
    if (parentRel.startsWith('..') || path.isAbsolute(parentRel)) {
      throw new Error(`[zip] 解压父目录通过链接越界：${entry.name}`);
    }

    fs.writeFileSync(outPath, entry.data);
    writtenFiles.push(relPath);
  }

  return writtenFiles.sort();
}

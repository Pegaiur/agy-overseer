// 纯 Node 确定性 ZIP 写入与安全读取模块（仅依赖 node:zlib，UTF-8 文件名、无外部命令依赖）。
import zlib from 'node:zlib';

export const MAX_ENTRY_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
export const MAX_TOTAL_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * 确定性构建 ZIP32 归档 Buffer（按路径排序、固定 DOS 时间、deflate level 9 与无收益回落 store）。
 */
export function buildZipBuffer(entries) {
  // 确定性排序，DOS 时间固定为 2026-01-01 00:00:00
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const dosTime = 0x0000;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of sorted) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf = entry.data;
    const checksum = crc32(rawBuf);
    const deflated = zlib.deflateRawSync(rawBuf, { level: 9 });
    const useDeflate = deflated.length < rawBuf.length;
    const compBuf = useDeflate ? deflated : rawBuf;
    const method = useDeflate ? 8 : 0;

    // Local file header (30 bytes + name)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 flag
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(checksum, 14);
    lfh.writeUInt32LE(compBuf.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28); // extra len
    localParts.push(lfh, nameBuf, compBuf);

    // Central directory header (46 bytes + name)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(0x0314, 4); // version made by (Unix 2.0)
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(0x0800, 8); // UTF-8 flag
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(checksum, 16);
    cdh.writeUInt32LE(compBuf.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30); // extra len
    cdh.writeUInt16LE(0, 32); // comment len
    cdh.writeUInt16LE(0, 34); // disk start
    cdh.writeUInt16LE(0, 36); // internal attrs
    cdh.writeUInt32LE((0o100644 << 16) >>> 0, 38); // regular file external attrs
    cdh.writeUInt32LE(offset, 42);
    centralParts.push(cdh, nameBuf);

    offset += lfh.length + nameBuf.length + compBuf.length;
  }

  const centralSize = centralParts.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

/**
 * 严格解析并校验 ZIP32 归档条目（防路径穿越、大小写重名、符号链接、ZIP64/分卷与解压炸弹）。
 */
export function readZipEntries(zipBuf) {
  if (zipBuf.length < 22) {
    throw new Error('ZIP 归档过小或损坏。');
  }
  if (zipBuf.readUInt32LE(0) !== 0x04034b50) {
    throw new Error('ZIP 归档缺少有效本地文件头签名（PK\\x03\\x04）。');
  }
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= minOffset; i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('ZIP 归档缺少中央目录结束记录（EOCD）。');
  }

  const diskNum = zipBuf.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = zipBuf.readUInt16LE(eocdOffset + 6);
  const diskEntries = zipBuf.readUInt16LE(eocdOffset + 8);
  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const eocdCommentLen = zipBuf.readUInt16LE(eocdOffset + 20);

  if (eocdOffset + 22 + eocdCommentLen !== zipBuf.length) {
    throw new Error('ZIP 归档 EOCD 注释长度或尾部字节不一致。');
  }
  if (diskNum !== 0 || cdStartDisk !== 0) {
    throw new Error('ZIP32 归档不允许分卷磁盘号非零。');
  }
  if (diskEntries === 0xffff || totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('不支持 ZIP64 归档格式。');
  }
  if (diskEntries !== totalEntries) {
    throw new Error('ZIP 归档中央目录条数记录不一致。');
  }
  if (cdOffset + cdSize !== eocdOffset) {
    throw new Error('ZIP 归档中央目录结束偏移与 EOCD 不一致。');
  }

  const entries = [];
  const seenLower = new Set();
  let totalUncompressed = 0;
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > cdEnd || zipBuf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('ZIP 归档中央目录条目损坏。');
    }
    const versionMadeBy = zipBuf.readUInt16LE(pos + 4);
    const flags = zipBuf.readUInt16LE(pos + 8);
    const method = zipBuf.readUInt16LE(pos + 10);
    const expectedCrc = zipBuf.readUInt32LE(pos + 16);
    const compSize = zipBuf.readUInt32LE(pos + 20);
    const uncompSize = zipBuf.readUInt32LE(pos + 24);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const entryDiskStart = zipBuf.readUInt16LE(pos + 34);
    const extAttrs = zipBuf.readUInt32LE(pos + 38);
    const localHeaderOffset = zipBuf.readUInt32LE(pos + 42);

    const entryEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (entryEnd > cdEnd) {
      throw new Error('ZIP 归档中央目录变长字段越界。');
    }
    if (entryDiskStart !== 0) {
      throw new Error('ZIP32 归档中央目录条目磁盘号必须为 0。');
    }

    const cdNameBuf = zipBuf.subarray(pos + 46, pos + 46 + nameLen);
    const name = cdNameBuf.toString('utf8');
    pos = entryEnd;

    if (
      !name ||
      name.includes('\0') ||
      name.includes('\\') ||
      name.startsWith('/') ||
      /^[A-Za-z]:/.test(name) ||
      name.includes(':') ||
      name.split('/').some((seg) => seg === '..' || seg === '.' || (seg.length === 0 && !name.endsWith('/')))
    ) {
      throw new Error(`ZIP 包含非法路径条目：${name}`);
    }
    const lower = name.toLowerCase();
    if (seenLower.has(lower)) {
      throw new Error(`ZIP 包含大小写重复条目：${name}`);
    }
    seenLower.add(lower);

    const madeByUnix = (versionMadeBy >>> 8) === 3;
    if (madeByUnix && ((extAttrs >>> 16) & 0o170000) === 0o120000) {
      throw new Error(`ZIP 包含禁止的符号链接条目：${name}`);
    }

    if (uncompSize > MAX_ENTRY_UNCOMPRESSED_BYTES) {
      throw new Error(`ZIP 条目解压体积超限：${name}`);
    }
    totalUncompressed += uncompSize;
    if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new Error('ZIP 总解压体积超限。');
    }

    if (localHeaderOffset + 30 > cdOffset || zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`ZIP 本地文件头损坏：${name}`);
    }
    const lFlags = zipBuf.readUInt16LE(localHeaderOffset + 6);
    const lMethod = zipBuf.readUInt16LE(localHeaderOffset + 8);
    const lCrc = zipBuf.readUInt32LE(localHeaderOffset + 14);
    const lCompSize = zipBuf.readUInt32LE(localHeaderOffset + 18);
    const lUncompSize = zipBuf.readUInt32LE(localHeaderOffset + 22);
    const lNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > cdOffset) {
      throw new Error(`ZIP 条目数据越界：${name}`);
    }
    const lNameBuf = zipBuf.subarray(localHeaderOffset + 30, localHeaderOffset + 30 + lNameLen);
    if (!cdNameBuf.equals(lNameBuf)) {
      throw new Error(`ZIP 本地文件头与中央目录文件名不一致：${name}`);
    }
    if (
      lFlags !== flags ||
      lMethod !== method ||
      lCrc !== expectedCrc ||
      lCompSize !== compSize ||
      lUncompSize !== uncompSize
    ) {
      throw new Error(`ZIP 本地文件头与中央目录元信息不一致：${name}`);
    }

    const compData = zipBuf.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) {
      data = Buffer.from(compData);
    } else if (method === 8) {
      data = zlib.inflateRawSync(compData, { maxOutputLength: MAX_ENTRY_UNCOMPRESSED_BYTES });
    } else {
      throw new Error(`ZIP 使用了不支持的压缩方法 ${method}：${name}`);
    }
    if (data.length !== uncompSize || crc32(data) !== expectedCrc) {
      throw new Error(`ZIP 条目 CRC 或体积校验失败：${name}`);
    }
    entries.push({ name, data });
  }
  if (pos !== cdEnd) {
    throw new Error('ZIP 归档中央目录遍历终点不一致。');
  }
  return entries;
}

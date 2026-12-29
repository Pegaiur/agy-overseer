// packages/drivers/src/text-excerpt.ts — 一般历史 UTF-8 安全头尾摘录与有界文件头尾读取（零循环依赖叶模块）

import fs from 'node:fs';
import { truncateUtf8Safe } from './worktree-diff-parse.ts';

function sliceUtf8TailSafe(buf: Uint8Array, maxBytes: number): string {
  if (maxBytes <= 0 || buf.length === 0) return '';
  let start = Math.max(0, buf.length - maxBytes);
  // 跳过 UTF-8 续字节（10xxxxxx），避免在多字节字符中间截断产出 U+FFFD
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return Buffer.from(buf.subarray(start)).toString('utf8');
}

function readExactSliceSync(fd: number, offset: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = fs.readSync(fd, buf, total, length - total, offset + total);
    if (n <= 0) break;
    total += n;
  }
  return buf.subarray(0, total);
}

/** 对超限一般历史文本执行 UTF-8 安全头尾摘录并披露省略字节数。 */
export function excerptHeadTailUtf8Safe(
  text: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  const limit = Math.max(0, Math.floor(maxBytes));
  const fullBuf = Buffer.from(text, 'utf8');
  if (fullBuf.length <= limit) {
    return { text, truncated: false };
  }
  if (limit < 512) {
    return truncateUtf8Safe(text, limit);
  }
  const headBudget = Math.floor(limit * 0.7);
  const tailBudget = Math.max(128, Math.floor(limit * 0.22));
  const head = truncateUtf8Safe(fullBuf.subarray(0, headBudget + 4).toString('utf8'), headBudget).text;
  const tail = sliceUtf8TailSafe(fullBuf, tailBudget);
  const omittedBytes = Math.max(1, fullBuf.length - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8'));
  const marker = `\n\n…（一般历史中间已省略约 ${omittedBytes} 字节）…\n\n`;
  return { text: `${head}${marker}${tail}`, truncated: true };
}

/** 有界读取文件执行头尾摘录（大文件仅读首尾定长字节，不加载全文件入内存）。 */
export function readHeadTailBoundedUtf8FileSync(
  filePath: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  const limit = Math.max(0, Math.floor(maxBytes));
  const fd = fs.openSync(filePath, 'r');
  try {
    const st = fs.fstatSync(fd);
    const fileSize = st.size;
    if (fileSize <= limit) {
      const probe = readExactSliceSync(fd, 0, limit + 4);
      const exceeded = probe.length > limit;
      if (!exceeded) {
        return { text: probe.toString('utf8'), truncated: false };
      }
      return excerptHeadTailUtf8Safe(probe.toString('utf8'), limit);
    }
    if (limit < 512) {
      const probe = readExactSliceSync(fd, 0, limit + 4);
      const clipped = truncateUtf8Safe(probe.toString('utf8'), limit);
      return { text: clipped.text, truncated: true };
    }
    const headBudget = Math.floor(limit * 0.7);
    const tailBudget = Math.max(128, Math.floor(limit * 0.22));
    const headSlice = readExactSliceSync(fd, 0, headBudget + 4);
    const head = truncateUtf8Safe(headSlice.toString('utf8'), headBudget).text;
    const tailOffset = Math.max(0, fileSize - (tailBudget + 4));
    const tailSlice = readExactSliceSync(fd, tailOffset, fileSize - tailOffset);
    const tail = sliceUtf8TailSafe(tailSlice, tailBudget);
    const omittedBytes = Math.max(1, fileSize - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8'));
    const marker = `\n\n…（一般历史中间已省略约 ${omittedBytes} 字节）…\n\n`;
    return { text: `${head}${marker}${tail}`, truncated: true };
  } finally {
    fs.closeSync(fd);
  }
}

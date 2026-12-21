// Case / Workspace / Archive 合法最小输入构建器（供单测、集成与系统测试复用）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { OVERSEER_VERSION } from '../../src/shared/contract.mjs';
import { computeCheckoutKey, computeRepoKey } from '../../src/shared/workspace.mjs';

export function makeActor({
  subject = 'app-root:conv-test',
  conversationId = 'conv-test',
  projectIds = ['proj-a'],
  ...rest
} = {}) {
  return {
    subject,
    conversationId,
    projectIds,
    ...rest,
  };
}

export function makeProject({ projectId = 'proj-a', root = 'W:\\dev\\repo-a', ...rest } = {}) {
  return { projectId, root, ...rest };
}

export function makeWorkspace({
  checkoutRoot,
  kind = 'direct',
  cwd = checkoutRoot,
  cwdRel = '',
  gitState = 'git',
  commonDir = null,
  repoKey = null,
  checkoutKey = null,
  baseCommit = undefined,
  scope = undefined,
  ...rest
} = {}) {
  const resolvedRepoKey = repoKey ?? (commonDir ? computeRepoKey(commonDir) : null);
  const resolvedCheckoutKey = checkoutKey ?? (checkoutRoot ? computeCheckoutKey(checkoutRoot, { isGit: gitState === 'git' }) : null);
  return {
    cwd,
    cwdRel,
    checkoutRoot,
    checkoutKey: resolvedCheckoutKey,
    repoKey: resolvedRepoKey,
    kind,
    gitState,
    ...(baseCommit !== undefined ? { baseCommit } : {}),
    ...(scope !== undefined ? { scope } : {}),
    ...rest,
  };
}

export function makeDispatchInput({
  requestId = 'req-dispatch-1',
  projectId = 'proj-a',
  purpose = 'implement',
  profile = 'worker',
  isolation = 'direct',
  prompt = '执行测试任务',
  ...rest
} = {}) {
  return {
    requestId,
    projectId,
    purpose,
    profile,
    isolation,
    prompt,
    ...rest,
  };
}

export function makeCaseStartInput({
  requestId = 'req-case-1',
  template = 'consult',
  projectId = 'proj-a',
  brief = '执行测试协作',
  members = [
    { id: 'm1', alias: 'A', profile: 'worker' },
    { id: 'm2', alias: 'B', profile: 'gpt-expert' },
  ],
  ...rest
} = {}) {
  return {
    action: 'start',
    requestId,
    template,
    projectId,
    brief,
    members,
    ...rest,
  };
}

export function makeCaseControlInput({
  action,
  requestId = `req-${action}-1`,
  caseId,
  expectedRevision,
  ...rest
}) {
  return {
    action,
    requestId,
    caseId,
    expectedRevision,
    ...rest,
  };
}

/**
 * 构造 case resume 输入：严格允许调用方省略 next（保持 undefined，绝不硬填 'continue'）。
 */
export function makeCaseResumeInput({
  requestId = 'req-resume-1',
  caseId,
  expectedRevision,
  message = '继续推进',
  next = undefined,
  extraRuns = undefined,
  targetMembers = undefined,
  ...rest
}) {
  return {
    action: 'resume',
    requestId,
    caseId,
    expectedRevision,
    ...(message !== undefined ? { message } : {}),
    ...(next !== undefined ? { next } : {}),
    ...(extraRuns !== undefined ? { extraRuns } : {}),
    ...(targetMembers !== undefined ? { targetMembers } : {}),
    ...rest,
  };
}

/**
 * 生成合法的 11 文件最小静态单层插件包（用于安装、卸载与回滚测试）。
 */
export function makeFakeBundleRepo(repoRoot, { version = OVERSEER_VERSION, omitRel = null } = {}) {
  const files = {
    'plugin.json': JSON.stringify({
      name: 'agy-overseer',
      version,
      description: `v${version} static bundle test`,
    }),
    'mcp_config.json': JSON.stringify({
      mcpServers: {
        overseer: {
          command: 'node',
          args: [
            '${PLUGIN_ROOT}/runtime/run-mcp.mjs',
            '--plugin-root=${PLUGIN_ROOT}',
            '--plugin-data=${PLUGIN_DATA}',
          ],
          timeoutSeconds: 660,
          tools: {
            overseer_wait: { background: 'always' },
            overseer_submit_wait: { background: 'always' },
          },
        },
      },
    }),
    'rules/AGENTS.md': '# rule\n',
    'skills/overseer/SKILL.md': '# skill\n',
    'skills/overseer/workers-config.md': '# workers config\n',
    'dist/board.html': '<!doctype html><html><body>board</body></html>',
    'runtime/run-mcp.mjs': '// mcp\n',
    'runtime/run-sidecar.mjs': '// sidecar\n',
    'README.md': '# README\n',
    LICENSE: 'MIT\n',
    NOTICE: 'NOTICE\n',
  };
  for (const [rel, content] of Object.entries(files)) {
    if (rel === omitRel) continue;
    const full = path.join(repoRoot, 'dist', 'agy-overseer', ...rel.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
}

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

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    const s = path.join(src, name);
    const d = path.join(dst, name);
    const st = fs.lstatSync(s);
    if (st.isDirectory()) copyDirRecursive(s, d);
    else if (st.isFile()) fs.copyFileSync(s, d);
  }
}

export function listFilesRecursive(dir, prefix = '') {
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    const st = fs.lstatSync(full);
    if (st.isDirectory()) out.push(...listFilesRecursive(full, rel));
    else if (st.isFile()) out.push(rel);
  }
  return out;
}

export function packZipFromDir(rootDir) {
  const entries = [];
  function walk(dir, prefix) {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const st = fs.lstatSync(full);
      if (st.isDirectory()) walk(full, rel);
      else if (st.isFile()) entries.push({ name: rel, data: fs.readFileSync(full) });
    }
  }
  walk(rootDir, '');
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const crc = crc32(e.data);
    const compBuf = zlib.deflateRawSync(e.data, { level: 6 });
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compBuf.length, 18);
    lfh.writeUInt32LE(e.data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lfh, nameBuf, compBuf);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(0x0314, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(8, 10);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compBuf.length, 20);
    cdh.writeUInt32LE(e.data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    cdh.writeUInt32LE(offset, 42);
    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compBuf.length;
  }
  const cdSize = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

export function writeZipWithSums(dir, archiveName, zipBuf) {
  fs.mkdirSync(dir, { recursive: true });
  const zipPath = path.join(dir, archiveName);
  const sumsPath = path.join(dir, `${archiveName}.sha256`);
  const sha = crypto.createHash('sha256').update(zipBuf).digest('hex');
  fs.writeFileSync(zipPath, zipBuf);
  fs.writeFileSync(sumsPath, `${sha}  ${archiveName}\n`, 'utf8');
  return { zipPath, sumsPath };
}

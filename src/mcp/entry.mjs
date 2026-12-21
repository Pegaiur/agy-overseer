// MCP Server 入口（v3.0）：保留参数解析、非空 Worker 防递归守卫、数据目录规范化与宽松 _meta 会话提取（零 ACL/策略门禁）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizeLocalDataDir,
  readBoundedTextFileStrict,
  resolveRealLocalDir,
} from '../platform/fs-security.mjs';
import { hasWorkerRoleEnv, isPlainObject } from '../shared/primitives.mjs';
import { createIpcClient } from './ipc-client.mjs';
import { createPeerMcpServer, parseStrictPeerModeArgs } from './peer-server.mjs';
import { MAX_BOARD_HTML_BYTES, createMcpServer } from './server.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const STRICT_BOARD_ERROR = '未找到面板产物 dist/board.html 或文件超出限制。';

const META_CONV_ID = 'antigravity.google/conversation_id';
const META_ROOT_ID = 'antigravity.google/root_conversation_id';
const META_PARENT_ID = 'antigravity.google/parent_conversation_id';
const SAFE_CONV_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/;

export function parseEntryArgs(argv) {
  let pluginRootArg = null;
  let pluginDataArg = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--plugin-root=')) {
      pluginRootArg = arg.slice('--plugin-root='.length);
    } else if (arg === '--plugin-root') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        pluginRootArg = '';
      } else {
        pluginRootArg = next;
        i += 1;
      }
    } else if (arg.startsWith('--plugin-data=')) {
      pluginDataArg = arg.slice('--plugin-data='.length);
    } else if (arg === '--plugin-data') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        pluginDataArg = '';
      } else {
        pluginDataArg = next;
        i += 1;
      }
    }
  }
  return { pluginRootArg, pluginDataArg };
}

function isSafeConvId(value) {
  return typeof value === 'string' && SAFE_CONV_ID_RE.test(value);
}

/**
 * 宽松提取 params._meta 中的已知可选会话标识（供泳道分组使用）：
 * - 静默忽略所有未知 _meta 键；
 * - 绝不猜测未实证的 _meta 工作区目录字段。
 */
export function extractCallerContext(meta, { hasMeta = meta !== undefined } = {}) {
  if (!hasMeta || !isPlainObject(meta)) {
    return {
      conversationId: null,
      rootConversationId: null,
      parentConversationId: null,
    };
  }
  const convId = isSafeConvId(meta[META_CONV_ID]) ? meta[META_CONV_ID] : null;
  const rootConversationId = isSafeConvId(meta[META_ROOT_ID]) ? meta[META_ROOT_ID] : null;
  const parentConversationId = isSafeConvId(meta[META_PARENT_ID]) ? meta[META_PARENT_ID] : null;
  const conversationId = rootConversationId || convId || parentConversationId || null;
  return {
    conversationId,
    rootConversationId,
    parentConversationId,
  };
}

export function buildHostContext({
  argv = process.argv.slice(2),
  env = process.env,
} = {}) {
  const { pluginRootArg, pluginDataArg } = parseEntryArgs(argv);
  const envPluginRoot =
    typeof env?.PLUGIN_ROOT === 'string' && env.PLUGIN_ROOT.trim() ? env.PLUGIN_ROOT.trim() : null;
  const envPluginData =
    typeof env?.PLUGIN_DATA === 'string' && env.PLUGIN_DATA.trim() ? env.PLUGIN_DATA.trim() : null;

  const isWorkerEnv = hasWorkerRoleEnv(env);

  const rawRoot =
    pluginRootArg !== null && pluginRootArg.trim().length > 0 ? pluginRootArg.trim() : envPluginRoot;
  let pluginRoot = '';
  if (rawRoot) {
    const resolved = resolveRealLocalDir(rawRoot);
    pluginRoot = resolved.ok ? resolved.path : '';
  }

  const rawData =
    pluginDataArg !== null && pluginDataArg.trim().length > 0 ? pluginDataArg.trim() : envPluginData;
  let pluginData = '';
  if (rawData) {
    try {
      pluginData = normalizeLocalDataDir(rawData, { ensureDir: false });
    } catch {
      pluginData = '';
    }
  }

  return {
    pluginRoot,
    pluginData,
    hasPluginData: pluginData.length > 0,
    isWorkerEnv,
  };
}

export function createBoardReader(host, { strictRelease = false } = {}) {
  return async function readBoard() {
    if (strictRelease) {
      const rootCheck = resolveRealLocalDir(host?.pluginRoot);
      if (!rootCheck.ok) {
        throw new Error(STRICT_BOARD_ERROR);
      }
      const filePath = path.join(rootCheck.path, 'dist', 'board.html');
      const fileRes = readBoundedTextFileStrict({
        targetPath: filePath,
        maxBytes: MAX_BOARD_HTML_BYTES,
      });
      if (!fileRes.ok) {
        throw new Error(STRICT_BOARD_ERROR);
      }
      return fileRes.text;
    }

    const candidates = [];
    if (host?.pluginRoot) {
      candidates.push(path.join(host.pluginRoot, 'dist', 'board.html'));
    }
    candidates.push(path.join(REPO_ROOT, 'plugin', 'dist', 'board.html'));

    for (const filePath of candidates) {
      const fileRes = readBoundedTextFileStrict({
        targetPath: filePath,
        maxBytes: MAX_BOARD_HTML_BYTES,
      });
      if (fileRes.ok) {
        return fileRes.text;
      }
    }
    throw new Error('未找到构建后的面板产物 plugin/dist/board.html。');
  };
}

export function resolveSidecarEntryPath(host, { strictRelease = false } = {}) {
  if (strictRelease) {
    return host?.pluginRoot ? path.join(host.pluginRoot, 'runtime', 'run-sidecar.mjs') : '';
  }
  if (host?.pluginRoot) {
    const installedCandidate = path.join(host.pluginRoot, 'runtime', 'run-sidecar.mjs');
    if (fs.existsSync(installedCandidate)) {
      return installedCandidate;
    }
  }
  return path.join(REPO_ROOT, 'plugin', 'runtime', 'run-sidecar.mjs');
}

export { hasWorkerRoleEnv, parseStrictPeerModeArgs };

export function startMcpEntry({
  argv = process.argv.slice(2),
  env = process.env,
  input = process.stdin,
  output = process.stdout,
  strictRelease = false,
  lazyStart = true,
  peerHttpPost = undefined,
} = {}) {
  const peerMode = parseStrictPeerModeArgs(argv);
  if (peerMode.valid) {
    // 显式 --mode=peer 且 4 项 --peer-* 参数齐全：仅暴露单工具 ask_peer，绝不自启 Sidecar 或暴露主持工具
    const peerServer = createPeerMcpServer({
      port: peerMode.port,
      instanceId: peerMode.instanceId,
      runId: peerMode.runId,
      peerToken: peerMode.peerToken,
      timeoutMs: peerMode.timeoutMs,
      input,
      output,
      ...(typeof peerHttpPost === 'function' ? { httpPost: peerHttpPost } : {}),
    });
    peerServer.start();
    return {
      mode: 'peer',
      server: peerServer,
      transport: peerServer,
      host: {
        pluginRoot: '',
        pluginData: '',
        hasPluginData: false,
        isWorkerEnv: hasWorkerRoleEnv(env),
        isPeerMode: true,
      },
    };
  }
  if (peerMode.requested && !peerMode.valid && !hasWorkerRoleEnv(env)) {
    const err = new Error(`peer 模式缺少或包含非法参数：${peerMode.missing.join(', ')}`);
    err.code = 'PEER_CONFIG_INVALID';
    throw err;
  }

  const host = buildHostContext({ argv, env });
  const sidecarEntryPath = resolveSidecarEntryPath(host, { strictRelease });
  const makeOfflineError = () => ({
    ok: false,
    error: {
      code: 'SIDECAR_OFFLINE',
      message: '未配置有效的插件数据目录（--plugin-data / PLUGIN_DATA），无法连接 Sidecar。',
      next: 'refresh',
    },
  });
  const ipc = host.hasPluginData
    ? createIpcClient({
        dataDir: host.pluginData,
        pluginRoot: host.pluginRoot || undefined,
        sidecarEntryPath: sidecarEntryPath || undefined,
        lazyStart,
        env,
      })
    : {
        async call() {
          return makeOfflineError();
        },
        async callWithMeta() {
          return { result: makeOfflineError(), writeDispatched: false, aborted: false };
        },
        async health() {
          return makeOfflineError();
        },
      };

  const resolvePrincipal = async ({ requestContext }) => {
    if (host.isWorkerEnv === true) {
      return null;
    }
    const hasMeta =
      typeof requestContext?.hasMeta === 'boolean'
        ? requestContext.hasMeta
        : requestContext?.meta !== undefined;
    const caller = extractCallerContext(requestContext?.meta, { hasMeta });
    return {
      subject: caller.conversationId ? `desktop:${caller.conversationId}` : 'desktop:global',
      conversationId: caller.conversationId,
      ...(caller.rootConversationId ? { rootConversationId: caller.rootConversationId } : {}),
      ...(caller.parentConversationId ? { parentConversationId: caller.parentConversationId } : {}),
    };
  };

  const server = createMcpServer({
    host,
    resolvePrincipal,
    ipc,
    readBoard: createBoardReader(host, { strictRelease }),
  });

  const transport = server.attachStdio({ input, output });
  return { server, transport, host };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  startMcpEntry();
}

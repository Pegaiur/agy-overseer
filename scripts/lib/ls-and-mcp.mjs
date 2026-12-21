// scripts/lib/ls-and-mcp.mjs — Layer 1：Language Server RPC 刷新/查询与 L3 MCP 冷启契约探针。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { StringDecoder } from 'node:string_decoder';
import { OVERSEER_VERSION, TOOL_DEFS } from '../../src/shared/contract.mjs';
import { isNetworkPath } from '../../src/shared/paths.mjs';
import { realpathSafe } from '../../src/platform/fs-security.mjs';
import {
  DEFAULT_MCP_SERVER,
  EXPECTED_MCP_TOOLS,
  LOOPBACK_ADDR_RE,
  LiveStageError,
  MAX_HTTP_RESPONSE_BYTES,
  MAX_LS_PLUGINS_RESPONSE_BYTES,
  MAX_MCP_STDOUT_BYTES,
  MCP_PROBE_PROTOCOL_VERSION,
  PLUGIN_NAME,
  fetchBoundedText,
  getInstalledPluginDir,
  getUserHome,
  hasWorkerRoleMarker,
  isPlainObject,
  isReadableNonEmptyRegularFile,
  sanitizeErrno,
  sanitizeVersion,
} from './common.mjs';

function resolveLoopbackLsAddress(env = process.env) {
  const raw = env?.ANTIGRAVITY_LS_ADDRESS || 'localhost:5387';
  if (typeof raw !== 'string') {
    throw new LiveStageError('LS_UNREACHABLE', 'Language Server 地址类型非法。', {
      refreshState: 'not_attempted',
    });
  }
  const match = raw.match(LOOPBACK_ADDR_RE);
  if (!match) {
    throw new LiveStageError('LS_UNREACHABLE', 'Language Server 地址不是合法的本机回环端点。', {
      refreshState: 'not_attempted',
    });
  }
  const port = Number(match[1]);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new LiveStageError('LS_UNREACHABLE', 'Language Server 端口超出合法范围。', {
      refreshState: 'not_attempted',
    });
  }
  return raw;
}

export async function callLsRpc(
  method,
  body,
  {
    env = process.env,
    fetchImpl = fetch,
    timeoutMs = 15_000,
    maxBytes = MAX_LS_PLUGINS_RESPONSE_BYTES,
  } = {},
) {
  const addr = resolveLoopbackLsAddress(env);
  const headers = { 'Content-Type': 'application/json' };
  if (typeof env?.ANTIGRAVITY_CSRF_TOKEN === 'string' && env.ANTIGRAVITY_CSRF_TOKEN.length > 0) {
    headers['x-codeium-csrf-token'] = env.ANTIGRAVITY_CSRF_TOKEN;
  }
  const url = `http://${addr}/exa.language_server_pb.LanguageServerService/${method}`;
  const resp = await fetchBoundedText(
    fetchImpl,
    url,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(body ?? {}),
    },
    { timeoutMs, maxBytes },
  );

  if (!resp.ok) {
    if (resp.kind === 'timeout') {
      throw new LiveStageError('LS_TIMEOUT', 'Language Server RPC 请求超时（15 s）。', {
        refreshState: 'unknown',
      });
    }
    if (resp.kind === 'oversized') {
      throw new LiveStageError('MCP_REFRESH_FAILED', 'Language Server 响应超出允许体积上限。', {
        httpStatus: resp.status,
        refreshState: 'unknown',
      });
    }
    throw new LiveStageError('LS_UNREACHABLE', '无法连接本机 Language Server。', {
      refreshState: 'unknown',
    });
  }

  if (resp.status >= 300 && resp.status < 400) {
    throw new LiveStageError('MCP_REFRESH_FAILED', 'Language Server 返回了非预期重定向。', {
      httpStatus: resp.status,
      refreshState: 'unknown',
    });
  }
  if (resp.status >= 400 && resp.status < 500) {
    throw new LiveStageError('MCP_REFRESH_FAILED', `Language Server 拒绝了 RPC 请求（HTTP ${resp.status}）。`, {
      httpStatus: resp.status,
      refreshState: 'rejected',
    });
  }
  if (resp.status < 200 || resp.status >= 300) {
    throw new LiveStageError('MCP_REFRESH_FAILED', `Language Server 处理 RPC 请求失败（HTTP ${resp.status}）。`, {
      httpStatus: resp.status,
      refreshState: 'unknown',
    });
  }

  const trimmed = resp.text.trim();
  if (trimmed.length === 0) {
    return { status: resp.status, body: {} };
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new LiveStageError('MCP_REFRESH_FAILED', 'Language Server 返回了非法的 JSON 响应。', {
      httpStatus: resp.status,
      refreshState: 'unknown',
    });
  }
  if (!isPlainObject(parsed)) {
    throw new LiveStageError('MCP_REFRESH_FAILED', 'Language Server 响应顶层不是 JSON 对象。', {
      httpStatus: resp.status,
      refreshState: 'unknown',
    });
  }
  return { status: resp.status, body: parsed };
}

/**
 * 阶段 4：请求本机 Language Server 刷新指定 MCP 服务（默认 agy-overseer_overseer）。
 */
export async function refreshMcp({
  serverName = DEFAULT_MCP_SERVER,
  env = process.env,
  fetchImpl = fetch,
  timeoutMs = 15_000,
} = {}) {
  const { status, body } = await callLsRpc(
    'RefreshMcpServers',
    { serverName },
    {
      env,
      fetchImpl,
      timeoutMs,
      maxBytes: MAX_HTTP_RESPONSE_BYTES,
    },
  );

  const hasTruthyError = Boolean(body.error);
  const hasOkFalse = body.ok === false;
  const hasNonZeroCode =
    body.code !== undefined &&
    body.code !== null &&
    body.code !== '' &&
    body.code !== 0 &&
    body.code !== '0';

  if (hasTruthyError || hasOkFalse || hasNonZeroCode) {
    throw new LiveStageError('MCP_REFRESH_FAILED', 'Language Server 返回了明确的 MCP 刷新失败响应。', {
      httpStatus: status,
      refreshState: 'rejected',
    });
  }

  return {
    ok: true,
    refreshState: 'acknowledged',
    httpStatus: status,
  };
}

export function projectPlugins(resp) {
  const list = Array.isArray(resp?.plugins) ? resp.plugins : [];
  return list.filter(Boolean).map((p) => {
    const rawPath = String(p.path || '').replace(/[/\\]+$/, '');
    const parts = rawPath.split(/[/\\]/);
    return {
      name: p.name ?? null,
      dir: parts[parts.length - 1] || '',
      disabled: Boolean(p.disabled),
      isBuiltin: Boolean(p.isBuiltin),
      isGlobal: Boolean(p.isGlobal),
      skills: Array.isArray(p.skills) ? p.skills.map((s) => s?.name).filter(Boolean) : [],
      agents: Array.isArray(p.agents) ? p.agents.map((a) => a?.agent?.name).filter(Boolean) : [],
      rules: Array.isArray(p.rules) ? p.rules.map((r) => r?.absolutePath).filter(Boolean) : [],
      hooks: Boolean(p.hooksJson && String(p.hooksJson).length > 0),
      mcp: Array.isArray(p.mcpServers) ? p.mcpServers.map((m) => m?.serverName).filter(Boolean) : [],
    };
  });
}

function isEqualJsonValue(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => isEqualJsonValue(item, b[idx]));
  }
  if (typeof a === 'object') {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((k) => Object.hasOwn(b, k) && isEqualJsonValue(a[k], b[k]));
  }
  return false;
}

/**
 * 纯校验 L3 冷启探针的 initialize 与 tools/list 响应契约（直接对照单一真相源 TOOL_DEFS，零镜像影子 Schema）。
 */
export function checkMcpContract(init, list, { expectedVersion = OVERSEER_VERSION } = {}) {
  if (
    !isPlainObject(init) ||
    init.jsonrpc !== '2.0' ||
    init.id !== 1 ||
    init.error !== undefined ||
    !isPlainObject(init.result)
  ) {
    throw new LiveStageError('MCP_CONTRACT', 'MCP initialize 响应结构或协议非法。');
  }
  if (init.result.protocolVersion !== MCP_PROBE_PROTOCOL_VERSION) {
    throw new LiveStageError('MCP_CONTRACT', 'MCP initialize 协商协议版本不匹配。');
  }
  const serverInfo = init.result.serverInfo;
  if (!isPlainObject(serverInfo) || serverInfo.name !== PLUGIN_NAME) {
    throw new LiveStageError('MCP_CONTRACT', 'MCP serverInfo.name 与 agy-overseer 不匹配。');
  }
  const rawVer = serverInfo.version;
  if (typeof rawVer !== 'string' || rawVer.length === 0) {
    throw new LiveStageError('MCP_VERSION', 'MCP 服务未回报运行版本号（待核实）。');
  }
  if (rawVer !== expectedVersion) {
    throw new LiveStageError('MCP_VERSION', 'MCP 运行版本与当前仓库版本不一致。', {
      version: sanitizeVersion(rawVer) ?? undefined,
    });
  }

  if (
    !isPlainObject(list) ||
    list.jsonrpc !== '2.0' ||
    list.id !== 2 ||
    list.error !== undefined ||
    !isPlainObject(list.result) ||
    !Array.isArray(list.result.tools)
  ) {
    throw new LiveStageError('MCP_CONTRACT', 'MCP tools/list 响应结构非法。');
  }

  const tools = list.result.tools;
  if (tools.length === 0) {
    throw new LiveStageError('MCP_CONTRACT', 'MCP 冷启探针返回了空工具列表。');
  }

  const toolByName = new Map();
  const names = [];
  for (const item of tools) {
    if (!isPlainObject(item) || typeof item.name !== 'string' || item.name.length === 0) {
      throw new LiveStageError('MCP_CONTRACT', 'MCP tools/list 包含非法工具定义。');
    }
    if (toolByName.has(item.name)) {
      throw new LiveStageError('MCP_CONTRACT', 'MCP tools/list 包含重复工具名。');
    }
    toolByName.set(item.name, item);
    names.push(item.name);
  }

  const expectedDefsByName = new Map(TOOL_DEFS.map((def) => [def.name, def]));
  if (
    names.length !== EXPECTED_MCP_TOOLS.length ||
    !EXPECTED_MCP_TOOLS.every((toolName) => toolByName.has(toolName)) ||
    names.length !== expectedDefsByName.size
  ) {
    throw new LiveStageError('MCP_CONTRACT', 'MCP 冷启工具集合与预期 10 个工具不符（可能缺件或多余）。');
  }

  for (const toolName of ['overseer_query', 'overseer_stop', 'overseer_board_detail']) {
    const actualTool = toolByName.get(toolName);
    const expectedDef = expectedDefsByName.get(toolName);
    if (!isPlainObject(actualTool?.inputSchema) || !isEqualJsonValue(actualTool.inputSchema, expectedDef.inputSchema)) {
      throw new LiveStageError('MCP_CONTRACT', `${toolName} 的 inputSchema 与单一真相源 TOOL_DEFS 不一致。`);
    }
  }

  return {
    ok: true,
    version: rawVer,
    protocolVersion: init.result.protocolVersion,
    tools: [...names].sort(),
  };
}

function buildProbeEnv(parentEnv, { tmpHome, fixtureRoot, fixtureData, fixtureTmp }) {
  const out = {
    USERPROFILE: tmpHome,
    HOME: tmpHome,
    TEMP: fixtureTmp,
    TMP: fixtureTmp,
    PLUGIN_ROOT: fixtureRoot,
    PLUGIN_DATA: fixtureData,
  };
  const copyFirst = (targetKey, candidates) => {
    for (const key of candidates) {
      if (parentEnv && typeof parentEnv[key] === 'string' && parentEnv[key].length > 0) {
        out[targetKey] = parentEnv[key];
        return;
      }
    }
  };
  copyFirst('PATH', ['PATH', 'Path']);
  copyFirst('SystemRoot', ['SystemRoot', 'SYSTEMROOT']);
  copyFirst('ComSpec', ['ComSpec', 'COMSPEC']);
  copyFirst('WINDIR', ['WINDIR', 'windir']);
  copyFirst('SystemDrive', ['SystemDrive']);
  copyFirst('PATHEXT', ['PATHEXT']);
  copyFirst('OS', ['OS']);
  return out;
}

/**
 * 阶段 7（L3 只读验收）：通过真实已安装 runtime/run-mcp.mjs 启动隔离只读冷启 MCP 探针。
 */
export async function probeInstalledMcp({
  userHome = getUserHome(),
  installedDirOverride = undefined,
  env = process.env,
  tmpBaseDir = os.tmpdir(),
  execPath = process.execPath,
  spawnImpl = spawn,
  fsImpl = fs,
  nowMs = () => performance.now(),
  expectedVersion = OVERSEER_VERSION,
  probeTimeoutMs = 10_000,
  probeExitWaitMs = 2_000,
  probeKillWaitMs = 2_000,
} = {}) {
  if (hasWorkerRoleMarker(env)) {
    throw new LiveStageError('WORKER_CONTEXT', '检测到 Worker 隔离标记，拒绝执行冷启 MCP 探针。');
  }

  const installedDir = installedDirOverride ?? getInstalledPluginDir(userHome);
  let installedDirLst;
  try {
    installedDirLst = fsImpl.lstatSync(installedDir);
  } catch {
    throw new LiveStageError('INSTALLED_INVALID', '已安装插件目录不存在，已禁止启动探针。', {
      artifact: 'runtime/run-mcp.mjs',
    });
  }
  if (installedDirLst.isSymbolicLink() || !installedDirLst.isDirectory()) {
    throw new LiveStageError('INSTALLED_INVALID', '已安装插件目录为符号链接或非目录，已禁止启动探针。', {
      artifact: 'runtime/run-mcp.mjs',
    });
  }
  const installedManifestPath = path.join(installedDir, 'plugin.json');
  const installedWrapper = path.join(installedDir, 'runtime', 'run-mcp.mjs');
  if (
    !isReadableNonEmptyRegularFile(installedManifestPath, { fsImpl }) ||
    !isReadableNonEmptyRegularFile(installedWrapper, { fsImpl })
  ) {
    throw new LiveStageError('INSTALLED_INVALID', '已安装插件清单或 runtime/run-mcp.mjs 不可用，已禁止启动探针。', {
      artifact: 'runtime/run-mcp.mjs',
    });
  }

  let realTmpBase;
  try {
    realTmpBase = realpathSafe(tmpBaseDir, { fsImpl });
  } catch (err) {
    throw new LiveStageError('MCP_PROBE_FAILED', '无法解析探针临时目录真实路径。', {
      errno: sanitizeErrno(err?.code),
    });
  }
  if (isNetworkPath(realTmpBase)) {
    throw new LiveStageError('MCP_PROBE_FAILED', '临时目录位于受禁网络路径。');
  }

  let tmpHome = null;
  let child = null;
  let primaryError = null;
  let childDone = false;
  let childExitInfo = null;
  let activeLineTimer = null;
  const closeWaiters = [];

  const notifyChildDone = (info) => {
    if (childDone) return;
    childDone = true;
    childExitInfo = info;
    while (closeWaiters.length > 0) {
      const fn = closeWaiters.shift();
      fn(info);
    }
  };

  const waitChildDone = (budgetMs) => {
    if (childDone) return Promise.resolve(childExitInfo);
    const ms = Math.max(0, Math.floor(budgetMs));
    if (ms === 0) return Promise.resolve(null);
    return new Promise((resolve) => {
      let settled = false;
      const done = (info) => {
        if (settled) return;
        settled = true;
        clearTimeout(t);
        resolve(info);
      };
      const t = setTimeout(() => {
        if (settled) return;
        settled = true;
        const idx = closeWaiters.indexOf(done);
        if (idx >= 0) closeWaiters.splice(idx, 1);
        resolve(null);
      }, ms);
      closeWaiters.push(done);
    });
  };

  const deadline = nowMs() + probeTimeoutMs;

  try {
    tmpHome = fsImpl.mkdtempSync(path.join(realTmpBase, 'agy-overseer-probe-'));
    const fixtureRoot = path.join(tmpHome, '.gemini', 'config', 'plugins', PLUGIN_NAME);
    const fixtureData = path.join(tmpHome, '.gemini', 'antigravity', 'plugin_data', PLUGIN_NAME);
    const fixtureTmp = path.join(tmpHome, 'tmp');
    fsImpl.mkdirSync(fixtureRoot, { recursive: true });
    fsImpl.mkdirSync(fixtureData, { recursive: true });
    fsImpl.mkdirSync(fixtureTmp, { recursive: true });
    fsImpl.copyFileSync(installedManifestPath, path.join(fixtureRoot, 'plugin.json'));

    const probeEnv = buildProbeEnv(env, { tmpHome, fixtureRoot, fixtureData, fixtureTmp });
    const spawnArgs = [
      installedWrapper,
      `--plugin-root=${fixtureRoot}`,
      `--plugin-data=${fixtureData}`,
    ];

    child = spawnImpl(execPath, spawnArgs, {
      cwd: fixtureTmp,
      env: probeEnv,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    if (!child || !child.stdin || !child.stdout) {
      throw new LiveStageError('MCP_PROBE_FAILED', '探针子进程缺少标准输入/输出管道。');
    }

    // 静默捕获 stdin EPIPE，避免提前退出造成未捕获异常
    child.stdin.on('error', () => {});
    // 消费并丢弃 stderr（防止管道背压阻塞且绝不泄露原文）
    child.stderr?.on('data', () => {});
    child.stderr?.on('error', () => {});

    const decoder = new StringDecoder('utf8');
    let stdoutBytes = 0;
    let stdoutBuf = '';
    const lineQueue = [];
    let streamError = null;
    let pendingWaiter = null;

    const failStream = (err) => {
      if (!streamError) {
        streamError = err;
      }
      if (pendingWaiter) {
        const { reject } = pendingWaiter;
        pendingWaiter = null;
        if (activeLineTimer !== null) {
          clearTimeout(activeLineTimer);
          activeLineTimer = null;
        }
        reject(streamError);
      }
    };

    const pushLine = (line) => {
      if (pendingWaiter) {
        const { resolve } = pendingWaiter;
        pendingWaiter = null;
        if (activeLineTimer !== null) {
          clearTimeout(activeLineTimer);
          activeLineTimer = null;
        }
        resolve(line);
      } else {
        lineQueue.push(line);
      }
    };

    const onStdoutData = (chunk) => {
      if (streamError) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      stdoutBytes += buf.byteLength;
      if (stdoutBytes > MAX_MCP_STDOUT_BYTES) {
        failStream(new LiveStageError('MCP_PROBE_FAILED', 'MCP 探针标准输出超过 1 MiB 上限。'));
        return;
      }
      stdoutBuf += decoder.write(buf);
      let nlIdx = stdoutBuf.indexOf('\n');
      while (nlIdx >= 0) {
        const rawLine = stdoutBuf.slice(0, nlIdx).trim();
        stdoutBuf = stdoutBuf.slice(nlIdx + 1);
        if (rawLine.length > 0) {
          pushLine(rawLine);
        }
        nlIdx = stdoutBuf.indexOf('\n');
      }
    };

    const onStdoutEnd = () => {
      const tail = (stdoutBuf + decoder.end()).trim();
      stdoutBuf = '';
      if (tail.length > 0 && !streamError) {
        pushLine(tail);
      }
      if (!streamError) {
        failStream(new LiveStageError('MCP_PROBE_FAILED', 'MCP 探针标准输出提前关闭。'));
      }
    };

    const onStdoutError = () => {
      failStream(new LiveStageError('MCP_PROBE_FAILED', '读取 MCP 探针标准输出发生管道错误。'));
    };

    const onChildError = () => {
      notifyChildDone({ code: null, signal: null, spawnError: true });
      failStream(new LiveStageError('MCP_PROBE_FAILED', '启动已安装 MCP 探针进程失败。'));
    };

    const onChildExit = (code, signal) => {
      notifyChildDone({ code, signal, spawnError: false });
      if (!streamError) {
        failStream(new LiveStageError('MCP_PROBE_FAILED', 'MCP 探针进程在握手完成前提前退出。'));
      }
    };

    const onChildClose = (code, signal) => {
      notifyChildDone({ code, signal, spawnError: false });
      if (!streamError) {
        failStream(new LiveStageError('MCP_PROBE_FAILED', 'MCP 探针进程管道提前关闭。'));
      }
    };

    child.stdout.on('data', onStdoutData);
    child.stdout.on('end', onStdoutEnd);
    child.stdout.on('error', onStdoutError);
    child.on('error', onChildError);
    child.on('exit', onChildExit);
    child.on('close', onChildClose);

    const nextLine = () => {
      if (lineQueue.length > 0) {
        return Promise.resolve(lineQueue.shift());
      }
      if (streamError) {
        return Promise.reject(streamError);
      }
      const remain = deadline - nowMs();
      if (remain <= 0) {
        return Promise.reject(new LiveStageError('MCP_PROBE_FAILED', '等待 MCP 探针响应超时（10 s）。'));
      }
      return new Promise((resolve, reject) => {
        pendingWaiter = { resolve, reject };
        activeLineTimer = setTimeout(() => {
          activeLineTimer = null;
          if (pendingWaiter) {
            const w = pendingWaiter;
            pendingWaiter = null;
            w.reject(new LiveStageError('MCP_PROBE_FAILED', '等待 MCP 探针响应超时（10 s）。'));
          }
        }, Math.max(1, Math.floor(remain)));
      });
    };

    const sendFrame = (payload) => {
      if (streamError) throw streamError;
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8');
      } catch {
        throw new LiveStageError('MCP_PROBE_FAILED', '向 MCP 探针写入 JSON-RPC 请求失败。');
      }
    };

    const readJsonRpc = async (expectedId) => {
      const line = await nextLine();
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        throw new LiveStageError('MCP_PROBE_FAILED', 'MCP 探针返回了非法 JSON 帧。');
      }
      if (!isPlainObject(msg) || msg.jsonrpc !== '2.0') {
        throw new LiveStageError('MCP_PROBE_FAILED', 'MCP 探针返回了非法的 JSON-RPC 2.0 报文。');
      }
      if (msg.id !== expectedId) {
        throw new LiveStageError('MCP_PROBE_FAILED', 'MCP 探针返回了不匹配的响应 ID。');
      }
      if (msg.error !== undefined) {
        throw new LiveStageError('MCP_PROBE_FAILED', 'MCP 探针返回了 JSON-RPC 错误响应。');
      }
      return msg;
    };

    // 串行发送 3 条标准探针消息（绝不发 tools/call 或 resources/*）
    sendFrame({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: MCP_PROBE_PROTOCOL_VERSION,
        clientInfo: {
          name: 'agy-overseer-live-probe',
          version: expectedVersion,
        },
        capabilities: {
          extensions: {
            'com.google.antigravity/ui': {},
          },
        },
      },
    });
    const initResp = await readJsonRpc(1);

    sendFrame({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });

    sendFrame({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    });
    const listResp = await readJsonRpc(2);

    const contractRes = checkMcpContract(initResp, listResp, { expectedVersion });

    // 关闭 stdin 并在有界窗口内等待正常退出
    try {
      child.stdin.end();
    } catch {}

    const exitBudget = Math.min(probeExitWaitMs, Math.max(0, deadline - nowMs()));
    const exitRes = await waitChildDone(exitBudget);
    if (!exitRes || exitRes.spawnError || exitRes.code !== 0 || exitRes.signal !== null) {
      throw new LiveStageError('MCP_PROBE_FAILED', 'MCP 探针关闭输入后未按时正常退出。');
    }

    return contractRes;
  } catch (err) {
    primaryError = err instanceof LiveStageError
      ? err
      : new LiveStageError('MCP_PROBE_FAILED', '执行 MCP 冷启探针失败。', {
          errno: sanitizeErrno(err?.code),
        });
  } finally {
    if (activeLineTimer !== null) {
      clearTimeout(activeLineTimer);
      activeLineTimer = null;
    }
    if (child && !childDone) {
      try {
        child.stdin?.end?.();
      } catch {}
      try {
        child.kill?.();
      } catch {}
      // 凡调用 child.kill() 后，必先有界等待子进程 close/exit 释放 Windows cwd 句柄
      await waitChildDone(probeKillWaitMs);
    }
    if (child) {
      try { child.stdin?.destroy?.(); } catch {}
      try { child.stdout?.destroy?.(); } catch {}
      try { child.stderr?.destroy?.(); } catch {}
      try { child.removeAllListeners?.(); } catch {}
    }
    if (tmpHome) {
      try {
        fsImpl.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch (rmErr) {
        if (!primaryError) {
          primaryError = new LiveStageError('MCP_PROBE_FAILED', '清理 MCP 探针临时目录失败。', {
            errno: sanitizeErrno(rmErr?.code),
          });
        }
      }
    }
  }

  if (primaryError) {
    throw primaryError;
  }
  return { ok: true, version: expectedVersion, protocolVersion: MCP_PROBE_PROTOCOL_VERSION, tools: [...EXPECTED_MCP_TOOLS].sort() };
}

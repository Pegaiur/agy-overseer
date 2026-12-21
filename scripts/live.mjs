// 实机联调与插件同步统一入口（Node 22，零第三方依赖）。
// 所有需要越出终端沙盒的检查、安装、重载、探针与实机测试均经本脚本固定前缀调用。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { redactSensitiveText } from '../src/shared/primitives.mjs';
import { resolveSpawnSpec } from '../src/platform/discovery.mjs';
import {
  DEFAULT_MCP_SERVER,
  EXIT_CODES,
  LiveStageError,
  PLUGIN_NAME,
  REPO_ROOT,
  assertInside,
  buildWorkspaceUri,
  getAgyExePath,
  getPluginsDir,
  getUserHome,
  isDirectCliExecution,
  parseReloadArgs,
} from './lib/common.mjs';
import {
  checkBuild,
  installPlugin,
  uninstallPlugin,
  verifyInstall,
} from './lib/plugin-install.mjs';
import {
  decodeReloadReply,
  parseDescriptor,
  readHealth,
  readTrustedDescriptor,
  reloadSidecar,
  verifySidecar,
} from './lib/sidecar-control.mjs';
import {
  callLsRpc,
  checkMcpContract,
  probeInstalledMcp,
  projectPlugins,
  refreshMcp,
} from './lib/ls-and-mcp.mjs';
import {
  formatDiagnostic,
  runReload,
} from './lib/reload-pipeline.mjs';
import {
  cmdConfigureWorkers,
  cmdWorkersCheck,
  cmdWorkersList,
  cmdWorkersProbe,
} from './lib/workers-ctl.mjs';

export {
  EXIT_CODES,
  LiveStageError,
  isDirectCliExecution,
  parseReloadArgs,
  parseDescriptor,
  decodeReloadReply,
  checkMcpContract,
  readTrustedDescriptor,
  readHealth,
  reloadSidecar,
  checkBuild,
  installPlugin,
  refreshMcp,
  verifyInstall,
  verifySidecar,
  probeInstalledMcp,
  runReload,
  formatDiagnostic,
  buildWorkspaceUri,
  uninstallPlugin,
  sanitizeSidecarLogText,
  collectSidecarLogs,
};

async function cmdLsPlugins() {
  const workspaceUri = buildWorkspaceUri(REPO_ROOT);
  const { body } = await callLsRpc('GetAllPlugins', { workspaceUris: [workspaceUri] });
  const projected = projectPlugins(body);
  process.stdout.write(`${JSON.stringify(projected, null, 2)}\n`);
}

async function cmdPreflight() {
  const agyPath = getAgyExePath();
  const agySpec = agyPath ? resolveSpawnSpec(agyPath, ['--version']) : null;
  const agyVer = agySpec
    ? spawnSync(agySpec.exe, agySpec.args, {
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
      ...(agySpec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    })
    : null;
  const pluginsRoot = getPluginsDir();
  let diskPlugins = [];
  if (fs.existsSync(pluginsRoot)) {
    diskPlugins = fs.readdirSync(pluginsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  }
  const codexDir = path.join(getUserHome(), '.codex');
  let lsPlugins = null;
  let lsError = null;
  try {
    const { body } = await callLsRpc('GetAllPlugins', { workspaceUris: [buildWorkspaceUri(REPO_ROOT)] });
    lsPlugins = projectPlugins(body);
  } catch (err) {
    lsError = err instanceof LiveStageError ? err.code : 'LS_UNREACHABLE';
  }

  const out = {
    node: process.version,
    repoRoot: REPO_ROOT,
    agy: {
      path: agyPath,
      ok: Boolean(agyVer && agyVer.status === 0 && !agyVer.error),
      version: agyVer ? (agyVer.stdout || '').trim() : '',
      error: !agyPath
        ? 'AGY_NOT_FOUND'
        : (agyVer.error ? 'SPAWN_FAILED' : (agyVer.status !== 0 ? `EXIT_${agyVer.status}` : null)),
      ...(!agyPath ? { message: '未能定位本机 agy.exe 绝对路径，可通过 AGY_EXE 指定。' } : {}),
    },
    ls: {
      addressConfigured: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS),
      csrfConfigured: Boolean(process.env.ANTIGRAVITY_CSRF_TOKEN),
      ok: lsError === null,
      error: lsError,
      pluginCount: Array.isArray(lsPlugins) ? lsPlugins.length : null,
      overseerEntry: Array.isArray(lsPlugins)
        ? lsPlugins.find((p) => p.dir === PLUGIN_NAME || p.name === PLUGIN_NAME) || null
        : null,
    },
    diskPlugins,
    hasCodexHome: fs.existsSync(codexDir),
  };
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
}

async function cmdInstallPlugin() {
  const res = installPlugin();
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
}

async function cmdUninstallPlugin() {
  const res = uninstallPlugin();
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
}

async function cmdRefreshMcp(serverName = DEFAULT_MCP_SERVER) {
  const target = serverName || DEFAULT_MCP_SERVER;
  const res = await refreshMcp({ serverName: target });
  process.stdout.write(`${JSON.stringify({
    refreshed: target,
    refresh: res.refreshState,
    httpStatus: res.httpStatus,
    hostContract: 'unverified',
  }, null, 2)}\n`);
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 敏感键名片段（前缀长度限定 {0,64}，防止超长无匹配日志行触发回溯开销）
const SENSITIVE_KEY_INNER =
  '(?:ANTIGRAVITY_[A-Z0-9_]{1,64}|[A-Za-z0-9_.-]{0,64}(?:api[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|csrf[_-]?token|peer[_-]?token|id[_-]?token|session[_-]?token|bearer[_-]?token|private[_-]?key|secret(?:[_-]?(?:key|val(?:ue)?|token|data|id))?|pass(?:word|wd)(?:[_-]?(?:hash|val(?:ue)?))?|authorization)|(?:x[_-])?token|bearer|(?:set[_-])?cookie)';

const SENSITIVE_KEY_EXACT_RE = new RegExp(`^${SENSITIVE_KEY_INNER}$`, 'i');

// 认证方案头（含 Basic / Digest / Token 等带空格凭据，须先于 redactSensitiveText 执行，避免仅遮蔽方案名而遗漏凭据主体）
const AUTH_SCHEME_KV_RE =
  /\b(authorization\s*[:=]\s*["']?)(?:Bearer|Basic|Token|Digest)\s+[^\s"',;}\]\r\n]+/gi;

// 转义 JSON 或嵌套引号中的敏感键值，如 {\"api_key\":\"plain\"}、password: \"plain\"（兼容行尾截断未闭合引号）
const ESCAPED_JSON_STRING_KV_RE = new RegExp(
  `((?:\\\\"${SENSITIVE_KEY_INNER}\\\\"|\\b${SENSITIVE_KEY_INNER})\\s*[:=]\\s*\\\\")(?:\\\\\\\\\\\\"|\\\\\\\\.|(?!\\\\")[^\\r\\n])+?(?=\\\\"|\\r?$)`,
  'gi',
);
const ESCAPED_JSON_SCALAR_KV_RE = new RegExp(
  `(\\\\"${SENSITIVE_KEY_INNER}\\\\"\\s*:\\s*)(?!\\\\"|(?:null|true|false)(?=$|[\\s,}\\]\\r\\n;)])|\\[REDACTED)[^\\s,}\\]\\r\\n]+`,
  'gi',
);

// 标准 JSON / 引号键或引号值（支持值内空格、转义引号与行尾截断未闭合引号）
const QUOTED_DOUBLE_VALUE_KV_RE = new RegExp(
  `((?:["']${SENSITIVE_KEY_INNER}["']|\\b${SENSITIVE_KEY_INNER})\\s*[:=]\\s*")((?:\\\\.|[^"\\\\\\r\\n])+)("?)`,
  'gi',
);
const QUOTED_SINGLE_VALUE_KV_RE = new RegExp(
  `((?:["']${SENSITIVE_KEY_INNER}["']|\\b${SENSITIVE_KEY_INNER})\\s*[:=]\\s*')((?:\\\\.|[^'\\\\\\r\\n])+)('?)`,
  'gi',
);
const QUOTED_KEY_SCALAR_KV_RE = new RegExp(
  `(["']${SENSITIVE_KEY_INNER}["']\\s*[:=]\\s*)(?!["'{[\\r\\n]|(?:null|true|false)(?=$|[\\s,}\\]\\r\\n;)])|\\[REDACTED)[^\\s,}\\]\\r\\n]+`,
  'gi',
);

// 补充未加引号的带前缀敏感键值（如 OPENAI_API_KEY=...、client_secret=...）
const UNQUOTED_SENSITIVE_KV_RE = new RegExp(
  `(\\b${SENSITIVE_KEY_INNER}\\s*[:=]\\s*)(?!["'\\s]|(?:null|true|false)(?=$|[\\s,}\\]\\r\\n;)])|\\[REDACTED)[^\\s"',;}\\]\\r\\n]+`,
  'gi',
);

const MAX_JSON_SANITIZE_DEPTH = 4;
const MAX_JSON_SCAN_DEPTH = 64;
const QUOTED_JSON_PREV_BOUNDARY_RE = /[\s=:,;(\[{<|]/;
const QUOTED_JSON_NEXT_BOUNDARY_RE = /[\s:,;)\]}<>|.]/;

function mayContainJsonContainerHint(text) {
  return (
    text.includes('{')
    || text.includes('[')
    || (text.includes('\\u') && /\\u00(?:7b|5b)/i.test(text))
  );
}

function isSensitiveDiagnosticKey(key) {
  return typeof key === 'string' && SENSITIVE_KEY_EXACT_RE.test(key.trim());
}

function buildPathSegmentPattern(segment) {
  const variants = new Set([segment]);
  try {
    // 与 pathToFileURL 对齐：encodeURI 之外额外对 #、? 与 ~ 做百分号编码
    const uriEncoded = encodeURI(segment).replace(/#/g, '%23').replace(/\?/g, '%3F');
    const fileUrlEncoded = uriEncoded.replace(/~/g, '%7E');
    variants.add(uriEncoded);
    variants.add(fileUrlEncoded);
    // 兼容查询参数中对 file:/// URI 再次 encodeURIComponent 产生的双重编码（如 %2520）
    variants.add(encodeURIComponent(uriEncoded));
    variants.add(encodeURIComponent(fileUrlEncoded));
  } catch {}
  try {
    // 兼容将盘符冒号（C: -> C%3A）或额外保留字百分号编码的 URI 形态
    variants.add(encodeURIComponent(segment));
  } catch {}
  const sorted = [...variants].filter(Boolean).sort((a, b) => b.length - a.length);
  const escaped = sorted.map(escapeRegExp);
  return escaped.length === 1 ? escaped[0] : `(?:${escaped.join('|')})`;
}

function buildHomePrefixRegex(userHome) {
  if (typeof userHome !== 'string') return null;
  const trimmed = userHome.trim().replace(/[\\/]+$/, '');
  if (!trimmed || /^[A-Za-z]:$/.test(trimmed)) return null;
  const parts = trimmed.split(/[\\/]+/).filter(Boolean).map(buildPathSegmentPattern);
  if (parts.length === 0) return null;
  let leadingSep = '';
  if (/^(?:\\\\|\/\/)/.test(trimmed)) {
    leadingSep = '(?:[\\\\/]{2,}|(?:%2f|%5c){2,})';
  } else if (/^[\\/]/.test(trimmed)) {
    leadingSep = '(?:[\\\\/]|%2f|%5c)';
  }
  const sep = '(?:[\\\\/]+|(?:%2f|%5c)+)';
  return new RegExp(`${leadingSep}${parts.join(sep)}`, 'gi');
}

function isHomePathEndBoundary(input, match, startIdx) {
  const endIdx = startIdx + match.length;
  if (endIdx >= input.length) return true;

  const after = input.slice(endIdx);
  const next = after[0];

  // 明确路径分隔符（含百分号编码分隔符）与不会以原样出现在路径段内的硬终止符
  if (next === '\\' || next === '/') return true;
  if (/^(?:%2f|%5c)/i.test(after)) return true;
  if (/^["\s<>|?#]/.test(next)) return true;

  const before = input.slice(0, startIdx);
  const inFileUri = /file:\/\/(?:[^/\s"'<>?#]*\/)?$/i.test(before);
  const isEncodedSepMatch = /(?:%2f|%5c)/i.test(match);
  const rest = after.slice(1);

  // `}` 与 `]` 在 file:// URI 中恒被编码为 %7D/%5D；在原始路径中仅在闭合边界处生效
  if (next === '}' || next === ']') {
    return inFileUri || /^(?:$|[\s"'<>|,;)}\]])/.test(rest);
  }

  // `,`、`;`、`&`、`'`、`)` 均为合法目录名且 pathToFileURL 保持原样，须结合上下文区分路径续写与外部定界
  if (next === '&') {
    if (isEncodedSepMatch) return true;
    const tokenStart = Math.max(
      before.lastIndexOf(' '),
      before.lastIndexOf('\t'),
      before.lastIndexOf('\n'),
      before.lastIndexOf('\r'),
      before.lastIndexOf('"'),
      before.lastIndexOf("'"),
      before.lastIndexOf('<'),
      before.lastIndexOf('>'),
    ) + 1;
    const inQueryParam = before.slice(tokenStart).includes('?');
    return inQueryParam || /^(?:$|\s)/.test(rest);
  }

  if (next === ',') {
    if (isEncodedSepMatch) return true;
    return /^(?:$|\s|file:\/\/)/i.test(rest);
  }

  if (next === ';') {
    if (isEncodedSepMatch) return true;
    if (inFileUri) return /^(?:$|\s|file:\/\/)/i.test(rest);
    return /^(?:$|\s|[A-Za-z]:[\\/]|file:\/\/)/i.test(rest);
  }

  if (next === "'") {
    return /^(?:$|[\s"<>|)}\]]|[,;](?:$|[\s"']))/.test(rest);
  }

  if (next === ')') {
    return /^(?:$|[\s"'<>|)}\]]|[,;](?:$|[\s"']))/.test(rest);
  }

  return false;
}

function foldHomePrefix(text, homeRe) {
  if (!homeRe) return text;
  return text.replace(homeRe, (match, offset, input) => (
    isHomePathEndBoundary(input, match, offset) ? '%USERPROFILE%' : match
  ));
}

function sanitizePlainLogText(text, homeRe) {
  let out = String(text ?? '')
    .replace(AUTH_SCHEME_KV_RE, '$1[REDACTED]')
    .replace(ESCAPED_JSON_STRING_KV_RE, '$1[REDACTED]')
    .replace(ESCAPED_JSON_SCALAR_KV_RE, '$1[REDACTED]')
    .replace(QUOTED_DOUBLE_VALUE_KV_RE, '$1[REDACTED]$3')
    .replace(QUOTED_SINGLE_VALUE_KV_RE, '$1[REDACTED]$3')
    .replace(QUOTED_KEY_SCALAR_KV_RE, '$1"[REDACTED]"');
  out = redactSensitiveText(out)
    .replace(UNQUOTED_SENSITIVE_KV_RE, '$1[REDACTED]');
  return foldHomePrefix(out, homeRe);
}

function sanitizePlainLines(text, homeRe) {
  if (!text) return '';
  if (!text.includes('\n') && !text.includes('\r')) {
    return sanitizePlainLogText(text, homeRe);
  }
  const chunks = text.split(/(\r?\n)/);
  for (let i = 0; i < chunks.length; i += 2) {
    if (chunks[i]) {
      chunks[i] = sanitizePlainLogText(chunks[i], homeRe);
    }
  }
  return chunks.join('');
}

function skipJsonWs(text, pos) {
  while (pos < text.length) {
    const code = text.charCodeAt(pos);
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
      pos += 1;
    } else {
      break;
    }
  }
  return pos;
}

function isHexDigitCode(code) {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

function scanJsonString(text, startIdx) {
  if (text.charCodeAt(startIdx) !== 0x22) return -1;
  let pos = startIdx + 1;
  while (pos < text.length) {
    const code = text.charCodeAt(pos);
    if (code === 0x22) return pos + 1;
    if (code === 0x5c) {
      pos += 1;
      if (pos >= text.length) return -1;
      const esc = text.charCodeAt(pos);
      if (
        esc === 0x22 || esc === 0x5c || esc === 0x2f ||
        esc === 0x62 || esc === 0x66 || esc === 0x6e || esc === 0x72 || esc === 0x74
      ) {
        pos += 1;
      } else if (esc === 0x75) {
        if (pos + 4 >= text.length) return -1;
        for (let k = 1; k <= 4; k += 1) {
          if (!isHexDigitCode(text.charCodeAt(pos + k))) return -1;
        }
        pos += 5;
      } else {
        return -1;
      }
      continue;
    }
    if (code < 0x20) return -1;
    pos += 1;
  }
  return -1;
}

function scanJsonNumber(text, startIdx) {
  let pos = startIdx;
  if (text.charCodeAt(pos) === 0x2d) pos += 1;
  if (pos >= text.length) return -1;
  const first = text.charCodeAt(pos);
  if (first === 0x30) {
    pos += 1;
  } else if (first >= 0x31 && first <= 0x39) {
    pos += 1;
    while (pos < text.length) {
      const c = text.charCodeAt(pos);
      if (c >= 0x30 && c <= 0x39) pos += 1;
      else break;
    }
  } else {
    return -1;
  }
  if (pos < text.length && text.charCodeAt(pos) === 0x2e) {
    pos += 1;
    const fracStart = pos;
    while (pos < text.length) {
      const c = text.charCodeAt(pos);
      if (c >= 0x30 && c <= 0x39) pos += 1;
      else break;
    }
    if (pos === fracStart) return -1;
  }
  if (pos < text.length) {
    const exp = text.charCodeAt(pos);
    if (exp === 0x65 || exp === 0x45) {
      pos += 1;
      if (pos < text.length) {
        const sign = text.charCodeAt(pos);
        if (sign === 0x2b || sign === 0x2d) pos += 1;
      }
      const expStart = pos;
      while (pos < text.length) {
        const c = text.charCodeAt(pos);
        if (c >= 0x30 && c <= 0x39) pos += 1;
        else break;
      }
      if (pos === expStart) return -1;
    }
  }
  return pos;
}

function scanJsonValue(text, startIdx, depth) {
  if (depth > MAX_JSON_SCAN_DEPTH || startIdx >= text.length) return -1;
  const code = text.charCodeAt(startIdx);
  if (code === 0x7b) return scanJsonObject(text, startIdx, depth);
  if (code === 0x5b) return scanJsonArray(text, startIdx, depth);
  if (code === 0x22) return scanJsonString(text, startIdx);
  if (code === 0x74 && text.startsWith('true', startIdx)) return startIdx + 4;
  if (code === 0x66 && text.startsWith('false', startIdx)) return startIdx + 5;
  if (code === 0x6e && text.startsWith('null', startIdx)) return startIdx + 4;
  if (code === 0x2d || (code >= 0x30 && code <= 0x39)) return scanJsonNumber(text, startIdx);
  return -1;
}

function scanJsonObject(text, startIdx, depth) {
  if (depth >= MAX_JSON_SCAN_DEPTH) return -1;
  let pos = skipJsonWs(text, startIdx + 1);
  if (pos >= text.length) return -1;
  if (text.charCodeAt(pos) === 0x7d) return pos + 1;
  while (pos < text.length) {
    pos = scanJsonString(text, pos);
    if (pos < 0) return -1;
    pos = skipJsonWs(text, pos);
    if (pos >= text.length || text.charCodeAt(pos) !== 0x3a) return -1;
    pos = skipJsonWs(text, pos + 1);
    pos = scanJsonValue(text, pos, depth + 1);
    if (pos < 0) return -1;
    pos = skipJsonWs(text, pos);
    if (pos >= text.length) return -1;
    const sep = text.charCodeAt(pos);
    if (sep === 0x7d) return pos + 1;
    if (sep !== 0x2c) return -1;
    pos = skipJsonWs(text, pos + 1);
  }
  return -1;
}

function scanJsonArray(text, startIdx, depth) {
  if (depth >= MAX_JSON_SCAN_DEPTH) return -1;
  let pos = skipJsonWs(text, startIdx + 1);
  if (pos >= text.length) return -1;
  if (text.charCodeAt(pos) === 0x5d) return pos + 1;
  while (pos < text.length) {
    pos = scanJsonValue(text, pos, depth + 1);
    if (pos < 0) return -1;
    pos = skipJsonWs(text, pos);
    if (pos >= text.length) return -1;
    const sep = text.charCodeAt(pos);
    if (sep === 0x5d) return pos + 1;
    if (sep !== 0x2c) return -1;
    pos = skipJsonWs(text, pos + 1);
  }
  return -1;
}

function scanJsonContainerEnd(text, startIdx) {
  const code = text.charCodeAt(startIdx);
  if (code === 0x7b) return scanJsonObject(text, startIdx, 0);
  if (code === 0x5b) return scanJsonArray(text, startIdx, 0);
  return -1;
}

function extractTrailingAssignmentKey(plainText) {
  let end = plainText.length;
  while (end > 0 && (plainText[end - 1] === ' ' || plainText[end - 1] === '\t')) end -= 1;
  if (end === 0 || (plainText[end - 1] !== ':' && plainText[end - 1] !== '=')) return null;
  end -= 1;
  while (end > 0 && (plainText[end - 1] === ' ' || plainText[end - 1] === '\t')) end -= 1;
  if (end === 0) return null;
  let quote = '';
  if (plainText[end - 1] === '"' || plainText[end - 1] === "'") {
    quote = plainText[end - 1];
    end -= 1;
  }
  let start = end;
  while (start > 0 && /[A-Za-z0-9_.-]/.test(plainText[start - 1])) start -= 1;
  if (start === end) return null;
  const key = plainText.slice(start, end);
  if (quote && (start === 0 || plainText[start - 1] !== quote)) return null;
  return { key, quoted: Boolean(quote) };
}

function sanitizeTextWithHomeRe(text, homeRe, jsonDepth = 0) {
  const raw = String(text ?? '');
  if (jsonDepth >= MAX_JSON_SANITIZE_DEPTH || !mayContainJsonContainerHint(raw)) {
    return sanitizePlainLines(raw, homeRe);
  }

  let out = '';
  let plainStart = 0;
  let pos = 0;

  while (pos < raw.length) {
    const code = raw.charCodeAt(pos);
    if (code === 0x22) {
      if (pos > 0 && !QUOTED_JSON_PREV_BOUNDARY_RE.test(raw[pos - 1])) {
        pos += 1;
        continue;
      }
      const endIdx = scanJsonString(raw, pos);
      if (endIdx < 0 || (endIdx < raw.length && !QUOTED_JSON_NEXT_BOUNDARY_RE.test(raw[endIdx]))) {
        pos += 1;
        continue;
      }
      const slice = raw.slice(pos, endIdx);
      const hasEscapedQuote = slice.includes('\\"') || (slice.includes('\\u') && /\\u0022/i.test(slice));
      if (!hasEscapedQuote || !mayContainJsonContainerHint(slice)) {
        pos += 1;
        continue;
      }
      let decoded;
      try {
        decoded = JSON.parse(slice);
      } catch {
        pos += 1;
        continue;
      }
      if (typeof decoded !== 'string' || !decoded.includes('"') || !mayContainJsonContainerHint(decoded)) {
        pos += 1;
        continue;
      }

      const plainChunk = raw.slice(plainStart, pos);
      out += sanitizePlainLines(plainChunk, homeRe);

      const assigned = extractTrailingAssignmentKey(plainChunk);
      if (assigned && isSensitiveDiagnosticKey(assigned.key)) {
        out += '"[REDACTED]"';
      } else {
        const sanitized = sanitizeTextWithHomeRe(decoded, homeRe, jsonDepth + 1);
        out += sanitized !== decoded ? JSON.stringify(sanitized) : slice;
      }

      pos = endIdx;
      plainStart = endIdx;
      continue;
    }

    if (code !== 0x7b && code !== 0x5b) {
      pos += 1;
      continue;
    }

    const endIdx = scanJsonContainerEnd(raw, pos);
    if (endIdx < 0) {
      pos += 1;
      continue;
    }

    const slice = raw.slice(pos, endIdx);
    let parsed;
    try {
      parsed = JSON.parse(slice);
    } catch {
      pos += 1;
      continue;
    }

    if (!parsed || typeof parsed !== 'object') {
      pos += 1;
      continue;
    }

    const plainChunk = raw.slice(plainStart, pos);
    out += sanitizePlainLines(plainChunk, homeRe);

    const assigned = extractTrailingAssignmentKey(plainChunk);
    if (assigned && isSensitiveDiagnosticKey(assigned.key)) {
      out += assigned.quoted ? '"[REDACTED]"' : '[REDACTED]';
    } else {
      const { value: sanitized, changed, hasObject } = sanitizeLogValueDetailed(parsed, homeRe, jsonDepth + 1);
      if (changed || hasObject) {
        out += slice.includes('\n')
          ? JSON.stringify(sanitized, null, 2)
          : JSON.stringify(sanitized);
      } else {
        out += slice;
      }
    }

    pos = endIdx;
    plainStart = endIdx;
  }

  if (plainStart === 0) {
    return sanitizePlainLines(raw, homeRe);
  }
  if (plainStart < raw.length) {
    out += sanitizePlainLines(raw.slice(plainStart), homeRe);
  }
  return out;
}

function sanitizeSidecarLogText(text, userHome = getUserHome()) {
  const homeRe = buildHomePrefixRegex(userHome);
  return sanitizeTextWithHomeRe(text, homeRe, 0);
}

function sanitizeLogValueDetailed(value, homeRe, jsonDepth = 0) {
  if (typeof value === 'string') {
    const next = sanitizeTextWithHomeRe(value, homeRe, jsonDepth);
    return { value: next, changed: next !== value, hasObject: false };
  }
  if (Array.isArray(value)) {
    let changed = false;
    let hasObject = false;
    const out = value.map((item) => {
      const sub = sanitizeLogValueDetailed(item, homeRe, jsonDepth);
      if (sub.changed) changed = true;
      if (sub.hasObject) hasObject = true;
      return sub.value;
    });
    return { value: out, changed, hasObject };
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const safeKey = sanitizePlainLogText(k, homeRe);
      if (safeKey !== k) changed = true;
      let nextVal;
      if (isSensitiveDiagnosticKey(k)) {
        if (v === null || v === undefined || typeof v === 'boolean' || v === '') {
          nextVal = v;
        } else {
          nextVal = '[REDACTED]';
          if (v !== '[REDACTED]') changed = true;
        }
      } else {
        const sub = sanitizeLogValueDetailed(v, homeRe, jsonDepth);
        nextVal = sub.value;
        if (sub.changed) changed = true;
      }
      if (safeKey === '__proto__') {
        Object.defineProperty(out, safeKey, {
          value: nextVal,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        out[safeKey] = nextVal;
      }
    }
    return { value: out, changed, hasObject: true };
  }
  return { value, changed: false, hasObject: false };
}

function sanitizeLogValueWithHomeRe(value, homeRe, jsonDepth = 0) {
  return sanitizeLogValueDetailed(value, homeRe, jsonDepth).value;
}

function sliceSafeTail(text, maxChars) {
  if (text.length <= maxChars) return text;
  const tail = text.slice(-maxChars);
  const firstCode = tail.charCodeAt(0);
  return firstCode >= 0xdc00 && firstCode <= 0xdfff ? tail.slice(1) : tail;
}

function collectSidecarLogs({ userHome = getUserHome() } = {}) {
  const home = userHome;
  const homeRe = buildHomePrefixRegex(home);
  const sidecarRoot = path.join(home, '.gemini', 'antigravity', 'sidecar_data');
  const diagFile = path.join(home, '.agy-overseer', 'bootstrap-diag.json');
  const result = {
    diagFileExists: fs.existsSync(diagFile),
    diag: null,
    sidecarDirs: [],
  };
  if (result.diagFileExists) {
    try {
      const parsed = JSON.parse(fs.readFileSync(diagFile, 'utf8'));
      result.diag = sanitizeLogValueWithHomeRe(parsed, homeRe, 0);
    } catch {
      result.diag = { parseError: 'INVALID_JSON' };
    }
  }
  if (fs.existsSync(sidecarRoot)) {
    for (const ent of fs.readdirSync(sidecarRoot, { withFileTypes: true })) {
      if (!ent.isDirectory() || !ent.name.toLowerCase().includes(PLUGIN_NAME)) continue;
      const dirPath = path.join(sidecarRoot, ent.name);
      const logsDir = path.join(dirPath, 'logs');
      const logFiles = fs.existsSync(logsDir)
        ? fs.readdirSync(logsDir).sort().slice(-4).map((f) => {
            const p = path.join(logsDir, f);
            const raw = fs.readFileSync(p, 'utf8');
            // 先全量脱敏与路径折叠再截取尾部，避免窗口边界切断凭据前缀或主目录前缀
            const sanitized = sanitizeTextWithHomeRe(raw, homeRe, 0);
            const tail = sliceSafeTail(sanitized, 2000);
            return { file: sanitizePlainLogText(f, homeRe), tail };
          })
        : [];
      result.sidecarDirs.push({
        name: sanitizePlainLogText(ent.name, homeRe),
        path: sanitizePlainLogText(dirPath, homeRe),
        logFiles,
      });
    }
  }
  return result;
}

async function cmdSidecarLogs(opts = {}) {
  const result = collectSidecarLogs(opts);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

function runNodeChild(args) {
  const r = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    windowsHide: true,
  });
  process.exitCode = r.status ?? 1;
}

async function cmdProbeScript(relPath, extraArgs) {
  if (!relPath) throw new LiveStageError('USAGE', '用法：node scripts/live.mjs probe-script <tests/live/...> [args...]');
  const resolved = path.resolve(REPO_ROOT, relPath);
  const probesDir = path.join(REPO_ROOT, 'scripts', 'probes');
  const liveTestsDir = path.join(REPO_ROOT, 'tests', 'live');
  let valid = false;
  try { assertInside(resolved, probesDir, 'probe'); valid = true; } catch {}
  if (!valid) {
    assertInside(resolved, liveTestsDir, 'live script');
  }
  if (!fs.existsSync(resolved)) {
    throw new LiveStageError('USAGE', '未找到指定的探针脚本文件。');
  }
  runNodeChild([resolved, ...extraArgs]);
}

async function cmdTestLive(relPath) {
  const liveDir = path.join(REPO_ROOT, 'tests', 'live');
  if (!fs.existsSync(liveDir)) {
    throw new LiveStageError('USAGE', '未找到实机测试目录 tests/live。');
  }
  if (relPath) {
    const resolved = assertInside(path.resolve(REPO_ROOT, relPath), liveDir, 'live test');
    runNodeChild(['--test', resolved]);
    return;
  }
  const files = fs.readdirSync(liveDir)
    .filter((f) => f.endsWith('.test.mjs'))
    .sort()
    .map((f) => path.join(liveDir, f));
  if (files.length === 0) {
    process.stdout.write('tests/live 暂无 .test.mjs 文件。\n');
    return;
  }
  runNodeChild(['--test', ...files]);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case 'preflight':
      await cmdPreflight();
      break;
    case 'ls-plugins':
      await cmdLsPlugins();
      break;
    case 'install-plugin':
      await cmdInstallPlugin();
      break;
    case 'uninstall-plugin':
      await cmdUninstallPlugin();
      break;
    case 'reload-sidecar':
    case 'reload-dev': {
      const result = await runReload(cmd, { extraArgs: rest, env: process.env });
      const { jsonLine, summaryText } = formatDiagnostic(result);
      process.stdout.write(`${jsonLine}\n`);
      process.stderr.write(`${summaryText}\n`);
      process.exitCode = result.exitCode;
      break;
    }
    case 'refresh-mcp':
      await cmdRefreshMcp(rest[0]);
      break;
    case 'sidecar-logs':
      await cmdSidecarLogs();
      break;
    case 'probe-script':
      await cmdProbeScript(rest[0], rest.slice(1));
      break;
    case 'test-live':
      await cmdTestLive(rest[0]);
      break;
    case 'workers-list':
      await cmdWorkersList();
      break;
    case 'workers-check':
      await cmdWorkersCheck();
      break;
    case 'workers-probe':
      await cmdWorkersProbe(rest);
      break;
    case 'configure-workers':
      await cmdConfigureWorkers(rest);
      break;
    default:
      throw new LiveStageError(
        'USAGE',
        '未知子命令。可用：preflight | ls-plugins | install-plugin | uninstall-plugin | reload-sidecar | reload-dev | refresh-mcp | sidecar-logs | probe-script | test-live | workers-list | workers-check | workers-probe | configure-workers',
      );
  }
}

if (isDirectCliExecution(process.argv[1], import.meta.url)) {
  main().catch((err) => {
    if (err instanceof LiveStageError) {
      process.stderr.write(`[live.mjs] 错误（${err.code}）：${err.message}\n`);
    } else {
      process.stderr.write('[live.mjs] 错误（INTERNAL）：执行失败。\n');
    }
    process.exitCode = 1;
  });
}

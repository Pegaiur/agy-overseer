// 分发与脱仓端到端公共剧本：隔离用户目录、启动 MCP 会话、优雅停 Sidecar、跨代码页安全 ZIP 解包与看板 HTML 安全性断言。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import vm from 'node:vm';
import { OVERSEER_VERSION } from '../../../src/shared/contract.mjs';
import { resolveWindowsSystemRoot } from '../../../src/platform/fs-security.mjs';
import { buildCleanEnv, removeDirWithRetry, resolveTestPath, withTempDir } from '../env.mjs';

export function createIsolatedHome(
  t,
  {
    prefix = 'ovsr-dist-',
    homeName = '用户 主目录',
    dataName = '数据 目录',
    cwdName = '无关 工作区',
  } = {},
) {
  const baseTmp = withTempDir(null, prefix, { realpath: false });
  const fakeHome = path.join(baseTmp, homeName);
  const fakeData = path.join(baseTmp, dataName);
  const unrelatedCwd = path.join(baseTmp, cwdName);
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(fakeData, { recursive: true });
  fs.mkdirSync(unrelatedCwd, { recursive: true });
  const env = buildCleanEnv(fakeHome);

  if (t && typeof t.after === 'function') {
    t.after(async () => {
      await stopSidecarGracefully(fakeData);
      await removeDirWithRetry(baseTmp);
    });
  }

  return { baseTmp, fakeHome, fakeData, unrelatedCwd, env };
}

export async function stopSidecarGracefully(dataDir, timeoutMs = 8_000) {
  const descPath = path.join(dataDir, 'sidecar-ipc.json');
  const lockPath = path.join(dataDir, 'sidecar-lock.sqlite');
  const deadline = Date.now() + timeoutMs;
  const startupLockDeadline = Date.now() + Math.min(timeoutMs, 3_000);
  let reloadAccepted = false;
  let sawDesc = false;
  let lastDesc = null;

  while (Date.now() < deadline) {
    const hasDesc = fs.existsSync(descPath);
    const hasLock = fs.existsSync(lockPath);
    if (!hasDesc && !sawDesc) {
      if (!hasLock || Date.now() >= startupLockDeadline) {
        return;
      }
      await new Promise((r) => setTimeout(r, 100));
      continue;
    }

    if (hasDesc) {
      sawDesc = true;
      try {
        lastDesc = JSON.parse(fs.readFileSync(descPath, 'utf8'));
      } catch (err) {
        // Sidecar 原子重写或删除描述符期间可能短暂出现 ENOENT 或半截 JSON
        if (err?.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
      }
    }

    if (!reloadAccepted && lastDesc?.port && lastDesc?.instanceId) {
      try {
        const res = await fetch(`http://127.0.0.1:${lastDesc.port}/v1/admin/reload`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Overseer-Version': OVERSEER_VERSION,
            'X-Overseer-Instance-Id': lastDesc.instanceId,
          },
          body: JSON.stringify({ ifInstanceId: lastDesc.instanceId }),
          signal: AbortSignal.timeout(3_000),
        });
        try {
          await res.body?.cancel?.();
        } catch {
          // 响应体清理失败不影响优雅停机轮询
        }
        if (res.status === 202 || res.status === 200) {
          reloadAccepted = true;
        } else if (res.status === 409) {
          await new Promise((r) => setTimeout(r, 150));
          continue;
        }
      } catch (err) {
        // 仅容忍停机瞬态的网络断连与超时，不吞非预期编程异常
        if (err?.name !== 'TimeoutError' && err?.name !== 'AbortError' && err?.name !== 'TypeError') throw err;
      }
    }

    if (!hasDesc) {
      let portClosed = true;
      if (lastDesc?.port) {
        try {
          const hRes = await fetch(`http://127.0.0.1:${lastDesc.port}/v1/health`, {
            headers: { 'X-Overseer-Instance-Id': lastDesc.instanceId },
            signal: AbortSignal.timeout(300),
          });
          try {
            await hRes.body?.cancel?.();
          } catch {
            // 探测响应体清理失败不影响端口关闭判断
          }
          portClosed = false;
        } catch (err) {
          if (err?.name !== 'TimeoutError' && err?.name !== 'AbortError' && err?.name !== 'TypeError') throw err;
          portClosed = true;
        }
      }
      if (portClosed && (reloadAccepted || sawDesc)) {
        await new Promise((r) => setTimeout(r, 250));
        return;
      }
    }

    await new Promise((r) => setTimeout(r, 100));
  }
}

export async function runMcpSession({ runMcpPath, pluginRoot, pluginData, cwd, env, requests }) {
  const child = spawn(
    process.execPath,
    [runMcpPath, `--plugin-root=${pluginRoot}`, `--plugin-data=${pluginData}`],
    { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
  );
  let stderrText = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrText += chunk;
  });

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const waiters = new Map();
  const responses = new Map();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (msg && Object.hasOwn(msg, 'id') && msg.id !== null) {
      responses.set(msg.id, msg);
      const resolve = waiters.get(msg.id);
      if (resolve) {
        waiters.delete(msg.id);
        resolve(msg);
      }
    }
  });
  const send = (payload) => child.stdin.write(`${JSON.stringify(payload)}\n`);
  const waitForId = (id, timeoutMs = 15_000) => {
    if (responses.has(id)) return Promise.resolve(responses.get(id));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`等待 MCP 响应 id=${id} 超时，stderr=${stderrText}`));
      }, timeoutMs);
      waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  };
  const results = {};
  try {
    for (const req of requests) {
      send(req);
      if (Object.hasOwn(req, 'id') && req.id !== null) {
        results[req.id] = await waitForId(req.id);
      }
    }
    return { results, stderrText };
  } finally {
    try {
      child.stdin.end();
    } catch (err) {
      // 子进程提前退出时 stdin 可能已关闭或销毁
      if (err?.code !== 'EPIPE' && err?.code !== 'ERR_STREAM_DESTROYED') throw err;
    }
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill('SIGTERM');
        } catch (err) {
          // 子进程已退出时容忍 ESRCH/EPERM
          if (err?.code !== 'ESRCH' && err?.code !== 'EPERM') throw err;
        }
        resolve();
      }, 3_000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    rl.close();
  }
}

/**
 * 构造 Windows PowerShell 解包子进程环境副本：大小写不敏感剥离 PSModulePath（防 pwsh 7 跨版本污染 PS 5.1），不修改父进程环境。
 */
export function buildPsExtractEnv(baseEnv, zipPath, targetDir) {
  const psEnv = { ...baseEnv };
  for (const key of Object.keys(psEnv)) {
    if (key.toLowerCase() === 'psmodulepath') {
      delete psEnv[key];
    }
  }
  psEnv.OVSR_ZIP = zipPath;
  psEnv.OVSR_DEST = targetDir;
  return psEnv;
}

export function extractZipArchive(zipPath, targetDir, { env = process.env } = {}) {
  fs.mkdirSync(targetDir, { recursive: true });
  // Windows 下 System32\tar.exe 走 ANSI argv，英文 CP1252 runner 会损坏中文路径；
  // 而 GitHub Actions 外层 pwsh 7 会经 PSModulePath 污染 Windows PowerShell 5.1。
  // 改用 .NET 4.5+ / .NET 8+ 通用 2 参数原生 ZipFile::ExtractToDirectory + UTF-16 环境变量传参，
  // 在子进程环境副本中大小写不敏感剥离 PSModulePath，并经 resolveTestPath（委托 realpathSafe）展开 8.3 短路径。
  const longZipPath = process.platform === 'win32' ? resolveTestPath(zipPath) : zipPath;
  const longTargetDir = process.platform === 'win32' ? resolveTestPath(targetDir) : targetDir;
  const res = process.platform === 'win32'
    ? spawnSync(
      path.win32.join(resolveWindowsSystemRoot(env), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory($env:OVSR_ZIP, $env:OVSR_DEST)",
      ],
      {
        encoding: 'utf8',
        windowsHide: true,
        env: buildPsExtractEnv(env, longZipPath, longTargetDir),
      },
    )
    : spawnSync('tar', ['-xf', longZipPath, '-C', longTargetDir], {
      encoding: 'utf8',
      windowsHide: true,
    });
  assert.ifError(res.error);
  assert.equal(res.status, 0, `ZIP 解包失败：${res.stderr || res.stdout || ''}`);
}

export function assertBoardHtmlSafe(html, label) {
  const headPrefix = Buffer.from(html, 'utf8').subarray(0, 1024).toString('utf8').toLowerCase();
  assert.ok(headPrefix.includes('<meta charset="utf-8"'), `${label} 前 1024 B 内必须声明 <meta charset="utf-8">`);

  const styleOpen = '<style>';
  const styleClose = '</style>';
  const styleStart = html.indexOf(styleOpen);
  const styleEnd = styleStart === -1 ? -1 : html.indexOf(styleClose, styleStart + styleOpen.length);
  assert.ok(styleStart !== -1 && styleEnd > styleStart + styleOpen.length, `${label} 必须包含非空 <style>...</style>`);
  assert.equal(html.indexOf(styleOpen, styleStart + styleOpen.length), -1, `${label} 不得包含多个 <style> 块`);
  const styleCode = html.slice(styleStart + styleOpen.length, styleEnd);
  assert.ok(styleCode.trim().length > 0, `${label} 内联样式正文不得为空`);
  assert.equal(/<\/style/i.test(styleCode), false, `${label} 内联样式正文不得包含裸 </style`);

  const afterStyle = styleEnd + styleClose.length;
  const scriptOpen = '<script>';
  const scriptClose = '</script>';
  const scriptStart = html.indexOf(scriptOpen, afterStyle);
  const scriptEnd = scriptStart === -1 ? -1 : html.lastIndexOf(scriptClose);
  assert.ok(scriptStart !== -1 && scriptEnd > scriptStart + scriptOpen.length, `${label} 必须包含非空 <script>...</script>`);
  assert.equal(html.indexOf(scriptOpen, scriptStart + scriptOpen.length), -1, `${label} 不得包含多个 <script> 块`);
  assert.equal(html.indexOf(scriptClose, scriptStart + scriptOpen.length), scriptEnd, `${label} 不得包含嵌套或多余 </script>`);
  const scriptCode = html.slice(scriptStart + scriptOpen.length, scriptEnd);
  assert.ok(scriptCode.trim().length > 0, `${label} 内联脚本正文不得为空`);
  assert.ok(scriptCode.includes('overseer-root'), `${label} 内联脚本应包含看板挂载节点标识`);
  assert.ok(scriptCode.includes('overseer_board_list'), `${label} 内联脚本应包含看板工具调用标识`);
  assert.doesNotThrow(() => new vm.Script(scriptCode), `${label} 内联脚本必须通过 vm.Script 语法校验`);
  assert.equal(/<\/script/i.test(scriptCode), false, `${label} 内联脚本正文不得包含裸 </script`);
  assert.equal(/<!--/.test(scriptCode), false, `${label} 内联脚本正文不得包含 <!--`);
  for (const leakedToken of ['overseer_dispatch', 'overseer_salon', 'overseer_case', 'overseer_wait', 'overseer_submit_wait']) {
    assert.equal(scriptCode.includes(leakedToken), false, `${label} 不得包含后端工具声明特征：${leakedToken}`);
  }
}

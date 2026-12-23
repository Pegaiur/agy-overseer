// tests/unit/scripts/live-script-ops.test.mjs — 描述代际识别、workers-ctl 编排、sidecar-logs 脱敏与 realpathSafe 守卫单元测试（零 child_process）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { IPC_FEATURES, IPC_MAJOR, OVERSEER_VERSION } from '../../../src/shared/contract.mjs';
import {
  buildWorkspaceUri,
  collectSidecarLogs,
  isDirectCliExecution,
  sanitizeSidecarLogText,
} from '../../../scripts/live.mjs';
import { isLegacyDescriptor, isV3Descriptor, isV4Descriptor } from '../../../scripts/lib/sidecar-control.mjs';
import { cmdConfigureWorkers, cmdWorkersList, cmdWorkersProbe } from '../../../scripts/lib/workers-ctl.mjs';
import { assertNoLeaks } from '../../support/asserts.mjs';
import { REPO_ROOT, withTempDir } from '../../support/env.mjs';

const LIVE_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'live.mjs');

test('1. v4/v3 描述代际识别与 workers-ctl hermes-acp 只读检查/探测/改配适配', async (t) => {
  const v4Desc = { ipcMajor: IPC_MAJOR, features: [...IPC_FEATURES], version: OVERSEER_VERSION, instanceId: 'i4', port: 42004 };
  const v3Desc = { ipcMajor: 3, features: ['workspace_v3'], version: '2.6.0', instanceId: 'i3', port: 42003 };
  assert.equal(isV4Descriptor(v4Desc), true);
  assert.equal(isV3Descriptor(v4Desc), false);
  assert.equal(isV3Descriptor(v3Desc), true);
  assert.equal(isLegacyDescriptor(v3Desc), true);

  const tmpHome = withTempDir(t, 'agy-live-workers-v2-');
  const dataDir = path.join(tmpHome, '.gemini', 'antigravity', 'plugin_data', 'agy-overseer');
  fs.mkdirSync(dataDir, { recursive: true });
  const workersFile = path.join(dataDir, 'workers.json');
  fs.writeFileSync(
    workersFile,
    JSON.stringify({
      schemaVersion: 2,
      revision: 1,
      presets: [
        { id: 'custom-hermes', adapter: 'hermes-acp', memoryScope: 'case', inlinePeer: false },
      ],
    }),
    'utf8',
  );

  const origWrite = process.stdout.write.bind(process.stdout);
  const origExitCode = process.exitCode;
  const captured = [];
  process.stdout.write = (chunk) => { captured.push(String(chunk)); return true; };
  try {
    let listHandshakeArg = undefined;
    await cmdWorkersList({
      env: { USERPROFILE: tmpHome, HOME: tmpHome },
      probeHermesFn: async (opts) => {
        listHandshakeArg = opts?.handshake;
        return { available: false, reason: 'executable_not_found' };
      },
    });
    assert.notEqual(listHandshakeArg, true, 'cmdWorkersList 不得触发 ACP 握手');
    const listOut = JSON.parse(captured.join(''));
    assert.equal(listOut.ok, true);
    assert.equal(listOut.schemaVersion, 2);
    assert.equal(listOut.hermesAvailable, false);
    assert.ok(listOut.workers.some((w) => w.id === 'custom-hermes' && w.adapter === 'hermes-acp'));

    captured.length = 0;
    let hermesProbed = false;
    let probeHandshakeArg = undefined;
    await cmdWorkersProbe(['--id', 'custom-hermes'], {
      env: { USERPROFILE: tmpHome, HOME: tmpHome },
      probeHermesFn: async (opts) => {
        hermesProbed = true;
        probeHandshakeArg = opts?.handshake;
        return { ok: false, available: false, reason: 'executable_not_found', cleanupOk: true };
      },
      probeFn: async () => { throw new Error('不应路由到 ACP 探针'); },
    });
    assert.equal(hermesProbed, true);
    assert.equal(probeHandshakeArg, true, 'cmdWorkersProbe 必须透传 handshake: true');
    const probeOut = JSON.parse(captured.join(''));
    assert.equal(probeOut.ok, false);
    assert.equal(probeOut.results[0].id, 'custom-hermes');
    assert.equal(probeOut.results[0].reason, 'executable_not_found');

    captured.length = 0;
    await cmdConfigureWorkers(['set', 'worker', '--no-inline-peer', '--memory-scope=case'], {
      env: { USERPROFILE: tmpHome, HOME: tmpHome },
    });
    const afterSet = JSON.parse(fs.readFileSync(workersFile, 'utf8'));
    assert.equal(afterSet.schemaVersion, 2);
    assert.equal(afterSet.slots.worker.inlinePeer, false);
    assert.equal(afterSet.slots.worker.memoryScope, 'case');

    captured.length = 0;
    await cmdConfigureWorkers(['add', 'custom-h2', '--adapter', 'hermes-acp', '--memory-scope', 'project', '--inline-peer'], {
      env: { USERPROFILE: tmpHome, HOME: tmpHome },
    });
    const afterAdd = JSON.parse(fs.readFileSync(workersFile, 'utf8'));
    const added = afterAdd.presets.find((p) => p.id === 'custom-h2');
    assert.ok(added);
    assert.equal(added.adapter, 'hermes-acp');
    assert.equal(added.memoryScope, 'project');
    assert.equal(added.inlinePeer, true);

    captured.length = 0;
    await cmdConfigureWorkers(['set', 'worker', '--clear-inline-peer', '--clear-memory-scope'], {
      env: { USERPROFILE: tmpHome, HOME: tmpHome },
    });
    const afterClear = JSON.parse(fs.readFileSync(workersFile, 'utf8'));
    assert.equal(afterClear.slots?.worker, undefined);
  } finally {
    process.stdout.write = origWrite;
    process.exitCode = origExitCode;
  }
});

test('2. sidecar-logs 输出经结构化与文本脱敏并将用户主目录前缀折叠为 %USERPROFILE%', (t) => {
  const tmpHome = withTempDir(t, 'agy-live-sidecar-logs-');
  const fakeSecretBearer = 'Bearer tok_secret_live_1234567890';
  const fakeSkKey = 'sk-proj_test1234567890abcdef';
  const fakeAizaKey = 'AIzaSyTest1234567890abcdef1234';
  const fakeCsrf = 'csrf_secret_token_987654';
  const fakeApiKey = 'super_secret_api_val';

  const diagDir = path.join(tmpHome, '.agy-overseer');
  const logsDir = path.join(tmpHome, '.gemini', 'antigravity', 'sidecar_data', 'agy-overseer-run', 'logs');
  fs.mkdirSync(diagDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });

  const fwdHome = tmpHome.replace(/\\/g, '/');
  const fakePlainApiKey = 'plain_json_api_key_val';
  const fakePlainPassword = 'plain json secret pass';
  const fakePlainCsrf = 'plain_json_csrf_val';
  const fakePlainAuth = 'Basic dXNlcjpwYXNzX3NlY3JldA==';
  const fakePlainNestedSecret = 'nested_object_secret_val';
  const fakePlainArraySecret = 'array_secret_item_val';
  const fakePlainOpenAiKey = 'plain_openai_env_val';
  const fakeEscapedSecret = 'escaped_json_secret_val';
  const fakeBoundarySecret = 'boundary_secret_'.padEnd(95, 'x');

  fs.writeFileSync(
    path.join(diagDir, 'bootstrap-diag.json'),
    JSON.stringify({
      homeWin: path.join(tmpHome, '.gemini', 'config', 'plugins', 'agy-overseer'),
      homePosix: `${fwdHome}/workspace/demo`,
      homeUpper: `${tmpHome.toUpperCase()}\\nested\\file.json`,
      authHeader: fakeSecretBearer,
      api_key: fakePlainApiKey,
      password: fakePlainPassword,
      ANTIGRAVITY_CSRF_TOKEN: fakePlainCsrf,
      authorization: fakePlainAuth,
      secret: { raw: fakePlainNestedSecret },
      csrfToken: [fakePlainArraySecret],
      has_secret: false,
      empty_password: '',
      env: {
        ANTIGRAVITY_CSRF_TOKEN: fakeCsrf,
        OPENAI_API_KEY: fakePlainOpenAiKey,
        HOME_PATH: path.join(tmpHome, 'workspace'),
      },
      nested: [
        `ANTIGRAVITY_CSRF_TOKEN=${fakeCsrf}`,
        `api_key=${fakeApiKey}`,
        `key=${fakeSkKey}`,
        `google=${fakeAizaKey}`,
      ],
    }),
    'utf8',
  );

  const fakeTimestampObjSecret = 'ts_prefixed_object_secret_val';
  const fakeTimestampArrSecret = 'ts_prefixed_array_secret_val';
  const fakeMultilineObjSecret = 'multiline_trailing_nl_obj_secret';
  const fakeMultilineArrSecret = 'multiline_trailing_nl_arr_secret';
  const fakeNestedMsgSecret = 'nested_msg_object_secret_val';
  const fakeDirectAssignObjSecret = 'direct_assign_obj_secret_val';
  const fakeDirectAssignArrSecret = 'direct_assign_arr_secret_val';
  const fakeTruncatedObjSecret = 'truncated_outer_obj_secret_val';
  const fakeTruncatedArrSecret = 'truncated_outer_arr_secret_val';
  const fakeDuplicateKeySecret = 'duplicate_key_leaked_secret_val';
  const fakeEscapedArrFirst = 'escaped_standalone_arr_first';
  const fakeEscapedArrSecond = 'escaped_standalone_arr_second';
  const fakeEscapedNestedObjSecret = 'escaped_standalone_nested_obj_secret';
  const fakeEscapedNestedObjItem = 'escaped_standalone_nested_obj_item';

  const logBody = [
    'start',
    `boot dir=${path.join(tmpHome, '.agy-overseer')}`,
    `uri=file:///${fwdHome}/.gemini/antigravity/plugin_data/agy-overseer`,
    `auth=${fakeSecretBearer}`,
    'Authorization: raw_auth_header_val',
    `Authorization: ${fakePlainAuth}`,
    `ANTIGRAVITY_CSRF_TOKEN=${fakeCsrf}`,
    `OPENAI_API_KEY=${fakePlainOpenAiKey}`,
    `token=${fakeSkKey} google=${fakeAizaKey} password=my_secret_pwd`,
    JSON.stringify({
      level: 'info',
      api_key: fakePlainApiKey,
      password: fakePlainPassword,
      ANTIGRAVITY_CSRF_TOKEN: fakePlainCsrf,
      nested: { secret: { raw: fakePlainNestedSecret } },
      cwd: path.join(tmpHome, 'repo'),
    }),
    `2026-01-01T12:00:00Z INFO ${JSON.stringify({
      secret: { raw: fakeTimestampObjSecret },
      csrfToken: [fakeTimestampArrSecret],
      cwd: path.join(tmpHome, 'ts-repo'),
    })}`,
    `2026-01-01 INFO payload=${JSON.stringify({
      api_key: fakePlainApiKey,
      ANTIGRAVITY_CSRF_TOKEN: fakePlainCsrf,
      msg: JSON.stringify({ api_key: fakeEscapedSecret, secret: { raw: fakeNestedMsgSecret } }),
    })}`,
    `INFO payload=${JSON.stringify(JSON.stringify({
      csrfToken: [fakeEscapedArrFirst, fakeEscapedArrSecond],
    }))}`,
    `INFO payload=${JSON.stringify(JSON.stringify({
      nested: { secret: { raw: fakeEscapedNestedObjSecret, items: [fakeEscapedNestedObjItem] } },
      cwd: path.join(tmpHome, 'escaped-repo'),
    }))}`,
    `inspect={ api_key: '${fakePlainApiKey}', 'password': '${fakePlainPassword}' }`,
    `truncated="api_key": "${fakePlainApiKey}`,
  ].join('\n');
  fs.writeFileSync(path.join(logsDir, '2026-01-01.log'), logBody, 'utf8');

  // 边界回归：4105 字符日志先脱敏后截断，避免切掉前缀而保留凭据
  const compressiblePadding = (`Bearer ${'z'.repeat(100)}\n`).repeat(37);
  const boundaryLog = `password=${fakeBoundarySecret}\n${compressiblePadding}tail`;
  assert.equal(boundaryLog.length, 4105);
  fs.writeFileSync(path.join(logsDir, '2026-01-02-boundary.log'), boundaryLog, 'utf8');

  const multilineStructuredLog = `${JSON.stringify({
    level: 'error',
    secret: { raw: fakeMultilineObjSecret },
    csrfToken: [fakeMultilineArrSecret],
    cwd: path.join(tmpHome, 'multiline-repo'),
  }, null, 2)}\n`;
  fs.writeFileSync(path.join(logsDir, '2026-01-03-structured.log'), multilineStructuredLog, 'utf8');

  const res = collectSidecarLogs({ userHome: tmpHome });
  assert.equal(res.diagFileExists, true);
  assert.equal(res.diag.homeWin, '%USERPROFILE%\\.gemini\\config\\plugins\\agy-overseer');
  assert.equal(res.diag.homePosix, '%USERPROFILE%/workspace/demo');
  assert.equal(res.diag.homeUpper, '%USERPROFILE%\\nested\\file.json');
  assert.equal(res.diag.authHeader, 'Bearer [REDACTED]');
  assert.equal(res.diag.api_key, '[REDACTED]');
  assert.equal(res.diag.password, '[REDACTED]');
  assert.equal(res.diag.ANTIGRAVITY_CSRF_TOKEN, '[REDACTED]');
  assert.equal(res.diag.authorization, '[REDACTED]');
  assert.equal(res.diag.secret, '[REDACTED]');
  assert.equal(res.diag.csrfToken, '[REDACTED]');
  assert.equal(res.diag.has_secret, false);
  assert.equal(res.diag.empty_password, '');
  assert.equal(res.diag.env.ANTIGRAVITY_CSRF_TOKEN, '[REDACTED]');
  assert.equal(res.diag.env.OPENAI_API_KEY, '[REDACTED]');
  assert.equal(res.diag.env.HOME_PATH, '%USERPROFILE%\\workspace');
  assert.deepEqual(res.diag.nested, [
    'ANTIGRAVITY_CSRF_TOKEN=[REDACTED]',
    'api_key=[REDACTED]',
    'key=[REDACTED_KEY]',
    'google=[REDACTED_KEY]',
  ]);

  assert.equal(res.sidecarDirs.length, 1);
  assert.equal(res.sidecarDirs[0].path, '%USERPROFILE%\\.gemini\\antigravity\\sidecar_data\\agy-overseer-run');
  assert.equal(res.sidecarDirs[0].logFiles.length, 3);
  const tail = res.sidecarDirs[0].logFiles[0].tail;
  assert.ok(tail.includes('boot dir=%USERPROFILE%\\.agy-overseer'));
  assert.ok(tail.includes('uri=file:///%USERPROFILE%/.gemini/antigravity/plugin_data/agy-overseer'));
  assert.ok(tail.includes('Bearer [REDACTED]'));
  assert.ok(tail.includes('Authorization: [REDACTED]'));
  assert.ok(tail.includes('ANTIGRAVITY_CSRF_TOKEN=[REDACTED]'));
  assert.ok(tail.includes('OPENAI_API_KEY=[REDACTED]'));
  assert.ok(tail.includes('[REDACTED_KEY]'));
  assert.ok(tail.includes('password=[REDACTED]'));
  assert.ok(tail.includes('"api_key":"[REDACTED]"'));
  assert.ok(tail.includes('"ANTIGRAVITY_CSRF_TOKEN":"[REDACTED]"'));
  assert.ok(tail.includes('"secret":"[REDACTED]"'));
  assert.ok(tail.includes('2026-01-01T12:00:00Z INFO {"secret":"[REDACTED]","csrfToken":"[REDACTED]","cwd":"%USERPROFILE%\\\\ts-repo"}'));
  assert.ok(tail.includes('INFO payload="{\\"csrfToken\\":\\"[REDACTED]\\"}"'));
  assert.ok(tail.includes('INFO payload="{\\"nested\\":{\\"secret\\":\\"[REDACTED]\\"},\\"cwd\\":\\"%USERPROFILE%\\\\\\\\escaped-repo\\"}"'));

  const boundaryTail = res.sidecarDirs[0].logFiles[1].tail;
  assert.ok(boundaryTail.length <= 2000);
  assert.ok(boundaryTail.includes('password=[REDACTED]'));
  assert.equal(boundaryTail.includes(fakeBoundarySecret), false);
  assert.equal(boundaryTail.includes('boundary_secret_'), false);

  const parsedStructuredTail = JSON.parse(res.sidecarDirs[0].logFiles[2].tail);
  assert.equal(parsedStructuredTail.secret, '[REDACTED]');
  assert.equal(parsedStructuredTail.csrfToken, '[REDACTED]');
  assert.equal(parsedStructuredTail.cwd, '%USERPROFILE%\\multiline-repo');

  assertNoLeaks(
    JSON.stringify(res).toLowerCase(),
    [
      tmpHome,
      fwdHome,
      'tok_secret_live_1234567890',
      'raw_auth_header_val',
      fakeSkKey,
      fakeAizaKey,
      fakeCsrf,
      fakeApiKey,
      'my_secret_pwd',
      fakePlainApiKey,
      fakePlainPassword,
      fakePlainCsrf,
      'dXNlcjpwYXNzX3NlY3JldA==',
      fakePlainNestedSecret,
      fakePlainArraySecret,
      fakePlainOpenAiKey,
      fakeEscapedSecret,
      fakeBoundarySecret,
      'boundary_secret_',
      fakeTimestampObjSecret,
      fakeTimestampArrSecret,
      fakeMultilineObjSecret,
      fakeMultilineArrSecret,
      fakeNestedMsgSecret,
      fakeEscapedArrFirst,
      fakeEscapedArrSecond,
      fakeEscapedNestedObjSecret,
      fakeEscapedNestedObjItem,
    ].map((s) => s.toLowerCase()),
    'sidecar-logs 输出',
  );

  // 多行嵌入、敏感键直接赋值对象/数组、截断外层 JSON 与重复键场景
  const prefixedMultiline = `2026-01-01 INFO dump:\n${JSON.stringify({
    secret: { raw: fakeMultilineObjSecret },
    csrfToken: [fakeMultilineArrSecret],
  }, null, 2)}\n2026-01-01 INFO done\n`;
  const sanitizedPrefixedMultiline = sanitizeSidecarLogText(prefixedMultiline, tmpHome);
  assertNoLeaks(sanitizedPrefixedMultiline, [fakeMultilineObjSecret, fakeMultilineArrSecret], 'multiline dump');
  assert.ok(sanitizedPrefixedMultiline.includes('"secret": "[REDACTED]"'));
  assert.ok(sanitizedPrefixedMultiline.includes('"csrfToken": "[REDACTED]"'));
  assert.ok(sanitizedPrefixedMultiline.includes('2026-01-01 INFO done'));

  assert.equal(
    sanitizeSidecarLogText(`2026-01-01 INFO secret={"raw":"${fakeDirectAssignObjSecret}"} csrfToken=["${fakeDirectAssignArrSecret}"]`, tmpHome),
    '2026-01-01 INFO secret=[REDACTED] csrfToken=[REDACTED]',
  );

  const sanitizedTruncatedOuter = sanitizeSidecarLogText(
    `2026-01-01 INFO {"ok":true,"secret":{"raw":"${fakeTruncatedObjSecret}"},"csrfToken":["${fakeTruncatedArrSecret}"]`,
    tmpHome,
  );
  assertNoLeaks(sanitizedTruncatedOuter, [fakeTruncatedObjSecret, fakeTruncatedArrSecret], 'truncated outer');
  assert.ok(sanitizedTruncatedOuter.includes('"secret":"[REDACTED]"'));
  assert.ok(sanitizedTruncatedOuter.includes('"csrfToken":"[REDACTED]"'));

  const sanitizedDupKey = sanitizeSidecarLogText(
    `2026-01-01 INFO {"secret":"${fakeDuplicateKeySecret}","secret":false}`,
    tmpHome,
  );
  assertNoLeaks(sanitizedDupKey, [fakeDuplicateKeySecret], 'dup key json');
  assert.equal(sanitizedDupKey, '2026-01-01 INFO {"secret":false}');

  // 带前缀独立转义 JSON 字符串
  assert.equal(
    sanitizeSidecarLogText('INFO payload="{\\"csrfToken\\":[\\"FIRST\\",\\"SECOND\\"]}"', tmpHome),
    'INFO payload="{\\"csrfToken\\":\\"[REDACTED]\\"}"',
  );
  assert.equal(
    sanitizeSidecarLogText(
      'INFO items="[{\\"csrfToken\\":[\\"A1\\",\\"A2\\"]},{\\"nested\\":{\\"secret\\":{\\"raw\\":\\"S1\\",\\"extra\\":[\\"S2\\"]}}}]"',
      tmpHome,
    ),
    'INFO items="[{\\"csrfToken\\":\\"[REDACTED]\\"},{\\"nested\\":{\\"secret\\":\\"[REDACTED]\\"}}]"',
  );
  assert.equal(
    sanitizeSidecarLogText(
      'INFO secret="{\\"raw\\":\\"K1\\",\\"more\\":[\\"K2\\"]}" "csrfToken": "[\\"C1\\",\\"C2\\"]"',
      tmpHome,
    ),
    'INFO secret="[REDACTED]" "csrfToken": "[REDACTED]"',
  );
  assert.equal(
    sanitizeSidecarLogText(
      `INFO payload=${JSON.stringify(JSON.stringify({ msg: JSON.stringify({ csrfToken: ['D1', 'D2'] }) }))}`,
      tmpHome,
    ),
    `INFO payload=${JSON.stringify(JSON.stringify({ msg: JSON.stringify({ csrfToken: '[REDACTED]' }) }))}`,
  );
  assert.equal(
    sanitizeSidecarLogText('INFO err="upstream: {\\"csrfToken\\":[\\"P1\\",\\"P2\\"]}"', tmpHome),
    'INFO err="upstream: {\\"csrfToken\\":\\"[REDACTED]\\"}"',
  );
  assert.equal(
    sanitizeSidecarLogText(
      '2026-01-01 INFO {"ok":true,"payload":"{\\"csrfToken\\":[\\"T1\\",\\"T2\\"]}","secret":{"raw":"T3"}',
      tmpHome,
    ),
    '2026-01-01 INFO {"ok":true,"payload":"{\\"csrfToken\\":\\"[REDACTED]\\"}","secret":"[REDACTED]"',
  );

  // 前缀边界与百分号编码 URI 折叠（含空格与中文用户名，且不误伤兄弟目录）
  const siblingPath = `${tmpHome}2\\keep.txt`;
  assert.equal(sanitizeSidecarLogText(siblingPath, tmpHome), siblingPath);

  const spaceHome = path.join(tmpHome, 'Alice Smith');
  const spaceUri = buildWorkspaceUri(path.join(spaceHome, 'repo'));
  assert.ok(spaceUri.includes('Alice%20Smith'));
  assert.equal(sanitizeSidecarLogText(spaceUri, spaceHome), 'file:///%USERPROFILE%/repo');
  assert.equal(
    sanitizeSidecarLogText(spaceUri.replace(/^file:\/\/\/([A-Za-z]):/, 'file:///$1%3a'), spaceHome),
    'file:///%USERPROFILE%/repo',
  );
  assert.equal(
    sanitizeSidecarLogText(encodeURIComponent(path.join(spaceHome, 'repo')), spaceHome),
    '%USERPROFILE%%5Crepo',
  );
  const spaceSiblingUri = buildWorkspaceUri(path.join(`${spaceHome}2`, 'keep.txt'));
  assert.equal(sanitizeSidecarLogText(spaceSiblingUri, spaceHome), spaceSiblingUri);
  const spaceWordSiblingUri = buildWorkspaceUri(path.join(`${spaceHome} Jr`, 'keep.txt'));
  assert.equal(sanitizeSidecarLogText(spaceWordSiblingUri, spaceHome), spaceWordSiblingUri);

  const cjkHome = path.join(tmpHome, '测试 用户');
  const cjkHomeUri = buildWorkspaceUri(cjkHome);
  const cjkUri = buildWorkspaceUri(path.join(cjkHome, '工作区'));
  assert.ok(cjkUri.includes('%E6%B5%8B%E8%AF%95%20%E7%94%A8%E6%88%B7'));
  assert.equal(sanitizeSidecarLogText(cjkUri, cjkHome), 'file:///%USERPROFILE%/%E5%B7%A5%E4%BD%9C%E5%8C%BA');
  assert.equal(sanitizeSidecarLogText(cjkUri.toLowerCase(), cjkHome), 'file:///%USERPROFILE%/%e5%b7%a5%e4%bd%9c%e5%8c%ba');
  for (const suffix of ['甲', ', Jr', ';2', '&Co', "'s", ')2', ',', ';']) {
    const siblingUri = buildWorkspaceUri(path.join(`${cjkHome}${suffix}`, 'repo'));
    assert.equal(sanitizeSidecarLogText(siblingUri, cjkHome), siblingUri, `不得误伤兄弟目录 URI（后缀 ${suffix}）`);
  }
  for (const rawSuffix of [';2', '&Co', "'s", ')2', ']2', '}2']) {
    const rawSibling = path.join(`${cjkHome}${rawSuffix}`, 'repo');
    assert.equal(sanitizeSidecarLogText(rawSibling, cjkHome), rawSibling, `不得误伤原始兄弟目录路径（后缀 ${rawSuffix}）`);
  }
  assert.equal(sanitizeSidecarLogText(cjkHomeUri, cjkHome), 'file:///%USERPROFILE%');
  assert.equal(sanitizeSidecarLogText(`${cjkHomeUri}, file:///C:/other`, cjkHome), 'file:///%USERPROFILE%, file:///C:/other');
  assert.equal(sanitizeSidecarLogText(`${cjkHomeUri}; next=1`, cjkHome), 'file:///%USERPROFILE%; next=1');
  assert.equal(sanitizeSidecarLogText(`(${cjkHomeUri}) '${cjkHomeUri}'`, cjkHome), "(file:///%USERPROFILE%) 'file:///%USERPROFILE%'");
  assert.equal(
    sanitizeSidecarLogText(`http://127.0.0.1:41000/open?uri=${cjkHomeUri}&mode=read`, cjkHome),
    'http://127.0.0.1:41000/open?uri=file:///%USERPROFILE%&mode=read',
  );
  assert.equal(sanitizeSidecarLogText(`root=${encodeURIComponent(cjkHome)}&mode=read`, cjkHome), 'root=%USERPROFILE%&mode=read');
  assert.equal(sanitizeSidecarLogText(`PATH=${cjkHome};C:\\Windows`, cjkHome), 'PATH=%USERPROFILE%;C:\\Windows');
});

test('3. cmdPreflight 使用 resolveSpawnSpec 且 isDirectCliExecution/verifyInstall/probeInstalledMcp 复用 realpathSafe', () => {
  const liveSrc = fs.readFileSync(LIVE_SCRIPT_PATH, 'utf8');
  assert.match(liveSrc, /resolveSpawnSpec\(agyPath,\s*\['--version'\]\)/);
  assert.match(liveSrc, /windowsVerbatimArguments/);

  assert.equal(isDirectCliExecution(LIVE_SCRIPT_PATH, pathToFileURL(LIVE_SCRIPT_PATH).href), true);

  const installSrc = fs.readFileSync(path.join(path.dirname(LIVE_SCRIPT_PATH), 'lib', 'plugin-install.mjs'), 'utf8');
  const lsSrc = fs.readFileSync(path.join(path.dirname(LIVE_SCRIPT_PATH), 'lib', 'ls-and-mcp.mjs'), 'utf8');
  assert.match(installSrc, /realpathSafe\(installedDirCandidate,\s*\{\s*fsImpl\s*\}\)/);
  assert.match(lsSrc, /realpathSafe\(tmpBaseDir,\s*\{\s*fsImpl\s*\}\)/);
  // TD-P3-8：live.mjs 保持薄入口，脱敏与日志收集已下沉至 scripts/lib/sidecar-logs.mjs
  const liveLines = liveSrc.split(/\r?\n/).length;
  assert.ok(liveLines < 350, `scripts/live.mjs 应保持薄入口（当前 ${liveLines} 行）`);
  assert.match(liveSrc, /from '\.\/lib\/sidecar-logs\.mjs'/);
  assert.equal(typeof sanitizeSidecarLogText, 'function');
  assert.equal(typeof collectSidecarLogs, 'function');
});

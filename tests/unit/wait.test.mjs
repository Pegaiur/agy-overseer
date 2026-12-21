// tests/unit/wait.test.mjs — v3.0 回执等待闭环契约、5 态模型、预算、IPC writeDispatched/响应体超时与 L1 mcp_config 校核单测。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ContractError,
  ERROR_CODES,
  IPC_FEATURES,
  IPC_MAJOR,
  NEXT_HINTS,
  OPS,
  OVERSEER_VERSION,
  READ_OPS,
  TOOL_DEFS,
  WRITE_OPS,
  canonicalJson,
} from '../../src/shared/contract.mjs';
import {
  MCP_WAIT_OPS,
  MCP_WAIT_READ_OPS,
  MCP_WAIT_WRITE_OPS,
  SUBMIT_WAIT_RESULT_SCHEMA,
  WAIT_DEFAULT_TIMEOUT_SEC,
  WAIT_HARD_BUDGET_MS,
  WAIT_INPUT_SCHEMA,
  WAIT_RESULT_SCHEMA,
  WAIT_STATES,
  WAIT_TOOL_DEFS,
  buildNextWait,
  computeWaitBudgets,
  parseSubmitWaitInput,
  parseWaitId,
  parseWaitInput,
  remainingBudgetMs,
} from '../../src/shared/wait.mjs';
import { createIpcClient } from '../../src/mcp/ipc-client.mjs';
import { createMcpServer } from '../../src/mcp/server.mjs';
import { classifyCaseStatus } from '../../src/mcp/wait-queries.mjs';
import { verifyInstall } from '../../scripts/lib/plugin-install.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FAKE_HOME = 'C:\\Users\\tester';

function mkTmp(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test('1. 分层与零扩容守卫：shared/wait 零 Node I/O、src/ 零导入 wait-run.mjs、OPS 保持 8 项且 TOOL_DEFS 为 10 项', () => {
  const waitSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'shared', 'wait.mjs'), 'utf8');
  const waitSchemaSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'shared', 'wait-schema.mjs'), 'utf8');
  assert.equal(/['"]node:/.test(waitSrc), false, 'src/shared/wait.mjs 严禁显式导入 Node 内置模块');
  assert.equal(/['"]node:/.test(waitSchemaSrc), false, 'src/shared/wait-schema.mjs 严禁显式导入 Node 内置模块');
  assert.equal(/\bimport\b/.test(waitSchemaSrc), false, 'src/shared/wait-schema.mjs 必须是零导入纯模块');
  assert.equal(/_bindWaitToolDefs|\bvar\b|WAIT_NEXT_HINTS/.test(waitSrc), false, 'wait.mjs 应已消除反向 var 绑定与无用常量');

  // 全量扫描 src/**/*.mjs 确认零导入 wait-run.mjs
  const walk = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walk(full));
      else if (entry.name.endsWith('.mjs')) out.push(full);
    }
    return out;
  };
  for (const file of walk(path.join(REPO_ROOT, 'src'))) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(
      /from\s+['"][^'"]*wait-run\.mjs['"]|import\s*\(\s*['"][^'"]*wait-run\.mjs['"]/.test(text),
      false,
      `${file} 严禁导入 plugin/runtime/wait-run.mjs`,
    );
  }

  assert.equal(typeof OVERSEER_VERSION, 'string');
  assert.ok(OVERSEER_VERSION.length > 0);
  assert.equal(OPS.length, 8);
  assert.equal(READ_OPS.length, 4);
  assert.equal(WRITE_OPS.length, 4);
  assert.deepEqual(MCP_WAIT_READ_OPS, ['wait']);
  assert.deepEqual(MCP_WAIT_WRITE_OPS, ['submit_wait']);
  assert.deepEqual(MCP_WAIT_OPS, ['wait', 'submit_wait']);
  for (const op of MCP_WAIT_OPS) {
    assert.equal(OPS.includes(op), false, `IPC OPS 严禁包含 ${op}`);
  }

  assert.equal(TOOL_DEFS.length, 10);
  assert.equal(WAIT_TOOL_DEFS.length, 2);
  const findWaitTool = (name) => WAIT_TOOL_DEFS.find((def) => def.name === name);
  const waitToolDef = TOOL_DEFS.find((def) => def.name === 'overseer_wait');
  const submitWaitToolDef = TOOL_DEFS.find((def) => def.name === 'overseer_submit_wait');
  assert.ok(waitToolDef, 'TOOL_DEFS 应包含 overseer_wait');
  assert.ok(submitWaitToolDef, 'TOOL_DEFS 应包含 overseer_submit_wait');
  assert.equal(waitToolDef, findWaitTool('overseer_wait'));
  assert.equal(submitWaitToolDef, findWaitTool('overseer_submit_wait'));

  // 独立输出 Schema 与 contract.mjs NEXT_HINTS 对齐
  assert.deepEqual(WAIT_RESULT_SCHEMA.oneOf[1].properties.error.properties.next.enum, [...NEXT_HINTS]);
  assert.deepEqual(SUBMIT_WAIT_RESULT_SCHEMA.oneOf[1].properties.error.properties.next.enum, [...NEXT_HINTS]);
  assert.equal(WAIT_RESULT_SCHEMA.oneOf[0].properties.data.properties.tool.const, 'overseer_wait');
  assert.equal(SUBMIT_WAIT_RESULT_SCHEMA.oneOf[0].properties.data.properties.tool.const, 'overseer_submit_wait');

  // overseer_submit_wait 严格为 6 分支（dispatch 4 + salon start/resume 2），不含 stop/close/archiveGptThread
  const submitDef = submitWaitToolDef;
  assert.equal(submitDef.inputSchema.oneOf.length, 6);
  for (const branch of submitDef.inputSchema.oneOf) {
    assert.equal(branch.additionalProperties, false);
    assert.equal(branch.properties.timeoutSec.minimum, 1);
    assert.equal(branch.properties.timeoutSec.maximum, 600);
    assert.equal(branch.properties.timeoutSec.default, 300);
    assert.equal(Object.hasOwn(branch.properties.timeoutSec, 'description'), false, 'buildWaitTimeoutSchema 变更不得外溢至 overseer_submit_wait');
    assert.notEqual(branch.properties.action?.const, 'stop');
    assert.notEqual(branch.properties.action?.const, 'close');
    assert.equal(Object.hasOwn(branch.properties, 'archiveGptThread'), false);
  }
});

test('2. parseWaitId / parseWaitInput / parseSubmitWaitInput / computeWaitBudgets / buildNextWait 纯函数边界', () => {
  // parseWaitId
  assert.deepEqual(parseWaitId('case-1.s1'), { caseId: 'case-1', segment: 1 });
  assert.deepEqual(parseWaitId('a.b.c.s12'), { caseId: 'a.b.c', segment: 12 });
  for (const bad of ['', 'case-1', 'case-1.s0', 'case-1.s01', 'case-1.s-1', '.s1', 'case 1.s1', 'case-1.sabc']) {
    assert.equal(parseWaitId(bad), null, `应拒绝非法 waitId：${bad}`);
  }

  // classifyCaseStatus: waiting -> awaiting_human
  assert.equal(classifyCaseStatus('running'), 'pending');
  assert.equal(classifyCaseStatus('waiting'), 'awaiting_human');
  assert.equal(classifyCaseStatus('closed'), 'settled');
  assert.equal(classifyCaseStatus('bogus'), 'error');

  // 三层单调预算边界
  const b1 = computeWaitBudgets(1000, 1);
  assert.equal(b1.waitDeadlineMs, 2000);
  assert.equal(b1.hardDeadlineMs, 1000 + WAIT_HARD_BUDGET_MS);
  assert.equal(b1.finalVerifyDeadlineMs, 32_000); // timeoutSec=1 终核 <= 31s（而非 639s）
  const b300 = computeWaitBudgets(0, 300);
  assert.equal(b300.finalVerifyDeadlineMs, 330_000);
  const b600 = computeWaitBudgets(0, 600);
  assert.equal(b600.finalVerifyDeadlineMs, 630_000);
  assert.ok(b600.finalVerifyDeadlineMs < b600.hardDeadlineMs);
  assert.equal(remainingBudgetMs(100, 150), -50); // 绝不钳为 1

  // parseWaitInput 默认、委托 Case 段一致性、去重与双上限（原始 1..64、去重 1..32）
  const w1 = parseWaitInput({
    targets: [
      { kind: 'run', runId: 'r1' },
      { kind: 'run', runId: 'r1' },
      { kind: 'case', caseId: 'c1', waitId: 'c1.s2', segment: 2 },
      { kind: 'case', caseId: 'c1', segment: 2 },
      { kind: 'case', caseId: 'c2' },
    ],
    requestIds: ['req-1', 'req-1'],
  });
  assert.equal(w1.mode, 'any');
  assert.equal(w1.timeoutSec, WAIT_DEFAULT_TIMEOUT_SEC);
  assert.equal(w1.targets.length, 3);
  assert.deepEqual(w1.requestIds, ['req-1']);
  assert.equal(canonicalJson(parseWaitInput(w1)), canonicalJson(w1));

  // 64 条原始重复合并为 1 条合法；65 条原始拒绝
  const dup64 = Array.from({ length: 64 }, () => ({ kind: 'run', runId: 'r-same' }));
  assert.equal(parseWaitInput({ targets: dup64 }).targets.length, 1);
  assert.throws(
    () => parseWaitInput({ targets: [...dup64, { kind: 'run', runId: 'r-same' }] }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );
  // 33 条去重拒绝
  const uniq33 = Array.from({ length: 33 }, (_, i) => ({ kind: 'run', runId: `r-${i}` }));
  assert.throws(
    () => parseWaitInput({ targets: uniq33 }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );
  // 委托 Case waitId 与 segment 不一致拒绝 + 显式空 targets/requestIds 统一拒报
  assert.deepEqual(WAIT_INPUT_SCHEMA.anyOf, [{ required: ['targets'] }, { required: ['requestIds'] }]);
  assert.equal(WAIT_INPUT_SCHEMA.properties.targets.minItems, 1);
  assert.equal(WAIT_INPUT_SCHEMA.properties.requestIds.minItems, 1);

  // targets.items 扁平化 Schema 校验（单一对象字段加中文说明，兼顾可读性与防宿主剥离 oneOf/anyOf）
  const waitProps = WAIT_INPUT_SCHEMA.properties;
  const targetItemSchema = waitProps.targets.items;
  assert.equal(targetItemSchema.type, 'object');
  assert.equal(Object.hasOwn(targetItemSchema, 'oneOf'), false, 'targets.items 严禁使用 oneOf');
  assert.equal(Object.hasOwn(targetItemSchema, 'anyOf'), false, 'targets.items 严禁使用 anyOf');
  assert.equal(targetItemSchema.additionalProperties, false);
  assert.deepEqual(targetItemSchema.required, ['kind']);
  assert.deepEqual(Object.keys(targetItemSchema.properties), ['kind', 'runId', 'caseId', 'waitId', 'segment']);
  assert.equal(targetItemSchema.properties.kind.type, 'string');
  assert.deepEqual(targetItemSchema.properties.kind.enum, ['run', 'case']);
  assert.equal(targetItemSchema.properties.runId.type, 'string');
  assert.equal(targetItemSchema.properties.runId.minLength, 1);
  assert.equal(targetItemSchema.properties.runId.maxLength, 256);
  assert.equal(targetItemSchema.properties.caseId.type, 'string');
  assert.equal(targetItemSchema.properties.caseId.minLength, 1);
  assert.equal(targetItemSchema.properties.caseId.maxLength, 256);
  assert.equal(targetItemSchema.properties.waitId.type, 'string');
  assert.equal(targetItemSchema.properties.waitId.minLength, 1);
  assert.equal(targetItemSchema.properties.waitId.maxLength, 280);
  assert.equal(targetItemSchema.properties.segment.type, 'integer');
  assert.equal(targetItemSchema.properties.segment.minimum, 1);
  assert.equal(waitProps.timeoutSec.minimum, 1);
  assert.equal(waitProps.timeoutSec.maximum, 600);
  assert.equal(waitProps.timeoutSec.default, 300);

  for (const [label, schemaNode] of [
    ['targets', waitProps.targets],
    ['targets.items.kind', targetItemSchema.properties.kind],
    ['targets.items.runId', targetItemSchema.properties.runId],
    ['targets.items.caseId', targetItemSchema.properties.caseId],
    ['targets.items.waitId', targetItemSchema.properties.waitId],
    ['targets.items.segment', targetItemSchema.properties.segment],
    ['requestIds', waitProps.requestIds],
    ['mode', waitProps.mode],
    ['timeoutSec', waitProps.timeoutSec],
  ]) {
    assert.equal(typeof schemaNode.description, 'string', `${label} 必须有中文 description`);
    assert.ok(schemaNode.description.trim().length > 0, `${label}.description 不得为空`);
  }
  assert.ok(waitProps.targets.description.includes('requestIds'), 'targets.description 应互引 requestIds');
  assert.ok(waitProps.requestIds.description.includes('targets'), 'requestIds.description 应互引 targets');
  for (const field of ['runId', 'caseId', 'segment', 'waitId']) {
    assert.ok(
      targetItemSchema.properties.kind.description.includes(field),
      `targets.items.kind.description 应涵盖关键字段名 ${field}`,
    );
  }

  for (const badWait of [
    {},
    { targets: [] },
    { requestIds: [] },
    { targets: [], requestIds: ['req-1'] },
    { targets: [{ kind: 'run', runId: 'r1' }], requestIds: [] },
    { targets: [{ kind: 'run' }] },
    { targets: [{ kind: 'run', runId: 'r1', caseId: 'c1' }] },
    { targets: [{ kind: 'run', runId: 'r1', waitId: 'c1.s1' }] },
    { targets: [{ kind: 'run', runId: 'r1', segment: 1 }] },
    { targets: [{ kind: 'case' }] },
    { targets: [{ kind: 'case', segment: 1 }] },
    { targets: [{ kind: 'case', caseId: 'c1', runId: 'r1' }] },
    { targets: [{ kind: 'case', caseId: 'c1', waitId: 'c1.s2', segment: 3 }] },
    { targets: [{ kind: 'case', caseId: 'c1', waitId: 'c2.s1' }] },
    { targets: [{ kind: 'unknown', runId: 'r1' }] },
    { targets: [{ kind: 'run', runId: 'r1', extra: 1 }] },
    { targets: [{ kind: 'run', runId: 'r1' }], timeoutSec: 0 },
    { targets: [{ kind: 'run', runId: 'r1' }], timeoutSec: 601 },
    { targets: [{ kind: 'run', runId: 'r1' }], mode: 'invalid' },
  ]) {
    assert.throws(
      () => parseWaitInput(badWait),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      `应拒绝非法 wait 输入：${JSON.stringify(badWait)}`,
    );
  }

  // parseSubmitWaitInput 6 分支合法、pause/close/release/stop 全拒
  const swDispatch = parseSubmitWaitInput({
    requestId: 'req-d1',
    projectId: 'proj-1',
    profile: 'gpt-expert',
    prompt: 'hello',
    timeoutSec: 120,
  });
  assert.equal(swDispatch.targetOp, 'dispatch');
  assert.equal(swDispatch.timeoutSec, 120);
  assert.equal(
    canonicalJson(parseSubmitWaitInput({ ...swDispatch.innerInput, timeoutSec: swDispatch.timeoutSec })),
    canonicalJson(swDispatch),
  );

  const swCase = parseSubmitWaitInput({
    action: 'start',
    requestId: 'req-s1',
    projectId: 'proj-1',
    template: 'salon',
    brief: '讨论',
    members: [
      { id: 'a', alias: 'A', profile: 'agy-expert' },
      { id: 'b', alias: 'B', profile: 'gpt-expert' },
    ],
  });
  assert.equal(swCase.targetOp, 'case');
  assert.equal(swCase.timeoutSec, 300);

  for (const badSubmit of [
    { action: 'pause', requestId: 'x', caseId: 'c1', expectedRevision: 1 },
    { action: 'close', requestId: 'x', caseId: 'c1', expectedRevision: 1 },
    { action: 'release', requestId: 'x', caseId: 'c1', expectedRevision: 1, runId: 'r1' },
    { action: 'stop', requestId: 'x', caseId: 'c1', expectedRevision: 1 },
    { action: 'start', requestId: 'x', projectId: 'p', template: 'salon', brief: 'b', members: [{ id: 'a', profile: 'worker' }, { id: 'b', profile: 'gpt-expert' }], archiveGptThread: true },
    { requestId: 'x', projectId: 'p', profile: 'gpt-expert', prompt: 'hi', archiveGptThread: false },
    { requestId: 'x', projectId: 'p', profile: 'gpt-expert', prompt: 'hi', timeoutSec: 601 },
  ]) {
    assert.throws(
      () => parseSubmitWaitInput(badSubmit),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      `应拒绝非法 submit_wait 输入：${JSON.stringify(badSubmit)}`,
    );
  }

  // buildNextWait 严格排除已结算/awaiting_human/superseded/error 并锁段号；5 态不含 unverified
  assert.deepEqual([...WAIT_STATES], ['pending', 'settled', 'awaiting_human', 'superseded', 'error']);
  assert.equal(Object.hasOwn(WAIT_RESULT_SCHEMA.oneOf[0].properties.data.properties.counts.properties, 'unverified'), false);
  const nw = buildNextWait([
    { state: 'settled', nextKind: 'run', runId: 'r-done' },
    { state: 'awaiting_human', nextKind: 'case', caseId: 'c-wait', targetSegment: 1 },
    { state: 'superseded', nextKind: 'case', caseId: 'c-old', targetSegment: 1 },
    { state: 'error', nextKind: 'run', runId: 'r-err' },
    { state: 'pending', nextKind: 'run', runId: 'r-live' },
    { state: 'pending', nextKind: 'case', caseId: 'c-live', targetSegment: 3 },
  ], { mode: 'any', timeoutSec: 60 });
  assert.deepEqual(nw, {
    tool: 'overseer_wait',
    arguments: {
      targets: [
        { kind: 'run', runId: 'r-live' },
        { kind: 'case', caseId: 'c-live', waitId: 'c-live.s3', segment: 3 },
      ],
      mode: 'any',
      timeoutSec: 60,
    },
  });
  const nwAll = buildNextWait([{ state: 'pending', nextKind: 'run', runId: 'r-live' }], { mode: 'all', timeoutSec: 45 });
  assert.equal(nwAll.arguments.mode, 'all');
  assert.equal(nwAll.arguments.timeoutSec, 45);
  assert.equal(
    buildNextWait([{ state: 'awaiting_human', nextKind: 'case', caseId: 'c1', targetSegment: 1 }]),
    null,
  );
});

test('3. ipc-client writeDispatched/响应体超时/流清理/取消隔离与 409 重试边界（v3.0 零 ACL 依赖）', async () => {
  const tmpDir = mkTmp('ovsr-wait-ipc-');
  try {
    const actor = { subject: 'desktop:1', conversationId: '1' };

    // 3a) 缺描述文件且关闭懒拉起：writeDispatched === false，fetchCount === 0
    let fetchCount = 0;
    const offlineClient = createIpcClient({
      dataDir: tmpDir,
      lazyStart: false,
      fetchImpl: async () => {
        fetchCount += 1;
        throw new Error('不应发起 fetch');
      },
    });
    const missRes = await offlineClient.callWithMeta({
      actor,
      op: 'dispatch',
      input: { requestId: 'req-miss', projectId: 'dev', profile: 'gpt-expert', prompt: 'hi' },
    });
    assert.equal(missRes.writeDispatched, false);
    assert.equal(missRes.result.ok, false);
    assert.equal(missRes.result.error.code, ERROR_CODES.SIDECAR_OFFLINE);
    assert.equal(fetchCount, 0);

    // 3b) wait / submit_wait 永不得作为 /v1/call op
    for (const forbiddenOp of MCP_WAIT_OPS) {
      const badOp = await offlineClient.callWithMeta({ actor, op: forbiddenOp, input: {} });
      assert.equal(badOp.writeDispatched, false);
      assert.equal(badOp.result.ok, false);
      assert.equal(badOp.result.error.code, ERROR_CODES.UNSUPPORTED);
    }

    // 3c) 旧版 v2.6 描述符（忙态）拒绝透传 /v1/call：writeDispatched === false，返回 BUSY
    const descPath = path.join(tmpDir, 'sidecar-ipc.json');
    fs.writeFileSync(
      descPath,
      JSON.stringify({ v: 1, version: '2.5.0', instanceId: 'i1', pid: process.pid, port: 43210, startedAt: 1, token: 't' }),
      'utf8',
    );
    let legacyCallHits = 0;
    const legacyBusyClient = createIpcClient({
      dataDir: tmpDir,
      lazyStart: false,
      takeoverTimeoutMs: 200,
      fetchImpl: async (url) => {
        if (url.endsWith('/v1/health')) {
          return {
            status: 200,
            ok: true,
            async text() {
              return JSON.stringify({
                v: 1,
                version: '2.5.0',
                instanceId: 'i1',
                ready: true,
                draining: false,
                activeRuns: 1,
                activeSalons: 0,
              });
            },
          };
        }
        legacyCallHits += 1;
        throw new Error('旧版 v2.6 严禁收到 /v1/call');
      },
    });
    await assert.rejects(
      () => legacyBusyClient.callWithMeta({
        actor,
        op: 'dispatch',
        input: { requestId: 'req-oldver', projectId: 'dev', profile: 'gpt-expert', prompt: 'hi' },
      }),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.BUSY,
    );
    assert.equal(legacyCallHits, 0);

    // 3d) v3.0 远端 HTTP 409：writeDispatched === true
    fs.writeFileSync(
      descPath,
      JSON.stringify({ ipcMajor: IPC_MAJOR, features: [...IPC_FEATURES], version: OVERSEER_VERSION, instanceId: 'i1', port: 43210 }),
      'utf8',
    );
    let remote409Fetches = 0;
    const remote409Client = createIpcClient({
      dataDir: tmpDir,
      lazyStart: false,
      fetchImpl: async () => {
        remote409Fetches += 1;
        return {
          status: 409,
          ok: false,
          async json() {
            return { ok: false, error: { code: 'STALE_CONTROL', message: 'remote 409', next: 'refresh' } };
          },
        };
      },
    });
    const r409 = await remote409Client.callWithMeta({
      actor,
      op: 'dispatch',
      input: { requestId: 'req-r409', projectId: 'dev', profile: 'gpt-expert', prompt: 'hi' },
    });
    assert.equal(r409.writeDispatched, true);
    assert.equal(r409.result.error.code, ERROR_CODES.STALE_CONTROL);
    assert.equal(remote409Fetches, 1);

    // 3e) 响应体挂起超时（响应头已到但 json() 挂起）：同 AbortController 终止，且不调已锁定流 body.cancel()
    let unlockedCancelled = 0;
    let lockedCancelled = 0;
    let hangFetches = 0;
    const bodyHangClient = createIpcClient({
      dataDir: tmpDir,
      lazyStart: false,
      callTimeoutMs: 40,
      fetchImpl: async (_url, opts) => {
        hangFetches += 1;
        const isLockedCase = hangFetches === 1;
        return {
          status: 200,
          ok: true,
          body: {
            locked: isLockedCase,
            async cancel() {
              if (isLockedCase) lockedCancelled += 1;
              else unlockedCancelled += 1;
            },
          },
          json: () =>
            new Promise((_resolve, reject) => {
              opts.signal.addEventListener('abort', () => reject(new Error('body-aborted')), { once: true });
            }),
        };
      },
    });
    const hangLocked = await bodyHangClient.callWithMeta({
      actor,
      op: 'dispatch',
      input: { requestId: 'req-hang-1', projectId: 'dev', profile: 'gpt-expert', prompt: 'hi' },
    });
    assert.equal(hangLocked.writeDispatched, true);
    assert.equal(hangLocked.result.ok, false);
    assert.equal(lockedCancelled, 0, '严禁对已锁定流调用 body.cancel()');

    const hangUnlocked = await bodyHangClient.callWithMeta({
      actor,
      op: 'dispatch',
      input: { requestId: 'req-hang-2', projectId: 'dev', profile: 'gpt-expert', prompt: 'hi' },
    });
    assert.equal(hangUnlocked.writeDispatched, true);
    assert.equal(unlockedCancelled, 1, '未锁定残余流应安全 cancel 清理');

    // 3f) 仅有 text() 无 json() 的响应替身兼容
    const textOnlyClient = createIpcClient({
      dataDir: tmpDir,
      lazyStart: false,
      fetchImpl: async () => ({
        status: 200,
        ok: true,
        async text() {
          return JSON.stringify({ ok: true, data: { runId: 'r-text' } });
        },
      }),
    });
    const textRes = await textOnlyClient.callWithMeta({ actor, op: 'query', input: { view: 'status', runId: 'r-text' } });
    assert.equal(textRes.result.ok, true);
    assert.equal(textRes.result.data.runId, 'r-text');

    // 3g) 外部取消禁止重试，普通只读单次超时保留重试 1 次
    let cancelReadCalls = 0;
    const cancelCtl = new AbortController();
    const cancelReadClient = createIpcClient({
      dataDir: tmpDir,
      lazyStart: false,
      callTimeoutMs: 500,
      fetchImpl: (_url, opts) =>
        new Promise((_resolve, reject) => {
          cancelReadCalls += 1;
          setTimeout(() => cancelCtl.abort(), 15);
          opts.signal.addEventListener('abort', () => reject(new Error('ext-cancel')), { once: true });
        }),
    });
    const cRes = await cancelReadClient.callWithMeta(
      { actor, op: 'query', input: { view: 'status', runId: 'r1' } },
      { signal: cancelCtl.signal },
    );
    assert.equal(cRes.aborted, true);
    assert.equal(cancelReadCalls, 1, '外部取消严禁重试');

    // 3h) health 响应体同样受超时保护
    const healthHangClient = createIpcClient({
      dataDir: tmpDir,
      lazyStart: false,
      connectTimeoutMs: 30,
      fetchImpl: async (_url, opts) => ({
        status: 200,
        ok: true,
        json: () =>
          new Promise((_resolve, reject) => {
            opts.signal.addEventListener('abort', () => reject(new Error('health-body-timeout')), { once: true });
          }),
      }),
    });
    const hRes = await healthHangClient.health();
    assert.equal(hRes.ok, false);
    assert.equal(hRes.error.code, ERROR_CODES.SIDECAR_OFFLINE);

    // 3i) P1-5：HTTP 409 响应体挂起超时 / SyntaxError / 网络中断均保留 STALE_CONTROL / refresh 与 writeDispatched:true
    for (const mode of ['timeout', 'syntax', 'network']) {
      let fetches = 0;
      const c409 = createIpcClient({
        dataDir: tmpDir,
        lazyStart: false,
        callTimeoutMs: 35,
        fetchImpl: async (_url, opts) => {
          fetches += 1;
          return {
            status: 409,
            ok: false,
            json: () => {
              if (mode === 'timeout') {
                return new Promise((_resolve, reject) => {
                  opts.signal.addEventListener('abort', () => reject(new Error('409-hang')), { once: true });
                });
              }
              if (mode === 'syntax') {
                return Promise.reject(new SyntaxError('bad json'));
              }
              return Promise.reject(new TypeError('terminated'));
            },
          };
        },
      });
      const r = await c409.callWithMeta({
        actor,
        op: 'dispatch',
        input: { requestId: `req-409-${mode}`, projectId: 'dev', profile: 'gpt-expert', prompt: 'hi' },
      });
      assert.equal(r.writeDispatched, true, `409-${mode} writeDispatched 必须为 true`);
      assert.equal(r.result.ok, false);
      assert.equal(r.result.error.code, ERROR_CODES.STALE_CONTROL, `409-${mode} 必须保留 STALE_CONTROL`);
      assert.equal(r.result.error.next, 'refresh', `409-${mode} next 必须为 refresh`);
      assert.equal(fetches, 1, `写操作 409-${mode} 严禁重试`);
    }

    // 3j) P1-5：普通只读响应体网络中断重试 1 次；JSON SyntaxError 与 reconcile 不重试
    let netRetryCount = 0;
    const bodyNetClient = createIpcClient({
      dataDir: tmpDir,
      lazyStart: false,
      fetchImpl: async () => {
        netRetryCount += 1;
        if (netRetryCount === 1) {
          return { status: 200, ok: true, json: () => Promise.reject(new TypeError('socket terminated')) };
        }
        return { status: 200, ok: true, json: async () => ({ ok: true, data: { runId: 'r-ok', status: 'completed' } }) };
      },
    });
    const bnRes = await bodyNetClient.callWithMeta({ actor, op: 'query', input: { view: 'status', runId: 'r-ok' } });
    assert.equal(bnRes.result.ok, true);
    assert.equal(netRetryCount, 2, '普通只读响应体网络中断应单次重试');

    let syntaxCount = 0;
    const bodySyntaxClient = createIpcClient({
      dataDir: tmpDir,
      lazyStart: false,
      fetchImpl: async () => {
        syntaxCount += 1;
        return { status: 200, ok: true, json: () => Promise.reject(new SyntaxError('Unexpected token <')) };
      },
    });
    const bsRes = await bodySyntaxClient.callWithMeta({ actor, op: 'query', input: { view: 'status', runId: 'r-bad' } });
    assert.equal(bsRes.result.ok, false);
    assert.equal(syntaxCount, 1, 'JSON SyntaxError 严禁重试');

    let reconcileNetCount = 0;
    const reconcileNetClient = createIpcClient({
      dataDir: tmpDir,
      lazyStart: false,
      fetchImpl: async () => {
        reconcileNetCount += 1;
        return { status: 200, ok: true, json: () => Promise.reject(new TypeError('reset mid-body')) };
      },
    });
    await reconcileNetClient.callWithMeta({ actor, op: 'query', input: { view: 'reconcile', runId: 'r-rec' } });
    assert.equal(reconcileNetCount, 1, 'reconcile 读体网络中断严禁重试');

    // 3k) 描述符短缓存复用：只读命中缓存、useCache:false 与写操作绕过缓存
    const origOpenSync = fs.openSync;
    let descOpens = 0;
    const spyOpen = (p, ...rest) => {
      if (String(p).toLowerCase().endsWith('sidecar-ipc.json')) descOpens += 1;
      return origOpenSync.call(fs, p, ...rest);
    };
    const cacheClient = createIpcClient({
      dataDir: tmpDir,
      lazyStart: false,
      fetchImpl: async () => ({
        status: 200,
        ok: true,
        json: async () => ({ ok: true, data: { runId: 'r-cache', status: 'running' } }),
      }),
    });
    fs.openSync = spyOpen;
    try {
      await cacheClient.callWithMeta(
        { actor, op: 'query', input: { view: 'status', runId: 'r-cache' } },
        { useCache: true, deadlineMs: performance.now() + 5000 },
      );
      const firstOpens = descOpens;
      assert.equal(firstOpens, 1);
      await cacheClient.callWithMeta(
        { actor, op: 'query', input: { view: 'status', runId: 'r-cache' } },
        { useCache: true },
      );
      assert.equal(descOpens, firstOpens, '普通只读轮询应复用 ctimeMs 短缓存');
      await cacheClient.callWithMeta(
        { actor, op: 'query', input: { view: 'status', runId: 'r-cache' } },
        { useCache: false },
      );
      assert.ok(descOpens > firstOpens, 'useCache:false 终核必须绕过描述符缓存');
      const afterFinalOpens = descOpens;
      await cacheClient.callWithMeta({
        actor,
        op: 'dispatch',
        input: { requestId: 'req-cache-write', projectId: 'dev', profile: 'gpt-expert', prompt: 'hi' },
      });
      assert.ok(descOpens > afterFinalOpens, '写操作必须绕过描述符缓存');
    } finally {
      fs.openSync = origOpenSync;
    }

    // 3l) 写前取消（writeDispatched:false, fetchCount:0）与写中取消（隔离外部 abort 等写完成）
    let midWriteDone = false;
    let midWriteFetches = 0;
    const preCancelCtl = new AbortController();
    preCancelCtl.abort();
    const midCancelCtl = new AbortController();
    const writeCancelClient = createIpcClient({
      dataDir: tmpDir,
      lazyStart: false,
      fetchImpl: async () => {
        midWriteFetches += 1;
        await new Promise((r) => setTimeout(r, 15));
        midCancelCtl.abort();
        await new Promise((r) => setTimeout(r, 15));
        midWriteDone = true;
        return {
          status: 200,
          ok: true,
          json: async () => ({
            ok: true,
            data: { runId: 'r-mid', requestId: 'req-mid', projectId: 'dev', purpose: 'research', adapter: 'codex-gpt', profile: 'gpt-expert', isolation: null, title: 't', status: 'running', threadId: null },
          }),
        };
      },
    });
    const preRes = await writeCancelClient.callWithMeta(
      { actor, op: 'dispatch', input: { requestId: 'req-pre', projectId: 'dev', profile: 'gpt-expert', prompt: 'hi' } },
      { signal: preCancelCtl.signal, respectExternalAbort: false },
    );
    assert.equal(preRes.writeDispatched, false);
    assert.equal(preRes.aborted, true);
    assert.equal(midWriteFetches, 0, '写前取消必须零 fetch');

    const midRes = await writeCancelClient.callWithMeta(
      { actor, op: 'dispatch', input: { requestId: 'req-mid', projectId: 'dev', profile: 'gpt-expert', prompt: 'hi' } },
      { signal: midCancelCtl.signal, respectExternalAbort: false, suppressRetry: true },
    );
    assert.equal(midWriteDone, true, '写中取消不得中止已派发写入');
    assert.equal(midRes.writeDispatched, true);
    assert.equal(midRes.result.ok, true);
    assert.equal(midWriteFetches, 1, '写后严禁重试');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('4. v3.0 MCP 无条件暴露 overseer_wait 与 overseer_submit_wait，5 态结果 Schema 零 authState/unverified/waitScript', async () => {
  const server = createMcpServer({
    host: { pluginRoot: REPO_ROOT, pluginData: '', isWorkerEnv: false },
    ipc: { async call() { return { ok: true, data: {} }; } },
    readBoard: async () => '<html></html>',
  });
  await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {} },
  });
  const listResp = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const names = listResp.result.tools.map((t) => t.name);
  assert.equal(names.length, 10);
  assert.equal(names.includes('overseer_wait'), true);
  assert.equal(names.includes('overseer_submit_wait'), true);

  for (const schema of [WAIT_RESULT_SCHEMA, SUBMIT_WAIT_RESULT_SCHEMA]) {
    const dataProps = schema.oneOf[0].properties.data.properties;
    const itemProps = dataProps.items.items.properties;
    assert.equal(Object.hasOwn(itemProps, 'authState'), false, 'v3.0 items 不得再包含 authState');
    assert.equal(Object.hasOwn(dataProps, 'waitScriptPath'), false, 'v3.0 data 不得再包含 waitScriptPath');
    assert.equal(Object.hasOwn(dataProps, 'waitScriptHint'), false, 'v3.0 data 不得再包含 waitScriptHint');
    assert.equal(Object.hasOwn(dataProps.counts.properties, 'unverified'), false, 'v3.0 counts 不得再包含 unverified');
    assert.deepEqual(itemProps.state.enum, ['pending', 'settled', 'awaiting_human', 'superseded', 'error']);
  }
});

test('5. L1 plugin-install.mjs：严格校核 mcp_config.json 顶层 timeoutSeconds===660 与 tools 封闭结构', () => {
  const tmpHome = mkTmp('ovsr-wait-l1-home-');
  const tmpRepo = mkTmp('ovsr-wait-l1-repo-');
  const installed = path.join(tmpHome, '.gemini', 'config', 'plugins', 'agy-overseer');
  try {
    const writeFile = (root, rel, content) => {
      const full = path.join(root, ...rel.split('/'));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    };
    const validMcpCfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin', 'mcp_config.json'), 'utf8'));
    writeFile(installed, 'plugin.json', JSON.stringify({ name: 'agy-overseer', version: OVERSEER_VERSION }));
    writeFile(installed, 'mcp_config.json', JSON.stringify(validMcpCfg));
    writeFile(installed, 'rules/AGENTS.md', '# rule\n');
    writeFile(installed, 'skills/overseer/SKILL.md', '# skill\n');
    writeFile(installed, 'skills/overseer/workers-config.md', '# workers config\n');
    writeFile(installed, 'dist/board.html', '<html></html>');
    writeFile(installed, 'runtime/run-mcp.mjs', '// mcp\n');
    writeFile(installed, 'runtime/run-sidecar.mjs', '// sc\n');

    assert.equal(verifyInstall({ repoRoot: tmpRepo, userHome: tmpHome, expectedVersion: OVERSEER_VERSION }).ok, true);

    const mutateAndAssertReject = (label, mutateFn) => {
      const cfg = structuredClone(validMcpCfg);
      mutateFn(cfg);
      writeFile(installed, 'mcp_config.json', JSON.stringify(cfg));
      assert.throws(
        () => verifyInstall({ repoRoot: tmpRepo, userHome: tmpHome, expectedVersion: OVERSEER_VERSION }),
        (err) => err?.code === 'INSTALLED_INVALID',
        `应拒绝非法 mcp_config.json：${label}`,
      );
    };
    mutateAndAssertReject('缺失 timeoutSeconds', (c) => { delete c.mcpServers.overseer.timeoutSeconds; });
    mutateAndAssertReject('错误 timeoutSeconds', (c) => { c.mcpServers.overseer.timeoutSeconds = 600; });
    mutateAndAssertReject('tools.overseer_wait 内置 timeoutSeconds', (c) => { c.mcpServers.overseer.tools.overseer_wait.timeoutSeconds = 660; });
    mutateAndAssertReject('overseer_submit_wait 设 eager:true', (c) => { c.mcpServers.overseer.tools.overseer_submit_wait.eager = true; });
    mutateAndAssertReject('overseer_wait 设 eager:true', (c) => { c.mcpServers.overseer.tools.overseer_wait.eager = true; });
    mutateAndAssertReject('tools 包含多余工具', (c) => { c.mcpServers.overseer.tools.overseer_dispatch = { background: 'always' }; });
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('6. v3.0 advisories 封闭 Schema、已删 worktreeCheck/worktreeForProjectId/worktreeCoord 断言及 ipc-client 透传', async () => {
  // 6a) advisories 输出 Schema 封闭至 { code, projectIds } 与固定枚举
  for (const schema of [WAIT_RESULT_SCHEMA, SUBMIT_WAIT_RESULT_SCHEMA]) {
    const advItems = schema.oneOf[0].properties.data.properties.advisories.items;
    assert.equal(advItems.additionalProperties, false);
    assert.deepEqual(advItems.required, ['code', 'projectIds']);
    assert.deepEqual(advItems.properties.code.enum, ['active_case_overlap', 'worktree_buffer_full']);
  }

  // 6b) v3.0 已删除 worktreeCheck 与 worktreeForProjectId；submit_wait 严格 6 分支且拒绝 worktreeCheck
  const submitDef = WAIT_TOOL_DEFS.find((def) => def.name === 'overseer_submit_wait');
  assert.ok(submitDef, 'WAIT_TOOL_DEFS 应包含 overseer_submit_wait');
  assert.equal(submitDef.inputSchema.oneOf.length, 6);
  for (const branch of submitDef.inputSchema.oneOf) {
    assert.equal(Object.hasOwn(branch.properties, 'worktreeCheck'), false);
    assert.equal(Object.hasOwn(branch.properties, 'worktreeCoord'), false);
    assert.equal(Object.hasOwn(branch.properties, 'ifHolderUnavailable'), false);
  }
  assert.throws(
    () => parseSubmitWaitInput({
      requestId: 'd7-sw-1',
      projectId: 'proj-1',
      profile: 'worker',
      purpose: 'research',
      isolation: 'direct',
      sourceRunId: 'old-wt-1',
      sourceMode: 'changes',
      worktreeCheck: true,
      prompt: '已移除字段应被拒',
    }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );

  // 6c) v3.0 ipc-client 原样透传 sessionRoot 与结构化错误字段，异版 Sidecar 阻断写入（零 fetch）
  const tmpDir = mkTmp('ovsr-wait-coord-');
  try {
    const descPath = path.join(tmpDir, 'sidecar-ipc.json');
    const actor = { subject: 'desktop:1', conversationId: '1' };

    fs.writeFileSync(
      descPath,
      JSON.stringify({
        ipcMajor: IPC_MAJOR,
        features: [...IPC_FEATURES],
        version: OVERSEER_VERSION,
        instanceId: 'i-v3',
        port: 43312,
      }),
      'utf8',
    );
    const sentNew = [];
    const newClient = createIpcClient({
      dataDir: tmpDir,
      lazyStart: false,
      takeoverTimeoutMs: 200,
      fetchImpl: async (url, opts) => {
        if (url.endsWith('/v1/health')) {
          return {
            status: 200,
            ok: true,
            async text() {
              return JSON.stringify({
                v: 1,
                version: '2.5.0',
                instanceId: 'i-old-250',
                ready: true,
                draining: false,
                activeRuns: 1,
                activeSalons: 0,
              });
            },
          };
        }
        const body = JSON.parse(opts.body);
        sentNew.push(body);
        return {
          status: 200,
          ok: true,
          async json() {
            return {
              ok: false,
              error: {
                code: ERROR_CODES.WORKSPACE_REQUIRED,
                message: 'missing root',
                reason: 'no_session_root',
                alternatives: ['projectPath'],
                next: 'none',
              },
            };
          },
        };
      },
    });
    const newQ = await newClient.call({
      actor,
      op: 'query',
      input: { view: 'projects', includeActivity: true },
      sessionRoot: 'W:\\dev\\repo',
    });
    assert.equal(sentNew.length, 1);
    assert.equal(sentNew[0].sessionRoot, 'W:\\dev\\repo');
    assert.deepEqual(sentNew[0].input, { view: 'projects', includeActivity: true });
    assert.equal(newQ.ok, false);
    assert.equal(newQ.error.code, ERROR_CODES.WORKSPACE_REQUIRED);
    assert.equal(newQ.error.reason, 'no_session_root');
    assert.deepEqual(newQ.error.alternatives, ['projectPath']);

    const newD = await newClient.callWithMeta({
      actor,
      op: 'dispatch',
      input: { requestId: 'd-v3-1', projectId: 'dev', profile: 'gpt-expert', prompt: 'hi' },
      sessionRoot: 'W:\\dev\\repo',
    });
    assert.equal(sentNew.length, 2);
    assert.equal(newD.writeDispatched, true);
    assert.equal(sentNew[1].sessionRoot, 'W:\\dev\\repo');

    // 旧版 v2.6 忙态拒透传 /v1/call（抛 ContractError(BUSY)，零 /v1/call fetch）
    fs.writeFileSync(
      descPath,
      JSON.stringify({
        v: 1,
        version: '2.5.0',
        instanceId: 'i-old-250',
        pid: process.pid,
        port: 43310,
        startedAt: 1,
        token: 't1',
      }),
      'utf8',
    );
    await assert.rejects(
      () => newClient.callWithMeta({
        actor,
        op: 'dispatch',
        input: { requestId: 'd-v3-old', projectId: 'dev', profile: 'gpt-expert', prompt: 'hi' },
      }),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.BUSY,
    );
    assert.equal(sentNew.length, 2, '旧版 v2.6 忙态不得向 /v1/call 发起 fetch');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('14. 回归 B3：parseSubmitWaitInput 默认延后路由校验时保留 ephemeral: false', () => {
  const parsed = parseSubmitWaitInput({
    requestId: 'sw-eph-false-1',
    profile: 'worker',
    prompt: '测试透传 ephemeral: false',
    ephemeral: false,
  });
  assert.equal(parsed.targetOp, 'dispatch');
  assert.equal(parsed.innerInput.ephemeral, false);
  assert.equal('ephemeral' in parsed.innerInput, true);
});

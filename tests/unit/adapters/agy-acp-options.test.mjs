// AGY ACP 配置回读、权限控制、Preview 裁剪、图片加载、resolveAgyExe 重定位与 ovsr-peer 窄放行单测（零真实 child_process）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { resolveAgyExe } from '../../../src/adapters/agy-acp.mjs';
import { createWorktreeManager } from '../../../src/adapters/worktrees.mjs';
import { withTempDir } from '../../support/env.mjs';
import { PNG, createAcpHarness, directSpec, implementationSpec } from './_agy-fixture.mjs';

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = str.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

test('1. best-effort 配置回读披露与脏基线提示（无 config_mismatch/out_of_scope/missing_after_image 自动告警）', async (t) => {
  const tmpDir = withTempDir(t, 'agy-acp-readback-');
  const h1 = createAcpHarness(tmpDir, {
    server: {
      dropReadback: true,
      onPrompt(msg, io) {
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '无回读完成' } } } });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      },
    },
    rpcTimeoutMs: 100,
  });
  const out1 = await h1.run(implementationSpec(tmpDir, 'run-readback'));
  assert.equal(out1.status, 'completed');
  assert.equal(out1.binding.requested.thoughtLevel, 'high');
  assert.ok(out1.binding.observed);

  const h2 = createAcpHarness(tmpDir, {
    server: {
      initial: { thought: 'medium' },
      overrideReadback: { thought_level: 'medium' },
      onPrompt(msg, io) {
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '偏差披露完成' } } } });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      },
    },
    rpcTimeoutMs: 100,
  });
  const out2 = await h2.run(implementationSpec(tmpDir, 'run-readback-downgrade'));
  assert.equal(out2.status, 'completed');
  assert.equal(out2.binding.requested.thoughtLevel, 'high');
  assert.equal(out2.binding.observed.thoughtLevel, 'medium');

  const beforeImage = path.join(tmpDir, 'before.png');
  fs.writeFileSync(beforeImage, PNG);
  const hWarn = createAcpHarness(tmpDir, {
    server: {
      onPrompt(msg, io) {
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '实现完成。' } } } });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      },
    },
    worktreeOpts: { dirtyScopedFiles: ['src/app.mjs', 'src/very-long-hidden-path.mjs'], outOfScope: ['README.md'] },
  });
  const spec = implementationSpec(tmpDir, 'run-warnings');
  spec.images = [{ assetId: 'before-1', mimeType: 'image/png', absPath: beforeImage }];
  const wOut = await hWarn.run(spec);
  assert.equal(wOut.status, 'completed');
  assert.deepEqual(wOut.result.outOfScope, ['README.md']);
  assert.deepEqual(wOut.result.warnings, ['dirty_baseline']);
  const dirtyNotices = hWarn.recorder.progresses.filter((item) => item.kind === 'notice' && item.message.includes('脏基线'));
  assert.equal(dirtyNotices.length, 1);
  assert.equal(dirtyNotices[0].message.includes('very-long-hidden-path.mjs'), false);
  assert.equal(wOut.result.evidence.find((e) => e.kind === 'before').label, '输入图片 before-1');
});

test('2. 无头模式权限请求统一取消矩阵（含 worktree/direct 与 hangOnCancel 强停）', async (t) => {
  async function runCase({ mode, options, hangOnCancel = false }) {
    const tmpDir = withTempDir(t, `agy-acp-perm-${mode}-`);
    let permissionResult = null;
    let requestSent = false;
    const harness = createAcpHarness(tmpDir, {
      server: {
        sessionId: 'sess-permission',
        onPrompt(_msg, io, state) {
          io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '分析结论。' } } } });
          setImmediate(() => {
            requestSent = true;
            io.sendToAdapter({ jsonrpc: '2.0', id: 900, method: 'session/request_permission', params: { sessionId: state.sessionId, options } });
          });
        },
      },
      onClientMsg(msg, io, { server }) {
        if (!msg.method && msg.id === 900) {
          permissionResult = msg.result?.outcome;
          return;
        }
        if (hangOnCancel && (msg.method === 'session/cancel' || msg.method === 'session/close')) {
          if (msg.method === 'session/cancel') server.state.cancelCount += 1;
          return;
        }
        server.handler(msg, io);
      },
      procOpts: hangOnCancel ? { autoEndOnStdinEnd: false, autoEndOnStdinClose: false } : undefined,
      rpcTimeoutMs: 500,
      cancelGraceMs: hangOnCancel ? 50 : 200,
      closeGraceMs: hangOnCancel ? 50 : 200,
      totalStopBudgetMs: hangOnCancel ? 260 : 800,
    });
    const out = await harness.run(mode === 'worktree' ? implementationSpec(tmpDir, 'run-perm-wt') : directSpec(tmpDir, 'run-perm-direct'));
    assert.equal(requestSent, true);
    assert.deepEqual(permissionResult, { outcome: 'cancelled' });
    assert.ok(out.result.warnings.includes('interaction_unavailable'));
    if (hangOnCancel) {
      assert.equal(out.status, 'unknown');
      assert.equal(out.reason, 'forced_stop');
    } else {
      assert.equal(harness.server.state.cancelCount, 1);
      assert.equal(out.status, 'blocked');
      assert.equal(out.reason, 'interaction_unavailable');
    }
  }

  await runCase({ mode: 'worktree', options: [{ kind: 'reject_once', optionId: 'deny-once' }] });
  await runCase({ mode: 'direct', options: [{ kind: 'reject_once', optionId: 'deny-once' }] });
  await runCase({ mode: 'worktree', options: [{ kind: 'reject_once', optionId: '   ' }] });
  await runCase({ mode: 'direct', options: [{ kind: 'allow_once', optionId: 'allow-once' }] });
  await runCase({ mode: 'direct', options: [{ kind: 'allow_once', optionId: 'allow-once' }], hangOnCancel: true });
});

test('3. 跨会话 session/update 忽略、运行期配置仅更新 observed 与非字符串文本忽略', async (t) => {
  const cases = [
    { name: 'thought', params: { sessionId: 'sess-test', update: { sessionUpdate: 'config_option_update', configOptions: [{ id: 'thought_level', currentValue: 'low' }] } }, expectedThought: 'low' },
    { name: 'mode', params: { sessionId: 'sess-test', update: { sessionUpdate: 'config_option_update', mode: 'plan' } }, expectedMode: 'plan' },
    { name: 'sandbox-option', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' }, configOptions: [{ id: 'sandbox', currentValue: false }] } } },
    { name: 'cross-session-ignored', params: { sessionId: 'sess-other', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '跨会话污染文本' }, mode: 'plan', sandbox: false } }, expectedMode: 'auto' },
    { name: 'non-string-text-ignored', params: { sessionId: 'sess-test', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 12345 } } } },
  ];
  for (const entry of cases) {
    const tmpDir = withTempDir(t, `agy-acp-rt-${entry.name}-`);
    const harness = createAcpHarness(tmpDir, {
      server: {
        sessionId: 'sess-test',
        onPrompt(msg, io) {
          setImmediate(() => {
            io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: entry.params });
            io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-test', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '正常文本' } } } });
            io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          });
        },
      },
      rpcTimeoutMs: 300,
    });
    const out = await harness.run(implementationSpec(tmpDir, `run-${entry.name}`));
    assert.equal(out.status, 'completed', entry.name);
    if (entry.expectedThought) assert.equal(out.binding.observed.thoughtLevel, entry.expectedThought, entry.name);
    if (entry.expectedMode) assert.equal(out.binding.observed.mode, entry.expectedMode, entry.name);
    if (entry.name === 'cross-session-ignored' || entry.name === 'non-string-text-ignored') {
      assert.equal(fs.readFileSync(out.result.reportPath, 'utf8'), '正常文本');
    }
  }
});

test('4. buildAcpPreview：工具后终稿、超 64 工具、尾随工具、长短文与 UTF-16 代理对边界', async (t) => {
  const tmpDir = withTempDir(t, 'agy-acp-preview-');
  async function runUpdates({ mode, runId, updates }) {
    const harness = createAcpHarness(tmpDir, {
      server: {
        sessionId: 'sess-prev',
        onPrompt(msg, io) {
          for (const upd of updates) io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: upd });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        },
      },
    });
    const outcome = await harness.run(mode === 'worktree' ? implementationSpec(tmpDir, runId) : directSpec(tmpDir, runId));
    const reportText = outcome.result?.reportPath ? fs.readFileSync(outcome.result.reportPath, 'utf8') : null;
    return { outcome, reportText };
  }

  for (const mode of ['direct', 'worktree']) {
    const { outcome, reportText } = await runUpdates({
      mode,
      runId: `run-prev-basic-${mode}`,
      updates: [
        { sessionId: 'sess-prev', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '接下来更新 SQLite 索引并检查测试。' } } },
        { sessionId: 'sess-prev', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'edit store', status: 'running' } },
        { sessionId: 'sess-prev', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' } },
        { sessionId: 'sess-prev', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已完' } } },
        { sessionId: 'sess-prev', update: { sessionUpdate: 'tool_call' } },
        { sessionId: 'sess-prev', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '思考中' } } },
        { sessionId: 'sess-other', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-other', title: 'other', status: 'running' } },
        { sessionId: 'sess-prev', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '成改动，全部 6 组单测通过。' } } },
      ],
    });
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.result.preview, '已完成改动，全部 6 组单测通过。');
    assert.ok(reportText.includes('接下来更新 SQLite') && reportText.includes('已完成改动，全部 6 组单测通过。'));
  }

  const manyToolUpdates = [{ sessionId: 'sess-prev', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一轮计划。' } } }];
  for (let i = 0; i < 70; i += 1) {
    manyToolUpdates.push({ sessionId: 'sess-prev', update: { sessionUpdate: 'tool_call', toolCallId: `tc-many-${i}`, title: `step-${i}`, status: 'completed' } });
    if (i === 30) manyToolUpdates.push({ sessionId: 'sess-prev', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '中间过渡说明。' } } });
  }
  manyToolUpdates.push({ sessionId: 'sess-prev', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '最终收口结论。' } } });
  const multiTool = await runUpdates({ mode: 'direct', runId: 'run-prev-70tools', updates: manyToolUpdates });
  assert.equal(multiTool.outcome.result.preview, '最终收口结论。');
  assert.equal(multiTool.outcome.result.toolEvents.length, 64);

  const trailingShort = await runUpdates({
    mode: 'direct',
    runId: 'run-prev-trail-short',
    updates: [
      { sessionId: 'sess-prev', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '先输出结论再清理临时文件。' } } },
      { sessionId: 'sess-prev', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-tail', title: 'cleanup', status: 'completed' } },
    ],
  });
  assert.equal(trailingShort.outcome.result.preview, '[报告尾摘] 先输出结论再清理临时文件。');
  assert.equal(trailingShort.outcome.result.preview.includes('…'), false);

  const singleShort = await runUpdates({ mode: 'direct', runId: 'run-prev-single', updates: [{ sessionId: 'sess-prev', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '单段简短回复。' } } }] });
  assert.equal(singleShort.outcome.result.preview, '单段简短回复。');

  const multiParaShort = await runUpdates({ mode: 'direct', runId: 'run-prev-multi', updates: [{ sessionId: 'sess-prev', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一段背景。\r\n  \r\n第二段最终结论。' } } }] });
  assert.equal(multiParaShort.outcome.result.preview, '[报告尾摘] 第一段背景。 第二段最终结论。');
  assert.equal(multiParaShort.outcome.result.preview.includes('…'), false);

  const longNoTool = await runUpdates({ mode: 'worktree', runId: 'run-prev-long', updates: [{ sessionId: 'sess-prev', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `开头背景段落。${'过程细节'.repeat(80)}结尾核心结论MARKER` } } }] });
  assert.ok(longNoTool.outcome.result.preview.startsWith('[报告尾摘] …'));
  assert.ok(longNoTool.outcome.result.preview.includes('结尾核心结论MARKER'));
  assert.ok(longNoTool.outcome.result.preview.length <= 180);

  const postSurrogate = await runUpdates({
    mode: 'direct',
    runId: 'run-prev-surr-end',
    updates: [
      { sessionId: 'sess-prev', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-s', title: 'run', status: 'completed' } },
      { sessionId: 'sess-prev', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${'a'.repeat(178)}🚀TAIL` } } },
    ],
  });
  assert.ok(postSurrogate.outcome.result.preview.length <= 180);
  assert.equal(hasLoneSurrogate(postSurrogate.outcome.result.preview), false);
  assert.equal(postSurrogate.outcome.result.preview, `${'a'.repeat(178)}…`);

  const tailSurrogate = await runUpdates({
    mode: 'direct',
    runId: 'run-prev-surr-start',
    updates: [{ sessionId: 'sess-prev', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${'p'.repeat(20)}🚀${'z'.repeat(171)}` } } }],
  });
  assert.ok(tailSurrogate.outcome.result.preview.length <= 180);
  assert.equal(hasLoneSurrogate(tailSurrogate.outcome.result.preview), false);
  assert.equal(tailSurrogate.outcome.result.preview, `[报告尾摘] …${'z'.repeat(171)}`);

  const wtEmptyText = await runUpdates({ mode: 'worktree', runId: 'run-prev-wt-empty', updates: [] });
  assert.equal(wtEmptyText.outcome.status, 'completed');
  assert.equal(wtEmptyText.outcome.result.preview, '改 1 / 增 0 / 删 0 个文件');
  const directEmptyText = await runUpdates({ mode: 'direct', runId: 'run-prev-dir-empty', updates: [] });
  assert.equal(directEmptyText.outcome.status, 'unknown');
  assert.equal(directEmptyText.outcome.reason, 'missing_report');
});

test('5. resolveAgyExe 存在性失效重定位与硬链接/外部/相对图片加载校验', async (t) => {
  const tmpDir = withTempDir(t, 'agy-acp-exe-img-');
  const origEnvExe = process.env.AGY_EXE;
  const exe1 = path.join(tmpDir, 'fake-agy-1.exe');
  const exe2 = path.join(tmpDir, 'fake-agy-2.exe');
  fs.writeFileSync(exe1, 'bin1', 'utf8');
  fs.writeFileSync(exe2, 'bin2', 'utf8');
  try {
    process.env.AGY_EXE = exe1;
    const [r1a, r1b] = await Promise.all([resolveAgyExe(), resolveAgyExe()]);
    assert.equal(r1a, exe1);
    assert.equal(r1b, exe1);
    fs.rmSync(exe1, { force: true });
    process.env.AGY_EXE = exe2;
    assert.equal(await resolveAgyExe(), exe2);
  } finally {
    if (origEnvExe === undefined) delete process.env.AGY_EXE;
    else process.env.AGY_EXE = origEnvExe;
  }

  const wtDir = path.join(tmpDir, 'wt');
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(wtDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  const addedTarget = path.join(tmpDir, 'outside-added.txt');
  const addedInWt = path.join(wtDir, 'added.txt');
  const imgTarget = path.join(tmpDir, 'outside-after.png');
  const afterInWt = path.join(wtDir, 'after.png');
  const okAfterInWt = path.join(wtDir, 'ok-after.png');
  const inputImg = path.join(tmpDir, 'input.png');
  const inputImgAlias = path.join(tmpDir, 'input-alias.png');
  fs.writeFileSync(addedTarget, 'secret', 'utf8');
  fs.writeFileSync(imgTarget, PNG);
  fs.writeFileSync(okAfterInWt, PNG);
  fs.writeFileSync(inputImg, PNG);

  let realHardLinks = false;
  try {
    fs.linkSync(addedTarget, addedInWt);
    fs.linkSync(imgTarget, afterInWt);
    fs.linkSync(inputImg, inputImgAlias);
    realHardLinks = true;
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EXDEV') {
      fs.writeFileSync(addedInWt, 'secret', 'utf8');
      fs.writeFileSync(afterInWt, PNG);
    } else {
      throw err;
    }
  }

  const manager = createWorktreeManager({ baseTempDir: tmpDir, execGit: async () => ({ exitCode: 0, stdout: '', stderr: '' }) });
  const mockPaths = new Set([addedInWt, afterInWt, inputImg].map((p) => path.win32.resolve(p).toLowerCase()));
  const origLstat = fs.lstatSync;
  const runWithHardLink = async (fn) => {
    if (realHardLinks) return fn();
    const lstatMock = t.mock.method(fs, 'lstatSync', (p, ...rest) => {
      const st = origLstat.call(fs, p, ...rest);
      if (mockPaths.has(path.win32.resolve(String(p)).toLowerCase())) {
        return { dev: st.dev, ino: st.ino, nlink: typeof st.nlink === 'bigint' ? 2n : 2, size: st.size, isFile: () => st.isFile(), isDirectory: () => st.isDirectory(), isSymbolicLink: () => st.isSymbolicLink() };
      }
      return st;
    });
    try { return await fn(); } finally { lstatMock.mock.restore(); }
  };

  await runWithHardLink(async () => {
    const frozen = await manager.freezeArtifacts({ runId: 'run-hl-after', runsDir, worktreePath: wtDir, changes: { changed: ['after.png', 'ok-after.png'], added: ['added.txt'], deleted: [], outOfScope: [], rawDiff: '' } });
    assert.equal(frozen.addedFiles.length, 1);
    assert.equal(frozen.afterEvidences.length, 2);
    const hlSpec = implementationSpec(tmpDir, 'run-img-hl');
    hlSpec.images = [{ assetId: 'hl-1', mimeType: 'image/png', absPath: inputImg }];
    assert.notEqual((await createAcpHarness(tmpDir).run(hlSpec)).reason, 'invalid_image');
  });

  const badMagicImg = path.join(tmpDir, 'not-an-image.png');
  fs.writeFileSync(badMagicImg, Buffer.from('not-a-png'), 'utf8');
  const badSpec = implementationSpec(tmpDir, 'run-img-bad-magic');
  badSpec.images = [{ assetId: 'bad-1', mimeType: 'image/png', absPath: badMagicImg }];
  const badOut = await createAcpHarness(tmpDir).run(badSpec);
  assert.equal(badOut.status, 'blocked');
  assert.equal(badOut.reason, 'invalid_image');

  const outsideDir = withTempDir(t, 'agy-acp-outside-img-');
  const outsideImg = path.join(outsideDir, 'ext.png');
  fs.writeFileSync(outsideImg, PNG);
  fs.writeFileSync(path.join(tmpDir, 'rel-local.png'), PNG);
  const hMulti = createAcpHarness(tmpDir, {
    server: {
      onPrompt(msg, io) {
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '图片已读取' } } } });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      },
    },
  });
  const multiSpec = directSpec(tmpDir, 'run-img-multi');
  multiSpec.images = [{ assetId: 'ext-1', mimeType: 'image/png', absPath: outsideImg }, { assetId: 'rel-1', mimeType: 'image/png', path: 'rel-local.png' }];
  assert.equal((await hMulti.run(multiSpec)).status, 'completed');
});

test('6. ovsr-peer 窄放行 allow_once（含直带、tool_call 补全、负例 fail-closed、写失败与同批 end_turn）', async (t) => {
  const validPeerMcp = [{ name: 'ovsr-peer', command: process.execPath, args: ['run-mcp.mjs', '--mode=peer', '--peer-port=45123', '--peer-instance-id=inst-test', '--peer-run-id=run-peer-ok', '--peer-token=0123456789abcdef'], env: [] }];
  const validRawInput = { ServerName: 'ovsr-peer', ToolName: 'ask_peer', Arguments: { to: 'beta', question: 'probe ping' } };
  const allowOptions = [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }];

  async function runPermScenario({ runId, mcpServers = validPeerMcp, preloadToolCall = false, toolCall, options = allowOptions, failApproveWrite = false }) {
    const tmpDir = withTempDir(t, `agy-acp-peer-${runId}-`);
    let permReply = null;
    const harness = createAcpHarness(tmpDir, {
      server: {
        sessionId: 'sess-agy-peer',
        onPrompt(msg, io) {
          if (preloadToolCall) {
            io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-agy-peer', update: { sessionUpdate: 'tool_call', toolCallId: 'call-peer-cached', name: 'call_mcp_tool', args: validRawInput, rawInput: validRawInput, title: 'MCP Tool ask_peer', status: 'pending' } } });
          }
          setImmediate(() => {
            io.sendToAdapter({ jsonrpc: '2.0', id: 'jetski-acp-front:2', method: 'session/request_permission', params: { sessionId: 'sess-agy-peer', toolCall, options } });
          });
          setTimeout(() => {
            if (!failApproveWrite && permReply?.result?.outcome?.outcome === 'selected') {
              io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-agy-peer', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '求助完成并总结。' } } } });
              io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
            }
          }, 30);
        },
      },
      onClientMsg(msg, io, { server }) {
        if (!msg.method && msg.id === 'jetski-acp-front:2') { permReply = msg; return; }
        server.handler(msg, io);
      },
      onSpawn(_opts, { job }) {
        if (!failApproveWrite) return;
        const origWrite = job.child.stdin.write.bind(job.child.stdin);
        job.child.stdin.write = (chunk, ...rest) => {
          if (String(chunk).includes('"selected"')) throw new Error('broken approve write');
          return origWrite(chunk, ...rest);
        };
      },
      rpcTimeoutMs: 500,
      cancelGraceMs: 120,
      closeGraceMs: 120,
      totalStopBudgetMs: 500,
    });
    const spec = directSpec(tmpDir, runId);
    if (mcpServers !== undefined) spec.mcpServers = mcpServers;
    return { outcome: await harness.run(spec), permReply, progresses: harness.recorder.progresses };
  }

  const okDirect = await runPermScenario({ runId: 'ok-direct', toolCall: { sessionUpdate: 'tool_call', toolCallId: 'call_1', name: 'call_mcp_tool', args: validRawInput, status: 'pending', kind: 'execute', title: 'MCP Tool ask_peer', rawInput: validRawInput } });
  assert.equal(okDirect.outcome.status, 'completed');
  assert.deepEqual(okDirect.permReply?.result?.outcome, { outcome: 'selected', optionId: 'allow' });
  assert.equal(okDirect.outcome.result.warnings.includes('interaction_unavailable'), false);
  assert.ok(okDirect.progresses.some((p) => p.activityText === '已放行轮内求助：ovsr-peer/ask_peer'));

  const okCached = await runPermScenario({ runId: 'ok-cached', preloadToolCall: true, toolCall: { toolCallId: 'call-peer-cached', status: 'pending' } });
  assert.equal(okCached.outcome.status, 'completed');
  assert.deepEqual(okCached.permReply?.result?.outcome, { outcome: 'selected', optionId: 'allow' });

  const uninjected = await runPermScenario({ runId: 'uninjected', mcpServers: [], toolCall: { name: 'call_mcp_tool', args: validRawInput, rawInput: validRawInput } });
  assert.equal(uninjected.outcome.status, 'blocked');
  assert.equal(uninjected.outcome.reason, 'interaction_unavailable');
  assert.deepEqual(uninjected.permReply?.result?.outcome, { outcome: 'cancelled' });

  const alwaysOnly = await runPermScenario({ runId: 'always-only', toolCall: { name: 'call_mcp_tool', args: validRawInput, rawInput: validRawInput }, options: [{ optionId: 'allow-always', kind: 'allow_always' }] });
  assert.equal(alwaysOnly.outcome.status, 'blocked');
  assert.deepEqual(alwaysOnly.permReply?.result?.outcome, { outcome: 'cancelled' });

  const badArgs = await runPermScenario({ runId: 'bad-args', toolCall: { name: 'call_mcp_tool', args: { ServerName: 'ovsr-peer', ToolName: 'ask_peer', Arguments: { to: 'other', question: 'probe ping' } }, rawInput: validRawInput } });
  assert.equal(badArgs.outcome.status, 'blocked');
  assert.deepEqual(badArgs.permReply?.result?.outcome, { outcome: 'cancelled' });

  const writeFail = await runPermScenario({ runId: 'write-fail', failApproveWrite: true, toolCall: { name: 'call_mcp_tool', args: validRawInput, rawInput: validRawInput } });
  assert.equal(writeFail.outcome.status, 'failed');
  assert.equal(writeFail.outcome.reason, 'stdin_error');

  // 同批 stdout 输出 end_turn 响应与合法权限请求 -> 必须取消且不新增 interaction_unavailable
  const batchTmp = withTempDir(t, 'agy-acp-same-batch-');
  const permReplies = [];
  let childStdout = null;
  const batchHarness = createAcpHarness(batchTmp, {
    server: {
      sessionId: 'sess-agy-peer',
      onPrompt(msg, io) {
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-agy-peer', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '任务已完成。' } } } });
        const batch = [
          JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }),
          JSON.stringify({ jsonrpc: '2.0', id: 'jetski-acp-front:late-same-batch', method: 'session/request_permission', params: { sessionId: 'sess-agy-peer', toolCall: { sessionUpdate: 'tool_call', toolCallId: 'call_same_batch_late', name: 'call_mcp_tool', args: validRawInput, rawInput: validRawInput, status: 'pending' }, options: allowOptions } }),
        ].join('\n') + '\n';
        childStdout.write(batch);
      },
    },
    onSpawn(_opts, { job }) { childStdout = job.child.stdout; },
    onClientMsg(msg, io, { server }) {
      if (!msg.method && msg.id === 'jetski-acp-front:late-same-batch') { permReplies.push(msg); return; }
      server.handler(msg, io);
    },
    rpcTimeoutMs: 500,
    cancelGraceMs: 120,
    closeGraceMs: 120,
    totalStopBudgetMs: 500,
  });
  const batchSpec = directSpec(batchTmp, 'same-batch-end-turn');
  batchSpec.mcpServers = validPeerMcp;
  const batchOut = await batchHarness.run(batchSpec);
  assert.equal(batchOut.status, 'completed');
  assert.equal(permReplies.length, 1);
  assert.deepEqual(permReplies[0]?.result?.outcome, { outcome: 'cancelled' });
  assert.equal(batchOut.result.warnings.includes('interaction_unavailable'), false);
});

// Codex GPT 事件与环境单测：终稿抽取、乱序 turn/completed、游离消息防护、Guardian 观测、类型化 serverRequest 与环境变量清洗。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { buildCodexEnv, createCodexGpt, extractTurnText } from '../../../src/adapters/codex-gpt.mjs';
import { sanitizeText } from '../../../src/adapters/codex-gpt-protocol.mjs';
import { closeConnectionAndVerify } from '../../../src/adapters/codex-gpt-session.mjs';
import { withTempDir } from '../../support/env.mjs';
import { createAcpRecorder } from '../../support/fakes/acp-proc.mjs';
import { DEFAULT_CODEX_POLICY, createCodexRpcMock } from '../../support/fakes/codex-rpc.mjs';

test('extractTurnText：仅 commentary / partial_answer 时返回空串，finalAnswer 保留原始缩进换行', () => {
  assert.equal(
    extractTurnText({ outputText: '旧过程文本' }, [{ id: 'm1', type: 'agentMessage', phase: 'commentary', text: '我先看看文件' }]),
    '',
  );
  assert.equal(
    extractTurnText({ outputText: '旧过程文本' }, [{ id: 'p1', type: 'agentMessage', phase: 'partial_answer', text: '半成品片段' }]),
    '',
  );
  assert.equal(
    extractTurnText({}, [{ id: 'f1', type: 'agentMessage', phase: 'finalAnswer', text: '   缩进首行\n正文\n' }]),
    '   缩进首行\n正文\n',
  );
});

test('project/list 兼容 roots[].path、仅 commentary delta 落 empty_output、同轮 turn/steered 记 human_steered', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-codex-ev-reg-');
  const rawIndented = '    indented code block\n\n正文段落\n';
  let seenStartParams = null;
  const out1 = await createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => createCodexRpcMock({
      'project/list': { data: [{ projectId: 'desk-dev', name: 'dev', roots: [{ path: 'D:\\repos' }] }] },
      'thread/start': (params) => {
        seenStartParams = params;
        return { thread: { id: 'thread-roots-1', ...DEFAULT_CODEX_POLICY } };
      },
    }, { threadId: 'thread-roots-1', turnId: 't-roots', completeTurn: true, finalText: rawIndented }),
  }).start({
    runId: 'run-roots-1',
    runsDir: path.join(tmpDir, 'runs'),
    project: { projectId: 'agy-overseer', root: 'D:\\repos\\demo-app', desktopProjectId: 'desk-dev' },
    input: { purpose: 'research', title: 'roots兼容', prompt: '测试' },
  }, createAcpRecorder().ctx).done;
  assert.equal(out1.status, 'completed');
  assert.equal(seenStartParams.projectId, 'desk-dev');
  assert.equal(fs.readFileSync(out1.result.reportPath, 'utf8'), rawIndented);

  const out2 = await createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => createCodexRpcMock({
      'thread/start': { thread: { id: 'thread-comm-1', ...DEFAULT_CODEX_POLICY } },
      'turn/start': (_params, { emit }) => {
        queueMicrotask(() => {
          emit('item/started', { turnId: 't-comm', item: { id: 'c-item', type: 'agentMessage', phase: 'commentary' } });
          emit('item/agentMessage/delta', { turnId: 't-comm', itemId: 'c-item', delta: '我先翻一下源码' });
          emit('turn/completed', { turnId: 't-comm', turn: { id: 't-comm', status: 'completed', items: [] } });
        });
        return { turn: { id: 't-comm' } };
      },
    }, { threadId: 'thread-comm-1' }),
  }).start({
    runId: 'run-comm-1',
    runsDir: path.join(tmpDir, 'runs'),
    project: { projectId: 'dev', root: 'W:\\dev' },
    input: { purpose: 'research', title: '过程消息防护', prompt: '测试' },
  }, createAcpRecorder().ctx).done;
  assert.equal(out2.status, 'unknown');
  assert.equal(out2.reason, 'empty_output');

  const rec3 = createAcpRecorder();
  const out3 = await createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => createCodexRpcMock({
      'thread/start': { thread: { id: 'thread-ext-1', ...DEFAULT_CODEX_POLICY } },
      'turn/start': (_params, { emit }) => {
        queueMicrotask(() => {
          emit('item/completed', { turnId: 't-ext', item: { id: 'u1', type: 'userMessage', clientUserMessageId: 'msg-run-ext-1' } });
          emit('turn/steered', { turnId: 'other-turn', turn: { id: 'other-turn' } });
          emit('turn/steered', { turnId: 't-ext', turn: { id: 't-ext' } });
          emit('turn/completed', {
            turnId: 't-ext',
            turn: {
              id: 't-ext',
              status: 'completed',
              items: [
                { id: 'u2', type: 'userMessage', clientUserMessageId: 'human-extra' },
                { id: 'a1', type: 'agentMessage', phase: 'final_answer', text: '受插话影响回复' },
              ],
            },
          });
        });
        return { turn: { id: 't-ext' } };
      },
    }, { threadId: 'thread-ext-1' }),
  }).start({
    runId: 'run-ext-1',
    runsDir: path.join(tmpDir, 'runs'),
    project: { projectId: 'dev', root: 'W:\\dev' },
    input: { purpose: 'research', title: '插话归属测试', prompt: '测试' },
  }, rec3.ctx).done;
  assert.equal(out3.status, 'completed');
  assert.equal(out3.reason, 'completed');
  assert.deepEqual(out3.result.warnings, ['human_steered']);
  assert.equal(fs.readFileSync(out3.result.reportPath, 'utf8'), '受插话影响回复');
  assert.ok(rec3.progresses.some((p) => p.kind === 'notice' && p.message?.includes('turn/steered')));
});

test('缺失 turnId 游离消息与 partial_answer 不入终稿，滞后 inProgress 补读不覆盖终态', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-codex-stray-');
  let fullReads = 0;
  const out = await createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => createCodexRpcMock({
      'thread/read': (params) => {
        if (params.includeTurns === true) {
          fullReads += 1;
          return { thread: { id: 'thread-stray', turns: [{ id: 't-stray', status: 'inProgress', items: [] }] } };
        }
        return { thread: { id: 'thread-stray', status: 'idle' } };
      },
      'turn/start': (_params, { emit }) => {
        queueMicrotask(() => {
          emit('item/completed', { item: { id: 'stray-msg', type: 'agentMessage', phase: 'final_answer', text: '缺少 turnId 的游离终稿' } });
          emit('item/completed', { turnId: 't-stray', item: { id: 'partial-msg', type: 'agentMessage', phase: 'partial_answer', text: '半成品片段' } });
          emit('turn/completed', { turnId: 't-stray', turn: { id: 't-stray', status: 'completed', items: [] } });
        });
        return { turn: { id: 't-stray' } };
      },
    }, { threadId: 'thread-stray' }),
  }).start({
    runId: 'run-stray',
    runsDir: path.join(tmpDir, 'runs'),
    project: { projectId: 'dev', root: 'W:\\dev' },
    input: { purpose: 'research', title: '游离消息', prompt: '测试' },
  }, createAcpRecorder().ctx).done;
  assert.equal(out.status, 'unknown');
  assert.equal(out.reason, 'empty_output');
  assert.equal(out.result, undefined);
  assert.equal(fullReads, 1);
});

test('turn/completed 先于 turn/start 响应到达：带终稿直接归档不补读，缺终稿做 1 次有界补读确认', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-codex-ooo-');
  const finalText = '   乱序到达的终稿\n\n正文\n';
  let readsDirect = 0;
  const outDirect = await createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => createCodexRpcMock({
      'thread/read': (params) => {
        if (params.includeTurns === true) readsDirect += 1;
        return { thread: { id: 'thread-ooo', status: 'idle' } };
      },
      'turn/start': (_params, { emit }) => {
        emit('turn/completed', {
          turnId: 't-ooo',
          turn: { id: 't-ooo', status: 'completed', items: [{ id: 'a-ooo', type: 'agentMessage', phase: 'final_answer', text: finalText }] },
        });
        return { turn: { id: 't-ooo' } };
      },
    }, { threadId: 'thread-ooo' }),
  }).start({
    runId: 'run-ooo',
    runsDir: path.join(tmpDir, 'runs'),
    project: { projectId: 'dev', root: 'W:\\dev' },
    input: { purpose: 'research', title: '乱序屏障', prompt: '测试' },
  }, createAcpRecorder().ctx).done;
  assert.equal(outDirect.status, 'completed');
  assert.equal(fs.readFileSync(outDirect.result.reportPath, 'utf8'), finalText);
  assert.equal(readsDirect, 0);

  let readsConfirm = 0;
  const outConfirm = await createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => createCodexRpcMock({
      'thread/read': (params) => {
        if (params.includeTurns === true) {
          readsConfirm += 1;
          return {
            thread: {
              id: 'thread-confirm',
              turns: [{ id: 't-confirm', status: 'completed', items: [{ id: 'a-confirm', type: 'agentMessage', phase: 'final_answer', text: '补读确认的终稿\n' }] }],
            },
          };
        }
        return { thread: { id: 'thread-confirm', status: 'idle' } };
      },
      'turn/start': (_params, { emit }) => {
        emit('turn/completed', { turnId: 't-confirm', turn: { id: 't-confirm', status: 'completed', items: [] } });
        return { turn: { id: 't-confirm' } };
      },
    }, { threadId: 'thread-confirm' }),
  }).start({
    runId: 'run-confirm',
    runsDir: path.join(tmpDir, 'runs'),
    project: { projectId: 'dev', root: 'W:\\dev' },
    input: { purpose: 'research', title: '屏障补读', prompt: '测试' },
  }, createAcpRecorder().ctx).done;
  assert.equal(outConfirm.status, 'completed');
  assert.equal(fs.readFileSync(outConfirm.result.reportPath, 'utf8'), '补读确认的终稿\n');
  assert.equal(readsConfirm, 1);
});

test('buildCodexEnv 黑名单清洗宿主敏感变量并强制设置 worker 角色标记', () => {
  const sanitized = buildCodexEnv({
    PATH: 'C:\\Windows\\System32',
    USERPROFILE: 'C:\\Users\\tester',
    CODEX_HOME: 'C:\\Users\\tester\\.codex',
    ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf',
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999',
    antigravity_extra: 'hidden',
    PLUGIN_DATA: 'C:\\secret\\data',
    plugin_root: 'C:\\secret\\root',
    PLUGIN_DATA_EXTRA: 'keep-me',
    AGY_OVERSEER_WORKER_ROLE: 'wrong-role',
  });
  assert.equal(sanitized.PATH, 'C:\\Windows\\System32');
  assert.equal(sanitized.CODEX_HOME, 'C:\\Users\\tester\\.codex');
  assert.equal(sanitized.PLUGIN_DATA_EXTRA, undefined);
  assert.equal(sanitized.AGY_OVERSEER_WORKER_ROLE, 'gpt');
  assert.equal('ANTIGRAVITY_CSRF_TOKEN' in sanitized, false);
  assert.equal('ANTIGRAVITY_LS_ADDRESS' in sanitized, false);
  assert.equal('antigravity_extra' in sanitized, false);
  assert.equal('PLUGIN_DATA' in sanitized, false);
  assert.equal('plugin_root' in sanitized, false);
});

test('Guardian 观测、fileChange 文案、类型化 serverRequest 响应与 warnings Set 去重', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-codex-guardian-');
  let now = 1_000;
  const srvReplies = {};
  const rec = createAcpRecorder();
  const out = await createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    clock: () => now,
    connect: () => createCodexRpcMock({
      'turn/start': (_params, { emit, serverRequest }) => {
        setImmediate(async () => {
          now += 500;
          emit('item/started', { turnId: 'turn-g', item: { id: 'fc1', type: 'fileChange' } });
          now += 500;
          emit('item/autoApprovalReview/started', { turnId: 'turn-g', itemId: 'fc1' });
          now += 500;
          emit('item/autoApprovalReview/completed', { turnId: 'turn-g', itemId: 'fc1', decision: 'approve' });
          now += 500;
          emit('autoApprovalReview/strictReviewRequired', { threadId: 't-guard' });

          srvReplies.cmdApproval = await serverRequest('item/commandExecution/requestApproval', { turnId: 'turn-g' });
          srvReplies.fileApproval = await serverRequest('item/fileChange/requestApproval', { turnId: 'turn-g' });
          srvReplies.permApproval = await serverRequest('item/permissions/requestApproval', { turnId: 'turn-g' });
          srvReplies.userInput = await serverRequest('item/tool/requestUserInput', { turnId: 'turn-g' });
          srvReplies.elicitation = await serverRequest('mcpServer/elicitation/request', { turnId: 'turn-g' });
          srvReplies.toolCall = await serverRequest('item/tool/call', { turnId: 'turn-g' });
          srvReplies.unknown = await serverRequest('custom/unsupported', { turnId: 'turn-g' });

          emit('turn/steered', { turnId: 'turn-g' });
          emit('turn/completed', {
            turnId: 'turn-g',
            turn: { id: 'turn-g', status: 'completed', items: [{ id: 'a1', type: 'agentMessage', phase: 'final_answer', text: 'Guardian 与审批降级完成' }] },
          });
        });
        return { turn: { id: 'turn-g' } };
      },
    }, { threadId: 't-guard' }),
  }).start({
    runId: 'run-guardian',
    runsDir: path.join(tmpDir, 'runs'),
    project: { projectId: 'dev', root: 'W:\\dev' },
    input: { purpose: 'research', title: 'Guardian观测', prompt: '测试' },
  }, rec.ctx).done;

  assert.equal(out.status, 'completed');
  for (const key of ['cmdApproval', 'fileApproval', 'permApproval', 'userInput', 'elicitation', 'toolCall']) {
    assert.equal(srvReplies[key].error?.code, -32000, key);
  }
  assert.match(srvReplies.cmdApproval.error?.message, /interaction_unavailable/);
  assert.equal(srvReplies.unknown.error.code, -32601);
  assert.ok(!srvReplies.unknown.error.message.includes('read-only'));
  assert.deepEqual(out.result.warnings, ['interaction_unavailable', 'human_steered']);
  assert.ok(rec.progresses.some((p) => p.activityText.includes('修改项目文件')));
  assert.ok(rec.progresses.some((p) => p.activityText.includes('Guardian 正在自动审查')));
  assert.ok(rec.progresses.some((p) => p.activityText.includes('Guardian 自动审查已完成')));
  assert.ok(rec.progresses.some((p) => p.activityText.includes('严格审查')));
});

test('sanitizeText、turn.error.message、reconcileRun 与 closeConnectionAndVerify 均先脱敏压平再头尾截断', async (t) => {
  const secretBearer = 'Bearer SUPER_SECRET_TOKEN_987654';
  const secretSk = 'sk-projsecretkey1234567890abcdef';
  const longRaw = `${secretBearer}\n\t${secretSk} ${'context-segment '.repeat(30)}FINAL_ERR_ECONNRESET`;

  const sanitized = sanitizeText(longRaw, 180);
  assert.ok(sanitized.length <= 180);
  assert.equal(sanitized.includes('SUPER_SECRET_TOKEN_987654'), false);
  assert.equal(sanitized.includes(secretSk), false);
  assert.equal(sanitized.includes('\n'), false);
  assert.equal(sanitized.includes('\t'), false);
  assert.ok(sanitized.includes('Bearer [REDACTED]'));
  assert.ok(sanitized.includes('[REDACTED_KEY]'));
  assert.ok(sanitized.includes('…'));
  assert.ok(sanitized.endsWith('FINAL_ERR_ECONNRESET'));

  const tmpDir = withTempDir(t, 'ovsr-codex-err-sanitize-');
  const failedTurnOut = await createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => createCodexRpcMock({
      'turn/start': (_params, { emit }) => {
        queueMicrotask(() => {
          emit('turn/completed', {
            turnId: 't-fail-err',
            turn: { id: 't-fail-err', status: 'failed', error: { message: longRaw } },
          });
        });
        return { turn: { id: 't-fail-err' } };
      },
    }, { threadId: 'th-fail-err' }),
  }).start({
    runId: 'run-fail-err',
    runsDir: path.join(tmpDir, 'runs'),
    project: { projectId: 'dev', root: 'W:\\dev' },
    input: { purpose: 'research', title: '失败脱敏', prompt: '测试' },
  }, createAcpRecorder().ctx).done;
  assert.equal(failedTurnOut.status, 'failed');
  assert.equal(failedTurnOut.reason, 'turn_failed');
  assert.ok(failedTurnOut.message.length <= 300);
  assert.equal(failedTurnOut.message.includes('SUPER_SECRET_TOKEN_987654'), false);
  assert.equal(failedTurnOut.message.includes(secretSk), false);
  assert.ok(failedTurnOut.message.endsWith('FINAL_ERR_ECONNRESET'));

  const recFail = await createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => createCodexRpcMock({
      initialize: {},
      'thread/read': {
        thread: {
          id: 'th-rec-fail',
          status: 'idle',
          turns: [{ id: 'turn-rec-fail', status: 'failed', error: { message: longRaw }, items: [] }],
        },
      },
    }, { useDefaults: false }),
  }).reconcileRun({
    runId: 'run-rec-fail',
    project: { projectId: 'dev', root: 'W:\\dev' },
    threadId: 'th-rec-fail',
    turnId: 'turn-rec-fail',
  });
  assert.equal(recFail.observedStatus, 'failed');
  assert.equal(recFail.message.includes('SUPER_SECRET_TOKEN_987654'), false);
  assert.equal(recFail.message.includes(secretSk), false);
  assert.ok(recFail.message.endsWith('FINAL_ERR_ECONNRESET'));
  assert.ok(recFail.message.length <= '目标轮次执行失败：'.length + 200);

  const closeFail = await closeConnectionAndVerify({
    async close() {
      throw new Error(longRaw);
    },
  }, '测试连接');
  assert.equal(closeFail.ok, false);
  assert.equal(closeFail.message.includes('SUPER_SECRET_TOKEN_987654'), false);
  assert.equal(closeFail.message.includes(secretSk), false);
  assert.ok(closeFail.message.endsWith('FINAL_ERR_ECONNRESET'));
  assert.ok(closeFail.message.length <= '关闭 测试连接 连接失败：'.length + 160);
});

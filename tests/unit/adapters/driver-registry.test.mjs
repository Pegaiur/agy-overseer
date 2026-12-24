// 驱动注册表与跨驱动统一上下文装配单测（零真实 child_process）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createAgyAcp } from '../../../src/adapters/agy-acp.mjs';
import { createCodexGpt } from '../../../src/adapters/codex-gpt.mjs';
import {
  computeEffectiveCapabilities,
  createDriverRegistry,
} from '../../../src/adapters/driver-registry.mjs';
import { createHermesAcp } from '../../../src/adapters/hermes-acp.mjs';
import { prepareCaseContext } from '../../../src/adapters/source-context.mjs';
import { resolveAgyExe } from '../../../src/platform/agy-exe.mjs';
import { withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createAcpRecorder, createFakeAcpProcess } from '../../support/fakes/acp-proc.mjs';
import { createFakeCodexConn } from '../../support/fakes/codex-rpc.mjs';

test('1. driver-registry：默认三驱动平级注册、静态×探测×请求交集计算、不可用绝不静默替换驱动或模型', async () => {
  const defaultReg = createDriverRegistry({
    defaultsOptions: {
      resolveAgy: async () => 'fake-agy.exe',
      probeCodex: async () => ({ exe: 'fake-codex.exe' }),
      probeHermes: async () => ({ available: false, exe: null, reason: 'executable_not_found', warnings: ['hermes_not_installed'] }),
    },
  });
  assert.deepEqual(
    defaultReg.list().map((d) => d.id),
    ['agy-acp', 'codex-gpt', 'hermes-acp'],
  );

  const probes = await defaultReg.probeAll();
  assert.equal(probes['agy-acp'].available, true);
  assert.equal(probes['codex-gpt'].available, true);
  assert.equal(probes['hermes-acp'].available, false);
  assert.equal(probes['hermes-acp'].reason, 'executable_not_found');

  const hermesEff = await defaultReg.resolveEffectiveCapabilities({
    driverId: 'hermes-acp',
    probeResult: probes['hermes-acp'],
    request: { inlinePeer: true },
  });
  assert.equal(hermesEff.ok, false);
  assert.equal(hermesEff.driverId, 'hermes-acp');
  assert.equal(hermesEff.reason, 'executable_not_found');
  assert.deepEqual(hermesEff.warnings, ['hermes_not_installed']);

  const codexEff = await defaultReg.resolveEffectiveCapabilities({
    driverId: 'codex-gpt',
    probeResult: probes['codex-gpt'],
    request: { inlinePeer: true, supportsImages: true },
  });
  assert.equal(codexEff.ok, false);
  assert.equal(codexEff.driverId, 'codex-gpt');
  assert.equal(codexEff.reason, 'capability_unsupported');
  assert.deepEqual(codexEff.unsatisfied, ['inlinePeer', 'supportsImages']);

  // 注册表专属负例：通过 overrideCapabilities 校验静态×探测收窄
  const customReg = createDriverRegistry({
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        overrideCapabilities: {
          adapter: 'agy-acp',
          role: 'acp',
          stop: 'process',
          inlinePeer: true,
          resumeSession: true,
          supportsImages: true,
          supportsWorktree: true,
          memoryIsolation: 'none',
        },
        probeCapabilities: { inlinePeer: false },
      }),
    ],
  });
  const narrowed = await customReg.resolveEffectiveCapabilities({
    driverId: 'agy-acp',
    request: { inlinePeer: true },
  });
  assert.equal(narrowed.ok, false);
  assert.equal(narrowed.effective.inlinePeer, false);
  assert.ok(narrowed.warnings.includes('inline_peer_unsupported'));

  const directCompute = computeEffectiveCapabilities({
    driverId: 'unknown-drv',
    staticCapabilities: null,
    probeResult: null,
    request: {},
  });
  assert.equal(directCompute.ok, false);
  assert.equal(directCompute.reason, 'driver_not_registered');
});

test('2. rawPrompt 统一上下文装配（AGY / Codex / Hermes）+ 同一份冻结材料独立投喂三类驱动', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-unified-ctx-');
  const dataDir = path.join(tmpDir, 'data');
  const runsDir = path.join(tmpDir, 'runs');
  const projRoot = path.join(tmpDir, 'proj');
  const sessionDir = path.join(tmpDir, 'gemini-case-c1-m1');
  const wtPath = path.join(tmpDir, 'wt-existing');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.mkdirSync(wtPath, { recursive: true });

  const sharedCaseCtx = prepareCaseContext({
    caseRecord: { caseId: 'case-blind-1', template: 'review_loop', segment: 2 },
    neutralBrief: '中性任务简报：审查裁剪补丁',
    staticGuides: ['保持客观证据引用'],
    scope: ['src/core.mjs'],
    delivery: {
      postId: 10,
      changed: ['src/core.mjs'],
      added: [],
      deleted: [],
      outOfScope: ['secret/ignored.txt'],
      diffText: 'diff --git a/src/core.mjs b/src/core.mjs\n+export const x = 42;\n',
    },
    replies: [
      { id: 11, fromMember: 'peer-1', payload: { text: '公开答卷 A 的原文结论' } },
      { id: 12, fromMember: 'peer-2', hidden: true, payload: { text: 'SECRET_HIDDEN_REPLY' } },
    ],
    runsDir,
  });

  // AGY ACP：验证 rawPrompt 不跳过 caseContext，同时验证 workspaceAttach（不调 prepareWorktree）、keepSessionDir 与 mcpServers 透传
  let agyPrompt = '';
  let agyNewMcp = null;
  let attachCalls = 0;
  let prepareCalls = 0;
  const cleaned = [];
  const agyDrv = createAgyAcp({
    resolveExe: async () => 'fake-agy.exe',
    worktrees: {
      async attachExistingWorktree(opts) {
        attachCalls += 1;
        return {
          attached: true,
          worktreePath: opts.worktreePath,
          worktreeCwd: opts.worktreePath,
          cwdRel: '',
          checkoutRoot: projRoot,
          baseline: { commitRef: 'base-sha', worktreePath: opts.worktreePath },
        };
      },
      async prepareWorktree() {
        prepareCalls += 1;
        throw new Error('workspaceAttach 不得调用 prepareWorktree');
      },
      async inspectChanges() {
        return { changed: ['src/core.mjs'], added: [], deleted: [], outOfScope: [], rawDiff: '' };
      },
      async freezeArtifacts() {
        return {
          reportPath: path.join(runsDir, 'r-agy', 'report.md'),
          reportBytes: 6,
          diffPath: path.join(runsDir, 'r-agy', 'diff.patch'),
          filesPath: path.join(runsDir, 'r-agy', 'files.json'),
          addedFiles: [],
          beforeEvidences: [],
          afterEvidences: [],
        };
      },
      async freezeReport({ reportText }) {
        const reportPath = path.join(runsDir, 'r-agy-report.md');
        fs.writeFileSync(reportPath, reportText, 'utf8');
        return { reportPath, reportBytes: Buffer.byteLength(reportText, 'utf8'), beforeEvidences: [] };
      },
      cleanupIsolatedGeminiDir(dir) {
        cleaned.push(dir);
      },
    },
    spawnProcess: () => createFakeAcpProcess((msg, io) => {
      if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      else if (msg.method === 'session/new') {
        agyNewMcp = msg.params.mcpServers;
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-s1', configOptions: [] } });
      } else if (msg.method === 'session/prompt') {
        agyPrompt = msg.params.prompt[0].text;
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-s1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AGY 审阅完成' } } } });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      } else if (msg.method === 'session/close') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
    }),
  });

  const peerMcp = [{ name: 'peer-mcp', command: 'node', args: ['run-mcp.mjs', '--mode=peer'] }];
  const agyOut = await agyDrv.start({
    runId: 'r-agy-raw',
    runsDir,
    project: { projectId: 'p1', root: projRoot },
    input: { profile: 'worker', isolation: 'direct', prompt: 'ignored' },
    rawPrompt: 'RAW_AGY_TURN_INSTRUCTION',
    caseContext: sharedCaseCtx,
    workspaceAttach: { worktreePath: wtPath, expectedCheckoutRoot: projRoot, cwdRel: '' },
    sessionDir,
    keepSessionDir: true,
    mcpServers: peerMcp,
  }, createAcpRecorder().ctx).done;

  assert.equal(agyOut.status, 'completed');
  assert.equal(attachCalls, 1);
  assert.equal(prepareCalls, 0);
  assert.equal(cleaned.length, 0, 'keepSessionDir=true 不得删除 sessionDir');
  assert.deepEqual(agyNewMcp, peerMcp);
  assert.ok(agyPrompt.includes('RAW_AGY_TURN_INSTRUCTION'));
  assert.ok(agyPrompt.includes('export const x = 42;'));
  assert.ok(agyPrompt.includes('公开答卷 A 的原文结论'));
  assert.equal(agyPrompt.includes('SECRET_HIDDEN_REPLY'), false);

  // Codex GPT
  let codexPrompt = '';
  const codexDrv = createCodexGpt({
    resolveExe: async () => 'fake-codex.exe',
    connect: () => createFakeCodexConn((method, params, io) => {
      if (method === 'initialize') return {};
      if (method === 'project/list') return { data: [] };
      if (method === 'thread/start') return { thread: { id: 'ct-1', cwd: projRoot } };
      if (method === 'thread/name/set') return {};
      if (method === 'thread/read') return { thread: { id: 'ct-1', status: 'idle' } };
      if (method === 'turn/start') {
        codexPrompt = params.input[0].text;
        queueMicrotask(() => {
          io.emit('turn/completed', {
            turnId: 'turn-1',
            turn: { id: 'turn-1', status: 'completed', items: [{ id: 'a1', type: 'agentMessage', phase: 'final_answer', text: 'Codex 审阅完成' }] },
          });
        });
        return { turn: { id: 'turn-1' } };
      }
      return {};
    }),
  });
  const codexOut = await codexDrv.start({
    runId: 'r-codex-raw',
    runsDir,
    project: { projectId: 'p1', root: projRoot },
    input: { purpose: 'review', title: 'blind', prompt: 'ignored' },
    rawPrompt: 'RAW_CODEX_TURN_INSTRUCTION',
    caseContext: sharedCaseCtx,
  }, createAcpRecorder().ctx).done;

  assert.equal(codexOut.status, 'completed');
  assert.ok(codexPrompt.includes('RAW_CODEX_TURN_INSTRUCTION'));
  assert.ok(codexPrompt.includes('export const x = 42;'));
  assert.ok(codexPrompt.includes('公开答卷 A 的原文结论'));
  assert.equal(codexPrompt.includes('SECRET_HIDDEN_REPLY'), false);

  const sep = '=== 参考材料结束；以下为本次任务指令 ===';
  const agyCtxPart = agyPrompt.slice(0, agyPrompt.indexOf(sep));
  const codexCtxPart = codexPrompt.slice(0, codexPrompt.indexOf(sep));
  assert.equal(agyCtxPart, codexCtxPart, '同一份冻结材料独立投喂两类不同驱动时上下文前缀必须完全一致');

  // Hermes ACP
  let hermesPrompt = '';
  let hermesResumeMcp = null;
  const hermesDrv = createHermesAcp({
    dataDir,
    probeExe: async () => ({ available: true, exe: 'fake-hermes.exe', reason: null, warnings: [] }),
    spawnProcess: () => createFakeAcpProcess((msg, io) => {
      if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      else if (msg.method === 'session/resume') {
        hermesResumeMcp = msg.params.mcpServers;
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'h-res-1' } });
      } else if (msg.method === 'session/prompt') {
        hermesPrompt = msg.params.prompt[0].text;
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'h-res-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hermes 续聊审阅完成' } } } });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      } else if (msg.method === 'session/close') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
    }),
  });
  const hermesOut = await hermesDrv.start({
    runId: 'r-hermes-raw',
    runsDir,
    caseId: 'case-blind-1',
    memberId: 'hermes-r',
    resumeSessionId: 'h-res-1',
    mcpServers: peerMcp,
    project: { projectId: 'p1', root: projRoot },
    input: { purpose: 'review', isolation: 'direct', prompt: 'ignored' },
    rawPrompt: 'RAW_HERMES_TURN_INSTRUCTION',
    caseContext: sharedCaseCtx,
  }, createAcpRecorder().ctx).done;

  assert.equal(hermesOut.status, 'completed');
  assert.deepEqual(hermesResumeMcp, peerMcp);
  assert.ok(hermesPrompt.includes('RAW_HERMES_TURN_INSTRUCTION'));
  assert.equal(hermesPrompt.includes('SECRET_HIDDEN_REPLY'), false);
  const hermesCtxPart = hermesPrompt.slice(0, hermesPrompt.indexOf(sep));
  assert.equal(hermesCtxPart, agyCtxPart, '三类驱动共享完全一致的中性材料前缀');
});

test('3. driver-registry：codex-gpt 正确区分 probe_timeout、indeterminate（probe_failed）与确定未安装', async () => {
  const cases = [
    {
      name: 'EACCES 不确定态',
      probeResult: { exe: null, indeterminate: true, timedOut: false, error: 'EACCES' },
      expectedReason: 'probe_failed',
      expectedWarnings: ['codex_probe_failed'],
    },
    {
      name: 'ABORTED 不确定态',
      probeResult: { exe: null, indeterminate: true, timedOut: false, error: 'ABORTED' },
      expectedReason: 'probe_failed',
      expectedWarnings: ['codex_probe_failed'],
    },
    {
      name: '探测超时',
      probeResult: { exe: null, indeterminate: true, timedOut: true, error: 'ETIMEDOUT' },
      expectedReason: 'probe_timeout',
      expectedWarnings: ['codex_probe_timeout'],
    },
    {
      name: '确定未安装',
      probeResult: { exe: null, indeterminate: false, timedOut: false, error: null },
      expectedReason: 'executable_not_found',
      expectedWarnings: ['codex_not_installed'],
    },
  ];
  for (const tc of cases) {
    const reg = createDriverRegistry({
      defaultsOptions: {
        probeCodex: async () => tc.probeResult,
      },
    });
    const probe = await reg.probe('codex-gpt');
    assert.equal(probe.available, false, tc.name);
    assert.equal(probe.exe, null, tc.name);
    assert.equal(probe.reason, tc.expectedReason, tc.name);
    assert.deepEqual(probe.warnings, tc.expectedWarnings, tc.name);

    const eff = await reg.resolveEffectiveCapabilities({ driverId: 'codex-gpt', probeResult: probe });
    assert.equal(eff.ok, false, tc.name);
    assert.equal(eff.available, false, tc.name);
    assert.equal(eff.driverId, 'codex-gpt', tc.name);
    assert.equal(eff.reason, tc.expectedReason, tc.name);
    assert.deepEqual(eff.warnings, tc.expectedWarnings, tc.name);
  }
});

test('4. driver-registry：agy-acp 正确区分 PATH 超时/中止（agy_probe_failed）与确定未安装（agy_not_installed）', async () => {
  const localAppData = 'C:\\Users\\demo\\AppData\\Local';
  const defaultAgyExe = path.win32.join(localAppData, 'agy', 'bin', 'agy.exe');
  const slowPathDir = 'C:\\SlowAgyPath';
  const slowPathLower = slowPathDir.toLowerCase();
  const defaultLower = defaultAgyExe.toLowerCase();
  const fakeTimeoutFs = {
    promises: {
      stat: async (p) => {
        const lower = path.win32.normalize(String(p)).toLowerCase();
        if (lower.startsWith(slowPathLower)) {
          throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
        }
        if (lower === defaultLower) return { isFile: () => true, isDirectory: () => false };
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      lstat: async (p) => fakeTimeoutFs.promises.stat(p),
      realpath: async (p) => p,
    },
  };
  const timeoutEnv = {
    PATH: slowPathDir,
    PATHEXT: '.EXE;.CMD;.BAT;.COM',
    LOCALAPPDATA: localAppData,
    USERPROFILE: '',
    SCOOP: '',
    SYSTEMROOT: 'C:\\EmptySysRoot',
  };

  // 真实 resolveAgyExe 遇 PATH stat 抛 ETIMEDOUT（即使默认安装位有效）-> 返回 ETIMEDOUT / agy_probe_failed
  const timeoutReg = createDriverRegistry({
    defaultsOptions: {
      resolveAgy: (opts) => resolveAgyExe({
        ...opts,
        env: timeoutEnv,
        fsImpl: fakeTimeoutFs,
        platform: 'win32',
        useCache: false,
      }),
    },
  });
  const directTimeoutProbe = await timeoutReg.get('agy-acp').probe();
  assert.equal(directTimeoutProbe.available, false);
  assert.equal(directTimeoutProbe.exe, null);
  assert.equal(directTimeoutProbe.reason, 'ETIMEDOUT');
  assert.deepEqual(directTimeoutProbe.warnings, ['agy_probe_failed']);

  const regTimeoutProbe = await timeoutReg.probe('agy-acp');
  assert.equal(regTimeoutProbe.reason, 'ETIMEDOUT');
  assert.deepEqual(regTimeoutProbe.warnings, ['agy_probe_failed']);

  // 中止（AbortSignal）-> 返回 ABORTED / agy_probe_failed
  const ac = new AbortController();
  ac.abort();
  const abortReg = createDriverRegistry({
    defaultsOptions: {
      resolveAgy: (opts) => resolveAgyExe({
        ...opts,
        env: timeoutEnv,
        fsImpl: fakeTimeoutFs,
        platform: 'win32',
        useCache: false,
        signal: ac.signal,
      }),
    },
  });
  const abortProbe = await abortReg.probe('agy-acp');
  assert.equal(abortProbe.available, false);
  assert.equal(abortProbe.reason, 'ABORTED');
  assert.deepEqual(abortProbe.warnings, ['agy_probe_failed']);

  // 兼容外部不触发 onTimeout 的 mock resolveAgy（确定未安装）-> executable_not_found / agy_not_installed
  const missingReg = createDriverRegistry({
    defaultsOptions: {
      resolveAgy: async () => null,
    },
  });
  const missingProbe = await missingReg.probe('agy-acp');
  assert.equal(missingProbe.available, false);
  assert.equal(missingProbe.exe, null);
  assert.equal(missingProbe.reason, 'executable_not_found');
  assert.deepEqual(missingProbe.warnings, ['agy_not_installed']);
});

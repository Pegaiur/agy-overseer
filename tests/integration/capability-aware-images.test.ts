// tests/integration/capability-aware-images.test.ts — Wave 2.1 能力感知 imagePaths 投递全矩阵回归（契约 C + P2-2）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  STATIC_DRIVER_CAPABILITIES,
  normalizeValidatedImagePaths,
  type DriverRunHandlePort,
  type DriverRunOutcomePort,
  type DriverStartContextPort,
  type StopEvidence,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import { createSignalsStore, foldPathKey, normalizeWinPath, realpathSafe } from '@ovsr/platform';
import {
  DriverRegistry,
  OMITTED_IMAGES_SECTION_HEADER,
  buildDeliveredMetaBindingPatch,
  createAgyAcpDriver,
  type DriverAdapter,
} from '@ovsr/drivers';
import { openStore } from '@ovsr/store';
import { CaseEngine, SidecarService, WorkersConfigLoader } from '@ovsr/sidecar';
import { InvalidParamsError, validateDispatchInput } from '@ovsr/mcp';
import { assertOptionalStringArray } from '../../packages/mcp/src/validation-primitives.ts';

const FAKE_ACP_WORKER = path.resolve(process.cwd(), 'tests/support/fake-acp-worker.ts');

const CLEAN_STOP: StopEvidence = {
  protocolStop: true,
  forced: false,
  killExit: null,
  exitSeen: true,
  closeSeen: true,
  residualRisk: null,
};

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitUntil(pred: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('等待超时');
}

// 非 git 用例专用轻量桩，避免重复拉起 git.exe 拖慢 Windows 并发回归
async function stubNonGitProbeWorkspace(cwd: string): Promise<WorkspaceProbeResult> {
  const normCwd = normalizeWinPath(realpathSafe(cwd));
  const dirKey = `dir:${foldPathKey(normCwd, process.platform)}`;
  return {
    cwd: normCwd,
    checkoutRoot: normCwd,
    checkoutKey: dirKey,
    repoKey: dirKey,
    cwdRel: '.',
    gitState: 'non_git',
  };
}

function makeScriptedAdapter(params: {
  readonly id: 'agy-acp' | 'codex-gpt' | 'hermes-acp';
  readonly supportsImages?: () => boolean;
  readonly onStart: (ctx: DriverStartContextPort) => Promise<DriverRunOutcomePort>;
}): DriverAdapter {
  const baseCaps = STATIC_DRIVER_CAPABILITIES[params.id];
  return {
    id: params.id,
    label: `Scripted ${params.id}`,
    transport: params.id === 'codex-gpt' ? 'stdio' : 'acp',
    implemented: true,
    capabilities: baseCaps,
    async probe() {
      const supportsImages = params.supportsImages ? params.supportsImages() : baseCaps.supportsImages;
      return {
        id: params.id,
        available: true,
        reason: null,
        warnings: [],
        capabilities: { ...baseCaps, supportsImages },
      };
    },
    async start(ctx): Promise<DriverRunHandlePort> {
      const outcomePromise = params.onStart(ctx);
      return {
        runId: ctx.runId,
        capabilities: baseCaps,
        endTurnReceived: true,
        async stop() {
          return CLEAN_STOP;
        },
        wait: () => outcomePromise,
      };
    },
  };
}

test('Wave 2.1 输入控制字符守卫（P2-2）：trim 前拒收控制字符与纯空白，允许合法含空格本地路径', () => {
  for (const bad of ['\n/tmp/a.png', '/tmp/a.png\r', '\t/tmp/a.png', '/tmp/a\x00.png', '   ']) {
    assert.throws(
      () => assertOptionalStringArray([bad], 'imagePaths'),
      (err: unknown) => err instanceof InvalidParamsError && err.code === -32602,
      `MCP 必须拒收非法元素：${JSON.stringify(bad)}`,
    );
    assert.throws(
      () => normalizeValidatedImagePaths([bad]),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      `Protocol 必须拒收非法元素：${JSON.stringify(bad)}`,
    );
  }

  const spacePath = 'C:\\My Folder\\screen shot 1.png';
  assert.deepEqual(assertOptionalStringArray([spacePath], 'imagePaths'), [spacePath]);
  assert.deepEqual(normalizeValidatedImagePaths([spacePath]), [spacePath]);
  const validated = validateDispatchInput({
    brief: 'check spaced image path',
    imagePaths: [spacePath],
    projectPath: 'C:\\My Folder\\repo',
  });
  assert.deepEqual(validated['imagePaths'], [spacePath]);
});

test('Wave 2.1 准入矩阵：单发拒收、全员不支持拒收、仅 standby advisor 支持拒收、全顾问 salon 放行', async () => {
  const dir = makeTempDir('ovsr-w21-admit-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const imgPath = path.join(repoDir, 'my screen shot.png');
  fs.writeFileSync(imgPath, VALID_PNG);

  const registry = new DriverRegistry({ enableProbeCache: false })
    .registerAdapter(
      makeScriptedAdapter({
        id: 'agy-acp',
        onStart: async () => ({ status: 'completed', reportText: 'agy ok', stopEvidence: CLEAN_STOP }),
      }),
    )
    .registerAdapter(
      makeScriptedAdapter({
        id: 'codex-gpt',
        onStart: async () => ({ status: 'completed', reportText: 'gpt ok', stopEvidence: CLEAN_STOP }),
      }),
    )
    .registerAdapter(
      makeScriptedAdapter({
        id: 'hermes-acp',
        onStart: async () => ({ status: 'completed', reportText: 'hermes ok', stopEvidence: CLEAN_STOP }),
      }),
    );

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const engine = new CaseEngine({
    instanceId: 'sc-w21-admit',
    store,
    drivers: registry,
    signals: createSignalsStore(path.join(dir, 'sig')),
    runsDir: path.join(dir, 'runs'),
  });
  const service = new SidecarService({
    engine,
    store,
    drivers: registry,
    workersLoader: new WorkersConfigLoader(),
    probeWorkspaceFn: stubNonGitProbeWorkspace,
  });

  try {
    // 1. 单发不支持图片 -> Fail-Closed UNSUPPORTED + alternatives
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-w21-single-deny',
            brief: 'single with image',
            profile: 'gpt-expert',
            projectPath: repoDir,
            imagePaths: [imgPath],
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.UNSUPPORTED &&
        Array.isArray(err.details?.['alternatives']) &&
        (err.details!['alternatives'] as string[]).includes('agy-expert'),
    );

    // 2. 多成员全不支持 -> Fail-Closed UNSUPPORTED + missingParticipants + alternatives
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'open',
            requestId: 'req-w21-all-deny',
            brief: 'all unsupported',
            projectPath: repoDir,
            imagePaths: [imgPath],
            members: [
              { id: 'c1', role: 'advisor', profile: 'gpt-expert' },
              { id: 'c2', role: 'advisor', adapter: 'hermes-acp' },
            ],
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.UNSUPPORTED &&
        Array.isArray(err.details?.['missingParticipants']) &&
        (err.details!['missingParticipants'] as string[]).length === 2 &&
        Array.isArray(err.details?.['alternatives']) &&
        (err.details!['alternatives'] as string[]).includes('agy-expert'),
    );

    // 3. 常规 salon 中仅 standby advisor 支持图片、所有主流程参与席均不支持 -> 必须 Fail-Closed 拒收
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'open',
            requestId: 'req-w21-standby-only',
            policy: 'round_robin',
            brief: 'standby advisor cannot satisfy participants',
            projectPath: repoDir,
            imagePaths: [imgPath],
            members: [
              { id: 'p1', role: 'peer', profile: 'gpt-expert' },
              { id: 'p2', role: 'peer', adapter: 'hermes-acp' },
              { id: 'adv', role: 'advisor', profile: 'agy-expert' },
            ],
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.UNSUPPORTED &&
        JSON.stringify(err.details?.['missingParticipants']) === JSON.stringify(['p1', 'p2']),
    );

    // 4. 全顾问 salon（全员 role='advisor'）全部进入 plan.participants，有 1 席支持图片即可放行
    const fullAdvisorSalon = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-w21-full-advisor-salon',
        policy: 'round_robin',
        blind: true,
        maxRuns: 2,
        brief: 'full advisor salon mixed images',
        projectPath: repoDir,
        imagePaths: [imgPath],
        members: [
          { id: 'a1', role: 'advisor', profile: 'agy-expert' },
          { id: 'a2', role: 'advisor', profile: 'gpt-expert' },
        ],
      },
    })) as { accepted: boolean; caseId: string };
    assert.equal(fullAdvisorSalon.accepted, true);
    await waitUntil(() => store.queryCaseStatus(fullAdvisorSalon.caseId)?.state !== 'running');
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('Wave 2.1 混排投递、isDelta 去重、ask_reply 瘦身、onStarted 防早写与 resume 能力重算', async () => {
  const dir = makeTempDir('ovsr-w21-flow-');
  const repoDir = path.join(dir, 'repo');
  const worktreesDir = path.join(dir, 'wt');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });
  const imgPath = path.join(repoDir, 'ui screenshot.png');
  fs.writeFileSync(imgPath, VALID_PNG);

  let agySupportsImages = true;
  let agyCalls = 0;
  let gptCalls = 0;
  const seenContexts: Array<{
    readonly runId: string;
    readonly memberId: string;
    readonly adapter: string;
    readonly images?: readonly unknown[];
    readonly imagePaths?: DriverStartContextPort['imagePaths'];
    readonly entryPaths?: readonly string[];
    readonly rawPrompt?: string;
    readonly pendingDeliveryMeta?: DriverStartContextPort['pendingDeliveryMeta'];
  }> = [];

  const registry = new DriverRegistry({ enableProbeCache: false })
    .registerAdapter(
      makeScriptedAdapter({
        id: 'agy-acp',
        supportsImages: () => agySupportsImages,
        onStart: async (ctx) => {
          agyCalls += 1;
          seenContexts.push({
            runId: ctx.runId,
            memberId: ctx.memberId,
            adapter: ctx.adapter,
            images: ctx.images,
            imagePaths: ctx.imagePaths,
            entryPaths: ctx.entryPaths,
            rawPrompt: ctx.rawPrompt,
            pendingDeliveryMeta: ctx.pendingDeliveryMeta,
          });
          const metaPatch = buildDeliveredMetaBindingPatch(ctx.pendingDeliveryMeta) ?? {};
          const binding = {
            ...(ctx.sessionMeta ?? {}),
            acpSessionId: `sess-agy-${ctx.memberId}`,
            sessionId: `sess-agy-${ctx.memberId}`,
            ...(ctx.sessionDir ? { geminiDir: ctx.sessionDir } : {}),
            ...metaPatch,
          };
          if (ctx.sessionDir) fs.mkdirSync(ctx.sessionDir, { recursive: true });
          await ctx.hooks?.onBeforeSend?.({ binding });
          await ctx.hooks?.onStarted?.({ binding });
          if (ctx.memberId === 'p1' && agyCalls === 1) {
            return {
              status: 'completed',
              reportText: '首轮盲写\n```ovsr-action\n{"action":"complete"}\n```',
              bindingPatch: binding,
              stopEvidence: CLEAN_STOP,
            };
          }
          if (ctx.memberId === 'p1' && agyCalls === 2) {
            // 公开轮发起回合末 ask_peer 向 p2 问询，验证 ask_reply 瘦身
            return {
              status: 'completed',
              reportText:
                '请核对细节\n```ovsr-action\n{"action":"ask_peer","to":"p2","question":"请复核文本"}\n```',
              bindingPatch: binding,
              stopEvidence: CLEAN_STOP,
            };
          }
          return {
            status: 'completed',
            reportText: '完成\n```ovsr-action\n{"action":"complete"}\n```',
            bindingPatch: binding,
            stopEvidence: CLEAN_STOP,
          };
        },
      }),
    )
    .registerAdapter(
      makeScriptedAdapter({
        id: 'codex-gpt',
        onStart: async (ctx) => {
          gptCalls += 1;
          seenContexts.push({
            runId: ctx.runId,
            memberId: ctx.memberId,
            adapter: ctx.adapter,
            images: ctx.images,
            imagePaths: ctx.imagePaths,
            entryPaths: ctx.entryPaths,
            rawPrompt: ctx.rawPrompt,
            pendingDeliveryMeta: ctx.pendingDeliveryMeta,
          });
          const metaPatch = buildDeliveredMetaBindingPatch(ctx.pendingDeliveryMeta) ?? {};
          const preBind = {
            ...(ctx.sessionMeta ?? {}),
            threadId: 'thr-p2-1',
            ephemeral: false,
            ...metaPatch,
          };
          const startedBind = { ...preBind, turnId: `turn-p2-${gptCalls}` };
          await ctx.hooks?.onBound?.(preBind);
          // 验证 onBound 严禁早写 deliveredOmittedImagePaths
          const beforeStartDetail = store.queryRunDetail(ctx.runId, 'internal_gather')!;
          assert.equal(beforeStartDetail.binding['deliveredOmittedImagePaths'], undefined);
          await ctx.hooks?.onBeforeSend?.({ binding: preBind });
          await ctx.hooks?.onStarted?.({ binding: startedBind });
          return {
            status: 'completed',
            reportText:
              ctx.rawPrompt?.includes('[同伴问询]')
                ? '答疑回复完成'
                : '公开或盲轮发言\n```ovsr-action\n{"action":"complete"}\n```',
            bindingPatch: startedBind,
            stopEvidence: CLEAN_STOP,
          };
        },
      }),
    );

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const engine = new CaseEngine({
    instanceId: 'sc-w21-flow',
    store,
    drivers: registry,
    signals: createSignalsStore(path.join(dir, 'sig')),
    runsDir: path.join(dir, 'runs'),
    worktreesDir,
  });
  const service = new SidecarService({
    engine,
    store,
    drivers: registry,
    workersLoader: new WorkersConfigLoader(),
    probeWorkspaceFn: stubNonGitProbeWorkspace,
  });

  try {
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-w21-salon-flow',
        policy: 'round_robin',
        blind: true,
        peerMode: 'end_turn',
        maxRuns: 10,
        brief: 'mixed image salon',
        projectPath: repoDir,
        imagePaths: [imgPath],
        members: [
          { id: 'p1', role: 'peer', profile: 'agy-expert' },
          { id: 'p2', role: 'peer', profile: 'gpt-expert' },
        ],
      },
    })) as { caseId: string };

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');

    // 检查 p1 首轮收到图片附件；p2 首轮剥离图片、注入 [未附图片附件说明]、未混入 entryPaths 且落账 deliveredOmittedImagePaths
    const p1First = seenContexts.find((c) => c.memberId === 'p1')!;
    const p2First = seenContexts.find((c) => c.memberId === 'p2')!;
    assert.equal(p1First.images?.length, 1);
    assert.equal(p2First.images, undefined);
    assert.equal(p2First.imagePaths, undefined);
    assert.ok(p2First.rawPrompt?.includes(OMITTED_IMAGES_SECTION_HEADER));
    assert.ok(p2First.rawPrompt?.includes('ui screenshot.png'));
    assert.equal(p2First.rawPrompt?.includes('[必读契约与入口]'), false, '绝不把图片路径塞入 entryPaths');
    const p2FirstRun = store.queryRunDetail(p2First.runId, 'internal_gather')!;
    assert.deepEqual(p2FirstRun.binding['deliveredOmittedImagePaths'], [imgPath]);

    // 检查 p2 的 ask_reply 子回合：剥离图片且绝不注入 [未附图片附件说明]
    const p2AskReply = seenContexts.find(
      (c) => c.memberId === 'p2' && c.rawPrompt?.includes('[同伴问询]'),
    );
    assert.ok(p2AskReply, '应存在 p2 ask_reply 回合');
    assert.equal(p2AskReply.images, undefined);
    assert.equal(p2AskReply.imagePaths, undefined);
    assert.equal(p2AskReply.rawPrompt?.includes(OMITTED_IMAGES_SECTION_HEADER), false);

    // 检查 p2 的公开轮 delta 续聊：因 deliveredOmittedImagePaths 已在首轮记账，delta 去重不再重复注入说明
    const p2DeltaTurn = seenContexts.find(
      (c) =>
        c.memberId === 'p2' &&
        c.runId !== p2First.runId &&
        !c.rawPrompt?.includes('[同伴问询]') &&
        c.rawPrompt?.includes('[同一会话增量续聊]'),
    );
    assert.ok(p2DeltaTurn, '应存在 p2 的 delta 续聊回合');
    assert.equal(p2DeltaTurn.images, undefined);
    assert.equal(p2DeltaTurn.rawPrompt?.includes(OMITTED_IMAGES_SECTION_HEADER), false);

    // 模拟 step 时 p1 的实探 supportsImages 收窄为 false：严禁从 case.config 复活图片，改按不支持席剥离并注入说明
    agySupportsImages = false;
    const beforeResumeCount = seenContexts.length;
    const statusBeforeResume = store.queryCaseStatus(started.caseId)!;
    await service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-w21-resume-narrowed',
        caseId: started.caseId,
        expectedRevision: statusBeforeResume.revision,
        next: 'continue',
        targetMembers: ['p1'],
        message: '请继续评估',
      },
    });
    await waitUntil(
      () =>
        seenContexts.length > beforeResumeCount &&
        store.queryCaseStatus(started.caseId)?.state === 'waiting',
    );
    const p1Resumed = seenContexts.slice(beforeResumeCount).find((c) => c.memberId === 'p1');
    assert.ok(p1Resumed, '应存在 p1 恢复后的运行上下文');
    assert.equal(p1Resumed.images, undefined, 'resume 实探收窄后严禁从 Case 配置复活图片');
    assert.equal(p1Resumed.imagePaths, undefined);
    assert.ok(p1Resumed.rawPrompt?.includes(OMITTED_IMAGES_SECTION_HEADER));
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('Wave 2.1 支持席非法图片与 ACP 握手 image=false 仍保持 preStartBlocked 强校验（绝不豁免）', async () => {
  const dir = makeTempDir('ovsr-w21-agy-strict-');
  const repoDir = path.join(dir, 'repo');
  const baseTemp = path.join(dir, 'wt');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(baseTemp, { recursive: true });
  const badImg = path.join(repoDir, 'fake.png');
  fs.writeFileSync(badImg, Buffer.from('not-a-real-png'));
  const goodImg = path.join(repoDir, 'real.png');
  fs.writeFileSync(goodImg, VALID_PNG);

  const makeAgy = (scenario: Record<string, unknown>) =>
    createAgyAcpDriver({
      baseTempDir: baseTemp,
      stopBudgetMs: 2_500,
      resolveExe: () => process.execPath,
      buildSpawnSpec: ({ defaultArgs, env }) => ({
        command: process.execPath,
        args: [FAKE_ACP_WORKER, ...defaultArgs],
        env: { ...env, OVSR_FAKE_ACP_SCENARIO: JSON.stringify(scenario) },
      }),
    });

  try {
    // 1. 非法图片魔数 -> preStartBlocked + invalid_image
    const drvBad = makeAgy({ imageSupported: true, promptReplyText: 'never' });
    const outBad = await (
      await drvBad.start({
        runId: 'run-bad-img',
        instanceId: 'sc-1',
        caseId: 'case-1',
        segment: 1,
        memberId: 'm1',
        role: 'advisor',
        adapter: 'agy-acp',
        purpose: 'consult',
        access: 'read',
        brief: 'inspect',
        ephemeralTriState: 'unspecified',
        cwd: repoDir,
        cwdRel: '.',
        images: [{ path: badImg }],
      })
    ).wait();
    assert.equal(outBad.status, 'blocked');
    assert.equal(outBad.reason, 'invalid_image');
    assert.equal(outBad.preStartBlocked, true);

    // 2. 握手返回 promptCapabilities.image = false -> preStartBlocked + image_unsupported
    const drvNoCap = makeAgy({ imageSupported: false, promptReplyText: 'never' });
    const outNoCap = await (
      await drvNoCap.start({
        runId: 'run-no-cap-img',
        instanceId: 'sc-1',
        caseId: 'case-1',
        segment: 1,
        memberId: 'm1',
        role: 'advisor',
        adapter: 'agy-acp',
        purpose: 'consult',
        access: 'read',
        brief: 'inspect',
        ephemeralTriState: 'unspecified',
        cwd: repoDir,
        cwdRel: '.',
        images: [{ path: goodImg }],
      })
    ).wait();
    assert.equal(outNoCap.status, 'blocked');
    assert.equal(outNoCap.reason, 'image_unsupported');
    assert.equal(outNoCap.preStartBlocked, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('Wave 2 盲审回归（P1-1 / P1-5 / P2-2）：无 members 单发消费 config.imagePaths、启动前复探不可用阻断启动、全不支持零副作用与探活复用', async () => {
  const dir = makeTempDir('ovsr-w21-review-reg-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const imgPath = path.join(repoDir, 'shot.png');
  fs.writeFileSync(imgPath, VALID_PNG);

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  let agyAvailable = true;
  let agyStarts = 0;
  let gptProbes = 0;
  let gptStarts = 0;
  let capturedAgyImages: unknown;

  const agyDriver: DriverAdapter = {
    id: 'agy-acp',
    label: 'agy-acp-test',
    transport: 'acp',
    implemented: true,
    capabilities: { ...STATIC_DRIVER_CAPABILITIES['agy-acp'] },
    async probe() {
      return {
        adapter: 'agy-acp',
        available: agyAvailable,
        reason: agyAvailable ? undefined : 'probe_timeout',
        capabilities: { ...STATIC_DRIVER_CAPABILITIES['agy-acp'] },
      };
    },
    async start(ctx) {
      agyStarts += 1;
      capturedAgyImages = ctx.images;
      const runId = ctx.runId;
      return {
        runId,
        capabilities: this.capabilities,
        endTurnReceived: true,
        async stop() { return null; },
        async wait() {
          ctx.hooks?.onStarted?.({ binding: { acpSessionId: `s-${runId}` } });
          return { status: 'completed', reason: 'end_turn', reportText: 'ok', endTurnReceived: true };
        },
      };
    },
  };
  const gptDriver: DriverAdapter = {
    id: 'codex-gpt',
    label: 'codex-gpt-test',
    transport: 'stdio',
    implemented: true,
    capabilities: { ...STATIC_DRIVER_CAPABILITIES['codex-gpt'] },
    async probe() {
      gptProbes += 1;
      return { adapter: 'codex-gpt', available: true, capabilities: { ...STATIC_DRIVER_CAPABILITIES['codex-gpt'] } };
    },
    async start(ctx) {
      gptStarts += 1;
      return {
        runId: ctx.runId,
        capabilities: this.capabilities,
        endTurnReceived: true,
        async stop() { return null; },
        async wait() {
          ctx.hooks?.onStarted?.({ binding: { threadId: `t-${ctx.runId}` } });
          return { status: 'completed', reason: 'completed', reportText: 'gpt-ok', endTurnReceived: true };
        },
      };
    },
  };

  const drivers = new DriverRegistry({ enableProbeCache: false })
    .registerAdapter(agyDriver)
    .registerAdapter(gptDriver);
  const engine = new CaseEngine({
    instanceId: 'sc-w21-reg',
    store,
    drivers,
    signals: createSignalsStore(path.join(dir, 'sig')),
    runsDir: path.join(dir, 'runs'),
  });
  const service = new SidecarService({ engine, store, drivers });

  try {
    // 1. P1-1：单发 dispatch 带 imagePaths -> 不支持席拒收，支持席收到 images
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-p11-single-cfg-deny',
            profile: 'gpt-expert',
            brief: 'check config image',
            projectPath: repoDir,
            imagePaths: ['shot.png'],
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.UNSUPPORTED,
      '单发 imagePaths 对不支持驱动必须拒收',
    );
    assert.equal(gptStarts, 0);

    const okSingle = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-p11-single-cfg-ok',
        profile: 'agy-expert',
        brief: 'check config image ok',
        projectPath: repoDir,
        imagePaths: ['shot.png'],
      },
    })) as { runId: string };
    await waitUntil(() => store.queryRunStatus(okSingle.runId)?.status === 'completed');
    assert.ok(Array.isArray(capturedAgyImages) && capturedAgyImages.length === 1);

    // 2. P2-2：全不支持多席拒收不增 Case、零启动、且单次请求复用 probe 缓存
    const casesBefore = store.queryCaseListView({ limit: 50 }).cases.length;
    gptProbes = 0;
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'open',
            requestId: 'req-p22-all-unsup',
            brief: 'all gpt with img',
            projectPath: repoDir,
            imagePaths: ['shot.png'],
            members: [
              { id: 'g1', role: 'advisor', profile: 'gpt-expert' },
              { id: 'g2', role: 'advisor', profile: 'gpt-expert' },
            ],
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.UNSUPPORTED,
    );
    assert.equal(store.queryCaseListView({ limit: 50 }).cases.length, casesBefore, '全不支持拒收不得写入新 Case');
    assert.equal(gptStarts, 0, '全不支持拒收不得启动驱动');
    assert.equal(gptProbes, 1, '同请求双席共享 codex-gpt 时应复用单次探活缓存');

    // 3. P1-5：建案探活可用，启动前复探失败（available=false）-> pre_start_blocked 且零 adapter.start，绝不剥离图片放行
    agyStarts = 0;
    const mixed = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-p15-prestart-unavail',
        brief: 'mixed pre-start probe fail',
        projectPath: repoDir,
        imagePaths: ['shot.png'],
        members: [
          { id: 'vis', role: 'advisor', profile: 'agy-expert' },
          { id: 'txt', role: 'advisor', profile: 'gpt-expert' },
        ],
      },
    })) as { caseId: string; runIds: string[] };
    agyAvailable = false;
    await waitUntil(() => store.queryCaseStatus(mixed.caseId)?.state === 'waiting');
    const visRun = store.queryRunStatus(mixed.runIds[0]!);
    assert.equal(visRun?.status, 'blocked', '启动前复探不可用必须落 blocked 而非剥离图片继续跑');
    assert.equal(visRun?.reason, 'probe_timeout');
    assert.equal(agyStarts, 0, '启动前复探不可用时严禁调用 adapter.start');
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

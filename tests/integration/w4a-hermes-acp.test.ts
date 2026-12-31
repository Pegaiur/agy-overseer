// tests/integration/w4a-hermes-acp.test.ts — Wave 4A hermes-acp 驱动、Hermes CLI 探活与三驱动 ./probe 全离线集成测试

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { DriverStartContextPort } from '@ovsr/protocol';
import {
  createRuntimeLayout,
  makeSafeMemorySegment,
  normalizeExplicitHermesHome,
  probeHermesCli,
  resolveHermesMemoryKey,
  runDoctor,
} from '@ovsr/platform';
import {
  DEFAULT_HERMES_RPC_TIMEOUT_MS,
  HERMES_ACP_ARGS,
  createDefaultDriverRegistry,
  createDriverDoctorProbe,
  createHermesAcpDriver,
  probeDriver,
} from '@ovsr/drivers';
import { makeRealTempDir } from '../support/test-fs.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_HERMES_SCRIPT = path.resolve(__dirname, '..', 'support', 'fake-hermes-acp.ts');

function withTempDir(prefix: string): string {
  return makeRealTempDir(prefix);
}

function makeFakeHermesSpawnSpec(scenario: Record<string, unknown>, dir: string) {
  const scenarioPath = path.join(dir, `hermes-scenario-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  fs.writeFileSync(scenarioPath, JSON.stringify(scenario), 'utf8');
  return {
    buildSpawnSpec: ({
      defaultArgs,
      env,
    }: {
      readonly defaultCommand: string;
      readonly defaultArgs: readonly string[];
      readonly cwd: string;
      readonly env: Record<string, string>;
      readonly context: DriverStartContextPort;
    }) => {
      assert.deepEqual(defaultArgs, HERMES_ACP_ARGS);
      return {
        command: process.execPath,
        args: [FAKE_HERMES_SCRIPT, ...defaultArgs],
        env: {
          ...env,
          OVSR_FAKE_HERMES_SCENARIO_FILE: scenarioPath,
        },
      };
    },
  };
}

function baseContext(overrides: Partial<DriverStartContextPort> = {}): DriverStartContextPort {
  return {
    runId: 'run-hermes-1',
    instanceId: 'inst-1',
    caseId: 'case-hermes-1',
    segment: 1,
    memberId: 'm1',
    role: 'hermes',
    adapter: 'hermes-acp',
    purpose: 'implement',
    access: 'write',
    brief: '执行 Hermes 任务',
    ephemeralTriState: 'unspecified',
    ...overrides,
  };
}

test('hermes-acp 继承用户 home、大小写不敏感隔离变量、显式 hermesHome 拒网络路径与 memoryKey 4 域计算', async () => {
  const dir = withTempDir('ovsr-w4a-hermes-env-');
  const logDefault = path.join(dir, 'default-env.json');
  const logExplicit = path.join(dir, 'explicit-env.json');
  const explicitHome = path.join(dir, 'custom-hermes-home');
  try {
    // 1. 默认继承 HOME / USERPROFILE / 外部 HERMES_HOME + 清洗宿主变量 + 大小写不敏感设置隔离变量
    const d1 = createHermesAcpDriver({
      ...makeFakeHermesSpawnSpec({ logPath: logDefault, replyText: 'Hermes env OK' }, dir),
      baseEnv: {
        HOME: '/fake/user/home',
        USERPROFILE: 'C:\\FakeUsers\\Demo',
        HERMES_HOME: 'C:\\FakeHermesExternal',
        hermes_ignore_rules: '0',
        Hermes_Accept_Hooks: '0',
        ANTIGRAVITY_CSRF_TOKEN: 'secret-token',
        PLUGIN_DATA: 'secret-plugin',
      },
    });
    const h1 = await d1.start(baseContext({ cwd: dir }));
    assert.equal(h1.capabilities.stop, 'protocol');
    const out1 = await h1.wait();
    assert.equal(out1.status, 'completed');
    assert.equal(out1.reportText, 'Hermes env OK');
    assert.equal(out1.bindingPatch?.['memoryScope'], 'case');
    assert.equal(out1.bindingPatch?.['memoryKey'], 'hermes:case:case-hermes-1:m1');

    const rec1 = JSON.parse(fs.readFileSync(logDefault, 'utf8')) as {
      envSample: Record<string, string | undefined>;
    };
    assert.equal(rec1.envSample['AGY_OVERSEER_WORKER_ROLE'], 'hermes');
    assert.equal(rec1.envSample['HERMES_IGNORE_RULES'], '1');
    assert.equal(rec1.envSample['HERMES_ACCEPT_HOOKS'], '1');
    assert.equal(rec1.envSample['HOME'], '/fake/user/home');
    assert.equal(rec1.envSample['USERPROFILE'], 'C:\\FakeUsers\\Demo');
    assert.equal(rec1.envSample['HERMES_HOME'], 'C:\\FakeHermesExternal');
    assert.equal(rec1.envSample['ANTIGRAVITY_CSRF_TOKEN'], undefined);
    assert.equal(rec1.envSample['PLUGIN_DATA'], undefined);

    // 2. 显式 hermesHome 覆写 HERMES_HOME 并创建目录
    const d2 = createHermesAcpDriver({
      ...makeFakeHermesSpawnSpec({ logPath: logExplicit }, dir),
      baseEnv: { HERMES_HOME: 'C:\\ShouldBeOverridden' },
    });
    const out2 = await (await d2.start(baseContext({ cwd: dir, hermesHome: explicitHome }))).wait();
    assert.equal(out2.status, 'completed');
    assert.equal(fs.existsSync(explicitHome), true);
    const rec2 = JSON.parse(fs.readFileSync(logExplicit, 'utf8')) as {
      envSample: Record<string, string | undefined>;
    };
    assert.equal(rec2.envSample['HERMES_HOME'], path.resolve(explicitHome));

    // 3. 显式 hermesHome 严格拒绝 UNC / 网络路径（含 percent 编码绕过）
    for (const badPath of ['\\\\evil-server\\share', '//evil-server/share', '%5c%5cevil%5cshare']) {
      assert.throws(() => normalizeExplicitHermesHome(badPath));
      const blocked = await (await d2.start(baseContext({ cwd: dir, hermesHome: badPath }))).wait();
      assert.equal(blocked.status, 'blocked');
      assert.equal(blocked.reason, 'invalid_hermes_home');
      assert.equal(blocked.preStartBlocked, true);
    }

    // 4. resolveHermesMemoryKey 4 域计算与独立盲审强制 run 域（零磁盘 I/O）
    assert.deepEqual(
      resolveHermesMemoryKey({ runId: 'r1', caseId: 'c1', memberId: 'm2' }),
      { memoryScope: 'case', memoryKey: 'hermes:case:c1:m2' },
    );
    assert.deepEqual(
      resolveHermesMemoryKey({ runId: 'r1' }),
      { memoryScope: 'run', memoryKey: 'hermes:run:r1' },
    );
    assert.deepEqual(
      resolveHermesMemoryKey({
        runId: 'r1',
        caseId: 'c1',
        runMemoryScope: 'project',
        checkoutKey: 'git:w:/repo',
      }),
      { memoryScope: 'project', memoryKey: `hermes:project:${makeSafeMemorySegment('git:w:/repo')}` },
    );
    assert.deepEqual(
      resolveHermesMemoryKey({
        runId: 'r1',
        caseId: 'c1',
        runMemoryScope: 'worker',
        workerId: 'custom-hermes',
      }),
      { memoryScope: 'worker', memoryKey: 'hermes:worker:custom-hermes' },
    );
    assert.deepEqual(
      resolveHermesMemoryKey({
        runId: 'r-blind',
        caseId: 'c1',
        runMemoryScope: 'project',
        independentBlind: true,
      }),
      { memoryScope: 'run', memoryKey: 'hermes:run:r-blind' },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hermes-acp 45s 默认 RPC、session/resume 禁降级、无冒号唯一后缀模型匹配、model_ambiguous 与 config_drift', async () => {
  const dir = withTempDir('ovsr-w4a-hermes-cfg-');
  const logSuffix = path.join(dir, 'suffix.json');
  const logAmbig = path.join(dir, 'ambig.json');
  const logResume = path.join(dir, 'resume.json');
  try {
    assert.equal(DEFAULT_HERMES_RPC_TIMEOUT_MS, 45_000);

    // 1. 无冒号唯一后缀匹配（requested 保留原值，observed 记完整回显，无 config_drift）
    const d1 = createHermesAcpDriver({
      ...makeFakeHermesSpawnSpec({ logPath: logSuffix }, dir),
    });
    const out1 = await (
      await d1.start(
        baseContext({
          cwd: dir,
          model: 'claude-sonnet-4',
          thoughtLevel: 'high',
        }),
      )
    ).wait();
    assert.equal(out1.status, 'completed');
    const req1 = out1.bindingPatch?.['requested'] as Record<string, unknown>;
    const obs1 = out1.bindingPatch?.['observed'] as Record<string, unknown>;
    assert.equal(req1['model'], 'claude-sonnet-4');
    assert.equal(obs1['model'], 'anthropic:claude-sonnet-4');
    assert.equal(obs1['effort'], 'high');
    assert.equal(obs1['mode'], 'workspace_session');
    assert.equal((out1.result?.['warnings'] as string[] | undefined)?.includes('config_drift') ?? false, false);

    // 2. 多命中后缀 -> model_ambiguous 启前阻断 model_unavailable 不发 prompt；effort 偏差仍完成并记 config_drift
    const ambigConfigOptions = [
      {
        id: 'model',
        category: 'model',
        currentValue: 'anthropic:shared-model',
        options: [{ value: 'anthropic:shared-model' }, { value: 'openrouter:shared-model' }],
      },
      { id: 'effort', category: 'effort', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }] },
      { id: 'edit_approval_policy', category: 'edit_approval_policy', currentValue: 'ask', options: [{ value: 'ask' }, { value: 'workspace_session' }] },
    ];
    const d2 = createHermesAcpDriver({
      ...makeFakeHermesSpawnSpec({ logPath: logAmbig, configOptions: ambigConfigOptions }, dir),
    });
    const out2 = await (await d2.start(baseContext({ cwd: dir, model: 'shared-model', thoughtLevel: 'high' }))).wait();
    assert.equal(out2.status, 'blocked');
    assert.equal(out2.reason, 'model_unavailable');
    assert.equal(out2.preStartBlocked, true);
    assert.ok(((out2.result?.['warnings'] as string[]) ?? []).includes('model_ambiguous'));
    const recAmbig = JSON.parse(fs.readFileSync(logAmbig, 'utf8')) as {
      methods: string[];
      paramsByMethod: Record<string, Array<{ configId?: string }>>;
    };
    assert.equal((recAmbig.paramsByMethod['session/set_config_option'] ?? []).some((c) => c.configId === 'model'), false, 'model_ambiguous 严禁发 set_config_option');
    assert.equal(recAmbig.methods.includes('session/prompt'), false);

    const d2Effort = createHermesAcpDriver({
      ...makeFakeHermesSpawnSpec({ configOptions: ambigConfigOptions, setConfigObservedOverride: { effort: 'low' } }, dir),
    });
    const out2Effort = await (await d2Effort.start(baseContext({ cwd: dir, model: 'anthropic:shared-model', thoughtLevel: 'high' }))).wait();
    assert.equal(out2Effort.status, 'completed');
    assert.ok(((out2Effort.result?.['warnings'] as string[]) ?? []).includes('config_drift'));

    // 3. session/resume 失败落 blocked/resume_failed + preStartBlocked:true，绝不降级 session/new
    const d3 = createHermesAcpDriver({
      ...makeFakeHermesSpawnSpec({ logPath: logResume, resumeMode: 'rpc_error' }, dir),
    });
    const out3 = await (
      await d3.start(baseContext({ cwd: dir, resumeSessionId: 'hermes-old-sess' }))
    ).wait();
    assert.equal(out3.status, 'blocked');
    assert.equal(out3.reason, 'resume_failed');
    assert.equal(out3.preStartBlocked, true);
    const recResume = JSON.parse(fs.readFileSync(logResume, 'utf8')) as { methods: string[] };
    assert.equal(recResume.methods.includes('session/new'), false);
    assert.equal(recResume.methods.includes('session/prompt'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hermes-acp 只读 edit_approval_policy 降级失败拒发 prompt，且 Gateway 证据缺终帧落 unknown/gateway_quiescence_unverified', async () => {
  const dir = withTempDir('ovsr-w4a-hermes-guard-');
  const logNoAsk = path.join(dir, 'no-ask.json');
  const logUnconfirmed = path.join(dir, 'unconfirmed.json');
  try {
    // 1. 只读任务观测 edit_approval_policy 非 ask 且缺 ask 选项 -> blocked/readonly_policy_downgrade_failed，不发 prompt
    const dNoAsk = createHermesAcpDriver({
      ...makeFakeHermesSpawnSpec(
        {
          logPath: logNoAsk,
          configOptions: [
            {
              id: 'edit_approval_policy',
              category: 'edit_approval_policy',
              currentValue: 'workspace_session',
              options: [{ value: 'workspace_session' }],
            },
          ],
        },
        dir,
      ),
    });
    const outNoAsk = await (
      await dNoAsk.start(baseContext({ cwd: dir, access: 'read', purpose: 'review' }))
    ).wait();
    assert.equal(outNoAsk.status, 'blocked');
    assert.equal(outNoAsk.reason, 'readonly_policy_downgrade_failed');
    assert.equal(outNoAsk.preStartBlocked, true);
    const recNoAsk = JSON.parse(fs.readFileSync(logNoAsk, 'utf8')) as { methods: string[] };
    assert.equal(recNoAsk.methods.includes('session/prompt'), false);

    // 2. 只读降级设置后未获确认 ask -> 同样阻断拒发
    const dUnconf = createHermesAcpDriver({
      ...makeFakeHermesSpawnSpec(
        {
          logPath: logUnconfirmed,
          configOptions: [
            {
              id: 'edit_approval_policy',
              category: 'edit_approval_policy',
              currentValue: 'workspace_session',
              options: [{ value: 'ask' }, { value: 'workspace_session' }],
            },
          ],
          setConfigObservedOverride: { edit_approval_policy: 'workspace_session' },
        },
        dir,
      ),
    });
    const outUnconf = await (
      await dUnconf.start(baseContext({ cwd: dir, access: 'read', purpose: 'research' }))
    ).wait();
    assert.equal(outUnconf.status, 'blocked');
    assert.equal(outUnconf.reason, 'readonly_policy_downgrade_failed');
    assert.equal(outUnconf.preStartBlocked, true);
    const recUnconf = JSON.parse(fs.readFileSync(logUnconfirmed, 'utf8')) as { methods: string[] };
    assert.equal(recUnconf.methods.includes('session/prompt'), false);

    // 3. Gateway 证据（session/update backgroundActive）+ 投递后无终帧即本地退出 -> unknown/gateway_quiescence_unverified
    const dGw = createHermesAcpDriver({
      ...makeFakeHermesSpawnSpec({ promptMode: 'gateway_update_then_exit' }, dir),
    });
    const outGw = await (await dGw.start(baseContext({ cwd: dir }))).wait();
    assert.equal(outGw.status, 'unknown');
    assert.equal(outGw.reason, 'gateway_quiescence_unverified');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Hermes CLI 缺安装诚实报错、超时/取消不误报未安装、注册表缓存 TTL 与三驱动 doctor/probe 齐平', async () => {
  const dir = withTempDir('ovsr-w4a-probe-');
  try {
    // 1. 缺 CLI -> available:false, exe:null, executable_not_found, warnings:['hermes_not_installed']
    const missing = await probeHermesCli({
      env: { PATH: '' },
      commonPaths: [],
    });
    assert.equal(missing.available, false);
    assert.equal(missing.exe, null);
    assert.equal(missing.reason, 'executable_not_found');
    assert.deepEqual(missing.warnings, ['hermes_not_installed']);

    // 直接启动缺 CLI 驱动 -> blocked/executable_not_found + preStartBlocked:true
    const missingDriver = createHermesAcpDriver({
      baseEnv: { PATH: '' },
      commonPaths: [],
    });
    const startBlocked = await (await missingDriver.start(baseContext({ cwd: dir }))).wait();
    assert.equal(startBlocked.status, 'blocked');
    assert.equal(startBlocked.reason, 'executable_not_found');
    assert.equal(startBlocked.preStartBlocked, true);

    // 2. 超时与取消分别返回 ETIMEDOUT / ABORTED + hermes_probe_failed（绝不误报未安装）
    const timedOut = await probeHermesCli({
      resolveExe: () => '/fake/bin/hermes',
      execProbe: async () => ({ ok: false, timedOut: true, code: 'ETIMEDOUT' }),
    });
    assert.equal(timedOut.available, false);
    assert.equal(timedOut.reason, 'ETIMEDOUT');
    assert.deepEqual(timedOut.warnings, ['hermes_probe_failed']);

    const ac = new AbortController();
    ac.abort();
    const aborted = await probeHermesCli({
      signal: ac.signal,
      resolveExe: () => '/fake/bin/hermes',
      execProbe: async () => ({ ok: true }),
    });
    assert.equal(aborted.available, false);
    assert.equal(aborted.reason, 'ABORTED');
    assert.deepEqual(aborted.warnings, ['hermes_probe_failed']);

    // 3. 注册表探测缓存（成功 60s / 失败 5s）与 Hermes 仅启用槽探测
    let nowMs = 1_000;
    let codexProbeCount = 0;
    let hermesProbeCount = 0;
    const registry = createDefaultDriverRegistry({
      includeAdapters: true,
      now: () => nowMs,
      agy: { resolveExe: () => '/fake/agy' },
      codex: {
        resolveExe: () => {
          codexProbeCount += 1;
          return codexProbeCount === 1 ? '/fake/codex' : null;
        },
        execProbe: async () => ({ ok: true }),
      },
      hermes: {
        resolveExe: () => {
          hermesProbeCount += 1;
          return null;
        },
      },
    });

    assert.equal((await registry.probe('codex-gpt')).available, true);
    nowMs += 30_000;
    assert.equal((await registry.probe('codex-gpt')).available, true);
    assert.equal(codexProbeCount, 1, '成功探测 60s 内命中缓存');
    nowMs += 31_000;
    assert.equal((await registry.probe('codex-gpt')).available, false);
    assert.equal(codexProbeCount, 2, '超过 60s 刷新缓存');

    // 无启用 hermes-acp 槽位时跳过目录探测
    assert.equal(await registry.probeHermesForCatalog(['agy-acp', 'codex-gpt']), null);
    assert.equal(hermesProbeCount, 0);
    // 有启用 hermes-acp 槽位时执行探测，且失败缓存 5s
    const catProbe = await registry.probeHermesForCatalog(['agy-acp', 'hermes-acp']);
    assert.equal(catProbe?.available, false);
    assert.equal(hermesProbeCount, 1);
    nowMs += 3_000;
    await registry.probe('hermes-acp');
    assert.equal(hermesProbeCount, 1, '失败探测 5s 内命中缓存');
    nowMs += 3_000;
    await registry.probe('hermes-acp');
    assert.equal(hermesProbeCount, 2, '超过 5s 刷新失败缓存');

    // 4. ./probe 离线注入 + runDoctor 三驱动齐平 + workers.json 只读校验（绝不回写 v1 文件）
    const workersPath = path.join(dir, 'workers.json');
    const v1Text = JSON.stringify({
      schemaVersion: 1,
      revision: 2,
      slots: { worker: { model: 'gemini-4-carbon', effort: 'high' } },
      presets: [{ id: 'custom-opus', adapter: 'agy-acp', model: 'claude-opus-5-5', effort: 'xhigh' }],
    });
    fs.writeFileSync(workersPath, v1Text, 'utf8');

    const probeOpts = {
      resolveExe: (cmd: string) => (cmd === 'hermes' ? null : `/offline/${cmd}`),
      execCodexProbe: async () => ({ ok: true }),
      commonPaths: [] as string[],
      env: { PATH: '' },
    };
    const pCodex = await probeDriver('codex-gpt', probeOpts);
    assert.equal(pCodex.available, true);
    const pHermes = await probeDriver('hermes-acp', probeOpts);
    assert.equal(pHermes.available, false);
    assert.equal(pHermes.reason, 'executable_not_found');

    const layout = createRuntimeLayout({
      profile: 'next',
      mode: 'dev',
      rootDir: dir,
      pluginDataDir: path.join(dir, 'data'),
    });
    const report = await runDoctor({
      layout,
      workersConfigPath: workersPath,
      probes: [
        createDriverDoctorProbe('agy-acp', probeOpts),
        createDriverDoctorProbe('codex-gpt', probeOpts),
        createDriverDoctorProbe('hermes-acp', probeOpts),
      ],
    });
    assert.equal(report.ok, true);
    assert.ok(report.checks.some((c) => c.name === 'workers-config' && c.status === 'ok'));
    assert.ok(report.checks.some((c) => c.name === 'driver:agy-acp' && c.status === 'ok'));
    assert.ok(report.checks.some((c) => c.name === 'driver:codex-gpt' && c.status === 'ok'));
    assert.ok(report.checks.some((c) => c.name === 'driver:hermes-acp' && c.status === 'warn'));
    assert.equal(fs.readFileSync(workersPath, 'utf8'), v1Text, 'v1 workers.json 只读校验严禁回写磁盘');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Rework 回归：Hermes 双选项/切模型后只读降级守卫、Gateway 投递后阻断留锁、探活清洗宿主变量与默认 ./probe', async () => {
  const dir = withTempDir('ovsr-w4a-hermes-rework-');
  const logDual = path.join(dir, 'dual-mode.json');
  const logFlip = path.join(dir, 'flip-policy.json');
  try {
    // 1. 服务端同时暴露 mode=ask 与 edit_approval_policy=workspace_session 时，严禁被 mode 别名蒙混跳过降级
    const dDual = createHermesAcpDriver({
      ...makeFakeHermesSpawnSpec(
        {
          logPath: logDual,
          configOptions: [
            { id: 'mode', category: 'mode', currentValue: 'ask', options: [{ value: 'ask' }] },
            {
              id: 'edit_approval_policy',
              category: 'edit_approval_policy',
              currentValue: 'workspace_session',
              options: [{ value: 'workspace_session' }], // 缺 ask -> 必须阻断
            },
          ],
        },
        dir,
      ),
    });
    const outDual = await (
      await dDual.start(baseContext({ cwd: dir, access: 'read', purpose: 'review' }))
    ).wait();
    assert.equal(outDual.status, 'blocked');
    assert.equal(outDual.reason, 'readonly_policy_downgrade_failed');
    assert.equal(outDual.preStartBlocked, true);
    const recDual = JSON.parse(fs.readFileSync(logDual, 'utf8')) as { methods: string[] };
    assert.equal(recDual.methods.includes('session/prompt'), false);

    // 2. 初始 edit_approval_policy=ask，但切换 model 后回包翻转为 workspace_session -> 必须触发降级并确认 ask
    const dFlip = createHermesAcpDriver({
      ...makeFakeHermesSpawnSpec(
        {
          logPath: logFlip,
          configOptions: [
            {
              id: 'model',
              category: 'model',
              currentValue: 'anthropic:claude-sonnet-4',
              options: [{ value: 'anthropic:claude-sonnet-4' }, { value: 'openai:gpt-5' }],
            },
            {
              id: 'edit_approval_policy',
              category: 'edit_approval_policy',
              currentValue: 'ask',
              options: [{ value: 'ask' }, { value: 'workspace_session' }],
            },
          ],
          setConfigOptionsResponseById: {
            model: [
              { id: 'model', category: 'model', currentValue: 'openai:gpt-5' },
              {
                id: 'edit_approval_policy',
                category: 'edit_approval_policy',
                currentValue: 'workspace_session',
                options: [{ value: 'ask' }, { value: 'workspace_session' }],
              },
            ],
          },
        },
        dir,
      ),
    });
    const outFlip = await (
      await dFlip.start(
        baseContext({ cwd: dir, access: 'read', purpose: 'review', model: 'openai:gpt-5' }),
      )
    ).wait();
    assert.equal(outFlip.status, 'completed');
    const recFlip = JSON.parse(fs.readFileSync(logFlip, 'utf8')) as {
      paramsByMethod: Record<string, Array<{ configId?: string; value?: string }>>;
    };
    const setCalls = recFlip.paramsByMethod['session/set_config_option'] ?? [];
    assert.ok(
      setCalls.some((c) => c.configId === 'edit_approval_policy' && c.value === 'ask'),
      '切模型后策略翻转必须重读并降级为 ask',
    );

    // 3a. 纯能力宣告（agentCapabilities.gateway: true）不构成活跃后台活动 -> gatewayState='capabilityDeclared'，严禁触发 gateway_quiescence_unverified 留锁（缺终帧仍按普通 ACP 走 missing_terminal_frame）
    const dGwCapOnly = createHermesAcpDriver({
      ...makeFakeHermesSpawnSpec(
        {
          agentCapabilities: { gateway: true },
          promptMode: 'gateway_permission_then_exit',
        },
        dir,
      ),
    });
    const outGwCapOnly = await (await dGwCapOnly.start(baseContext({ cwd: dir }))).wait();
    assert.equal(outGwCapOnly.bindingPatch?.['gatewayState'], 'capabilityDeclared');
    assert.notEqual(outGwCapOnly.reason, 'gateway_quiescence_unverified');
    assert.equal(outGwCapOnly.reason, 'missing_terminal_frame');

    // 3b. 真实后台活动（session 响应 backgroundActive: true）+ 权限阻断后缺终帧退出 -> gatewayState='confirmedActive' 且落 unknown/gateway_quiescence_unverified 留锁
    const dGwPerm = createHermesAcpDriver({
      ...makeFakeHermesSpawnSpec(
        {
          agentCapabilities: { gateway: true },
          sessionOpenExtra: { backgroundActive: true },
          promptMode: 'gateway_permission_then_exit',
        },
        dir,
      ),
    });
    const outGwPerm = await (await dGwPerm.start(baseContext({ cwd: dir }))).wait();
    assert.equal(outGwPerm.status, 'unknown');
    assert.equal(outGwPerm.reason, 'gateway_quiescence_unverified');
    assert.equal(outGwPerm.bindingPatch?.['gatewayState'], 'confirmedActive');

    // 4. 运行期 config_option_update 须保留在最终 observed，不被发送前快照倒覆盖
    const dLiveCfg = createHermesAcpDriver({
      ...makeFakeHermesSpawnSpec(
        {
          emitRuntimeConfigUpdate: {
            sessionUpdate: 'config_option_update',
            configId: 'model',
            value: 'openai:gpt-5',
          },
        },
        dir,
      ),
    });
    const outLiveCfg = await (await dLiveCfg.start(baseContext({ cwd: dir }))).wait();
    assert.equal(outLiveCfg.status, 'completed');
    assert.equal((outLiveCfg.bindingPatch?.['observed'] as Record<string, unknown>)['model'], 'openai:gpt-5');

    // 5. probeHermesCli 清洗宿主敏感 env 且 hermes-acp.probe() 尊重 options.executable
    let capturedProbeEnv: Readonly<Record<string, string | undefined>> = {};
    const pClean = await probeHermesCli({
      env: {
        PATH: '',
        ANTIGRAVITY_CSRF_TOKEN: 'secret',
        PLUGIN_DATA: 'secret-data',
        KEEP_SAFE: '1',
      },
      resolveExe: () => '/fake/hermes-custom',
      execProbe: async (_exe, _args, opts) => {
        capturedProbeEnv = opts.env;
        return { ok: true };
      },
    });
    assert.equal(pClean.available, true);
    assert.equal(capturedProbeEnv['ANTIGRAVITY_CSRF_TOKEN'], undefined);
    assert.equal(capturedProbeEnv['PLUGIN_DATA'], undefined);
    assert.equal(capturedProbeEnv['AGY_OVERSEER_WORKER_ROLE'], 'hermes');
    assert.equal(capturedProbeEnv['KEEP_SAFE'], '1');

    const dCustomExe = createHermesAcpDriver({
      executable: '/explicit/hermes-bin',
      execProbe: async (exe) => ({ ok: exe === '/explicit/hermes-bin' }),
    });
    const pCustom = await dCustomExe.probe!();
    assert.equal(pCustom.available, true);
    assert.equal(pCustom.exe, '/explicit/hermes-bin');

    // 6. 无参 probeDriver('codex-gpt') 在隔离空 PATH + CODEX_CLI_PATH 哨兵下确定性走真实适配器并返回 executable_not_found（绝不触碰宿主 Codex Desktop / MSIX 或 ~/.codex）
    const emptyBinDir = path.join(dir, 'empty-bin');
    fs.mkdirSync(emptyBinDir, { recursive: true });
    const savedEnv = new Map<string, string | undefined>();
    const isolateKeys = ['PATH', 'Path', 'path', 'CODEX_CLI_PATH', 'CODEX_HOME'];
    for (const k of isolateKeys) {
      savedEnv.set(k, process.env[k]);
      if (k.toLowerCase() === 'path') {
        process.env[k] = emptyBinDir;
      } else if (k === 'CODEX_CLI_PATH') {
        process.env[k] = path.join(emptyBinDir, 'missing-codex');
      } else {
        delete process.env[k];
      }
    }
    try {
      const defaultProbe = await probeDriver('codex-gpt');
      assert.equal(defaultProbe.available, false);
      assert.equal(defaultProbe.reason, 'executable_not_found');
    } finally {
      for (const [k, v] of savedEnv.entries()) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    // 7. Rework-2：session/resume 单选项回放 edit_approval_policy=workspace_session 触发只读降级；
    //    降级回包仅含 mode=ask（省略 edit_approval_policy）拒绝误放行；onBeforeSend 期间翻转亦在发前阻断
    const logReplay = path.join(dir, 'replay-readonly.json');
    const dReplay = createHermesAcpDriver({
      ...makeFakeHermesSpawnSpec(
        {
          logPath: logReplay,
          resumeMode: 'ok',
          resumeReplaySingleConfigUpdate: {
            configId: 'edit_approval_policy',
            value: 'workspace_session',
          },
          setConfigOptionsResponseById: {
            edit_approval_policy: [{ id: 'mode', category: 'mode', currentValue: 'ask' }],
          },
        },
        dir,
      ),
    });
    const outReplay = await (
      await dReplay.start(
        baseContext({
          cwd: dir,
          access: 'read',
          purpose: 'review',
          resumeSessionId: 'hermes-resume-1',
        }),
      )
    ).wait();
    assert.equal(outReplay.status, 'blocked');
    assert.equal(outReplay.reason, 'readonly_policy_downgrade_failed');
    assert.equal(outReplay.preStartBlocked, true);
    const recReplay = JSON.parse(fs.readFileSync(logReplay, 'utf8')) as { methods: string[] };
    assert.equal(recReplay.methods.includes('session/prompt'), false);

    const logDriftBeforeSend = path.join(dir, 'drift-before-send.json');
    const dDrift = createHermesAcpDriver({
      ...makeFakeHermesSpawnSpec(
        {
          logPath: logDriftBeforeSend,
          emitConfigUpdateAfterOpenMs: {
            delayMs: 15,
            configId: 'edit_approval_policy',
            value: 'workspace_session',
          },
        },
        dir,
      ),
    });
    const outDrift = await (
      await dDrift.start(
        baseContext({
          cwd: dir,
          access: 'read',
          purpose: 'review',
          hooks: {
            async onBeforeSend() {
              await new Promise((r) => setTimeout(r, 60));
            },
          },
        }),
      )
    ).wait();
    assert.equal(outDrift.status, 'blocked');
    assert.equal(outDrift.reason, 'readonly_policy_downgrade_failed');
    assert.equal(outDrift.preStartBlocked, true);
    const recDrift = JSON.parse(fs.readFileSync(logDriftBeforeSend, 'utf8')) as { methods: string[] };
    assert.equal(recDrift.methods.includes('session/prompt'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('D-01 & D-04 回归：set_config_option 局部回包保留 edit_approval_policy；只读未暴露策略追加去重 readonly_policy_unverified', async () => {
  const dir = withTempDir('ovsr-hermes-d01-d04-');
  const logPartial = path.join(dir, 'partial.json');
  try {
    // 1. 切模型返回局部 configOptions 省略 edit_approval_policy，随后仍触发只读降级（且不遗漏既有策略）
    const dPartial = createHermesAcpDriver({
      ...makeFakeHermesSpawnSpec(
        {
          logPath: logPartial,
          configOptions: [
            { id: 'model', category: 'model', currentValue: 'anthropic:claude', options: [{ value: 'anthropic:claude' }, { value: 'openai:gpt-5' }] },
            { id: 'edit_approval_policy', category: 'edit_approval_policy', currentValue: 'workspace_session', options: [{ value: 'ask' }, { value: 'workspace_session' }] },
          ],
          setConfigOptionsResponseById: {
            model: [{ id: 'model', category: 'model', currentValue: 'openai:gpt-5' }],
          },
        },
        dir,
      ),
    });
    const outPartial = await (
      await dPartial.start(baseContext({ cwd: dir, access: 'read', purpose: 'review', model: 'openai:gpt-5' }))
    ).wait();
    assert.equal(outPartial.status, 'completed');
    assert.equal((outPartial.bindingPatch?.['observed'] as Record<string, unknown>)['mode'], 'ask');
    const recPartial = JSON.parse(fs.readFileSync(logPartial, 'utf8')) as {
      paramsByMethod: Record<string, Array<{ configId?: string; value?: string }>>;
    };
    assert.ok((recPartial.paramsByMethod['session/set_config_option'] ?? []).some((c) => c.configId === 'edit_approval_policy' && c.value === 'ask'));

    // 2. 只读任务下服务端未暴露 edit_approval_policy：不强停、不伪造 observed.mode，追加去重 readonly_policy_unverified
    const dUnverified = createHermesAcpDriver({
      ...makeFakeHermesSpawnSpec(
        {
          configOptions: [
            { id: 'model', category: 'model', currentValue: 'anthropic:claude', options: [{ value: 'anthropic:claude' }] },
          ],
        },
        dir,
      ),
    });
    const outUnverified = await (
      await dUnverified.start(baseContext({ cwd: dir, access: 'read', purpose: 'review' }))
    ).wait();
    assert.equal(outUnverified.status, 'completed');
    assert.equal((outUnverified.bindingPatch?.['observed'] as Record<string, unknown>)['mode'], null);
    const warnings = (outUnverified.result?.['warnings'] as string[]) ?? [];
    assert.equal(warnings.filter((w) => w === 'readonly_policy_unverified').length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 3：hermes-acp 显式 mode:null 与省略等价（只读维持 ask 守卫，写任务维持默认 workspace_session）', async () => {
  const dir = withTempDir('ovsr-hermes-w3-mode-null-');
  const logRo = path.join(dir, 'ro-null.json');
  const logWr = path.join(dir, 'wr-null.json');
  try {
    const dRo = createHermesAcpDriver({
      ...makeFakeHermesSpawnSpec(
        {
          logPath: logRo,
          configOptions: [
            { id: 'model', category: 'model', currentValue: 'anthropic:claude', options: [{ value: 'anthropic:claude' }] },
            { id: 'edit_approval_policy', category: 'edit_approval_policy', currentValue: 'workspace_session', options: [{ value: 'ask' }, { value: 'workspace_session' }] },
          ],
        },
        dir,
      ),
    });
    const outRo = await (
      await dRo.start(baseContext({ cwd: dir, access: 'read', purpose: 'review', mode: null }))
    ).wait();
    assert.equal(outRo.status, 'completed');
    assert.equal((outRo.bindingPatch?.['requested'] as Record<string, unknown>)['mode'], null);
    assert.equal((outRo.bindingPatch?.['observed'] as Record<string, unknown>)['mode'], 'ask');
    const recRo = JSON.parse(fs.readFileSync(logRo, 'utf8')) as {
      paramsByMethod: Record<string, Array<{ configId?: string; value?: string }>>;
    };
    assert.ok((recRo.paramsByMethod['session/set_config_option'] ?? []).some((c) => c.configId === 'edit_approval_policy' && c.value === 'ask'));

    const dWr = createHermesAcpDriver({
      ...makeFakeHermesSpawnSpec(
        {
          logPath: logWr,
          configOptions: [
            { id: 'model', category: 'model', currentValue: 'anthropic:claude', options: [{ value: 'anthropic:claude' }] },
            { id: 'edit_approval_policy', category: 'edit_approval_policy', currentValue: 'ask', options: [{ value: 'ask' }, { value: 'workspace_session' }] },
          ],
        },
        dir,
      ),
    });
    const outWr = await (
      await dWr.start(baseContext({ cwd: dir, access: 'write', purpose: 'implement', mode: null }))
    ).wait();
    assert.equal(outWr.status, 'completed');
    assert.equal((outWr.bindingPatch?.['requested'] as Record<string, unknown>)['mode'], 'workspace_session');
    assert.equal((outWr.bindingPatch?.['observed'] as Record<string, unknown>)['mode'], 'workspace_session');
    const recWr = JSON.parse(fs.readFileSync(logWr, 'utf8')) as {
      paramsByMethod: Record<string, Array<{ configId?: string; value?: string }>>;
    };
    assert.ok((recWr.paramsByMethod['session/set_config_option'] ?? []).some((c) => c.configId === 'edit_approval_policy' && c.value === 'workspace_session'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

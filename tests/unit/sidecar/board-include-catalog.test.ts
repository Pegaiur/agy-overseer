// tests/unit/sidecar/board-include-catalog.test.ts — 后端 overseer_board_list includeCatalog 参数校验与跳过目录/驱动探测单测

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  type DriverRegistryPort,
} from '@ovsr/protocol';
import { CANONICAL_TOOL_DEFINITIONS } from '@ovsr/protocol/tools';
import type { StoreHandle } from '@ovsr/store';
import { validateBoardListInput } from '../../../packages/mcp/src/board-mcp.ts';
import { InvalidParamsError } from '../../../packages/mcp/src/validation.ts';
import { handleBoardList } from '../../../packages/sidecar/src/board-service.ts';
import type { WorkersConfigLoader } from '../../../packages/sidecar/src/workers.ts';

function createFakeStoreAndLoader() {
  let listBoardWorkspacesCalls = 0;
  let buildCatalogCalls = 0;

  const store: Pick<StoreHandle, 'listBoard' | 'listBoardWorkspaces'> = {
    listBoardWorkspaces() {
      listBoardWorkspacesCalls += 1;
      return [
        {
          id: 'ws-1',
          checkoutKey: 'k1',
          checkoutRoot: '/demo/repo',
          repoKey: 'repo',
          kind: 'direct',
          baseCommit: 'abc',
          ownerCaseId: null,
          writerRunId: null,
          lifecycle: {},
          createdAt: '2026-12-25T00:00:00.000Z',
          updatedAt: '2026-12-25T00:00:00.000Z',
        },
      ];
    },
    listBoard() {
      return {
        asOf: '2026-12-25T00:00:00.000Z',
        runs: [],
        cases: [],
        activeWorkers: [],
        nextCursor: null,
        casesNextCursor: null,
        activeRunCount: 0,
        activeCaseCount: 0,
        waitingCaseCount: 0,
        unresolvedUnknownCount: 0,
        totalRunCount: 0,
        totalCaseCount: 0,
        blockedBy: [],
      };
    },
  };

  const drivers = {} as unknown as DriverRegistryPort;
  const workersLoader = {
    async buildCatalogProjection() {
      buildCatalogCalls += 1;
      return {
        workersRevision: 2,
        workersSource: 'file',
        workersStatus: 'ok',
        driverPriority: ['agy-acp', 'codex-gpt', 'hermes-acp'],
        workers: [{ id: 'worker', available: true }],
        workerWarnings: [],
      };
    },
  } as unknown as WorkersConfigLoader;

  return {
    store,
    drivers,
    workersLoader,
    getCounts: () => ({ listBoardWorkspacesCalls, buildCatalogCalls }),
  };
}

test('overseer_board_list schema 与 MCP 校验支持可选布尔 includeCatalog 并拒绝非布尔入参', () => {
  const def = CANONICAL_TOOL_DEFINITIONS.find((d) => d.name === 'overseer_board_list');
  assert.ok(def);
  assert.deepEqual(def.inputSchema.properties?.['includeCatalog'], { type: 'boolean' });

  assert.deepEqual(validateBoardListInput({}), {});
  assert.deepEqual(validateBoardListInput({ includeCatalog: true }), { includeCatalog: true });
  assert.deepEqual(validateBoardListInput({ includeCatalog: false }), { includeCatalog: false });

  for (const bad of ['false', 0, 1, null, {}, []]) {
    assert.throws(
      () => validateBoardListInput({ includeCatalog: bad }),
      (err) => err instanceof InvalidParamsError,
      `非布尔值 ${JSON.stringify(bad)} 必须被 MCP 校验拒绝`,
    );
  }
});

test('handleBoardList 在 includeCatalog=false 时真正跳过目录/驱动探测且省略目录键，省略或 true 保持完整兼容', async () => {
  const { store, drivers, workersLoader, getCounts } = createFakeStoreAndLoader();

  // 1. includeCatalog: false -> 零 buildCatalogProjection / 零 listBoardWorkspaces，响应省略全部目录键
  const lightRes = await handleBoardList({
    input: { scope: 'all', includeCatalog: false },
    actor: { conversationId: 'conv-1' },
    store,
    drivers,
    workersLoader,
  });
  assert.deepEqual(getCounts(), { listBoardWorkspacesCalls: 0, buildCatalogCalls: 0 });
  assert.equal(lightRes['hasConversationContext'], true);
  assert.equal(lightRes['asOf'], '2026-12-25T00:00:00.000Z');
  for (const omittedKey of [
    'workspaces',
    'workers',
    'activeWorkers',
    'workersSource',
    'workersStatus',
    'workersRevision',
    'workerWarnings',
    'driverPriority',
  ]) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(lightRes, omittedKey),
      false,
      `includeCatalog=false 时应省略字段 ${omittedKey}`,
    );
  }

  // 2. 省略 includeCatalog（默认 true）-> 完整执行目录加载与驱动探测
  const defaultRes = await handleBoardList({
    input: { scope: 'all' },
    actor: { conversationId: 'conv-1' },
    store,
    drivers,
    workersLoader,
  });
  assert.deepEqual(getCounts(), { listBoardWorkspacesCalls: 1, buildCatalogCalls: 1 });
  assert.ok(Array.isArray(defaultRes['workspaces']));
  assert.ok(Array.isArray(defaultRes['workers']));
  assert.equal(defaultRes['workersStatus'], 'ok');
  assert.deepEqual(defaultRes['workerWarnings'], []);
  assert.equal(defaultRes['workersRevision'], 2);

  // 3. 显式 includeCatalog: true -> 完整目录响应
  const explicitTrueRes = await handleBoardList({
    input: { scope: 'all', includeCatalog: true },
    actor: { conversationId: 'conv-1' },
    store,
    drivers,
    workersLoader,
  });
  assert.deepEqual(getCounts(), { listBoardWorkspacesCalls: 2, buildCatalogCalls: 2 });
  assert.equal(explicitTrueRes['workersStatus'], 'ok');

  // 4. Sidecar 层同样拒绝非布尔 includeCatalog
  await assert.rejects(
    () =>
      handleBoardList({
        input: { includeCatalog: 'false' },
        store,
        drivers,
        workersLoader,
      }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );
});

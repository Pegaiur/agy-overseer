// 注册表兼容 Fake Driver 工厂：
// 普通业务 Fake 默认省略静态 capabilities（由生产 createDriverRegistry 从 src/shared/workers.mjs 自动补齐）；
// 仅注册表专属负例才显式传入 overrideCapabilities。
import { createDriverRegistry } from '../../../src/adapters/driver-registry.mjs';
import { REGISTERED_DRIVERS } from '../../../src/shared/workers.mjs';

export function createFakeDriver({
  id = 'agy-acp',
  available = true,
  reason = null,
  warnings = undefined,
  probeCapabilities = undefined,
  overrideCapabilities = undefined,
  probe = undefined,
  onStart = undefined,
  onStop = undefined,
  onDispose = undefined,
  omitStop = false,
  reconcileRun = undefined,
  ...unknownOptions
} = {}) {
  const unknownKeys = Object.keys(unknownOptions);
  if (unknownKeys.length > 0) {
    throw new TypeError(
      `createFakeDriver 不支持未知选项：${unknownKeys.join(', ')}（如需覆盖静态能力请使用 overrideCapabilities）`,
    );
  }
  const driver = {
    id,
    async probe() {
      if (typeof probe === 'function') {
        return probe();
      }
      const res = {
        id,
        available,
        reason: available ? null : (reason || 'executable_not_found'),
        warnings: warnings ?? (available ? [] : ['mock_unavailable']),
      };
      if (probeCapabilities !== undefined) {
        res.capabilities = probeCapabilities;
      }
      return res;
    },
    start(spec, ctx) {
      let resolveDone;
      const done = new Promise((resolve) => {
        resolveDone = resolve;
      });
      let finished = false;
      const finish = (outcome) => {
        if (finished) return;
        finished = true;
        resolveDone(outcome);
      };
      let stopImpl = onStop
        ? () => onStop(spec, ctx, { finish })
        : () => {
            finish({ status: 'cancelled', reason: 'cancelled_by_stop', message: 'stopped' });
          };
      let disposeImpl = onDispose
        ? () => onDispose(spec, ctx, { finish })
        : () => {};

      const setStop = (fn) => {
        stopImpl = fn;
      };
      const setDispose = (fn) => {
        disposeImpl = fn;
      };

      Promise.resolve()
        .then(() => {
          if (typeof onStart === 'function') {
            return onStart(spec, ctx, { finish, setStop, setDispose });
          }
          finish({ status: 'completed', reason: 'completed', reportText: 'ok' });
          return undefined;
        })
        .catch((err) => {
          finish({
            status: 'failed',
            reason: 'mock_error',
            message: err?.message || String(err),
          });
        });

      const handle = {
        done,
        dispose: () => Promise.resolve(disposeImpl()),
      };
      if (!omitStop) {
        handle.stop = () => Promise.resolve(stopImpl());
      }
      return handle;
    },
  };

  if (overrideCapabilities !== undefined) {
    driver.capabilities = overrideCapabilities;
  }
  if (typeof reconcileRun === 'function') {
    driver.reconcileRun = reconcileRun;
  }
  return driver;
}

/**
 * 生成默认三驱动 Fake（省略静态 capabilities，交由生产 driver-registry 自动补齐）。
 */
export function createDefaultFakeDrivers() {
  return REGISTERED_DRIVERS.map((id) => createFakeDriver({ id }));
}

export function createFakeDriverRegistry({ drivers = undefined, defaultsOptions = undefined } = {}) {
  const resolvedDrivers = Array.isArray(drivers) ? drivers : createDefaultFakeDrivers();
  return createDriverRegistry({ drivers: resolvedDrivers, defaultsOptions });
}

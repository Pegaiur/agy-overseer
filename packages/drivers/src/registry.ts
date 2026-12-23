// packages/drivers/src/registry.ts — 驱动注册表（三平级驱动描述符 + DriverAdapter 注册与释放）

import {
  ContractError,
  ERROR_CODES,
  type DriverRegistryPort,
} from '@ovsr/protocol';
import type { DriverAdapter } from './types.ts';

export const DRIVER_IDS = Object.freeze(['agy-acp', 'codex-gpt', 'hermes-acp'] as const);

export type DriverId = (typeof DRIVER_IDS)[number];

export interface DriverDescriptor {
  readonly id: DriverId;
  readonly label: string;
  readonly transport: 'acp' | 'stdio';
  readonly implemented: boolean;
}

export class DriverRegistry implements DriverRegistryPort {
  readonly #drivers = new Map<DriverId, DriverDescriptor>();
  readonly #adapters = new Map<string, DriverAdapter>();

  register(descriptor: DriverDescriptor): this {
    this.#drivers.set(descriptor.id, Object.freeze({ ...descriptor }));
    return this;
  }

  registerAdapter(adapter: DriverAdapter): this {
    this.#adapters.set(adapter.id, adapter);
    if ((DRIVER_IDS as readonly string[]).includes(adapter.id)) {
      const id = adapter.id as DriverId;
      const prev = this.#drivers.get(id);
      this.#drivers.set(
        id,
        Object.freeze({
          id,
          label: adapter.label,
          transport: adapter.transport === 'stdio' ? 'stdio' : (prev?.transport ?? 'acp'),
          implemented: adapter.implemented,
        }),
      );
    }
    return this;
  }

  get(id: DriverId): DriverDescriptor {
    const found = this.#drivers.get(id);
    if (!found) {
      throw new ContractError(ERROR_CODES.DRIVER_UNAVAILABLE, `未注册的驱动：${id}`);
    }
    return found;
  }

  has(id: DriverId): boolean {
    return this.#drivers.has(id);
  }

  list(): readonly DriverDescriptor[] {
    return [...this.#drivers.values()];
  }

  getAdapter(id: string): DriverAdapter {
    const adapter = this.#adapters.get(id);
    if (!adapter || !adapter.implemented) {
      throw new ContractError(
        ERROR_CODES.DRIVER_UNAVAILABLE,
        `驱动 ${id} 不可用或尚未实现。`,
        { reason: 'driver_unavailable', details: { adapter: id } },
      );
    }
    return adapter;
  }

  hasAdapter(id: string): boolean {
    const adapter = this.#adapters.get(id);
    return Boolean(adapter && adapter.implemented);
  }

  listAdapters(): readonly DriverAdapter[] {
    return [...this.#adapters.values()];
  }

  async disposeAll(): Promise<void> {
    const errors: unknown[] = [];
    for (const adapter of this.#adapters.values()) {
      if (typeof adapter.dispose === 'function') {
        try {
          await adapter.dispose();
        } catch (err) {
          errors.push(err);
        }
      }
    }
    if (errors.length > 0) {
      throw errors[0];
    }
  }
}

export function createDefaultDriverRegistry(): DriverRegistry {
  return new DriverRegistry()
    .register({
      id: 'agy-acp',
      label: 'Antigravity ACP',
      transport: 'acp',
      implemented: false,
    })
    .register({
      id: 'codex-gpt',
      label: 'Codex Stdio',
      transport: 'stdio',
      implemented: false,
    })
    .register({
      id: 'hermes-acp',
      label: 'Hermes ACP',
      transport: 'acp',
      implemented: false,
    });
}

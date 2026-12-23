// packages/drivers/src/registry.ts — 三平级驱动注册表骨架（Wave 2/4 接入真实驱动）

import { ContractError, ERROR_CODES } from '@ovsr/protocol';

export const DRIVER_IDS = Object.freeze(['agy-acp', 'codex-gpt', 'hermes-acp'] as const);

export type DriverId = (typeof DRIVER_IDS)[number];

export interface DriverDescriptor {
  readonly id: DriverId;
  readonly label: string;
  readonly transport: 'acp' | 'stdio';
  readonly implemented: boolean;
}

export class DriverRegistry {
  readonly #drivers = new Map<DriverId, DriverDescriptor>();

  register(descriptor: DriverDescriptor): this {
    this.#drivers.set(descriptor.id, Object.freeze({ ...descriptor }));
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

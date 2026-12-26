// packages/drivers/src/capabilities.ts — 三平级驱动静态能力基线表（无环叶模块，直接复用 @ovsr/protocol 单一真相源）

import {
  CANONICAL_DRIVER_IDS,
  STATIC_DRIVER_CAPABILITIES,
  type CanonicalDriverId,
  type DriverStaticCapabilities,
} from '@ovsr/protocol';

export const DRIVER_IDS = CANONICAL_DRIVER_IDS;

export type DriverId = CanonicalDriverId;

/** 三平级驱动静态能力基线表（与 @ovsr/protocol#STATIC_DRIVER_CAPABILITIES 同源，严禁跨驱动静默降档替换）。 */
export { STATIC_DRIVER_CAPABILITIES };
export type { DriverStaticCapabilities };

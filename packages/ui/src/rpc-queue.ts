// packages/ui/src/rpc-queue.ts — 保守 <=4 并发 tools/call 调度器（为 overseer_stop 保留高优先级通道，杜绝停止饿死）

import { BOARD_TOOL_NAMES, type BoardToolName } from '@ovsr/protocol/ui';
import type { McpAppLike, McpToolResultLike } from './host-bridge.ts';

export const MAX_BOARD_RPC_CONCURRENCY = 4 as const;

export type BoardRpcPriority = 'high' | 'normal';

export interface BoardRpcQueueOptions {
  readonly maxConcurrent?: number;
}

export interface BoardRpcQueue {
  callServerTool(
    toolName: BoardToolName,
    args: Readonly<Record<string, unknown>>,
    priority?: BoardRpcPriority,
  ): Promise<McpToolResultLike>;
  getStats(): {
    readonly inFlight: number;
    readonly normalInFlight: number;
    readonly queuedHigh: number;
    readonly queuedNormal: number;
    readonly maxConcurrent: number;
  };
}

interface QueuedRpcEntry {
  readonly toolName: BoardToolName;
  readonly args: Readonly<Record<string, unknown>>;
  readonly priority: BoardRpcPriority;
  readonly resolve: (value: McpToolResultLike) => void;
  readonly reject: (reason: unknown) => void;
}

/**
 * 创建保守 <=4 并发的看板 tools/call 调度器：
 * - 总在途并发严格不超过 maxConcurrent（默认 4）；
 * - 当 maxConcurrent >= 2 时，普通请求（轮询/详情/切片）最多占用 maxConcurrent - 1 槽位，
 *   恒定为高优先级停止动作（overseer_stop）保留 1 条专用应急通道；
 * - 所有队列出队时高优先级始终先于普通请求，确保停止绝不被后台轮询或慢详情饿死。
 */
export function createBoardRpcQueue(
  app: McpAppLike,
  options: BoardRpcQueueOptions = {},
): BoardRpcQueue {
  const maxConcurrent = Math.max(
    1,
    Math.min(
      MAX_BOARD_RPC_CONCURRENCY,
      Math.floor(options.maxConcurrent ?? MAX_BOARD_RPC_CONCURRENCY),
    ),
  );
  const normalConcurrencyCap = maxConcurrent >= 2 ? maxConcurrent - 1 : 1;

  let inFlight = 0;
  let normalInFlight = 0;
  const highQueue: QueuedRpcEntry[] = [];
  const normalQueue: QueuedRpcEntry[] = [];

  const pump = (): void => {
    while (inFlight < maxConcurrent) {
      let next: QueuedRpcEntry | undefined;
      if (highQueue.length > 0) {
        next = highQueue.shift();
      } else if (normalQueue.length > 0 && normalInFlight < normalConcurrencyCap) {
        next = normalQueue.shift();
      } else {
        break;
      }
      if (!next) break;

      inFlight += 1;
      if (next.priority === 'normal') {
        normalInFlight += 1;
      }

      const entry = next;
      const invoke = async (): Promise<McpToolResultLike> => {
        if (typeof app.callServerTool !== 'function') {
          throw new Error('当前宿主不支持工具调用。');
        }
        return await app.callServerTool({
          name: entry.toolName,
          arguments: entry.args,
        });
      };

      invoke().then(
        (res) => {
          inFlight = Math.max(0, inFlight - 1);
          if (entry.priority === 'normal') {
            normalInFlight = Math.max(0, normalInFlight - 1);
          }
          entry.resolve(res);
          pump();
        },
        (err) => {
          inFlight = Math.max(0, inFlight - 1);
          if (entry.priority === 'normal') {
            normalInFlight = Math.max(0, normalInFlight - 1);
          }
          entry.reject(err);
          pump();
        },
      );
    }
  };

  function callServerTool(
    toolName: BoardToolName,
    args: Readonly<Record<string, unknown>>,
    explicitPriority?: BoardRpcPriority,
  ): Promise<McpToolResultLike> {
    const priority: BoardRpcPriority =
      explicitPriority ?? (toolName === BOARD_TOOL_NAMES.stop ? 'high' : 'normal');

    return new Promise<McpToolResultLike>((resolve, reject) => {
      const entry: QueuedRpcEntry = { toolName, args, priority, resolve, reject };
      if (priority === 'high') {
        highQueue.push(entry);
      } else {
        normalQueue.push(entry);
      }
      pump();
    });
  }

  function getStats() {
    return {
      inFlight,
      normalInFlight,
      queuedHigh: highQueue.length,
      queuedNormal: normalQueue.length,
      maxConcurrent,
    };
  }

  return {
    callServerTool,
    getStats,
  };
}

// packages/mcp/src/roots.ts — 双向 roots/list 控制器（500ms 超时、同代单飞、listChanged 缓存与唯一去重本地根）

import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import { assertAbsoluteLocalPathOrFileUri, foldPathKey, realpathSafe } from '@ovsr/platform';

export interface ClientRootsCapabilities {
  readonly supported: boolean;
  readonly listChanged: boolean;
}

export interface RootEntry {
  readonly uri?: string;
  readonly name?: string;
}

export type RootsRequestSender = (
  method: 'roots/list',
  params: Record<string, unknown>,
  timeoutMs: number,
) => Promise<unknown>;

export interface RootsManagerOptions {
  readonly timeoutMs?: number;
  readonly sendRequest?: RootsRequestSender;
}

const DEFAULT_ROOTS_TIMEOUT_MS = 500;

function extractUniqueLocalRoots(rawResult: unknown): readonly string[] {
  if (!rawResult || typeof rawResult !== 'object') return [];
  const obj = rawResult as Record<string, unknown>;
  const rawRoots = obj['roots'];
  if (!Array.isArray(rawRoots)) return [];

  const unique = new Map<string, string>();
  for (const item of rawRoots) {
    if (!item || typeof item !== 'object') continue;
    const uri = (item as RootEntry).uri;
    if (typeof uri !== 'string' || !uri.toLowerCase().startsWith('file://')) {
      continue;
    }
    let localPath: string;
    try {
      localPath = realpathSafe(assertAbsoluteLocalPathOrFileUri(uri, 'roots[].uri'));
    } catch {
      continue;
    }
    const key = foldPathKey(localPath);
    if (!unique.has(key)) {
      unique.set(key, localPath);
    }
  }
  return [...unique.values()];
}

export class RootsManager {
  readonly #timeoutMs: number;
  #sendRequest?: RootsRequestSender;
  #capabilities: ClientRootsCapabilities = { supported: false, listChanged: false };
  #generation = 0;
  #cachedRoots: readonly string[] | null = null;
  #inFlight: { readonly generation: number; readonly promise: Promise<readonly string[]> } | null =
    null;

  constructor(options: RootsManagerOptions = {}) {
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_ROOTS_TIMEOUT_MS;
    this.#sendRequest = options.sendRequest;
  }

  setRequestSender(sender: RootsRequestSender | undefined): void {
    this.#sendRequest = sender;
  }

  setCapabilities(capabilities: ClientRootsCapabilities): void {
    this.#capabilities = capabilities;
    this.invalidate();
  }

  get capabilities(): ClientRootsCapabilities {
    return this.#capabilities;
  }

  /** 收到 notifications/roots/list_changed 时递增代号并使缓存失效。 */
  invalidate(): void {
    this.#generation += 1;
    this.#cachedRoots = null;
    this.#inFlight = null;
  }

  async resolveUniqueRoot(): Promise<string> {
    if (!this.#capabilities.supported || !this.#sendRequest) {
      throw new ContractError(
        ERROR_CODES.WORKSPACE_REQUIRED,
        '缺少 projectPath/projectId 且宿主未声明 roots 能力，请显式传入工作区路径。',
        { reason: 'workspace_required' },
      );
    }

    let roots: readonly string[];
    try {
      roots = await this.#fetchRoots();
    } catch {
      throw new ContractError(
        ERROR_CODES.WORKSPACE_REQUIRED,
        '无法从宿主获取有效的本地工作区根（roots/list 超时或失败），请显式传入 projectPath。',
        { reason: 'roots_list_failed' },
      );
    }

    if (roots.length === 0) {
      throw new ContractError(
        ERROR_CODES.WORKSPACE_REQUIRED,
        '宿主 roots/list 未返回可用的本地 file:// 根目录，请显式传入 projectPath。',
        { reason: 'no_local_roots' },
      );
    }

    if (roots.length > 1) {
      throw new ContractError(
        ERROR_CODES.WORKSPACE_AMBIGUOUS,
        `宿主存在多个不同的工作区根目录（${roots.length} 个），无法自动推断目标工作区；请显式传入 projectPath（或 projectId，复挂已有工作树时可传 workspace:{mode:"reuse",workspaceId}）。`,
        {
          reason: 'multiple_local_roots',
          details: { candidates: roots },
        },
      );
    }

    return roots[0]!;
  }

  async #fetchRoots(retried = false): Promise<readonly string[]> {
    if (this.#capabilities.listChanged && this.#cachedRoots !== null) {
      return this.#cachedRoots;
    }

    const gen = this.#generation;
    if (this.#inFlight && this.#inFlight.generation === gen) {
      const result = await this.#inFlight.promise;
      if (this.#generation !== gen) {
        if (!retried) {
          return await this.#fetchRoots(true);
        }
        throw new Error('roots/list 在重试期间再次变更，拒绝使用陈旧根目录。');
      }
      return result;
    }

    const sender = this.#sendRequest!;
    const timeoutMs = this.#timeoutMs;
    const task = (async () => {
      const raw = await new Promise<unknown>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new Error(`roots/list 超时（${timeoutMs}ms）。`));
        }, timeoutMs);
        timer.unref?.();

        Promise.resolve(sender('roots/list', {}, timeoutMs)).then(
          (val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(val);
          },
          (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(err);
          },
        );
      });
      const roots = extractUniqueLocalRoots(raw);
      if (this.#capabilities.listChanged && this.#generation === gen) {
        this.#cachedRoots = roots;
      }
      return roots;
    })().finally(() => {
      if (this.#inFlight?.generation === gen) {
        this.#inFlight = null;
      }
    });

    this.#inFlight = { generation: gen, promise: task };
    const result = await task;
    // 在途收到 list_changed 导致跨代：最多重拉一次；若重拉期间再次跨代，拒绝返回陈旧根！
    if (this.#generation !== gen) {
      if (!retried) {
        return await this.#fetchRoots(true);
      }
      throw new Error('roots/list 在重试期间再次变更，拒绝使用陈旧根目录。');
    }
    return result;
  }
}

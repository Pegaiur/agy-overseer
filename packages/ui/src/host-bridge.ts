// packages/ui/src/host-bridge.ts — 纯浏览器 DOM/宿主接口契约、宿主主题应用、辅助面板判定与本地 file:/// URI 规范化

import { z } from 'zod';

export interface UiStyleLike {
  setProperty?(name: string, value: string): void;
  colorScheme?: string;
}

export interface UiElementLike {
  readonly tagName?: string;
  textContent: string | null;
  value?: string;
  disabled?: boolean;
  readonly clientWidth?: number;
  scrollTop?: number;
  readonly style?: UiStyleLike;
  readonly dataset?: Record<string, string | undefined>;
  readonly children?: ArrayLike<UiElementLike>;
  setAttribute(name: string, value: string): void;
  getAttribute?(name: string): string | null;
  removeAttribute?(name: string): void;
  appendChild(child: UiElementLike | UiTextNodeLike): unknown;
  replaceChildren(...nodes: Array<UiElementLike | UiTextNodeLike>): void;
  addEventListener?(type: string, listener: (ev: unknown) => void): void;
  removeEventListener?(type: string, listener: (ev: unknown) => void): void;
  focus?(): void;
  querySelector?(selector: string): UiElementLike | null;
  querySelectorAll?(selector: string): ArrayLike<UiElementLike>;
}

export interface UiTextNodeLike {
  textContent: string | null;
}

export interface UiDocumentLike {
  readonly documentElement?: UiElementLike | null;
  readonly head?: UiElementLike | null;
  readonly activeElement?: UiElementLike | null;
  readonly visibilityState?: string;
  createElement(tagName: string): UiElementLike;
  createTextNode?(data: string): UiTextNodeLike;
  addEventListener?(type: string, listener: (ev: unknown) => void): void;
  removeEventListener?(type: string, listener: (ev: unknown) => void): void;
  getElementById?(id: string): UiElementLike | null;
}

export interface UiResizeObserverLike {
  observe(target: UiElementLike): void;
  disconnect(): void;
}

export interface UiWindowLike {
  readonly innerWidth?: number;
  readonly ResizeObserver?: new (callback: () => void) => UiResizeObserverLike;
  addEventListener?(type: string, listener: (ev: unknown) => void): void;
  removeEventListener?(type: string, listener: (ev: unknown) => void): void;
  setInterval?(cb: () => void, ms: number): unknown;
  clearInterval?(id: unknown): void;
}

export interface HostContextLike {
  readonly theme?: 'light' | 'dark' | string;
  readonly styles?: {
    readonly variables?: Readonly<Record<string, string | undefined>>;
    readonly css?: {
      readonly fonts?: string;
    };
  };
  readonly displayMode?: string;
  readonly availableDisplayModes?: readonly string[];
  readonly containerDimensions?: {
    readonly width?: number;
    readonly maxWidth?: number;
  };
}

export interface HostCapabilitiesLike {
  readonly serverTools?: unknown;
  readonly openLinks?: unknown;
  readonly displayModes?: readonly string[];
}

export interface McpToolResultLike {
  readonly isError?: boolean;
  readonly structuredContent?: Readonly<Record<string, unknown>>;
  readonly content?: readonly Readonly<Record<string, unknown>>[];
}

export interface McpAppLike {
  ontoolinput?: ((params: Readonly<Record<string, unknown>>) => void) | undefined;
  ontoolresult?: ((params: McpToolResultLike) => void) | undefined;
  onhostcontextchanged?: ((ctx: HostContextLike) => void) | undefined;
  connect?(): Promise<unknown>;
  getHostCapabilities?(): HostCapabilitiesLike | undefined;
  getHostContext?(): HostContextLike | undefined;
  callServerTool?(params: {
    readonly name: string;
    readonly arguments?: Readonly<Record<string, unknown>>;
  }): Promise<McpToolResultLike>;
  request?(
    req: {
      readonly method: string;
      readonly params?: Readonly<Record<string, unknown>>;
    },
    resultSchema?: unknown,
  ): Promise<unknown>;
  requestDisplayMode?(params: { readonly mode: string }): Promise<unknown>;
}

export interface OpenAuxFileViewResult {
  readonly opened: boolean;
  readonly uri: string | null;
  readonly reason?: string;
}

const AUX_FILE_VIEW_RESULT_SCHEMA = z
  .object({
    isError: z.boolean().optional(),
  })
  .passthrough();

function isValidAbsoluteFilePath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return false;
  if (/^file:\/\/\//i.test(trimmed)) return true;
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return true;
  if (/^(?:\\\\|\/\/)[^\\/\s]+[\\/][^\\/\s]+/.test(trimmed)) return true;
  if (trimmed.startsWith('/')) return true;
  return false;
}

/**
 * 通过 Antigravity 宿主扩展 com.google.antigravity/toggle-aux-pane 在侧栏打开已授权本地文件视图：
 * - 仅接受有效绝对路径并经 toFileUri 转换；
 * - 宿主返回 { isError: true } 或 -32601（不支持该方法）时优雅返回 { opened: false, reason } 供 UI 复制路径兜底。
 */
export async function openAuxFileView(
  app: McpAppLike | null | undefined,
  filePath: string | null | undefined,
): Promise<OpenAuxFileViewResult> {
  if (typeof filePath !== 'string' || !isValidAbsoluteFilePath(filePath)) {
    return {
      opened: false,
      uri: null,
      reason: '缺少有效的本地绝对路径，无法在侧栏打开文件视图。',
    };
  }
  const uri = toFileUri(filePath);
  if (!uri || !/^file:\/\//i.test(uri)) {
    return {
      opened: false,
      uri: null,
      reason: '文件路径无法规范化为安全 file:/// URI。',
    };
  }
  if (typeof app?.request !== 'function') {
    return {
      opened: false,
      uri,
      reason: '当前宿主未暴露侧栏文件视图能力（toggle-aux-pane），可复制路径手动打开。',
    };
  }

  try {
    const raw = await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri },
      },
      AUX_FILE_VIEW_RESULT_SCHEMA,
    );
    const parsed = AUX_FILE_VIEW_RESULT_SCHEMA.safeParse(raw);
    if (parsed.success && parsed.data.isError === true) {
      return {
        opened: false,
        uri,
        reason: '宿主返回错误，未能打开侧栏文件视图，可复制路径手动打开。',
      };
    }
    return { opened: true, uri };
  } catch (err) {
    const code =
      err && typeof err === 'object' && 'code' in err
        ? (err as { readonly code?: unknown }).code
        : undefined;
    const msg = err instanceof Error ? err.message : String(err);
    if (code === -32601 || msg.includes('-32601')) {
      return {
        opened: false,
        uri,
        reason: '当前宿主不支持 toggle-aux-pane(fileView) 扩展（-32601），可复制路径手动打开。',
      };
    }
    return {
      opened: false,
      uri,
      reason: `打开侧栏文件视图失败：${msg}`,
    };
  }
}

export const WIDE_LAYOUT_BREAKPOINT_PX = 920 as const;

/** 将宿主主题、CSS 变量与字体安全应用到文档根元素（纯 DOM，零原始 HTML 写入）。 */
export function applyHostThemeAndStyles(
  context: HostContextLike | undefined | null,
  doc?: UiDocumentLike | null,
): void {
  const activeDoc =
    doc ?? (globalThis as unknown as { document?: UiDocumentLike }).document ?? null;
  if (!context || !activeDoc) return;

  const docEl = activeDoc.documentElement;
  if (docEl) {
    if (context.theme === 'dark' || context.theme === 'light') {
      docEl.setAttribute('data-theme', context.theme);
      if (docEl.style) {
        docEl.style.colorScheme = context.theme;
        docEl.style.setProperty?.('color-scheme', context.theme);
      }
    }
    const vars = context.styles?.variables;
    if (vars && typeof vars === 'object' && docEl.style?.setProperty) {
      for (const [key, value] of Object.entries(vars)) {
        if (key.startsWith('--') && typeof value === 'string' && value.length > 0) {
          docEl.style.setProperty(key, value);
        }
      }
    }
  }

  const fontCss = context.styles?.css?.fonts;
  if (typeof fontCss === 'string' && fontCss.trim().length > 0 && activeDoc.head) {
    const existing = activeDoc.getElementById?.('ovsr-host-fonts');
    if (existing) {
      existing.textContent = fontCss;
    } else {
      const styleEl = activeDoc.createElement('style');
      styleEl.setAttribute('id', 'ovsr-host-fonts');
      styleEl.textContent = fontCss;
      activeDoc.head.appendChild(styleEl);
    }
  }
}

/** 判断宿主是否支持辅助面板 / 扩展展示模式切换。 */
export function canUseAuxPane(
  appOrCapabilities?: McpAppLike | HostCapabilitiesLike | null,
  hostContext?: HostContextLike | null,
): boolean {
  const ctx =
    hostContext ??
    (appOrCapabilities && 'getHostContext' in appOrCapabilities
      ? appOrCapabilities.getHostContext?.()
      : undefined);
  const caps =
    appOrCapabilities && 'getHostCapabilities' in appOrCapabilities
      ? appOrCapabilities.getHostCapabilities?.()
      : (appOrCapabilities as HostCapabilitiesLike | undefined | null);

  const modes = ctx?.availableDisplayModes ?? caps?.displayModes;
  if (Array.isArray(modes)) {
    return modes.includes('fullscreen') || modes.includes('pip');
  }
  if (appOrCapabilities && 'requestDisplayMode' in appOrCapabilities) {
    return typeof appOrCapabilities.requestDisplayMode === 'function' && Boolean(ctx?.displayMode);
  }
  return false;
}

/** 将本地 Windows / POSIX 路径纯字符串规范化为安全 file:/// URI。 */
export function toFileUri(filePath: string): string {
  const trimmed = typeof filePath === 'string' ? filePath.trim() : '';
  if (trimmed.length === 0) return '';
  if (/^file:\/\//i.test(trimmed)) return trimmed;

  const encodeSeg = (seg: string): string =>
    encodeURIComponent(seg).replace(/%3A/gi, ':');

  // UNC 路径：\\server\share\path
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    const parts = trimmed
      .replace(/^[\\/]+/, '')
      .split(/[\\/]+/)
      .filter((s) => s.length > 0);
    if (parts.length === 0) return 'file:///';
    const [host, ...rest] = parts;
    return `file://${host}/${rest.map(encodeSeg).join('/')}`;
  }

  const slashPath = trimmed.replaceAll('\\', '/');
  // Windows 盘符路径：C:/foo/bar
  if (/^[A-Za-z]:(?:\/|$)/.test(slashPath)) {
    const drive = slashPath.slice(0, 2);
    const rest = slashPath
      .slice(2)
      .split('/')
      .filter((s) => s.length > 0)
      .map(encodeSeg)
      .join('/');
    return rest.length > 0 ? `file:///${drive}/${rest}` : `file:///${drive}/`;
  }

  const normalized = slashPath.startsWith('/') ? slashPath : `/${slashPath}`;
  const encoded = normalized
    .split('/')
    .map((seg) => (seg.length > 0 ? encodeURIComponent(seg) : ''))
    .join('/');
  return `file://${encoded}`;
}

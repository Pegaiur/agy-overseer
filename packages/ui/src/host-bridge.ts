// packages/ui/src/host-bridge.ts — 纯浏览器 DOM/宿主接口契约、宿主主题应用、侧栏文件视图与本地 file:/// URI 规范化

export interface UiStyleLike {
  setProperty?(name: string, value: string): void;
  removeProperty?(name: string): string | void;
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
  removeChild?(child: UiElementLike | UiTextNodeLike): unknown;
  remove?(): void;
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

export interface HostModelContextUiMeta {
  readonly label: string;
  readonly description?: string;
}

export interface HostModelContextTextBlock {
  readonly type: 'text';
  readonly text: string;
  readonly _meta?: {
    readonly 'com.google.antigravity/ui'?: HostModelContextUiMeta;
  };
}

export interface HostUpdateModelContextParams {
  readonly content: readonly HostModelContextTextBlock[];
}

export interface HostCapabilitiesLike {
  readonly serverTools?: unknown;
  readonly openLinks?: unknown;
  readonly displayModes?: readonly string[];
  readonly updateModelContext?: unknown;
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
  updateModelContext?(params: HostUpdateModelContextParams): Promise<unknown>;
  request?(
    req: {
      readonly method: string;
      readonly params?: Readonly<Record<string, unknown>>;
    },
    resultSchema?: unknown,
  ): Promise<unknown>;
}

/** 独立检测当前宿主是否开放 updateModelContext 能力（严格与 920px 宽窄布局解耦）。 */
export function hasUpdateModelContextCapability(app: McpAppLike | null | undefined): boolean {
  if (!app || typeof app.updateModelContext !== 'function') return false;
  const caps = app.getHostCapabilities?.();
  return Boolean(caps?.updateModelContext);
}

export interface OpenAuxFileViewResult {
  readonly opened: boolean;
  readonly uri: string | null;
  readonly reason?: string;
}

/** 兼容 @modelcontextprotocol/ext-apps Protocol.request 的零依赖轻量 resultSchema（避免向 dist/board.html 重复打入第二份 zod）。 */
const AUX_FILE_VIEW_RESULT_SCHEMA = {
  safeParse(
    raw: unknown,
  ):
    | { readonly success: true; readonly data: Readonly<Record<string, unknown>> & { readonly isError?: boolean } }
    | { readonly success: false; readonly error: Error } {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { success: false, error: new Error('toggle-aux-pane result must be an object') };
    }
    const obj = raw as Record<string, unknown>;
    if (obj['isError'] !== undefined && typeof obj['isError'] !== 'boolean') {
      return { success: false, error: new Error('toggle-aux-pane isError must be a boolean') };
    }
    return {
      success: true,
      data: obj as Readonly<Record<string, unknown>> & { readonly isError?: boolean },
    };
  },
};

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

const HOST_FONTS_STYLE_ID = 'ovsr-host-fonts';
const DERIVED_ACCENT_ON_SOLID_VAR = '--ov-accent-on-solid';
const WCAG_AA_CONTRAST_MIN = 4.5;
const WCAG_THEME_LUMINANCE_THRESHOLD = 0.1791;
const SOLID_WHITE_HEX = '#ffffff';
const SOLID_DARK_INK_HEX = '#0f172a';
const SOLID_PURE_BLACK_HEX = '#000000';

interface HostElementThemeState {
  readonly vars: Set<string>;
  themeSource: 'explicit' | 'inferred' | null;
}

/** 按文档根元素弱引用追踪宿主注入的 --* 自定义属性集合与主题来源，防止切主题残留、避免内存泄漏并区分显式/推断主题。 */
const hostThemeStateByElement = new WeakMap<UiElementLike, HostElementThemeState>();

function getOrCreateHostThemeState(docEl: UiElementLike): HostElementThemeState {
  let state = hostThemeStateByElement.get(docEl);
  if (!state) {
    state = { vars: new Set<string>(), themeSource: null };
    hostThemeStateByElement.set(docEl, state);
  }
  return state;
}

interface RgbColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

function clampByte(n: number): number {
  return Math.min(255, Math.max(0, n));
}

function parseRgbChannelToken(token: string): number | null {
  const trimmed = token.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.endsWith('%')) {
    const pct = Number(trimmed.slice(0, -1));
    if (!Number.isFinite(pct)) return null;
    return clampByte((pct / 100) * 255);
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return null;
  return clampByte(num);
}

function parseAlphaToken(token: string): number | null {
  const trimmed = token.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.endsWith('%')) {
    const pct = Number(trimmed.slice(0, -1));
    if (!Number.isFinite(pct) || pct < 0) return null;
    return Math.min(1, pct / 100);
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.min(1, num);
}

/**
 * 解析不透明/近似不透明的 CSS 十六进制（#rgb/#rgba/#rrggbb/#rrggbbaa）与 rgb()/rgba() 颜色；
 * 遇到 color-mix()、var()、半透明或非法输入安全返回 null，绝不抛错。
 */
function parseOpaqueCssRgb(raw: string | undefined): RgbColor | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  if (trimmed.startsWith('#')) {
    const hex = trimmed.slice(1);
    if (!/^[0-9a-f]+$/i.test(hex)) return null;
    if (hex.length === 3 || hex.length === 4) {
      const r = Number.parseInt(hex[0]! + hex[0]!, 16);
      const g = Number.parseInt(hex[1]! + hex[1]!, 16);
      const b = Number.parseInt(hex[2]! + hex[2]!, 16);
      if (hex.length === 4) {
        const alpha = Number.parseInt(hex[3]! + hex[3]!, 16) / 255;
        if (alpha < 0.9) return null;
      }
      return { r, g, b };
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      if (hex.length === 8) {
        const alpha = Number.parseInt(hex.slice(6, 8), 16) / 255;
        if (alpha < 0.9) return null;
      }
      return { r, g, b };
    }
    return null;
  }

  const fnMatch = /^rgba?\(\s*([^()]+?)\s*\)$/i.exec(trimmed);
  if (!fnMatch) return null;
  const body = fnMatch[1]!;

  if (body.includes(',')) {
    if (body.includes('/')) return null;
    const parts = body.split(',');
    if (parts.length !== 3 && parts.length !== 4) return null;
    const r = parseRgbChannelToken(parts[0]!);
    const g = parseRgbChannelToken(parts[1]!);
    const b = parseRgbChannelToken(parts[2]!);
    if (r === null || g === null || b === null) return null;
    if (parts.length === 4) {
      const alpha = parseAlphaToken(parts[3]!);
      if (alpha === null || alpha < 0.9) return null;
    }
    return { r, g, b };
  }

  const slashParts = body.split('/');
  if (slashParts.length > 2) return null;
  const rgbTokens = slashParts[0]!.trim().split(/\s+/).filter(Boolean);
  if (rgbTokens.length !== 3) return null;
  const r = parseRgbChannelToken(rgbTokens[0]!);
  const g = parseRgbChannelToken(rgbTokens[1]!);
  const b = parseRgbChannelToken(rgbTokens[2]!);
  if (r === null || g === null || b === null) return null;
  if (slashParts.length === 2) {
    const alpha = parseAlphaToken(slashParts[1]!);
    if (alpha === null || alpha < 0.9) return null;
  }
  return { r, g, b };
}

function srgbChannelToLinear(channel255: number): number {
  const c = Math.min(1, Math.max(0, channel255 / 255));
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function computeRelativeLuminance(rgb: RgbColor): number {
  return (
    0.2126 * srgbChannelToLinear(rgb.r) +
    0.7152 * srgbChannelToLinear(rgb.g) +
    0.0722 * srgbChannelToLinear(rgb.b)
  );
}

function computeContrastRatio(lumA: number, lumB: number): number {
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

const SOLID_DARK_INK_LUMINANCE = computeRelativeLuminance({ r: 15, g: 23, b: 42 });

/** 按背景相对亮度兜底推断明暗主题（仅在 context.theme 缺失或非 light/dark 时启用）。 */
function inferThemeFromBackground(bgValue: string | undefined): 'light' | 'dark' | null {
  const rgb = parseOpaqueCssRgb(bgValue);
  if (!rgb) return null;
  return computeRelativeLuminance(rgb) < WCAG_THEME_LUMINANCE_THRESHOLD ? 'dark' : 'light';
}

/**
 * 为实心主色背景（--color-ring-primary）计算严格满足 WCAG AA（>= 4.5:1）的前景色：
 * 优先在纯白与深岩墨（#0f172a）间择优，中亮度窄带回退纯黑以保证全 sRGB 色域 >= 4.5:1。
 */
function computeAccentOnSolid(accentValue: string | undefined): string | null {
  const rgb = parseOpaqueCssRgb(accentValue);
  if (!rgb) return null;
  const accentLum = computeRelativeLuminance(rgb);
  const whiteContrast = computeContrastRatio(accentLum, 1);
  const darkInkContrast = computeContrastRatio(accentLum, SOLID_DARK_INK_LUMINANCE);
  if (whiteContrast >= WCAG_AA_CONTRAST_MIN && whiteContrast >= darkInkContrast) {
    return SOLID_WHITE_HEX;
  }
  if (darkInkContrast >= WCAG_AA_CONTRAST_MIN) {
    return SOLID_DARK_INK_HEX;
  }
  if (whiteContrast >= WCAG_AA_CONTRAST_MIN) {
    return SOLID_WHITE_HEX;
  }
  return SOLID_PURE_BLACK_HEX;
}

function removeStylePropertySafe(style: UiStyleLike, name: string): void {
  if (typeof style.removeProperty === 'function') {
    style.removeProperty(name);
  } else if (typeof style.setProperty === 'function') {
    style.setProperty(name, '');
  }
}

/** 将宿主主题、CSS 变量与字体安全应用到文档根元素（纯 DOM，零原始 HTML 写入，差量清理防主题串色）。 */
export function applyHostThemeAndStyles(
  context: HostContextLike | undefined | null,
  doc?: UiDocumentLike | null,
): void {
  const activeDoc =
    doc ?? (globalThis as unknown as { document?: UiDocumentLike }).document ?? null;
  if (!context || !activeDoc) return;

  const docEl = activeDoc.documentElement;
  if (docEl) {
    const prevAttr = docEl.getAttribute?.('data-theme');
    const prevTheme: 'light' | 'dark' | null =
      prevAttr === 'light' || prevAttr === 'dark' ? prevAttr : null;
    const elemState = hostThemeStateByElement.get(docEl);

    const hasStylesObject =
      context.styles !== undefined && context.styles !== null && typeof context.styles === 'object';
    const hasVariablesKey = hasStylesObject && 'variables' in context.styles;
    const rawVars = hasStylesObject ? context.styles.variables : undefined;
    const hasValidVarsObject =
      rawVars !== undefined && rawVars !== null && typeof rawVars === 'object';

    let nextTheme: 'light' | 'dark' | null = null;
    let nextThemeSource: 'explicit' | 'inferred' | null = null;
    if (context.theme === 'dark' || context.theme === 'light') {
      nextTheme = context.theme;
      nextThemeSource = 'explicit';
    } else if (
      context.theme !== undefined ||
      prevTheme === null ||
      elemState?.themeSource === 'inferred'
    ) {
      // 显式非标准 theme、首次建立主题或此前由亮度兜底推断的主题，均允许按新背景色重新推断；
      // 宿主显式指定 light/dark 后的同模式 styles 增量则严格保留既有 data-theme
      const inferred = inferThemeFromBackground(
        hasValidVarsObject ? rawVars['--color-background-primary'] : undefined,
      );
      if (inferred !== null) {
        nextTheme = inferred;
        nextThemeSource = 'inferred';
      }
    }

    if (nextTheme !== null) {
      docEl.setAttribute('data-theme', nextTheme);
      if (docEl.style) {
        docEl.style.colorScheme = nextTheme;
        docEl.style.setProperty?.('color-scheme', nextTheme);
      }
      if (nextThemeSource !== null) {
        getOrCreateHostThemeState(docEl).themeSource = nextThemeSource;
      }
    }

    const themeChanged = nextTheme !== null && nextTheme !== prevTheme;

    if (docEl.style) {
      let tracked = hostThemeStateByElement.get(docEl)?.vars;
      if (hasValidVarsObject) {
        const nextEntries: Array<readonly [string, string]> = [];
        const nextKeys = new Set<string>();
        for (const [key, value] of Object.entries(rawVars)) {
          if (
            key.startsWith('--') &&
            key !== DERIVED_ACCENT_ON_SOLID_VAR &&
            typeof value === 'string' &&
            value.trim().length > 0
          ) {
            nextEntries.push([key, value]);
            nextKeys.add(key);
          }
        }

        if (tracked) {
          for (const prevKey of [...tracked]) {
            if (!nextKeys.has(prevKey)) {
              removeStylePropertySafe(docEl.style, prevKey);
              tracked.delete(prevKey);
            }
          }
        }

        if (nextEntries.length > 0 && docEl.style.setProperty) {
          if (!tracked) {
            tracked = getOrCreateHostThemeState(docEl).vars;
          }
          for (const [key, value] of nextEntries) {
            docEl.style.setProperty(key, value);
            tracked.add(key);
          }
        }

        const accentOnSolid = computeAccentOnSolid(rawVars['--color-ring-primary']);
        if (accentOnSolid && docEl.style.setProperty) {
          docEl.style.setProperty(DERIVED_ACCENT_ON_SOLID_VAR, accentOnSolid);
        } else {
          removeStylePropertySafe(docEl.style, DERIVED_ACCENT_ON_SOLID_VAR);
        }
      } else if (
        themeChanged ||
        hasVariablesKey ||
        ('styles' in context && context.styles === undefined)
      ) {
        if (tracked) {
          for (const prevKey of [...tracked]) {
            removeStylePropertySafe(docEl.style, prevKey);
          }
          tracked.clear();
        }
        removeStylePropertySafe(docEl.style, DERIVED_ACCENT_ON_SOLID_VAR);
      }
    }
  }

  if ('styles' in context) {
    const fontCss = context.styles?.css?.fonts;
    const existing = activeDoc.getElementById?.(HOST_FONTS_STYLE_ID) ?? null;
    if (typeof fontCss === 'string' && fontCss.trim().length > 0) {
      if (existing) {
        existing.textContent = fontCss;
      } else if (activeDoc.head) {
        const styleEl = activeDoc.createElement('style');
        styleEl.setAttribute('id', HOST_FONTS_STYLE_ID);
        styleEl.textContent = fontCss;
        activeDoc.head.appendChild(styleEl);
      }
    } else if (existing) {
      if (typeof existing.remove === 'function') {
        existing.remove();
      } else if (typeof activeDoc.head?.removeChild === 'function') {
        activeDoc.head.removeChild(existing);
      } else {
        existing.textContent = '';
      }
    }
  }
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

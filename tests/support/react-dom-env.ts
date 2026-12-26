// tests/support/react-dom-env.ts — 零外部依赖轻量 DOM/事件冒泡适配器（供 React 19 createRoot 真实挂载、订阅更新、交互点击与 root.unmount() 集成测试）

import type {
  UiDocumentLike,
  UiElementLike,
  UiResizeObserverLike,
  UiTextNodeLike,
  UiWindowLike,
} from '@ovsr/ui';

export interface MiniEventInit {
  readonly bubbles?: boolean;
  readonly cancelable?: boolean;
  readonly key?: string;
  readonly code?: string;
  readonly button?: number;
}

export class MiniEvent {
  readonly type: string;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  readonly timeStamp: number;
  readonly key: string;
  readonly code: string;
  readonly button: number;
  readonly isTrusted = true;
  target: MiniNode | null = null;
  currentTarget: MiniNode | MiniWindow | null = null;
  eventPhase = 0;
  defaultPrevented = false;
  cancelBubble = false;
  _stopped = false;
  _stoppedImmediate = false;

  constructor(type: string, init: MiniEventInit = {}) {
    this.type = type;
    this.bubbles = init.bubbles ?? false;
    this.cancelable = init.cancelable ?? false;
    this.timeStamp = Date.now();
    this.key = init.key ?? '';
    this.code = init.code ?? '';
    this.button = init.button ?? 0;
  }

  preventDefault(): void {
    if (this.cancelable) this.defaultPrevented = true;
  }

  stopPropagation(): void {
    this._stopped = true;
    this.cancelBubble = true;
  }

  stopImmediatePropagation(): void {
    this._stopped = true;
    this._stoppedImmediate = true;
    this.cancelBubble = true;
  }
}

interface ListenerRecord {
  readonly fn: (ev: unknown) => void;
  readonly capture: boolean;
}

function normalizeCapture(options?: unknown): boolean {
  if (typeof options === 'boolean') return options;
  if (options && typeof options === 'object' && 'capture' in options) {
    return Boolean((options as { capture?: unknown }).capture);
  }
  return false;
}

export class MiniNode {
  static readonly ELEMENT_NODE = 1;
  static readonly TEXT_NODE = 3;
  static readonly COMMENT_NODE = 8;
  static readonly DOCUMENT_NODE = 9;
  static readonly DOCUMENT_FRAGMENT_NODE = 11;

  readonly nodeType: number;
  readonly nodeName: string;
  ownerDocument: MiniDocument | null;
  parentNode: MiniNode | null = null;
  readonly childNodes: MiniNode[] = [];
  private readonly listeners = new Map<string, ListenerRecord[]>();

  constructor(nodeType: number, nodeName: string, ownerDocument: MiniDocument | null) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
  }

  get parentElement(): MiniElement | null {
    return this.parentNode instanceof MiniElement ? this.parentNode : null;
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): MiniNode | null {
    return this.childNodes.length > 0 ? this.childNodes[this.childNodes.length - 1]! : null;
  }

  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
      ? this.parentNode.childNodes[idx + 1]!
      : null;
  }

  get previousSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? this.parentNode.childNodes[idx - 1]! : null;
  }

  get isConnected(): boolean {
    let cur: MiniNode | null = this;
    while (cur) {
      if (cur === this.ownerDocument || cur.nodeType === MiniNode.DOCUMENT_NODE) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  contains(other: MiniNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  appendChild<T extends MiniNode | UiElementLike | UiTextNodeLike>(child: T): T {
    this.insertBefore(child as unknown as MiniNode, null);
    return child;
  }

  insertBefore<T extends MiniNode>(newChild: T, refChild: MiniNode | null): T {
    if (newChild.nodeType === MiniNode.DOCUMENT_FRAGMENT_NODE) {
      const moved = [...newChild.childNodes];
      for (const item of moved) {
        this.insertBefore(item, refChild);
      }
      return newChild;
    }
    if (newChild.parentNode) {
      newChild.parentNode.removeChild(newChild);
    }
    newChild.parentNode = this;
    if (this.ownerDocument && !newChild.ownerDocument) {
      newChild.ownerDocument = this.ownerDocument;
    }
    if (refChild === null) {
      this.childNodes.push(newChild);
    } else {
      const idx = this.childNodes.indexOf(refChild);
      if (idx < 0) this.childNodes.push(newChild);
      else this.childNodes.splice(idx, 0, newChild);
    }
    return newChild;
  }

  removeChild<T extends MiniNode | UiElementLike | UiTextNodeLike>(child: T): T {
    const node = child as unknown as MiniNode;
    const idx = this.childNodes.indexOf(node);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      node.parentNode = null;
    }
    return child;
  }

  remove(): void {
    this.parentNode?.removeChild(this);
  }

  replaceChild<T extends MiniNode>(newChild: MiniNode, oldChild: T): T {
    this.insertBefore(newChild, oldChild);
    return this.removeChild(oldChild);
  }

  addEventListener(type: string, listener: ((ev: unknown) => void) | null, options?: unknown): void {
    if (typeof listener !== 'function') return;
    const capture = normalizeCapture(options);
    const list = this.listeners.get(type) ?? [];
    if (!list.some((item) => item.fn === listener && item.capture === capture)) {
      list.push({ fn: listener, capture });
      this.listeners.set(type, list);
    }
  }

  removeEventListener(type: string, listener: ((ev: unknown) => void) | null, options?: unknown): void {
    if (typeof listener !== 'function') return;
    const capture = normalizeCapture(options);
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.findIndex((item) => item.fn === listener && item.capture === capture);
    if (idx >= 0) list.splice(idx, 1);
  }

  _invokeListeners(type: string, ev: MiniEvent, phase: 'capture' | 'target' | 'bubble'): void {
    const list = this.listeners.get(type);
    if (!list || list.length === 0) return;
    for (const rec of [...list]) {
      if (ev._stoppedImmediate) break;
      if (phase === 'capture' && !rec.capture) continue;
      if (phase === 'bubble' && rec.capture) continue;
      ev.currentTarget = this;
      rec.fn(ev);
    }
  }

  dispatchEvent(ev: MiniEvent): boolean {
    if (this instanceof MiniElement && this.disabled && ev.type === 'click') {
      return false;
    }
    ev.target = this;
    const ancestors: MiniNode[] = [];
    let cur = this.parentNode;
    while (cur) {
      ancestors.push(cur);
      cur = cur.parentNode;
    }
    const win = this.ownerDocument?.defaultView ?? null;

    // 1. Capture phase (window -> document -> ... -> parent)
    ev.eventPhase = 1;
    if (win) win._invokeListeners(ev.type, ev, 'capture');
    for (let i = ancestors.length - 1; i >= 0 && !ev._stopped; i -= 1) {
      ancestors[i]!._invokeListeners(ev.type, ev, 'capture');
    }

    // 2. Target phase
    if (!ev._stopped) {
      ev.eventPhase = 2;
      this._invokeListeners(ev.type, ev, 'target');
    }

    // 3. Bubble phase
    if (ev.bubbles && !ev._stopped) {
      ev.eventPhase = 3;
      for (const anc of ancestors) {
        if (ev._stopped) break;
        anc._invokeListeners(ev.type, ev, 'bubble');
      }
      if (!ev._stopped && win) {
        win._invokeListeners(ev.type, ev, 'bubble');
      }
    }
    ev.eventPhase = 0;
    ev.currentTarget = null;
    return !ev.defaultPrevented;
  }
}

export class MiniText extends MiniNode implements UiTextNodeLike {
  private _data: string;
  constructor(text: string, ownerDocument: MiniDocument) {
    super(MiniNode.TEXT_NODE, '#text', ownerDocument);
    this._data = String(text);
  }
  get data(): string { return this._data; }
  set data(v: string) { this._data = String(v); }
  get nodeValue(): string { return this._data; }
  set nodeValue(v: string | null) { this._data = v === null ? '' : String(v); }
  get textContent(): string | null { return this._data; }
  set textContent(v: string | null) { this._data = v === null ? '' : String(v); }
}

export class MiniComment extends MiniNode {
  data: string;
  constructor(data: string, ownerDocument: MiniDocument) {
    super(MiniNode.COMMENT_NODE, '#comment', ownerDocument);
    this.data = String(data);
  }
  get nodeValue(): string { return this.data; }
  set nodeValue(v: string | null) { this.data = v === null ? '' : String(v); }
}

export class MiniDocumentFragment extends MiniNode {
  constructor(ownerDocument: MiniDocument) {
    super(MiniNode.DOCUMENT_FRAGMENT_NODE, '#document-fragment', ownerDocument);
  }
}

function escapeAttr(val: string): string {
  return val.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function escapeText(val: string): string {
  return val.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function matchesSimpleSelector(el: MiniElement, selector: string): boolean {
  const trimmed = selector.trim();
  if (!trimmed) return false;
  let rest = trimmed;
  const tagMatch = /^[a-zA-Z0-9_-]+/.exec(rest);
  if (tagMatch) {
    if (el.localName !== tagMatch[0].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  while (rest.length > 0) {
    if (rest.startsWith('.')) {
      const m = /^\.([a-zA-Z0-9_-]+)/.exec(rest);
      if (!m) return false;
      const classes = el.className.split(/\s+/).filter(Boolean);
      if (!classes.includes(m[1]!)) return false;
      rest = rest.slice(m[0].length);
      continue;
    }
    if (rest.startsWith('#')) {
      const m = /^#([a-zA-Z0-9_-]+)/.exec(rest);
      if (!m) return false;
      if (el.id !== m[1]) return false;
      rest = rest.slice(m[0].length);
      continue;
    }
    if (rest.startsWith('[')) {
      const m = /^\[([a-zA-Z0-9_:-]+)(?:="([^"]*)")?\]/.exec(rest);
      if (!m) return false;
      const attrVal = el.getAttribute(m[1]!);
      if (m[2] !== undefined) {
        if (attrVal !== m[2]) return false;
      } else if (attrVal === null) {
        return false;
      }
      rest = rest.slice(m[0].length);
      continue;
    }
    return false;
  }
  return true;
}

export class MiniElement extends MiniNode implements UiElementLike {
  readonly tagName: string;
  readonly localName: string;
  readonly namespaceURI: string;
  readonly attributes = new Map<string, string>();
  readonly styleProps = new Map<string, string>();
  readonly style: Record<string, unknown> & {
    colorScheme: string;
    setProperty: (k: string, v: string) => void;
    removeProperty: (k: string) => string;
    getPropertyValue: (k: string) => string;
  };
  readonly scrollIntoViewCalls: unknown[] = [];
  value = '';
  defaultValue = '';
  checked = false;
  defaultChecked = false;
  selected = false;
  defaultSelected = false;
  multiple = false;
  selectedIndex = 0;
  tabIndex = -1;
  scrollTop = 0;
  clientWidth = 0;
  type = '';
  title = '';
  href = '';
  target = '';
  rel = '';
  role = '';
  hidden = false;

  constructor(tagName: string, ownerDocument: MiniDocument, namespaceURI = 'http://www.w3.org/1999/xhtml') {
    const upper = tagName.toUpperCase();
    super(MiniNode.ELEMENT_NODE, upper, ownerDocument);
    this.tagName = upper;
    this.localName = tagName.toLowerCase();
    this.namespaceURI = namespaceURI;
    const props = this.styleProps;
    const styleTarget: Record<string, unknown> = {
      colorScheme: '',
      cssText: '',
      setProperty: (k: string, v: string) => {
        props.set(k, String(v));
      },
      removeProperty: (k: string) => {
        const prev = props.get(k) ?? '';
        props.delete(k);
        return prev;
      },
      getPropertyValue: (k: string) => props.get(k) ?? '',
    };
    this.style = new Proxy(styleTarget, {
      get(target, prop) {
        if (typeof prop === 'string' && prop in target) return target[prop];
        if (typeof prop === 'string') return props.get(prop) ?? '';
        return undefined;
      },
      set(target, prop, val) {
        if (typeof prop === 'string') {
          if (prop === 'colorScheme' || prop === 'cssText') target[prop] = String(val ?? '');
          else props.set(prop, String(val ?? ''));
        }
        return true;
      },
    }) as MiniElement['style'];
  }

  get id(): string {
    return this.attributes.get('id') ?? '';
  }
  set id(v: string) {
    if (v === '') this.attributes.delete('id');
    else this.attributes.set('id', String(v));
  }

  get className(): string {
    return this.attributes.get('class') ?? '';
  }
  set className(v: string) {
    if (v === '') this.attributes.delete('class');
    else this.attributes.set('class', String(v));
  }

  get disabled(): boolean {
    return this.attributes.has('disabled');
  }
  set disabled(v: boolean) {
    if (v) this.attributes.set('disabled', '');
    else this.attributes.delete('disabled');
  }

  get children(): MiniElement[] {
    return this.childNodes.filter((n): n is MiniElement => n instanceof MiniElement);
  }

  get options(): MiniElement[] {
    return this.querySelectorAll('option');
  }

  get textContent(): string | null {
    return this.collectText();
  }
  set textContent(v: string | null) {
    for (const c of [...this.childNodes]) this.removeChild(c);
    if (v !== null && v !== '') {
      this.appendChild(new MiniText(String(v), this.ownerDocument!));
    }
  }

  get innerHTML(): string {
    return this.childNodes
      .map((c) => (c instanceof MiniElement ? c.toMarkup() : c instanceof MiniText ? escapeText(c.data) : ''))
      .join('');
  }
  set innerHTML(v: string) {
    for (const c of [...this.childNodes]) this.removeChild(c);
    if (v !== '') {
      this.appendChild(new MiniText(String(v), this.ownerDocument!));
    }
  }

  setAttribute(name: string, value: string): void {
    const str = String(value);
    this.attributes.set(name, str);
    if (name === 'value') this.value = str;
    if (name === 'type') this.type = str;
    if (name === 'title') this.title = str;
    if (name === 'href') this.href = str;
    if (name === 'role') this.role = str;
  }

  setAttributeNS(_ns: string | null, name: string, value: string): void {
    this.setAttribute(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  replaceChildren(...nodes: Array<UiElementLike | UiTextNodeLike>): void {
    for (const c of [...this.childNodes]) this.removeChild(c);
    for (const n of nodes) this.appendChild(n as unknown as MiniNode);
  }

  focus(): void {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }

  blur(): void {
    if (this.ownerDocument && this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = null;
    }
  }

  scrollIntoView(options?: unknown): void {
    this.scrollIntoViewCalls.push(options ?? true);
  }

  click(): void {
    if (this.disabled) return;
    this.dispatchEvent(new MiniEvent('click', { bubbles: true, cancelable: true, button: 0 }));
  }

  matches(selector: string): boolean {
    return matchesSimpleSelector(this, selector);
  }

  querySelectorAll(selector: string): MiniElement[] {
    const parts: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (const ch of selector.trim()) {
      if (ch === '"') {
        inQuotes = !inQuotes;
        cur += ch;
      } else if (!inQuotes && /\s/.test(ch)) {
        if (cur.length > 0) {
          parts.push(cur);
          cur = '';
        }
      } else {
        cur += ch;
      }
    }
    if (cur.length > 0) parts.push(cur);
    if (parts.length === 0) return [];
    let roots: MiniElement[] = [this];
    for (const part of parts) {
      const next: MiniElement[] = [];
      const seen = new Set<MiniElement>();
      const walk = (node: MiniNode): void => {
        for (const child of node.childNodes) {
          if (child instanceof MiniElement) {
            if (matchesSimpleSelector(child, part) && !seen.has(child)) {
              seen.add(child);
              next.push(child);
            }
            walk(child);
          }
        }
      };
      for (const r of roots) walk(r);
      roots = next;
    }
    return roots;
  }

  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  collectText(): string {
    const parts: string[] = [];
    for (const child of this.childNodes) {
      if (child instanceof MiniText) parts.push(child.data);
      else if (child instanceof MiniElement) parts.push(child.collectText());
    }
    return parts.join('');
  }

  toMarkup(): string {
    const attrParts: string[] = [];
    for (const [k, v] of this.attributes.entries()) {
      attrParts.push(v === '' && k === 'disabled' ? ' disabled=""' : ` ${k}="${escapeAttr(v)}"`);
    }
    const inner = this.childNodes
      .map((c) => (c instanceof MiniElement ? c.toMarkup() : c instanceof MiniText ? escapeText(c.data) : ''))
      .join('');
    return `<${this.localName}${attrParts.join('')}>${inner}</${this.localName}>`;
  }
}

export class MiniIFrameElement extends MiniElement {}

export class MiniDocument extends MiniNode implements UiDocumentLike {
  readonly documentElement: MiniElement;
  readonly head: MiniElement;
  readonly body: MiniElement;
  defaultView: MiniWindow | null = null;
  visibilityState = 'visible';
  activeElement: UiElementLike | null = null;

  constructor() {
    super(MiniNode.DOCUMENT_NODE, '#document', null);
    this.ownerDocument = this;
    this.documentElement = new MiniElement('html', this);
    this.head = new MiniElement('head', this);
    this.body = new MiniElement('body', this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
  }

  createElement(tagName: string): MiniElement {
    return new MiniElement(tagName, this);
  }

  createElementNS(ns: string, tagName: string): MiniElement {
    return new MiniElement(tagName, this, ns);
  }

  createTextNode(data: string): MiniText {
    return new MiniText(data, this);
  }

  createComment(data: string): MiniComment {
    return new MiniComment(data, this);
  }

  createDocumentFragment(): MiniDocumentFragment {
    return new MiniDocumentFragment(this);
  }

  getElementById(id: string): MiniElement | null {
    return this.documentElement.querySelector(`#${id}`);
  }

  querySelector(selector: string): MiniElement | null {
    return this.documentElement.querySelector(selector);
  }

  querySelectorAll(selector: string): MiniElement[] {
    return this.documentElement.querySelectorAll(selector);
  }

  dispatch(type: string): void {
    this.dispatchEvent(new MiniEvent(type, { bubbles: false }));
  }
}

export class MiniWindow implements UiWindowLike {
  innerWidth: number;
  readonly document: MiniDocument;
  readonly Node = MiniNode;
  readonly Element = MiniElement;
  readonly HTMLElement = MiniElement;
  readonly HTMLIFrameElement = MiniIFrameElement;
  readonly Text = MiniText;
  readonly Comment = MiniComment;
  readonly Event = MiniEvent;
  readonly MouseEvent = MiniEvent;
  readonly KeyboardEvent = MiniEvent;
  readonly navigator = { userAgent: 'NodeMiniDom/1.0' };
  readonly intervals = new Map<number, { ms: number; cb: () => void; cleared: boolean }>();
  ResizeObserver?: new (callback: () => void) => UiResizeObserverLike;
  private readonly listeners = new Map<string, ListenerRecord[]>();
  private nextTimerId = 1;

  constructor(doc: MiniDocument, width = 1200) {
    this.document = doc;
    this.innerWidth = width;
    doc.defaultView = this;
  }

  addEventListener(type: string, listener: ((ev: unknown) => void) | null, options?: unknown): void {
    if (typeof listener !== 'function') return;
    const capture = normalizeCapture(options);
    const list = this.listeners.get(type) ?? [];
    if (!list.some((item) => item.fn === listener && item.capture === capture)) {
      list.push({ fn: listener, capture });
      this.listeners.set(type, list);
    }
  }

  removeEventListener(type: string, listener: ((ev: unknown) => void) | null, options?: unknown): void {
    if (typeof listener !== 'function') return;
    const capture = normalizeCapture(options);
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.findIndex((item) => item.fn === listener && item.capture === capture);
    if (idx >= 0) list.splice(idx, 1);
  }

  _invokeListeners(type: string, ev: MiniEvent, phase: 'capture' | 'bubble'): void {
    const list = this.listeners.get(type);
    if (!list) return;
    for (const rec of [...list]) {
      if (ev._stoppedImmediate) break;
      if (phase === 'capture' && !rec.capture) continue;
      if (phase === 'bubble' && rec.capture) continue;
      ev.currentTarget = this;
      rec.fn(ev);
    }
  }

  dispatchResize(nextWidth: number): void {
    this.innerWidth = nextWidth;
    for (const rec of [...(this.listeners.get('resize') ?? [])]) {
      rec.fn(new MiniEvent('resize'));
    }
  }

  setInterval(cb: () => void, ms: number): number {
    const id = this.nextTimerId++;
    this.intervals.set(id, { ms, cb, cleared: false });
    return id;
  }

  clearInterval(id: unknown): void {
    const rec = this.intervals.get(Number(id));
    if (rec) rec.cleared = true;
  }

  fireIntervals(ms: number): void {
    for (const rec of this.intervals.values()) {
      if (!rec.cleared && rec.ms === ms) {
        rec.cb();
      }
    }
  }

  setTimeout = globalThis.setTimeout.bind(globalThis);
  clearTimeout = globalThis.clearTimeout.bind(globalThis);
  queueMicrotask = globalThis.queueMicrotask.bind(globalThis);
}

export interface ReactDomTestEnv {
  readonly doc: MiniDocument;
  readonly win: MiniWindow;
  readonly root: MiniElement;
  readonly restoreGlobals: () => void;
}

export function createReactDomTestEnv(width = 1200): ReactDomTestEnv {
  const doc = new MiniDocument();
  const win = new MiniWindow(doc, width);
  const root = doc.createElement('main');
  root.setAttribute('id', 'overseer-root');
  root.clientWidth = width;
  doc.body.appendChild(root);

  const g = globalThis as Record<string, unknown>;
  const entries: ReadonlyArray<readonly [string, unknown]> = [
    ['window', win], ['document', doc], ['Node', MiniNode], ['Element', MiniElement],
    ['HTMLElement', MiniElement], ['HTMLIFrameElement', MiniIFrameElement], ['SVGElement', MiniElement],
    ['Text', MiniText], ['Comment', MiniComment], ['Event', MiniEvent],
    ['MouseEvent', MiniEvent], ['KeyboardEvent', MiniEvent],
  ];
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [k, val] of entries) {
    saved.set(k, Object.getOwnPropertyDescriptor(g, k));
    Object.defineProperty(g, k, { value: val, configurable: true, writable: true });
  }

  const restoreGlobals = (): void => {
    for (const [k, desc] of saved.entries()) {
      if (desc) Object.defineProperty(g, k, desc);
      else delete g[k];
    }
  };
  return { doc, win, root, restoreGlobals };
}

export async function flushReactDom(rounds = 2): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

/** 带超时上限的条件等待（使用 performance.now 独立于测试对 Date.now 的时钟模拟）。 */
export async function waitForDomCondition(
  pred: () => boolean,
  label = 'DOM condition',
  timeoutMs = 1500,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() <= deadline) {
    if (pred()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  if (!pred()) {
    throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
  }
}

// tests/support/mem-dom.ts — 零 Node I/O 纯内存伪 DOM / 伪 Window 辅助器（供 UI 无头单测与集成测试共用）

import type {
  UiDocumentLike,
  UiElementLike,
  UiTextNodeLike,
  UiWindowLike,
} from '@ovsr/ui';

export class MemTextNode implements UiTextNodeLike {
  textContent: string | null;
  constructor(text: string) {
    this.textContent = text;
  }
}

export class MemElement implements UiElementLike {
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly childNodes: Array<MemElement | MemTextNode> = [];
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
  readonly styleProps = new Map<string, string>();
  readonly style = {
    colorScheme: '',
    setProperty: (k: string, v: string) => {
      this.styleProps.set(k, v);
    },
  };
  textContent: string | null = null;
  value = '';
  disabled = false;
  scrollTop = 0;

  constructor(tagName: string) {
    this.tagName = tagName.toLowerCase();
  }

  get children(): ArrayLike<UiElementLike> {
    return this.childNodes.filter((n): n is MemElement => n instanceof MemElement);
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  appendChild(child: UiElementLike | UiTextNodeLike): UiElementLike | UiTextNodeLike {
    this.childNodes.push(child as MemElement | MemTextNode);
    return child;
  }

  replaceChildren(...nodes: Array<UiElementLike | UiTextNodeLike>): void {
    this.childNodes.length = 0;
    for (const n of nodes) {
      this.childNodes.push(n as MemElement | MemTextNode);
    }
  }

  addEventListener(type: string, listener: (ev: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }

  removeEventListener(type: string, listener: (ev: unknown) => void): void {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(listener);
    if (idx >= 0) arr.splice(idx, 1);
  }

  click(): void {
    for (const fn of this.listeners.get('click') ?? []) {
      fn({});
    }
  }

  collectText(): string {
    const parts: string[] = [];
    if (typeof this.textContent === 'string') parts.push(this.textContent);
    for (const child of this.childNodes) {
      if (child instanceof MemElement) parts.push(child.collectText());
      else if (typeof child.textContent === 'string') parts.push(child.textContent);
    }
    return parts.join('');
  }
}

export class MemDocument implements UiDocumentLike {
  readonly documentElement = new MemElement('html');
  readonly head = new MemElement('head');
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
  visibilityState = 'visible';
  activeElement: UiElementLike | null = null;
  private readonly elementsById = new Map<string, MemElement>();

  createElement(tagName: string): MemElement {
    const el = new MemElement(tagName);
    const origSetAttr = el.setAttribute.bind(el);
    el.setAttribute = (name: string, value: string) => {
      origSetAttr(name, value);
      if (name === 'id') this.elementsById.set(value, el);
    };
    return el;
  }

  createTextNode(data: string): UiTextNodeLike {
    return new MemTextNode(data);
  }

  getElementById(id: string): UiElementLike | null {
    return this.elementsById.get(id) ?? null;
  }

  addEventListener(type: string, listener: (ev: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }

  removeEventListener(type: string, listener: (ev: unknown) => void): void {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(listener);
    if (idx >= 0) arr.splice(idx, 1);
  }

  dispatch(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn({});
    }
  }
}

export class MemWindow implements UiWindowLike {
  innerWidth: number;
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
  readonly intervals = new Map<number, { ms: number; cb: () => void; cleared: boolean }>();
  private nextTimerId = 1;

  constructor(width = 800) {
    this.innerWidth = width;
  }

  addEventListener(type: string, listener: (ev: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }

  removeEventListener(type: string, listener: (ev: unknown) => void): void {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(listener);
    if (idx >= 0) arr.splice(idx, 1);
  }

  dispatchResize(nextWidth: number): void {
    this.innerWidth = nextWidth;
    for (const fn of this.listeners.get('resize') ?? []) {
      fn({});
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
}

export function findAll(root: MemElement, pred: (el: MemElement) => boolean): MemElement[] {
  const out: MemElement[] = [];
  const walk = (node: MemElement): void => {
    if (pred(node)) out.push(node);
    for (const child of node.childNodes) {
      if (child instanceof MemElement) walk(child);
    }
  };
  walk(root);
  return out;
}

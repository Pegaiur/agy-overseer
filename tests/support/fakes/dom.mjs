// 纯 JS 内存 Fake DOM 与可缩放 Window 桩（零 Node 内置依赖，供 tests/unit/ui 跨平台使用）。

export function makeFakeDom() {
  const focusCalls = [];

  class FakeTextNode {
    constructor(text) {
      this.nodeType = 3;
      this.tagName = '#TEXT';
      this.textContent = String(text ?? '');
      this.parentNode = null;
      this.childNodes = [];
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
  }

  function matchSimpleSelector(node, sel) {
    if (!(node instanceof FakeEl)) return false;
    const s = sel.trim();
    if (!s) return false;
    if (s.startsWith('.')) return node.className.split(/\s+/).includes(s.slice(1));
    if (s.startsWith('[') && s.endsWith(']')) {
      const inner = s.slice(1, -1);
      const eq = inner.indexOf('=');
      if (eq === -1) return node.attributes.has(inner);
      const k = inner.slice(0, eq).trim();
      const v = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      return node.getAttribute(k) === v;
    }
    return node.tagName.toLowerCase() === s.toLowerCase();
  }

  // 节点被重新挂载（跨父移动）时与浏览器一致复位滚动位置并丢失焦点
  function resetSubtreeOnMove(node) {
    if (!(node instanceof FakeEl)) return;
    if (node.scrollTop > 0) node.scrollTop = 0;
    if (doc.activeElement === node) doc.activeElement = null;
    for (const c of node.childNodes) {
      if (c instanceof FakeEl) resetSubtreeOnMove(c);
    }
  }

  class FakeEl {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.nodeType = 1;
      this.className = '';
      this.textContent = '';
      this.attributes = new Map();
      this.listeners = new Map();
      this.childNodes = [];
      this.parentNode = null;
      this.disabled = false;
      this.hidden = false;
      this.open = false;
      this.value = '';
      this.id = '';
      this.scrollTop = 0;
      this.style = { setProperty() {} };
    }
    setAttribute(k, v) {
      const str = String(v);
      this.attributes.set(k, str);
      if (k === 'id') this.id = str;
      if (k === 'hidden') this.hidden = true;
      if (k === 'open') this.open = true;
      if (k === 'disabled') this.disabled = true;
    }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    removeAttribute(k) {
      this.attributes.delete(k);
      if (k === 'id') this.id = '';
      if (k === 'hidden') this.hidden = false;
      if (k === 'open') this.open = false;
      if (k === 'disabled') this.disabled = false;
    }
    addEventListener(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, []);
      this.listeners.get(ev).push(fn);
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    _attach(node, beforeNode = null) {
      if (!node) return;
      if (node.parentNode) {
        node.parentNode.removeChild(node);
        resetSubtreeOnMove(node);
      }
      node.parentNode = this;
      if (beforeNode) {
        const idx = this.childNodes.indexOf(beforeNode);
        if (idx >= 0) {
          this.childNodes.splice(idx, 0, node);
          return;
        }
      }
      this.childNodes.push(node);
    }
    append(...nodes) {
      for (const n of nodes) if (n) this._attach(n, null);
    }
    insertBefore(newNode, refNode) {
      if (refNode === newNode) return newNode;
      this._attach(newNode, refNode);
      return newNode;
    }
    replaceChildren(...nodes) {
      for (const old of [...this.childNodes]) old.parentNode = null;
      this.childNodes = [];
      this.append(...nodes);
    }
    contains(target) {
      if (this === target) return true;
      for (const c of this.childNodes) {
        if (c === target) return true;
        if (c instanceof FakeEl && c.contains(target)) return true;
      }
      return false;
    }
    closest(selector) {
      const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
      let cur = this;
      while (cur) {
        if (parts.some((p) => matchSimpleSelector(cur, p))) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    focus(opts = undefined) {
      doc.activeElement = this;
      focusCalls.push({ node: this, opts });
    }
    dispatchEvent(type, extra = {}) {
      let stopped = false;
      const ev = {
        type,
        target: this,
        currentTarget: this,
        stopPropagation() { stopped = true; },
        preventDefault() {},
        ...extra,
      };
      let cur = this;
      while (cur && !stopped) {
        ev.currentTarget = cur;
        for (const fn of cur.listeners.get(type) || []) fn(ev);
        cur = cur.parentNode;
      }
    }
    click() {
      if (this.disabled) return;
      this.dispatchEvent('click');
    }
    findAll(pred, out = []) {
      if (pred(this)) out.push(this);
      for (const c of this.childNodes) {
        if (c instanceof FakeEl) c.findAll(pred, out);
      }
      return out;
    }
    querySelectorAll(sel) {
      if (sel === '[data-live-start]') return this.findAll((n) => n.getAttribute('data-live-start') !== null);
      if (sel === '[data-time-ts]') return this.findAll((n) => n.getAttribute('data-time-ts') !== null);
      throw new Error(`FakeEl.querySelectorAll 暂未实现选择器：${String(sel)}`);
    }
  }

  const root = new FakeEl('div');
  const doc = {
    visibilityState: 'visible',
    activeElement: null,
    documentElement: new FakeEl('html'),
    scrollingElement: new FakeEl('html'),
    createElement: (tag) => new FakeEl(tag),
    createTextNode: (text) => new FakeTextNode(text),
    addEventListener() {},
    removeEventListener() {},
  };
  doc.scrollingElement.scrollTop = 0;
  return { root, doc, focusCalls };
}

export function makeResizableWin(initialWidth) {
  const listeners = new Map();
  const win = {
    innerWidth: initialWidth,
    innerHeight: 800,
    setInterval: () => 1,
    clearInterval() {},
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    resizeTo(width) {
      win.innerWidth = width;
      for (const fn of [...(listeners.get('resize') || [])]) fn({ type: 'resize' });
    },
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0;
    },
  };
  return win;
}

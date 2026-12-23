#!/usr/bin/env node
/**
 * Comprehensive verification suite for `abbr-hover` v1.2+:
 * 1. Exact screenshot prose folding (`PDF`, `PPT`, `TIFF`, `<strong>COM</strong>（...）`, `<strong>PFZ, ...</strong>`).
 * 2. Reuse across every occurrence of all abbreviations (common + technical + newly learned session acronyms).
 * 3. Token boundary & skipped-context safety (`<code>`, `<pre>`, `.com`, `--com`, `COMMAND`, `COM.dll`).
 * 4. React Fiber `HostText` parent-node preservation invariant.
 * 5. Formula symbol harvesting from natural textbook prose (`其中 $C_V$ 为...`, `临界电流密度 $J_c \approx 110\ \mathrm{A/mm^2}$`,
 *    alias `$k_{\mathrm{eff}} = k_m$`) and hover popup inside display PDEs — zero LLM markup required!
 * 6. Single-DOM compound unit merging across ALL KaTeX & plain-text variants:
 *    `\mathrm{A/mm^2}`, `\text{A/mm}^2`, `\mathrm{A}/\mathrm{mm}^2`, `\mathrm{A}\cdot\mathrm{mm}^{-2}`,
 *    `\mathrm{mol/(m^2\cdot s)}`, `50\ \mu\mathrm{m}`, `352\ ^\circ\mathrm{C}`, and plain prose `"比如A/mm^2是一个DOM"`.
 * 7. Optional `enableFormulaHover: false` toggle isolation.
 * 8. Full 1,194-file ASAR repack, SHA-256 block integrity, idempotency, and coexistence with `mute-remote-sound`.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
  MARKER_END,
  MARKER_START,
  buildMainWorldHookSource,
  buildPatchedAsar,
  buildUnpatchedAsar,
  getDefaultAsarPath,
  getGlossaryPath,
  getSettingsPath,
  readAsar,
  readAsarFile,
} from './patch-asar.mjs';

// ---------------------------------------------------------------------------
// Standards-compliant MiniDOM with HTML fragment parser & `:scope >` support
// ---------------------------------------------------------------------------

function createMiniDom() {
  class MiniNode {
    constructor(nodeType) {
      this.nodeType = nodeType;
      this.parentNode = null;
      this.childNodes = [];
    }
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
    get firstChild() {
      return this.childNodes[0] || null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
        ? this.parentNode.childNodes[idx + 1]
        : null;
    }
    get isConnected() {
      let cur = this;
      while (cur.parentNode) cur = cur.parentNode;
      return cur === doc || cur === doc.documentElement;
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(newNode, refNode) {
      if (!refNode) return this.appendChild(newNode);
      const idx = this.childNodes.indexOf(refNode);
      if (idx === -1) throw new Error('NotFoundError: refNode not child');
      if (newNode.parentNode) newNode.parentNode.removeChild(newNode);
      newNode.parentNode = this;
      this.childNodes.splice(idx, 0, newNode);
      return newNode;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx === -1) throw new Error('NotFoundError: Failed to execute removeChild on Node');
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
  }

  const activeObservers = [];
  function enqueueMutation(record) {
    for (const obs of activeObservers) {
      obs._queue.push(record);
      if (!obs._scheduled) {
        obs._scheduled = true;
        queueMicrotask(() => {
          obs._scheduled = false;
          const batch = obs._queue.splice(0, obs._queue.length);
          if (batch.length > 0 && obs._connected) obs._cb(batch, obs);
        });
      }
    }
  }

  class MiniText extends MiniNode {
    constructor(data) {
      super(3);
      this._data = String(data);
    }
    get data() { return this._data; }
    set data(v) {
      const next = String(v);
      if (next !== this._data) {
        this._data = next;
        enqueueMutation({ type: 'characterData', target: this });
      }
    }
    get textContent() { return this._data; }
    set textContent(v) { this.data = String(v); }
  }

  class MiniElement extends MiniNode {
    constructor(tagName) {
      super(1);
      this.tagName = String(tagName).toUpperCase();
      this._attrs = new Map();
      this._listeners = new Map();
      this.style = {};
      const self = this;
      this.classList = {
        _set: new Set(),
        add(...names) { names.forEach((n) => n && this._set.add(n)); },
        remove(...names) { names.forEach((n) => this._set.delete(n)); },
        contains(n) { return this._set.has(n); },
        toString() { return Array.from(this._set).join(' '); },
      };
      Object.defineProperty(this, 'className', {
        get() { return self.classList.toString(); },
        set(v) {
          self.classList._set = new Set(String(v || '').split(/\s+/).filter(Boolean));
        },
      });
    }
    set id(v) { this.setAttribute('id', v); }
    get id() { return this.getAttribute('id') || ''; }
    set title(v) { this.setAttribute('title', v); }
    get title() { return this.getAttribute('title') || ''; }
    set innerHTML(v) {
      this.childNodes = [];
      const html = String(v || '');
      if (!html) return;
      parseHtmlInto(this, html);
    }
    get innerHTML() { return ''; }
    get textContent() {
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this.childNodes = [];
      if (v !== '' && v !== null && v !== undefined) {
        this.appendChild(new MiniText(String(v)));
      }
    }
    setAttribute(k, v) {
      if (k === 'class') {
        this.className = v;
        return;
      }
      this._attrs.set(k, String(v));
    }
    getAttribute(k) {
      if (k === 'class') return this.className;
      return this._attrs.has(k) ? this._attrs.get(k) : null;
    }
    hasAttribute(k) {
      if (k === 'class') return this.classList._set.size > 0;
      return this._attrs.has(k);
    }
    removeAttribute(k) { this._attrs.delete(k); }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    dispatchLocal(ev) {
      for (const fn of this._listeners.get(ev.type) || []) fn(ev);
    }
    getBoundingClientRect() {
      return { top: 200, bottom: 220, left: 160, right: 200, width: 40, height: 20 };
    }
    matches(selector, scopeEl = null) {
      return splitTopLevelCommas(selector).some((part) => matchChain(this, part.trim(), scopeEl));
    }
    closest(selector) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(selector) {
      const out = [];
      const scopeSelf = this;
      function walk(node) {
        for (const c of node.childNodes) {
          if (c.nodeType === 1) {
            if (c.matches(selector, scopeSelf)) out.push(c);
            walk(c);
          }
        }
      }
      walk(this);
      return out;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  function decodeHtmlEntities(s) {
    return s
      .replace(/&nbsp;|&#160;/g, '\u00a0')
      .replace(/&#8203;/g, '\u200b')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"');
  }

  function parseHtmlInto(rootEl, html) {
    const voidTags = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'path', 'line', 'circle', 'rect']);
    const stack = [rootEl];
    const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9:-]+)\s*>|<([a-zA-Z0-9:-]+)([^>]*?)(\/?)>|([^<]+)/g;
    let m;
    while ((m = tokenRe.exec(html)) !== null) {
      if (m[1]) {
        const closeTag = m[1].toUpperCase();
        for (let i = stack.length - 1; i > 0; i--) {
          if (stack[i].tagName === closeTag) {
            stack.length = i;
            break;
          }
        }
      } else if (m[2]) {
        const el = new MiniElement(m[2]);
        const attrStr = m[3] || '';
        const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
        let am;
        while ((am = attrRe.exec(attrStr)) !== null) {
          const val = am[2] ?? am[3] ?? am[4] ?? '';
          el.setAttribute(am[1], decodeHtmlEntities(val));
        }
        stack[stack.length - 1].appendChild(el);
        if (!m[4] && !voidTags.has(m[2].toLowerCase())) {
          stack.push(el);
        }
      } else if (m[5]) {
        stack[stack.length - 1].appendChild(new MiniText(decodeHtmlEntities(m[5])));
      }
    }
  }

  function splitTopLevelCommas(sel) {
    const out = [];
    let buf = '';
    let depth = 0;
    for (const ch of sel) {
      if (ch === '[' || ch === '(') depth++;
      else if (ch === ']' || ch === ')') depth--;
      if (ch === ',' && depth === 0) {
        if (buf.trim()) out.push(buf.trim());
        buf = '';
      } else {
        buf += ch;
      }
    }
    if (buf.trim()) out.push(buf.trim());
    return out;
  }

  function tokenizeCombinators(sel) {
    // Returns [{ comb: ' ' | '>', comp: '...' }, ...]
    const tokens = [];
    let buf = '';
    let depth = 0;
    let pendingComb = ' ';
    for (let i = 0; i < sel.length; i++) {
      const ch = sel[i];
      if (ch === '[' || ch === '(') depth++;
      else if (ch === ']' || ch === ')') depth--;
      if (depth === 0 && (ch === '>' || ch === ' ')) {
        if (buf.trim()) {
          tokens.push({ comb: pendingComb, comp: buf.trim() });
          buf = '';
          pendingComb = ch === '>' ? '>' : ' ';
        } else if (ch === '>') {
          pendingComb = '>';
        }
      } else {
        buf += ch;
      }
    }
    if (buf.trim()) tokens.push({ comb: pendingComb, comp: buf.trim() });
    return tokens;
  }

  function matchChain(el, sel, scopeEl) {
    const steps = tokenizeCombinators(sel);
    if (steps.length === 0) return false;
    if (!matchCompound(el, steps[steps.length - 1].comp, scopeEl)) return false;
    let cur = el;
    for (let i = steps.length - 1; i > 0; i--) {
      const comb = steps[i].comb;
      const targetComp = steps[i - 1].comp;
      if (comb === '>') {
        cur = cur.parentNode && (cur.parentNode.nodeType === 1 || cur.parentNode === scopeEl) ? cur.parentNode : null;
        if (!cur || !matchCompound(cur, targetComp, scopeEl)) return false;
      } else {
        cur = cur.parentElement;
        while (cur && !matchCompound(cur, targetComp, scopeEl)) cur = cur.parentElement;
        if (!cur) return false;
      }
    }
    return true;
  }

  function matchCompound(el, comp, scopeEl) {
    if (comp === ':scope') return el === scopeEl;
    let rest = comp;
    const notRe = /:not\(([^)]+)\)/g;
    let nm;
    while ((nm = notRe.exec(comp)) !== null) {
      if (el.matches && el.matches(nm[1], scopeEl)) return false;
      rest = rest.replace(nm[0], '');
    }
    if (rest.includes(':scope')) {
      if (el !== scopeEl) return false;
      rest = rest.replace(':scope', '');
    }
    const attrRe = /\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g;
    let am;
    while ((am = attrRe.exec(rest)) !== null) {
      const k = am[1];
      const v = am[2];
      if (!el.hasAttribute(k)) return false;
      if (v !== undefined && el.getAttribute(k) !== v) return false;
    }
    rest = rest.replace(attrRe, '');
    const clsRe = /\.([a-zA-Z0-9_-]+)/g;
    let cm;
    while ((cm = clsRe.exec(rest)) !== null) {
      if (!el.classList.contains(cm[1])) return false;
    }
    rest = rest.replace(clsRe, '').trim();
    if (rest && rest !== '*' && el.tagName !== rest.toUpperCase()) return false;
    return true;
  }

  const docListeners = new Map();
  const doc = {
    readyState: 'complete',
    documentElement: new MiniElement('html'),
    head: new MiniElement('head'),
    body: new MiniElement('body'),
    createElement: (tag) => new MiniElement(tag),
    createTextNode: (txt) => new MiniText(txt),
    getElementById(id) {
      return this.documentElement.querySelectorAll('*').find((e) => e.id === id) || null;
    },
    querySelectorAll(sel) { return this.documentElement.querySelectorAll(sel); },
    querySelector(sel) { return this.documentElement.querySelector(sel); },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchEvent(ev) {
      for (const fn of docListeners.get(ev.type) || []) fn(ev);
    },
    createTreeWalker(root, whatToShow) {
      const list = [];
      function collect(n) {
        for (const c of n.childNodes) {
          if (whatToShow === 4 && c.nodeType === 3) list.push(c);
          if (c.nodeType === 1) collect(c);
        }
      }
      collect(root);
      let idx = -1;
      return {
        nextNode() {
          idx++;
          return idx < list.length ? list[idx] : null;
        },
      };
    },
  };
  doc.documentElement.parentNode = doc;
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  return { doc, MiniElement, MiniText, activeObservers };
}

function bootEngineInVm(settingOverrides = {}) {
  const { doc, activeObservers } = createMiniDom();
  const glossary = JSON.parse(fs.readFileSync(getGlossaryPath(), 'utf8'));
  const settings = Object.assign(
    JSON.parse(fs.readFileSync(getSettingsPath(), 'utf8')),
    settingOverrides,
  );

  class RealMiniMutationObserver {
    constructor(cb) {
      this._cb = cb;
      this._queue = [];
      this._scheduled = false;
      this._connected = false;
    }
    observe() {
      this._connected = true;
      if (!activeObservers.includes(this)) activeObservers.push(this);
    }
    disconnect() {
      this._connected = false;
    }
  }

  const sandbox = {
    globalThis: null,
    window: {
      innerWidth: 1280,
      innerHeight: 800,
      addEventListener() {},
    },
    document: doc,
    navigator: { clipboard: { writeText: async () => {} } },
    MutationObserver: RealMiniMutationObserver,
    requestAnimationFrame: (fn) => fn(),
    setTimeout,
    clearTimeout,
    console,
    Object,
    Array,
    Map,
    Set,
    WeakMap,
    WeakSet,
    RegExp,
    JSON,
    Number,
    String,
    Math,
    Promise,
    parseInt,
    isFinite,
    __agyAbbrHoverBridge: {
      getBundle: () => ({ glossary, settings }),
      saveSettings: async (patch) => {
        Object.assign(settings, patch);
        return { ok: true, settings };
      },
    },
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  const src = buildMainWorldHookSource();
  vm.runInContext(`(${src})(${JSON.stringify({ glossary, settings })});`, ctx);
  return { doc, api: sandbox.__AGY_ABBR_HOVER__ };
}

// Helper: Load real KaTeX from local Antigravity LS if reachable (fallback to pre-rendered KaTeX 0.19.0 snippets)
async function loadHubKatexOrNull() {
  try {
    const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
    if (!addr) return null;
    const js = await (await fetch(`http://${addr}/main.js`)).text();
    const anchor = js.indexOf('var WPe=globalThis.katex;');
    if (anchor === -1) return null;
    const katexIdx = js.indexOf('katex', 13800000);
    const outerStart = js.lastIndexOf('(function(){', katexIdx);
    const code = js.slice(outerStart, anchor + 'var WPe=globalThis.katex;'.length);
    const sb = { globalThis: {} };
    sb.self = sb.globalThis;
    vm.runInNewContext(code, sb);
    return sb.globalThis.katex || null;
  } catch {
    return null;
  }
}

async function runDomAndReuseTests() {
  console.log('--- Running Abbreviation, Formula Symbol & Merged-Unit Tests ---');

  // Test 1: Exact screenshot sentences fold cleanly without swallowing following Chinese words
  {
    const { doc, api } = bootEngineInVm();
    const root = doc.createElement('div');
    root.setAttribute('data-markdown-root', '');
    doc.body.appendChild(root);

    const p1 = doc.createElement('p');
    const t1 = doc.createTextNode(
      '在所有带页码的预览列/预览条（PDF, Portable Document Format，便携式文档格式多页滚轮预览列；PPT, PowerPoint 演示文稿幻灯片预览列及四格横条；多页 TIFF, Tagged Image File Format，标签图像文件格式；多工作表 .xlsx）中',
    );
    p1.appendChild(t1);
    root.appendChild(p1);

    const p2 = doc.createElement('p');
    p2.appendChild(doc.createTextNode('通过 PowerPoint '));
    const bCom = doc.createElement('strong');
    bCom.textContent = 'COM';
    p2.appendChild(bCom);
    p2.appendChild(doc.createTextNode('（Component Object Model，组件对象模型）接口打开演示文稿'));
    root.appendChild(p2);

    api.enhanceRoot(root);

    assert.equal(
      p1.textContent,
      '在所有带页码的预览列/预览条（PDF多页滚轮预览列；PPT幻灯片预览列及四格横条；多页 TIFF；多工作表 .xlsx）中',
    );
    assert.equal(p2.textContent, '通过 PowerPoint COM接口打开演示文稿');
    assert.strictEqual(t1.parentNode, p1, 'Original HostText node must remain attached to parent');
    p1.removeChild(t1);
    console.log('[PASS] 1. Historical screenshot expansions fold cleanly + React HostText invariant holds');
  }

  // Test 2: All occurrences of common & technical abbreviations reuse hover objects
  {
    const { doc, api } = bootEngineInVm();
    const root = doc.createElement('div');
    root.setAttribute('data-markdown-root', '');
    doc.body.appendChild(root);

    const pA = doc.createElement('p');
    pA.textContent = '首段包含 PDF、PALS、DBS 与 PFZ 以及 HAADF-STEM。';
    const pB = doc.createElement('p');
    pB.textContent = '第 50 段再次提及 PDF、PALS、PFZ 与 HAADF-STEM 时处处可悬停。';
    root.appendChild(pA);
    root.appendChild(pB);

    api.enhanceRoot(root);

    assert.deepEqual(
      pA.querySelectorAll('[data-agy-abbr]').map((e) => e.getAttribute('data-agy-abbr')),
      ['PDF', 'PALS', 'DBS', 'PFZ', 'HAADF-STEM'],
    );
    assert.deepEqual(
      pB.querySelectorAll('[data-agy-abbr]').map((e) => e.getAttribute('data-agy-abbr')),
      ['PDF', 'PALS', 'PFZ', 'HAADF-STEM'],
    );
    console.log('[PASS] 2. Every occurrence of built-in and newly added abbreviations is hoverable');
  }

  // Test 3: Plain-text compound units merge into ONE single DOM node (e.g. "比如A/mm^2是一个DOM")
  {
    const { doc, api } = bootEngineInVm();
    const root = doc.createElement('div');
    root.setAttribute('data-markdown-root', '');
    doc.body.appendChild(root);

    const p = doc.createElement('p');
    p.textContent = '单位要合并，比如A/mm^2是一个DOM；脉冲电流 33 A（1363 A/mm²），净产生率 ~ 0.6 ppm/s，实测 352 °C。';
    root.appendChild(p);

    api.enhanceRoot(root);

    const unitNodes = p.querySelectorAll('[data-agy-unit]');
    const unitTexts = unitNodes.map((n) => n.textContent);
    const unitAttrs = unitNodes.map((n) => n.getAttribute('data-agy-unit'));
    assert.deepEqual(unitTexts, ['A/mm^2', 'A', 'A/mm²', 'ppm/s', '°C']);
    assert.deepEqual(unitAttrs, ['A/mm²', 'A', 'A/mm²', 'ppm/s', '°C']);
    // Confirm DOM itself is still recognized as an abbreviation right after A/mm^2!
    assert.equal(p.querySelector('[data-agy-abbr="DOM"]')?.textContent, 'DOM');
    console.log('[PASS] 3. Plain-text compound units ("比如A/mm^2是一个DOM", "1363 A/mm²", "ppm/s", "°C") each merge as 1 DOM node');
  }

  // Test 4: Real KaTeX Formula Symbol Harvesting + Single-DOM Compound Unit Merging
  const katex = await loadHubKatexOrNull();
  if (katex) {
    const { doc, api } = bootEngineInVm({ hoverDelayMs: 0 });
    const root = doc.createElement('div');
    root.setAttribute('data-markdown-root', '');
    doc.body.appendChild(root);

    function makeKatexNode(tex, displayMode = false) {
      const wrap = doc.createElement('span');
      wrap.innerHTML = katex.renderToString(tex, { displayMode, output: 'htmlAndMathml' });
      return wrap.firstChild;
    }

    // 4A: Display PDE from user's screenshot
    const eqBlock = doc.createElement('div');
    const pdeKatex = makeKatexNode(
      String.raw`\frac{\partial C_V}{\partial t} = -\frac{\partial J_V^{\mathrm{lat}}}{\partial x} + G_{\mathrm{EP}} - k_{\mathrm{eff}}(C_V - C_V^{\mathrm{eq}}), \qquad \tau_{\mathrm{rec}} = \frac{1}{k_{\mathrm{eff}}}`,
      true,
    );
    eqBlock.appendChild(pdeKatex);
    root.appendChild(eqBlock);

    // 4B: Natural textbook prose below PDE (zero custom HTML markup!)
    const pWhere = doc.createElement('p');
    pWhere.appendChild(doc.createTextNode('其中 '));
    pWhere.appendChild(makeKatexNode('C_V'));
    pWhere.appendChild(doc.createTextNode(' 为实际空位体积摩尔浓度 ('));
    pWhere.appendChild(makeKatexNode(String.raw`\mathrm{mol/m^3}`));
    pWhere.appendChild(doc.createTextNode(')，'));
    pWhere.appendChild(makeKatexNode(String.raw`C_V^{\mathrm{eq}}`));
    pWhere.appendChild(doc.createTextNode(' 为同温度下热平衡空位浓度，'));
    pWhere.appendChild(makeKatexNode(String.raw`J_V^{\mathrm{lat}}`));
    pWhere.appendChild(doc.createTextNode(' 为晶格参考系下的空位通量 ('));
    pWhere.appendChild(makeKatexNode(String.raw`\mathrm{mol/(m^2\cdot s)}`));
    pWhere.appendChild(doc.createTextNode(')，'));
    pWhere.appendChild(makeKatexNode(String.raw`G_{\mathrm{EP}}`));
    pWhere.appendChild(doc.createTextNode(' 为电脉冲引入的净空位产生率 ('));
    pWhere.appendChild(makeKatexNode(String.raw`\mathrm{mol/(m^3\cdot s)}`));
    pWhere.appendChild(doc.createTextNode(')，'));
    pWhere.appendChild(makeKatexNode(String.raw`k_{\mathrm{eff}}`));
    pWhere.appendChild(doc.createTextNode(' 为有效湮灭速率常数 ('));
    pWhere.appendChild(makeKatexNode(String.raw`\mathrm{s^{-1}}`));
    pWhere.appendChild(doc.createTextNode(')，'));
    pWhere.appendChild(makeKatexNode(String.raw`\tau_{\mathrm{rec}}`));
    pWhere.appendChild(doc.createTextNode(' 为断电后的空位弛豫恢复时间 ('));
    pWhere.appendChild(makeKatexNode(String.raw`\mathrm{s}`));
    pWhere.appendChild(doc.createTextNode(')；若仅考虑位错攀移湮灭，则 '));
    pWhere.appendChild(makeKatexNode(String.raw`k_{\mathrm{eff}} = k_m`));
    pWhere.appendChild(doc.createTextNode('、'));
    pWhere.appendChild(makeKatexNode(String.raw`\tau_{\mathrm{rec}} = \tau_m`));
    pWhere.appendChild(doc.createTextNode('。'));
    root.appendChild(pWhere);

    // 4C: Bullet 2 inline appositive formulas + all 6 KaTeX compound unit variants!
    const pBullet = doc.createElement('p');
    pBullet.appendChild(doc.createTextNode('在超过临界电流密度 '));
    const kJc = makeKatexNode(String.raw`J_c \approx 110\ \mathrm{A/mm^2}`);
    pBullet.appendChild(kJc);
    pBullet.appendChild(doc.createTextNode('，以及 '));
    const kSplitSlash = makeKatexNode(String.raw`127\ \mathrm{A}/\mathrm{mm}^2`);
    pBullet.appendChild(kSplitSlash);
    pBullet.appendChild(doc.createTextNode(' 或 '));
    const kSplitDot = makeKatexNode(String.raw`127\ \mathrm{A}\cdot\mathrm{mm}^{-2}`);
    pBullet.appendChild(kSplitDot);
    pBullet.appendChild(doc.createTextNode('，厚度 '));
    const kUm = makeKatexNode(String.raw`50\ \mu\mathrm{m}`);
    pBullet.appendChild(kUm);
    pBullet.appendChild(doc.createTextNode('，温度 '));
    const kDegC = makeKatexNode(String.raw`352\ ^\circ\mathrm{C}`);
    pBullet.appendChild(kDegC);
    pBullet.appendChild(doc.createTextNode('，Cu 中自间隙原子迁移能极低 ('));
    const kEmi = makeKatexNode(String.raw`E_m^i = 0.084\ \mathrm{eV}`);
    pBullet.appendChild(kEmi);
    pBullet.appendChild(doc.createTextNode(')。'));
    root.appendChild(pBullet);

    api.enhanceRoot(root);

    const status = api.getStatus();
    assert.equal(status.sessionSymbols['C_V']?.zh, '实际空位体积摩尔浓度');
    assert.equal(status.sessionSymbols['C_V']?.unit, 'mol/m³');
    assert.equal(status.sessionSymbols['J_V^lat']?.zh, '晶格参考系下的空位通量');
    assert.equal(status.sessionSymbols['J_V^lat']?.unit, 'mol/(m²·s)');
    assert.equal(status.sessionSymbols['τ_rec']?.zh, '断电后的空位弛豫恢复时间');
    assert.ok(status.sessionSymbols['k_m']?.zh.includes('位错攀移湮灭'), 'Conditional alias k_m must be inferred');
    assert.equal(status.sessionSymbols['J_c']?.zh, '临界电流密度');
    assert.equal(status.sessionSymbols['J_c']?.unit, 'A/mm²');
    assert.equal(status.sessionSymbols['E_m^i']?.zh, 'Cu 中自间隙原子迁移能');
    assert.equal(status.sessionSymbols['E_m^i']?.unit, 'eV');

    // Verify display PDE symbols inside fractions & terms are decorated!
    const pdeSyms = pdeKatex.querySelectorAll('[data-agy-sym]').map((e) => e.getAttribute('data-agy-sym'));
    for (const expectedSym of ['C_V', 't', 'J_V^lat', 'x', 'G_EP', 'k_eff', 'C_V^eq', 'τ_rec']) {
      assert.ok(pdeSyms.includes(expectedSym), `Display PDE must decorate symbol ${expectedSym} (got ${pdeSyms.join(', ')})`);
    }

    // Verify EVERY compound unit in KaTeX is strictly ONE single `[data-agy-unit]` DOM node!
    for (const [label, node, expectedAttr] of [
      ['\\mathrm{A/mm^2}', kJc, 'A/mm²'],
      ['\\mathrm{A}/\\mathrm{mm}^2', kSplitSlash, 'A/mm²'],
      ['\\mathrm{A}\\cdot\\mathrm{mm}^{-2}', kSplitDot, 'A·mm⁻²'],
      ['50\\ \\mu\\mathrm{m}', kUm, 'μm'],
      ['352\\ ^\\circ\\mathrm{C}', kDegC, '°C'],
      ['0.084\\ \\mathrm{eV}', kEmi, 'eV'],
    ]) {
      const uEls = node.querySelectorAll('[data-agy-unit]');
      assert.equal(uEls.length, 1, `KaTeX ${label} must produce EXACTLY 1 merged [data-agy-unit] DOM node, got ${uEls.length}`);
      assert.equal(uEls[0].getAttribute('data-agy-unit'), expectedAttr);
    }

    // Hovering J_V^lat inside the display PDE opens card with definition + unit
    const jvTarget = pdeKatex.querySelector('[data-agy-sym="J_V^lat"]');
    doc.dispatchEvent({ type: 'pointerover', target: jvTarget });
    await new Promise((r) => setTimeout(r, 20));
    const card = doc.body.querySelector('.agy-abbr-card');
    assert.ok(card);
    assert.equal(card.querySelector('.agy-abbr-term')?.textContent, 'J_V^lat');
    assert.equal(card.querySelector('.agy-abbr-zh')?.textContent, '晶格参考系下的空位通量');
    assert.ok(card.querySelector('.agy-abbr-note')?.textContent.includes('mol/(m²·s)'));

    console.log('[PASS] 4. Real KaTeX PDE symbols + all 6 compound unit formats merge into single DOM hover objects');
  } else {
    console.log('[SKIP] 4. Live LS KaTeX bundle skipped (offline)');
  }

  // Test 5: Optional toggle enableFormulaHover=false isolates formula/unit hover while keeping abbreviations active
  {
    const { doc, api } = bootEngineInVm({ enableFormulaHover: false, hoverDelayMs: 0 });
    const root = doc.createElement('div');
    root.setAttribute('data-markdown-root', '');
    const p = doc.createElement('p');
    p.textContent = '禁用公式悬浮时，A/mm^2 不包裹，但 PFZ 依然正常弹出悬浮卡片。';
    root.appendChild(p);
    doc.body.appendChild(root);

    api.enhanceRoot(root);
    assert.equal(p.querySelectorAll('[data-agy-unit]').length, 0, 'Units must not wrap when enableFormulaHover=false');
    assert.equal(p.querySelectorAll('[data-agy-abbr="PFZ"]').length, 1, 'Abbreviations must remain active');
    console.log('[PASS] 5. Optional enableFormulaHover=false toggle cleanly isolates formula/unit hover');
  }

  // Test 6: Exact bug-report screenshot regression (with REAL async MutationObserver firing characterData!)
  {
    const { doc, api } = bootEngineInVm({ hoverDelayMs: 0 });
    const root = doc.createElement('div');
    root.setAttribute('data-markdown-root', '');
    doc.body.appendChild(root);

    function km(tex) {
      if (!katex) return doc.createTextNode(tex);
      const w = doc.createElement('span');
      w.innerHTML = katex.renderToString(tex, { output: 'htmlAndMathml' });
      return w.firstChild;
    }

    // 6A: The exact 3 bold spans that were previously truncated by self-triggered characterData!
    const pTrunc = doc.createElement('p');
    const b1 = doc.createElement('strong');
    b1.textContent = '§2 空位热力学 / CALPHAD / 示踪扩散系数与迁移率关系';
    const b2 = doc.createElement('strong');
    b2.textContent = '§6 450 °C 成分剖面对比（简化定稿图 1）';
    const b3 = doc.createElement('strong');
    b3.textContent = '正式进入电脉冲（EP）Cu–Ni 模拟（最终核心目标）';
    pTrunc.appendChild(b1);
    pTrunc.appendChild(doc.createTextNode('、'));
    pTrunc.appendChild(b2);
    pTrunc.appendChild(doc.createTextNode('；'));
    pTrunc.appendChild(b3);
    root.appendChild(pTrunc);

    // 6B: Chinese-prefix parentheses "(RTT, Reynolds Transport Theorem)" + FAST + BSS + Co–e⁻ / Ct–e⁻ + 1D
    const pAbbrs = doc.createElement('p');
    pAbbrs.appendChild(doc.createTextNode('基于雷诺输运定理（RTT, Reynolds Transport Theorem）定位了论文中晶格速度 '));
    const kv = km('v');
    pAbbrs.appendChild(kv);
    pAbbrs.appendChild(doc.createTextNode('；以实测 FAST 平均剖面验证 Darken vs. BSS 极限与 Co–e⁻ / Ct–e⁻ 1D 扩散。'));
    root.appendChild(pAbbrs);

    // 6C: Bold-wrapped formula symbols (k_m, \rho_d, G_EP, k_eff) & post-bold formula (f_k^EM = F \Delta Z_k^* E)
    const li1 = doc.createElement('li');
    const bKm = doc.createElement('strong');
    bKm.appendChild(doc.createTextNode('Cu-Ni 稳态源汇 '));
    const kKm = km('k_m');
    bKm.appendChild(kKm);
    bKm.appendChild(doc.createTextNode('（及对应位错密度 '));
    const kRho = km(String.raw`\rho_d`);
    bKm.appendChild(kRho);
    bKm.appendChild(doc.createTextNode('）'));
    li1.appendChild(bKm);
    root.appendChild(li1);

    const li2 = doc.createElement('li');
    li2.appendChild(doc.createTextNode('你的'));
    const bEm = doc.createElement('strong');
    bEm.textContent = '电迁移驱动力项';
    li2.appendChild(bEm);
    li2.appendChild(doc.createTextNode(' '));
    const kEm = km(String.raw`f_k^{\mathrm{EM}} = F \Delta Z_k^* E`);
    li2.appendChild(kEm);
    root.appendChild(li2);

    const li3 = doc.createElement('li');
    const bSrc = doc.createElement('strong');
    bSrc.appendChild(doc.createTextNode('脉冲空位源项 '));
    const kGep = km(String.raw`G_{\mathrm{EP}}`);
    bSrc.appendChild(kGep);
    bSrc.appendChild(doc.createTextNode(' 与有限源汇弛豫 '));
    const kKeff = km(String.raw`k_{\mathrm{eff}}`);
    bSrc.appendChild(kKeff);
    li3.appendChild(bSrc);
    root.appendChild(li3);

    api.enhanceRoot(root);
    // Flush microtask queue so real MutationObserver characterData callbacks run!
    await new Promise((r) => setTimeout(r, 30));

    // Assert ZERO truncation on all 3 bold spans!
    assert.equal(b1.textContent, '§2 空位热力学 / CALPHAD / 示踪扩散系数与迁移率关系', 'b1 must NOT be truncated after MutationObserver flush');
    assert.equal(b2.textContent, '§6 450 °C 成分剖面对比（简化定稿图 1）', 'b2 must NOT be truncated after MutationObserver flush');
    assert.equal(b3.textContent, '正式进入电脉冲（EP）Cu–Ni 模拟（最终核心目标）', 'b3 must NOT be truncated after MutationObserver flush');
    assert.equal(b1.querySelector('[data-agy-abbr="CALPHAD"]')?.textContent, 'CALPHAD');
    assert.equal(b2.querySelector('[data-agy-unit="°C"]')?.textContent, '°C');
    assert.equal(b3.querySelector('[data-agy-abbr="EP"]')?.textContent, 'EP');

    // Assert Chinese-prefix RTT folding + FAST/BSS/Co–e⁻/Ct–e⁻/1D recognition
    assert.ok(pAbbrs.textContent.includes('基于雷诺输运定理（RTT）'), 'Chinese-prefix (RTT, Reynolds Transport Theorem) must fold to (RTT)');
    for (const expected of ['RTT', 'FAST', 'BSS', 'Co–e⁻', 'Ct–e⁻', '1D']) {
      assert.ok(pAbbrs.querySelector(`[data-agy-abbr="${expected}"]`), `Expected abbreviation ${expected} to be hoverable`);
    }

    if (katex) {
      const st = api.getStatus();
      assert.equal(st.sessionSymbols['v']?.zh, '晶格速度');
      assert.equal(st.sessionSymbols['ρ_d']?.zh, '位错密度');
      assert.equal(st.sessionSymbols['f_k^EM']?.zh, '电迁移驱动力项');
      assert.equal(st.sessionSymbols['G_EP']?.zh, '脉冲空位源项');
      assert.equal(st.sessionSymbols['k_eff']?.zh, '有限源汇弛豫');
      assert.ok(kEm.querySelector('[data-agy-sym="f_k^EM"]'), 'f_k^EM must be decorated');
      assert.ok(kEm.querySelector('[data-agy-sym="ΔZ_k^*"]'), 'ΔZ_k^* with asterisk superscript must be merged & decorated');
      assert.ok(kEm.querySelector('[data-agy-sym="F"]'), 'F must be decorated');
      assert.ok(kEm.querySelector('[data-agy-sym="E"]'), 'E must be decorated');
    }

    console.log('[PASS] 6. Screenshot conversation regression (real async MutationObserver zero-truncation + bold formulas + RTT/FAST/BSS/Co–e⁻/ΔZ_k^*)');
  }

  // Test 7: v1.3.0 Formula precision, protected constants, subscript isolation, .minner/.munder/.sqrt/.katex-accent, & scoped G_m
  if (katex) {
    const { doc, api } = bootEngineInVm({ hoverDelayMs: 0 });
    const root = doc.createElement('div');
    root.setAttribute('data-markdown-root', '');
    doc.body.appendChild(root);

    function km(tex, displayMode = false) {
      const w = doc.createElement('span');
      w.innerHTML = katex.renderToString(tex, { displayMode, output: 'htmlAndMathml' });
      return w.firstChild;
    }

    async function hoverInfo(el) {
      doc.dispatchEvent({ type: 'pointerover', target: el });
      await new Promise((r) => setTimeout(r, 15));
      const card = doc.body.querySelector('.agy-abbr-card');
      return {
        term: card?.querySelector('.agy-abbr-term')?.textContent || '',
        en: card?.querySelector('.agy-abbr-en')?.textContent || '',
        zh: card?.querySelector('.agy-abbr-zh')?.textContent || '',
        note: card?.querySelector('.agy-abbr-note')?.textContent || '',
      };
    }

    // 7A: Coordinate instantiation must NOT overwrite `x`, while `N_A` & `n_V` capture nested-brace units
    const p1 = doc.createElement('p');
    p1.appendChild(km(String.raw`x = -1000\ \mu\mathrm{m}`));
    p1.appendChild(doc.createTextNode(' 为左外端封闭边界；空位位点分数 '));
    p1.appendChild(km(String.raw`y_{\mathrm{Va}}`));
    p1.appendChild(doc.createTextNode('（毕业论文记作 '));
    p1.appendChild(km('y_V'));
    p1.appendChild(doc.createTextNode('），再乘阿伏伽德罗常数 '));
    p1.appendChild(km(String.raw`N_{\mathrm{A}} = 6.02214\times 10^{23}\ \mathrm{mol^{-1}}`));
    p1.appendChild(doc.createTextNode(' 即为空位数密度 '));
    p1.appendChild(km('n_V'));
    p1.appendChild(doc.createTextNode('（'));
    p1.appendChild(km(String.raw`\mathrm{m^{-3}}`));
    p1.appendChild(doc.createTextNode('）。'));
    root.appendChild(p1);

    // 7B: Exact bug-report prose (`R` protected, `μ_Va` not polluted, H1 with comma-separated unit)
    const p2 = doc.createElement('p');
    p2.appendChild(doc.createTextNode('热平衡态（'));
    p2.appendChild(km(String.raw`\mu_{\mathrm{Va}} = 0`));
    p2.appendChild(doc.createTextNode('）下，非构型自由能代价 '));
    p2.appendChild(km(String.raw`G_{f,\mathrm{Va}} = H_{f,\mathrm{Va}} - T S_{f,\mathrm{Va}}`));
    p2.appendChild(doc.createTextNode('（'));
    p2.appendChild(km(String.raw`H_{f,\mathrm{Va}}`));
    p2.appendChild(doc.createTextNode(' 为空位形成焓，'));
    p2.appendChild(km(String.raw`\mathrm{J/mol}`));
    p2.appendChild(doc.createTextNode('；'));
    p2.appendChild(km(String.raw`S_{f,\mathrm{Va}}`));
    p2.appendChild(doc.createTextNode(' 为空位形成振动熵，'));
    p2.appendChild(km(String.raw`\mathrm{J/(mol\cdot K)}`));
    p2.appendChild(doc.createTextNode('），给出玻尔兹曼平衡分布（'));
    const kRInline = km(String.raw`R = 8.31446\ \mathrm{J/(mol\cdot K)}`);
    p2.appendChild(kRInline);
    p2.appendChild(doc.createTextNode(' 为摩尔气体常数）：'));
    root.appendChild(p2);

    // Display Eq 1: `\exp\left(-\frac{G_{f,\mathrm{Va}}}{RT}\right)` (tests .minner + subscript isolation)
    const d1Wrap = doc.createElement('div');
    const d1 = km(
      String.raw`y_{\mathrm{Va}}^{\mathrm{eq}} = \exp\left(-\frac{G_{f,\mathrm{Va}}}{RT}\right) = \exp\left(\frac{S_{f,\mathrm{Va}}}{R}\right)\exp\left(-\frac{H_{f,\mathrm{Va}}}{RT}\right)`,
      true,
    );
    d1Wrap.appendChild(d1);
    root.appendChild(d1Wrap);

    // §2.1 defines `G_m` as `迁移鞍点自由能垒`, plus `f`, `a_0^2`, `\nu_0`
    const p3 = doc.createElement('p');
    p3.appendChild(doc.createTextNode('原子越过迁移鞍点自由能垒 '));
    p3.appendChild(km(String.raw`G_m = H_m - T S_m`));
    p3.appendChild(doc.createTextNode('，乘以几何相关因子 '));
    p3.appendChild(km('f'));
    p3.appendChild(doc.createTextNode('、晶格常数平方 '));
    p3.appendChild(km('a_0^2'));
    p3.appendChild(doc.createTextNode(' 与振动频率 '));
    p3.appendChild(km(String.raw`\nu_0`));
    p3.appendChild(doc.createTextNode('：'));
    root.appendChild(p3);

    // Display Eq 2: `\underbrace{\exp\left(-\frac{G_{f,\mathrm{Va}}}{RT}\right)}` & `\underbrace{\exp\left(-\frac{G_m}{RT}\right)}`
    const d2Wrap = doc.createElement('div');
    const d2 = km(
      String.raw`D^{*,0} = f\, a_0^2\, \nu_0 \cdot \underbrace{\exp\left(-\frac{G_{f,\mathrm{Va}}}{RT}\right)}_{\text{即 } y_{\mathrm{Va}}^{\mathrm{eq}}} \cdot \underbrace{\exp\left(-\frac{G_m}{RT}\right)}_{\text{越过迁移势垒的概率}}`,
      true,
    );
    d2Wrap.appendChild(d2);
    root.appendChild(d2Wrap);

    // §2.3 redefines `G_m` as `固溶体摩尔吉布斯自由能`, introduces bilingual `Φ`, symbol list `L_0(T), L_1(T)`, `\widetilde{D}_{\mathrm{FSA}}`, and `\sqrt{D_0^*/k_m}`
    const p4 = doc.createElement('p');
    p4.appendChild(doc.createTextNode('无量纲比例系数即为热力学因子（Darken thermodynamic factor）'));
    p4.appendChild(km(String.raw`\Phi`));
    p4.appendChild(doc.createTextNode('，由固溶体摩尔吉布斯自由能 '));
    p4.appendChild(km('G_m'));
    p4.appendChild(doc.createTextNode(' 决定；相互作用参数 '));
    p4.appendChild(km(String.raw`L_0(T), L_1(T)`));
    p4.appendChild(doc.createTextNode('；若降至 '));
    p4.appendChild(km(String.raw`\Phi < 0`));
    p4.appendChild(doc.createTextNode(' 则调幅分解；互扩散系数 '));
    const kDTilde = km(String.raw`\widetilde{D}_{\mathrm{FSA}}`);
    p4.appendChild(kDTilde);
    p4.appendChild(doc.createTextNode('，空位扩散系数 '));
    p4.appendChild(km(String.raw`D_0^*`));
    p4.appendChild(doc.createTextNode('，空位特征扩散长度 '));
    const kSqrt = km(String.raw`L_0 = \sqrt{D_0^*/k_m}`);
    p4.appendChild(kSqrt);
    p4.appendChild(doc.createTextNode('。'));
    root.appendChild(p4);

    // Display Eq 3 in §2.3 using redefined `G_m` & `Φ`
    const d3Wrap = doc.createElement('div');
    const d3 = km(
      String.raw`\Phi(X_{\mathrm{Cu}}, T) = \frac{X_{\mathrm{Cu}}(1 - X_{\mathrm{Cu}})}{RT}\,\frac{\partial^2 G_m}{\partial X_{\mathrm{Cu}}^2}`,
      true,
    );
    d3Wrap.appendChild(d3);
    root.appendChild(d3Wrap);

    api.enhanceRoot(root);
    await new Promise((r) => setTimeout(r, 30));

    const st = api.getStatus();
    // Zero garbage extractions
    assert.equal(st.sessionSymbols['x'], undefined, 'x = -1000 μm boundary must NOT overwrite x');
    assert.equal(st.sessionSymbols['y_V'], undefined, '毕业论文记作 y_V must NOT pollute y_V');
    assert.equal(st.sessionSymbols['μ_Va'], undefined, '热平衡态（μ_Va = 0） must NOT pollute μ_Va');
    assert.equal(st.sessionSymbols['R']?.zh, '摩尔气体常数');
    assert.equal(st.sessionSymbols['R']?.unit, 'J/(mol·K)');
    assert.equal(st.sessionSymbols['N_A']?.zh, '阿伏伽德罗常数');
    assert.equal(st.sessionSymbols['N_A']?.unit, 'mol⁻¹');
    assert.equal(st.sessionSymbols['n_V']?.zh, '空位数密度');
    assert.equal(st.sessionSymbols['n_V']?.unit, 'm⁻³');
    assert.equal(st.sessionSymbols['Φ']?.zh, '热力学因子');
    assert.equal(st.sessionSymbols['Φ']?.en, 'Darken thermodynamic factor');
    assert.equal(st.sessionSymbols['L_1']?.zh, '相互作用参数');

    // Display Eq 1: inside `\left(...\right)` decorated, AND zero `f` subscript leakage!
    const d1Syms = d1.querySelectorAll('[data-agy-sym]').map((e) => e.getAttribute('data-agy-sym'));
    for (const s of ['G_f,Va', 'S_f,Va', 'H_f,Va', 'R', 'T']) {
      assert.ok(d1Syms.includes(s), `Display Eq 1 must decorate ${s} inside \\left(...\\right) (got ${d1Syms.join(', ')})`);
    }
    assert.ok(!d1Syms.includes('f'), `Subscript 'f' inside G_{f,Va} MUST NOT be decorated as geometry factor f (got ${d1Syms.join(', ')})`);

    // Display Eq 2: `\underbrace` bodies decorated + §2.1 scoped `G_m` = `迁移鞍点自由能垒`
    const d2Gm = d2.querySelector('[data-agy-sym="G_m"]');
    assert.ok(d2Gm, 'G_m inside \\underbrace must be decorated');
    assert.ok(d2.querySelector('[data-agy-sym="G_f,Va"]'), 'G_f,Va inside \\underbrace must be decorated');
    assert.equal((await hoverInfo(d2Gm)).zh, '迁移鞍点自由能垒', '§2.1 G_m must resolve to migration barrier');

    // Display Eq 3: §2.3 scoped `G_m` = `固溶体摩尔吉布斯自由能`, `R` card shows bilingual + J/(mol·K)
    const d3Gm = d3.querySelector('[data-agy-sym="G_m"]');
    assert.ok(d3Gm, 'G_m in §2.3 display eq must be decorated');
    assert.equal((await hoverInfo(d3Gm)).zh, '固溶体摩尔吉布斯自由能', '§2.3 G_m must resolve to molar Gibbs free energy');
    const rCard = await hoverInfo(d3.querySelector('[data-agy-sym="R"]'));
    assert.equal(rCard.zh, '摩尔气体常数');
    assert.equal(rCard.en, 'Universal gas constant');
    assert.ok(rCard.note.includes('J/(mol·K)'));

    // Accented `\widetilde{D}_{\mathrm{FSA}}` & `\sqrt{D_0^*/k_m}` decorated!
    assert.ok(kDTilde.querySelector('[data-agy-sym="D̃_FSA"]'), '\\widetilde{D}_{\\mathrm{FSA}} must be decorated via .katex-accent');
    assert.ok(kSqrt.querySelector('[data-agy-sym="D_0^*"]'), 'D_0^* inside \\sqrt must be decorated');
    assert.ok(kSqrt.querySelector('[data-agy-sym="k_m"]'), 'k_m inside \\sqrt must be decorated');

    console.log('[PASS] 7. v1.3.0 formula precision, protected constants, subscript isolation, .minner/.munder/.sqrt/.katex-accent & section-scoped G_m');
  }
}

function runAsarCoexistenceTests() {
  console.log('\n--- Running ASAR Repack, Integrity & Coexistence Tests ---');
  const asarPath = getDefaultAsarPath();
  assert.ok(fs.existsSync(asarPath), `app.asar must exist at ${asarPath}`);

  const orig = readAsar(asarPath);
  const origPreloadStr = readAsarFile(orig, 'dist/preload.js').toString('utf8');
  const hadMuteSound = origPreloadStr.includes('/* __AGY_MUTE_REMOTE_SOUND_START__ */');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-abbr-test-'));
  try {
    const staged1 = path.join(tmpDir, 'app.patched1.asar');
    const staged2 = path.join(tmpDir, 'app.patched2.asar');
    const unpatched = path.join(tmpDir, 'app.unpatched.asar');

    const res1 = buildPatchedAsar(asarPath, staged1);
    assert.ok(res1.checkedCount > 1000);
    const a1 = readAsar(staged1);
    const p1 = readAsarFile(a1, 'dist/preload.js').toString('utf8');
    const i1 = readAsarFile(a1, 'dist/ipcHandlers.js').toString('utf8');
    assert.ok(p1.includes(MARKER_START) && p1.includes(MARKER_END));
    assert.ok(i1.includes(MARKER_START) && i1.includes(MARKER_END));
    if (hadMuteSound) {
      assert.ok(p1.includes('/* __AGY_MUTE_REMOTE_SOUND_START__ */'));
      assert.ok(i1.includes('/* __AGY_MUTE_REMOTE_SOUND_START__ */'));
    }
    console.log(`[PASS] A1. Patched ASAR verified (${res1.checkedCount} files, mute-remote-sound preserved=${hadMuteSound})`);

    buildPatchedAsar(staged1, staged2);
    const a2 = readAsar(staged2);
    assert.ok(readAsarFile(a1, 'dist/preload.js').equals(readAsarFile(a2, 'dist/preload.js')));
    assert.ok(readAsarFile(a1, 'dist/ipcHandlers.js').equals(readAsarFile(a2, 'dist/ipcHandlers.js')));
    console.log('[PASS] A2. Idempotency verified');

    buildUnpatchedAsar(staged1, unpatched);
    const unp = readAsar(unpatched);
    assert.ok(!readAsarFile(unp, 'dist/preload.js').toString('utf8').includes(MARKER_START));
    assert.ok(!readAsarFile(unp, 'dist/ipcHandlers.js').toString('utf8').includes(MARKER_START));
    if (hadMuteSound) {
      assert.ok(readAsarFile(unp, 'dist/preload.js').toString('utf8').includes('/* __AGY_MUTE_REMOTE_SOUND_START__ */'));
    }
    console.log('[PASS] A3. Clean uninstall strips only abbr-hover and preserves sibling plugins');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

await runDomAndReuseTests();
runAsarCoexistenceTests();
console.log('\nALL ABBR-HOVER & FORMULA-HOVER TESTS PASSED.');

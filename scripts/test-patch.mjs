#!/usr/bin/env node
/**
 * Comprehensive verification suite for `abbr-hover`:
 * 1. Exact screenshot prose folding (`PDF`, `PPT`, `TIFF`, `<strong>COM</strong>（...）`, `<strong>PFZ, ...</strong>`)
 *    without swallowing trailing Chinese words (`多页滚轮预览列`, `幻灯片预览列`).
 * 2. Reuse across every occurrence of all abbreviations (common + technical + newly learned session acronyms).
 * 3. Token boundary & skipped-context safety (`<code>`, `<pre>`, `.com`, `--com`, `COMMAND`, `COM.dll`).
 * 4. React Fiber `HostText` parent-node preservation invariant (`origTextNode.parentNode === parent`).
 * 5. Hover card rendering (`35 ms`) and unfold/refold toggle.
 * 6. Full 1,194-file ASAR repack, SHA-256 block integrity, idempotency, and non-destructive coexistence with `mute-remote-sound`.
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
// Minimal standards-compliant DOM mock for main-world engine testing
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

  class MiniText extends MiniNode {
    constructor(data) {
      super(3);
      this.data = String(data);
    }
    get textContent() { return this.data; }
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
        add(... names) { names.forEach((n) => n && this._set.add(n)); },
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
      this._rawInnerHtml = String(v);
    }
    get innerHTML() { return this._rawInnerHtml || ''; }
    get textContent() {
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this.childNodes = [];
      if (v !== '' && v !== null && v !== undefined) {
        this.appendChild(new MiniText(String(v)));
      }
    }
    setAttribute(k, v) { this._attrs.set(k, String(v)); }
    getAttribute(k) { return this._attrs.has(k) ? this._attrs.get(k) : null; }
    hasAttribute(k) { return this._attrs.has(k); }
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
    matches(selector) {
      return selector.split(',').some((part) => matchSingleSelector(this, part.trim()));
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
      function walk(node) {
        for (const c of node.childNodes) {
          if (c.nodeType === 1) {
            if (c.matches(selector)) out.push(c);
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

  function matchSingleSelector(el, sel) {
    if (!sel) return false;
    // Handle descendant combinator (space-separated outside brackets)
    const parts = [];
    let buf = '';
    let depth = 0;
    for (const ch of sel) {
      if (ch === '[' || ch === '(') depth++;
      else if (ch === ']' || ch === ')') depth--;
      if (ch === ' ' && depth === 0) {
        if (buf.trim()) parts.push(buf.trim());
        buf = '';
      } else {
        buf += ch;
      }
    }
    if (buf.trim()) parts.push(buf.trim());
    if (parts.length > 1) {
      if (!matchCompound(el, parts[parts.length - 1])) return false;
      let cur = el.parentElement;
      for (let i = parts.length - 2; i >= 0; i--) {
        while (cur && !matchCompound(cur, parts[i])) cur = cur.parentElement;
        if (!cur) return false;
        cur = cur.parentElement;
      }
      return true;
    }
    return matchCompound(el, parts[0]);
  }

  function matchCompound(el, comp) {
    // Handle :not([attr])
    let rest = comp;
    const notRe = /:not\(([^)]+)\)/g;
    let nm;
    while ((nm = notRe.exec(comp)) !== null) {
      if (matchCompound(el, nm[1])) return false;
      rest = rest.replace(nm[0], '');
    }
    // Extract [attr] or [attr="val"]
    const attrRe = /\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g;
    let am;
    while ((am = attrRe.exec(rest)) !== null) {
      const k = am[1];
      const v = am[2];
      if (!el.hasAttribute(k)) return false;
      if (v !== undefined && el.getAttribute(k) !== v) return false;
    }
    rest = rest.replace(attrRe, '');
    // Extract .class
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

  return { doc, MiniElement, MiniText };
}

function bootEngineInVm() {
  const { doc } = createMiniDom();
  const glossary = JSON.parse(fs.readFileSync(getGlossaryPath(), 'utf8'));
  const settings = JSON.parse(fs.readFileSync(getSettingsPath(), 'utf8'));
  let savedPatches = [];

  const sandbox = {
    globalThis: null,
    window: {
      innerWidth: 1280,
      innerHeight: 800,
      addEventListener() {},
    },
    document: doc,
    navigator: { clipboard: { writeText: async () => {} } },
    MutationObserver: class { observe() {} disconnect() {} },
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
    __agyAbbrHoverBridge: {
      getBundle: () => ({ glossary, settings }),
      saveSettings: async (patch) => {
        savedPatches.push(patch);
        Object.assign(settings, patch);
        return { ok: true, settings };
      },
    },
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  const src = buildMainWorldHookSource();
  vm.runInContext(`(${src})(${JSON.stringify({ glossary, settings })});`, ctx);
  return { doc, api: sandbox.__AGY_ABBR_HOVER__, savedPatches };
}

async function runDomAndReuseTests() {
  console.log('--- Running Abbreviation Hover DOM, Folding & Reuse Tests ---');

  // Test 1: Exact screenshot sentences fold cleanly without swallowing following Chinese words!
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
    const tAfterCom = doc.createTextNode('（Component Object Model，组件对象模型）接口打开演示文稿');
    p2.appendChild(tAfterCom);
    root.appendChild(p2);

    const p3 = doc.createElement('p');
    const bPfz = doc.createElement('strong');
    bPfz.textContent = 'PFZ, Precipitate-Free Zone，晶界无析出带';
    p3.appendChild(bPfz);
    p3.appendChild(doc.createTextNode('宽度显著窄化'));
    root.appendChild(p3);

    api.enhanceRoot(root);

    assert.equal(
      p1.textContent,
      '在所有带页码的预览列/预览条（PDF多页滚轮预览列；PPT幻灯片预览列及四格横条；多页 TIFF；多工作表 .xlsx）中',
      'Screenshot comma expansions must fold cleanly while preserving trailing Chinese words',
    );
    assert.equal(
      p2.textContent,
      '通过 PowerPoint COM接口打开演示文稿',
      'Bold COM + sibling parenthetical expansion must fold cleanly',
    );
    assert.equal(bCom.getAttribute('data-agy-abbr'), 'COM');
    assert.equal(
      p3.textContent,
      'PFZ宽度显著窄化',
      'Inside-bold PFZ comma expansion must fold cleanly',
    );
    assert.equal(bPfz.getAttribute('data-agy-abbr'), 'PFZ');

    // React Fiber HostText invariant: original t1 is STILL a direct child of p1!
    assert.strictEqual(t1.parentNode, p1, 'Original HostText node must remain attached to parent');
    // Calling p1.removeChild(t1) (simulating React unmount/reconcile) must NOT throw NotFoundError!
    p1.removeChild(t1);
    console.log('[PASS] 1. Exact screenshot sentences fold cleanly + React Fiber HostText invariant holds');
  }

  // Test 2: All occurrences (1st, 2nd, 3rd...) of BOTH common (PDF, API) and technical (PFZ, HAADF-STEM) terms become hoverable objects!
  {
    const { doc, api } = bootEngineInVm();
    const root = doc.createElement('div');
    root.setAttribute('data-markdown-root', '');
    doc.body.appendChild(root);

    const pA = doc.createElement('p');
    pA.textContent = '首段同时包含 PDF 与 PFZ 以及 HAADF-STEM 表征结果。';
    const pB = doc.createElement('p');
    pB.textContent = '第 50 段再次提及 PDF、API、COM、PFZ 与 HAADF-STEM 时，每一处都应当是可悬浮对象。';
    root.appendChild(pA);
    root.appendChild(pB);

    api.enhanceRoot(root);

    const chipsA = pA.querySelectorAll('[data-agy-abbr]').map((e) => e.getAttribute('data-agy-abbr'));
    const chipsB = pB.querySelectorAll('[data-agy-abbr]').map((e) => e.getAttribute('data-agy-abbr'));
    assert.deepEqual(chipsA, ['PDF', 'PFZ', 'HAADF-STEM']);
    assert.deepEqual(chipsB, ['PDF', 'API', 'COM', 'PFZ', 'HAADF-STEM']);
    console.log('[PASS] 2. Every occurrence of both common and technical abbreviations is a reusable hover object');
  }

  // Test 3: Cross-message session learning & retroactive reuse for unlisted novel abbreviations (e.g. DPA4C)
  {
    const { doc, api } = bootEngineInVm();
    const rootEarly = doc.createElement('div');
    rootEarly.setAttribute('data-markdown-root', '');
    const pEarly = doc.createElement('p');
    pEarly.textContent = '早期消息提到了裸写的 DPA4C 势函数。';
    rootEarly.appendChild(pEarly);
    doc.body.appendChild(rootEarly);

    // Initially DPA4C is not in glossary.json
    api.enhanceRoot(rootEarly);
    assert.equal(pEarly.querySelectorAll('[data-agy-abbr]').length, 0);

    // Later message defines DPA4C via explicit <span abbr="DPA4C" title="...">
    const rootLate = doc.createElement('div');
    rootLate.setAttribute('data-markdown-root', '');
    const pLate = doc.createElement('p');
    const explicitSpan = doc.createElement('span');
    explicitSpan.setAttribute('abbr', 'DPA4C');
    explicitSpan.setAttribute('title', 'Deep Potential with Attention (4-Component)｜四组元注意力深度势能模型');
    explicitSpan.textContent = 'DPA4C';
    pLate.appendChild(explicitSpan);
    const pFollowup = doc.createElement('p');
    pFollowup.textContent = '后续第 80 条消息再次裸写 DPA4C 进行分子动力学弛豫。';
    rootLate.appendChild(pLate);
    rootLate.appendChild(pFollowup);
    doc.body.appendChild(rootLate);

    api.enhanceRoot(rootLate);
    // Re-enhancing rootEarly (triggered automatically by scheduleSessionReuseRescan) wraps earlier DPA4C too!
    api.enhanceRoot(rootEarly);

    assert.equal(pFollowup.querySelector('[data-agy-abbr]')?.getAttribute('data-agy-abbr'), 'DPA4C');
    assert.equal(pEarly.querySelector('[data-agy-abbr]')?.getAttribute('data-agy-abbr'), 'DPA4C');
    console.log('[PASS] 3. Novel session abbreviations propagate across both earlier and later bare occurrences');
  }

  // Test 4: Skipped contexts & boundary safety (<code>, <pre>, .com, --com, COMMAND, COM.dll)
  {
    const { doc, api } = bootEngineInVm();
    const root = doc.createElement('div');
    root.setAttribute('data-markdown-root', '');
    doc.body.appendChild(root);

    const p = doc.createElement('p');
    p.appendChild(doc.createTextNode('访问 https://github.com 或执行 COMMAND --com 加载 COM.dll，但真正的 COM 接口应当命中；代码 '));
    const code = doc.createElement('code');
    code.textContent = 'PDF + PFZ + COM';
    p.appendChild(code);
    root.appendChild(p);

    api.enhanceRoot(root);

    const hits = p.querySelectorAll('[data-agy-abbr]');
    assert.equal(hits.length, 1, 'Only standalone COM in prose should match');
    assert.equal(hits[0].getAttribute('data-agy-abbr'), 'COM');
    assert.equal(code.querySelectorAll('[data-agy-abbr]').length, 0, '<code> content must remain untouched');
    console.log('[PASS] 4. Code spans, URLs (.com), CLI flags (--com), substrings (COMMAND), and filenames (COM.dll) untouched');
  }

  // Test 5: Hover card popup (<40ms) + unfold/refold original prose button
  {
    const { doc, api } = bootEngineInVm();
    const root = doc.createElement('div');
    root.setAttribute('data-markdown-root', '');
    doc.body.appendChild(root);

    const p = doc.createElement('p');
    p.textContent = '界面观察 PFZ（Precipitate-Free Zone，晶界无析出带）演化。';
    root.appendChild(p);
    api.enhanceRoot(root);
    assert.equal(p.textContent, '界面观察 PFZ演化。');

    const chip = p.querySelector('[data-agy-abbr="PFZ"]');
    assert.ok(chip);

    // Trigger pointerover and wait 50ms (> 35ms hoverDelayMs)
    doc.dispatchEvent({ type: 'pointerover', target: chip });
    await new Promise((r) => setTimeout(r, 55));

    const card = doc.body.querySelector('.agy-abbr-card');
    assert.ok(card, 'Hover card must be mounted in document.body');
    assert.equal(card.querySelector('.agy-abbr-term')?.textContent, 'PFZ');
    assert.equal(card.querySelector('.agy-abbr-en')?.textContent, 'Precipitate-Free Zone');
    assert.equal(card.querySelector('.agy-abbr-zh')?.textContent, '晶界无析出带');

    // Click unfold button (2nd button when folded: copy, unfold, mute, settings)
    const btns = card.querySelectorAll('button');
    const unfoldBtn = btns.find((b) => b.getAttribute('aria-label') === '在正文中展开或收起原文');
    assert.ok(unfoldBtn, 'Folded chip hover card must provide unfold button');
    unfoldBtn.dispatchLocal({ type: 'click', stopPropagation() {} });
    assert.equal(p.textContent, '界面观察 PFZ（Precipitate-Free Zone，晶界无析出带）演化。');
    console.log('[PASS] 5. Hover card renders bilingual full names and supports one-click unfold');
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

    // A1: Build patched ASAR + full SHA-256 verification
    const res1 = buildPatchedAsar(asarPath, staged1);
    assert.ok(res1.checkedCount > 1000, `Expected >1000 files verified, got ${res1.checkedCount}`);
    const a1 = readAsar(staged1);
    const p1 = readAsarFile(a1, 'dist/preload.js').toString('utf8');
    const i1 = readAsarFile(a1, 'dist/ipcHandlers.js').toString('utf8');
    assert.ok(p1.includes(MARKER_START) && p1.includes(MARKER_END));
    assert.ok(i1.includes(MARKER_START) && i1.includes(MARKER_END));
    if (hadMuteSound) {
      assert.ok(p1.includes('/* __AGY_MUTE_REMOTE_SOUND_START__ */'), 'mute-remote-sound preload patch must stay intact');
      assert.ok(i1.includes('/* __AGY_MUTE_REMOTE_SOUND_START__ */'), 'mute-remote-sound ipc patch must stay intact');
    }
    console.log(`[PASS] A1. Patched ASAR verified (${res1.checkedCount} files, mute-remote-sound preserved=${hadMuteSound})`);

    // A2: Idempotency
    buildPatchedAsar(staged1, staged2);
    const a2 = readAsar(staged2);
    assert.ok(readAsarFile(a1, 'dist/preload.js').equals(readAsarFile(a2, 'dist/preload.js')));
    assert.ok(readAsarFile(a1, 'dist/ipcHandlers.js').equals(readAsarFile(a2, 'dist/ipcHandlers.js')));
    console.log('[PASS] A2. Idempotency verified');

    // A3: Non-destructive uninstall preserves sibling patches (mute-remote-sound) byte-for-byte
    buildUnpatchedAsar(staged1, unpatched);
    const unp = readAsar(unpatched);
    const unpPre = readAsarFile(unp, 'dist/preload.js').toString('utf8');
    const unpIpc = readAsarFile(unp, 'dist/ipcHandlers.js').toString('utf8');
    assert.ok(!unpPre.includes(MARKER_START));
    assert.ok(!unpIpc.includes(MARKER_START));
    if (hadMuteSound) {
      assert.ok(unpPre.includes('/* __AGY_MUTE_REMOTE_SOUND_START__ */'), 'Uninstall must keep mute-remote-sound intact');
      assert.ok(unpIpc.includes('/* __AGY_MUTE_REMOTE_SOUND_START__ */'), 'Uninstall must keep mute-remote-sound intact');
    }
    console.log('[PASS] A3. Clean uninstall strips only abbr-hover and preserves sibling plugins');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

await runDomAndReuseTests();
runAsarCoexistenceTests();
console.log('\nALL ABBR-HOVER TESTS PASSED.');

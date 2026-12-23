#!/usr/bin/env node
/**
 * Antigravity Abbreviation Hover (`abbr-hover`) — ASAR Patcher
 *
 * Turns every abbreviation occurrence in Antigravity conversations into a
 * reusable hoverable object showing bilingual full names on hover, while
 * retroactively folding verbose inline expansions in historical messages.
 *
 * Coexists cleanly with sibling local `app.asar` patches (such as
 * `mute-remote-sound`) via isolated `__AGY_ABBR_HOVER_START__..END` markers.
 *
 * Usage:
 *   node patch-asar.mjs status [--asar <path>]
 *   node patch-asar.mjs stage [output-asar-path] [--asar <path>]
 *   node patch-asar.mjs install [--asar <path>]
 *   node patch-asar.mjs uninstall [--asar <path>]
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const PATCH_VERSION = '1.1.0';
export const MARKER_START = '/* __AGY_ABBR_HOVER_START__ */';
export const MARKER_END = '/* __AGY_ABBR_HOVER_END__ */';

const BLOCK_SIZE = 4 * 1024 * 1024; // 4 MiB (matches @electron/asar)

export function getPluginRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

export function getSettingsPath() {
  return path.join(getPluginRoot(), 'settings.json');
}

export function getGlossaryPath() {
  return path.join(getPluginRoot(), 'glossary.json');
}

export function getDefaultAsarPath() {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'Programs', 'antigravity', 'resources', 'app.asar');
  }
  if (process.platform === 'darwin') {
    return '/Applications/Antigravity.app/Contents/Resources/app.asar';
  }
  return '/opt/Antigravity/resources/app.asar';
}

export function readAntigravityVersion(asarPath) {
  try {
    const verFile = path.join(path.dirname(path.dirname(asarPath)), 'version');
    if (fs.existsSync(verFile)) {
      return fs.readFileSync(verFile, 'utf8').trim();
    }
  } catch {}
  return 'unknown';
}

// ---------------------------------------------------------------------------
// Minimal, spec-compliant ASAR reader & writer (zero external dependencies)
// ---------------------------------------------------------------------------

export function readAsar(asarPath) {
  const buf = fs.readFileSync(asarPath);
  if (buf.length < 16) {
    throw new Error(`Invalid ASAR file (too small): ${asarPath}`);
  }
  const u1 = buf.readUInt32LE(0);
  const u2 = buf.readUInt32LE(4);
  const u3 = buf.readUInt32LE(8);
  const jsonLen = buf.readUInt32LE(12);
  if (u1 !== 4 || u2 < 8 || u3 + 4 !== u2 || 16 + jsonLen > buf.length) {
    throw new Error(`Invalid ASAR header in ${asarPath}: u1=${u1} u2=${u2} u3=${u3} jsonLen=${jsonLen}`);
  }
  const header = JSON.parse(buf.subarray(16, 16 + jsonLen).toString('utf8'));
  const dataOffset = 8 + u2;
  return { buf, header, dataOffset };
}

export function getAsarFileNode(header, relPath) {
  const parts = relPath.split('/').filter(Boolean);
  let cur = header;
  for (const part of parts) {
    if (!cur || !cur.files || !(part in cur.files)) {
      return null;
    }
    cur = cur.files[part];
  }
  return cur;
}

export function readAsarFile(asarData, relPath) {
  const node = getAsarFileNode(asarData.header, relPath);
  if (!node || node.files) {
    throw new Error(`File not found in ASAR: ${relPath}`);
  }
  if (node.unpacked) {
    throw new Error(`File is unpacked in ASAR: ${relPath}`);
  }
  const offset = Number(node.offset);
  const size = Number(node.size);
  return asarData.buf.subarray(asarData.dataOffset + offset, asarData.dataOffset + offset + size);
}

function computeIntegrity(contentBuf) {
  const fullHash = crypto.createHash('sha256').update(contentBuf).digest('hex');
  const blocks = [];
  if (contentBuf.length === 0) {
    blocks.push(fullHash);
  } else {
    for (let pos = 0; pos < contentBuf.length; pos += BLOCK_SIZE) {
      const end = Math.min(pos + BLOCK_SIZE, contentBuf.length);
      blocks.push(crypto.createHash('sha256').update(contentBuf.subarray(pos, end)).digest('hex'));
    }
  }
  return {
    algorithm: 'SHA256',
    hash: fullHash,
    blockSize: BLOCK_SIZE,
    blocks,
  };
}

export function repackAsar(asarData, replacementsMap, outputPath) {
  const packedChunks = [];
  let currentOffset = 0;

  function cloneAndCollect(node, prefix = '') {
    if (node.files) {
      const outFiles = {};
      for (const [name, child] of Object.entries(node.files)) {
        const childPath = prefix ? `${prefix}/${name}` : name;
        outFiles[name] = cloneAndCollect(child, childPath);
      }
      return { files: outFiles };
    }
    if (node.unpacked || node.link !== undefined) {
      return JSON.parse(JSON.stringify(node));
    }
    let content;
    let updated = false;
    if (replacementsMap.has(prefix)) {
      const rep = replacementsMap.get(prefix);
      content = Buffer.isBuffer(rep) ? rep : Buffer.from(rep, 'utf8');
      updated = true;
    } else {
      const origOffset = Number(node.offset);
      const origSize = Number(node.size);
      content = asarData.buf.subarray(asarData.dataOffset + origOffset, asarData.dataOffset + origOffset + origSize);
    }
    const meta = {
      size: content.length,
      offset: String(currentOffset),
    };
    if (node.executable) {
      meta.executable = true;
    }
    if (updated) {
      meta.integrity = computeIntegrity(content);
    } else if (node.integrity) {
      meta.integrity = JSON.parse(JSON.stringify(node.integrity));
    }
    packedChunks.push(content);
    currentOffset += content.length;
    return meta;
  }

  const newHeader = cloneAndCollect(asarData.header, '');
  const headerJsonBuf = Buffer.from(JSON.stringify(newHeader), 'utf8');
  const padLen = (4 - (headerJsonBuf.length % 4)) % 4;
  const u3 = 4 + headerJsonBuf.length + padLen;
  const u2 = u3 + 4;
  const prefixBuf = Buffer.alloc(16);
  prefixBuf.writeUInt32LE(4, 0);
  prefixBuf.writeUInt32LE(u2, 4);
  prefixBuf.writeUInt32LE(u3, 8);
  prefixBuf.writeUInt32LE(headerJsonBuf.length, 12);
  const padBuf = Buffer.alloc(padLen, 0);

  const fd = fs.openSync(outputPath, 'w');
  try {
    fs.writeSync(fd, prefixBuf);
    fs.writeSync(fd, headerJsonBuf);
    if (padLen > 0) fs.writeSync(fd, padBuf);
    for (const chunk of packedChunks) {
      if (chunk.length > 0) fs.writeSync(fd, chunk);
    }
  } finally {
    fs.closeSync(fd);
  }
}

export function verifyRepackedAsar(origAsarData, patchedPath, expectedReplacements) {
  const newAsar = readAsar(patchedPath);
  let checkedCount = 0;

  function walk(origNode, newNode, prefix = '') {
    if (origNode.files) {
      if (!newNode || !newNode.files) {
        throw new Error(`Directory mismatch at ${prefix}`);
      }
      const origKeys = Object.keys(origNode.files);
      const newKeys = Object.keys(newNode.files);
      if (origKeys.length !== newKeys.length) {
        throw new Error(`Entry count mismatch at ${prefix}: ${origKeys.length} vs ${newKeys.length}`);
      }
      for (const k of origKeys) {
        walk(origNode.files[k], newNode.files[k], prefix ? `${prefix}/${k}` : k);
      }
      return;
    }
    checkedCount++;
    if (origNode.unpacked) {
      if (!newNode.unpacked || newNode.size !== origNode.size) {
        throw new Error(`Unpacked entry mismatch at ${prefix}`);
      }
      return;
    }
    const actual = readAsarFile(newAsar, prefix);
    if (expectedReplacements.has(prefix)) {
      const rep = expectedReplacements.get(prefix);
      const expectedBuf = Buffer.isBuffer(rep) ? rep : Buffer.from(rep, 'utf8');
      if (!actual.equals(expectedBuf)) {
        throw new Error(`Replaced file content mismatch at ${prefix}`);
      }
    } else {
      const origBuf = readAsarFile(origAsarData, prefix);
      if (!actual.equals(origBuf)) {
        throw new Error(`Unmodified file corrupted at ${prefix}`);
      }
    }
    if (newNode.integrity) {
      const recomputed = computeIntegrity(actual);
      if (recomputed.hash !== newNode.integrity.hash || recomputed.blocks.join(',') !== newNode.integrity.blocks.join(',')) {
        throw new Error(`Integrity hash mismatch at ${prefix}`);
      }
    }
  }

  walk(origAsarData.header, newAsar.header, '');
  return { checkedCount };
}

// ---------------------------------------------------------------------------
// Main-world Hub Renderer Abbreviation Object & Hover Card Engine
// ---------------------------------------------------------------------------

export function buildMainWorldHookSource() {
  // Self-contained function serialized via Function.prototype.toString() and
  // executed in the Hub renderer's main world. Zero outer closures allowed.
  function __agyInstallAbbrHoverMainWorld(initialBundle) {
    if (globalThis.__AGY_ABBR_HOVER_INSTALLED__) {
      return;
    }
    Object.defineProperty(globalThis, '__AGY_ABBR_HOVER_INSTALLED__', { value: true });

    const DEFAULT_SETTINGS = {
      enabled: true,
      foldInlineExpansions: true,
      autoHighlightGlossary: true,
      showUnderline: true,
      hoverDelayMs: 35,
      mutedAbbreviations: [],
      customGlossary: {},
    };

    let builtinGlossary = Object.assign({}, (initialBundle && initialBundle.glossary) || {});
    let settings = Object.assign(
      {},
      DEFAULT_SETTINGS,
      (initialBundle && initialBundle.settings) || {},
    );

    const sessionGlossary = new Map(); // UPPER -> { abbr, en, zh, note }
    let mutedSet = new Set();
    let mergedGlossary = new Map(); // exactAbbr -> { abbr, en, zh, note }
    let upperLookup = new Map(); // UPPER -> exactAbbr
    let bareTokenRegex = null;
    let glossaryGen = 1;

    const SKIP_ANCESTOR_SELECTOR =
      'pre, code, kbd, samp, var, a, button, input, textarea, select, option, svg, math, script, style, .katex, [contenteditable="true"], [data-testid="search-highlight"], .agy-abbr-card, .agy-abbr-modal-backdrop';
    const HEADING_SELECTOR = 'h1, h2, h3, h4, h5, h6';
    // Exclude 2-letter common English prepositions/pronouns so bare prose matching never false-fires
    const AMBIGUOUS_ENGLISH_STOPWORDS = new Set([
      'AM', 'AN', 'AS', 'AT', 'BE', 'BY', 'DO', 'GO', 'HE', 'IF', 'IN', 'IS',
      'IT', 'ME', 'MY', 'NO', 'OF', 'OK', 'ON', 'OR', 'PM', 'SO', 'TO', 'UP',
      'US', 'VS', 'WE', 'ID',
    ]);

    const stats = {
      explicitCount: 0,
      foldedCount: 0,
      reusedAutoCount: 0,
      hoverOpenCount: 0,
    };

    function normalizeKey(raw) {
      return typeof raw === 'string' ? raw.trim() : '';
    }

    function escapeRe(s) {
      return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    function rebuildIndexes(bumpGeneration = false) {
      const rawMuted = Array.isArray(settings.mutedAbbreviations)
        ? settings.mutedAbbreviations
        : [];
      mutedSet = new Set(rawMuted.map((x) => String(x || '').trim().toUpperCase()).filter(Boolean));
      mergedGlossary = new Map();
      upperLookup = new Map();

      const sources = [
        builtinGlossary || {},
        (settings && settings.customGlossary) || {},
      ];
      for (const src of sources) {
        if (!src || typeof src !== 'object') continue;
        for (const [k, val] of Object.entries(src)) {
          const abbr = normalizeKey(k);
          if (!abbr || !val || typeof val !== 'object') continue;
          const entry = {
            abbr,
            en: typeof val.en === 'string' ? val.en.trim() : '',
            zh: typeof val.zh === 'string' ? val.zh.trim() : '',
            note: typeof val.note === 'string' ? val.note.trim() : '',
          };
          if (!entry.en && !entry.zh) continue;
          mergedGlossary.set(abbr, entry);
          upperLookup.set(abbr.toUpperCase(), abbr);
        }
      }
      for (const [upper, entry] of sessionGlossary.entries()) {
        if (!mergedGlossary.has(entry.abbr) && !upperLookup.has(upper)) {
          mergedGlossary.set(entry.abbr, entry);
          upperLookup.set(upper, entry.abbr);
        } else {
          const existingKey = upperLookup.get(upper) || entry.abbr;
          const prev = mergedGlossary.get(existingKey) || {};
          mergedGlossary.set(existingKey, {
            abbr: existingKey,
            en: entry.en || prev.en || '',
            zh: entry.zh || prev.zh || '',
            note: entry.note || prev.note || '',
          });
        }
      }

      const activeTokens = [];
      for (const [abbr] of mergedGlossary.entries()) {
        if (abbr.length < 2) continue;
        const upper = abbr.toUpperCase();
        if (AMBIGUOUS_ENGLISH_STOPWORDS.has(upper)) continue;
        if (mutedSet.has(upper)) continue;
        activeTokens.push(abbr);
      }
      activeTokens.sort((a, b) => b.length - a.length);
      bareTokenRegex = activeTokens.length > 0
        ? new RegExp(`(${activeTokens.map(escapeRe).join('|')})`, 'g')
        : null;

      if (bumpGeneration) {
        glossaryGen++;
      }
    }

    function lookupGlossary(abbr) {
      if (!abbr) return null;
      const clean = normalizeKey(abbr);
      if (mergedGlossary.has(clean)) return mergedGlossary.get(clean);
      const mapped = upperLookup.get(clean.toUpperCase());
      return mapped ? mergedGlossary.get(mapped) || null : null;
    }

    function isMutedAbbr(abbr) {
      if (!abbr) return false;
      return mutedSet.has(String(abbr).trim().toUpperCase());
    }

    function parseRawDefinition(abbr, rawText) {
      const base = lookupGlossary(abbr);
      const raw = typeof rawText === 'string' ? rawText.trim() : '';
      if (!raw) {
        return base
          ? { abbr, en: base.en, zh: base.zh, note: base.note || '' }
          : null;
      }

      // 1. Pipe-delimited format: "English Full Name｜中文全称｜简要释义"
      if (raw.includes('｜') || raw.includes('|')) {
        const parts = raw.split(/[｜|]/).map((s) => s.trim()).filter(Boolean);
        let en = '';
        let zh = '';
        let note = '';
        for (const p of parts) {
          if (!en && /[A-Za-z]{2,}/.test(p) && !/[\u4e00-\u9fff]/.test(p)) {
            en = p;
          } else if (!zh && /[\u4e00-\u9fff]/.test(p)) {
            zh = p;
          } else if (!note) {
            note = p;
          } else {
            note += '；' + p;
          }
        }
        if (!en && parts[0] && !zh) {
          zh = parts[0];
        }
        return {
          abbr,
          en: en || (base ? base.en : ''),
          zh: zh || (base ? base.zh : ''),
          note: note || (base ? base.note : ''),
        };
      }

      // 2. Strip leading repeated "ABBR: " or "ABBR, " if present
      let cleaned = raw;
      const leadRe = new RegExp('^' + escapeRe(abbr) + '\\s*[,，:：—\\-–]\\s*', 'i');
      cleaned = cleaned.replace(leadRe, '').trim();

      // 3. Split English full name and Chinese term
      let en = '';
      let zh = '';
      let note = '';

      const commaMatch = /^([A-Za-z][A-Za-z0-9\s\-/'&.+()]{2,}?)\s*[,，;；·]\s*([\s\S]+)$/.exec(cleaned);
      if (commaMatch) {
        en = commaMatch[1].trim();
        const rest = commaMatch[2].trim();
        const noteMatch = /^([^:：（）()]+?)\s*(?:[:：]|（([^）]+)）|\(([^)]+)\))\s*$/.exec(rest);
        if (noteMatch && /[\u4e00-\u9fff]/.test(noteMatch[1])) {
          zh = noteMatch[1].trim();
          note = (noteMatch[2] || noteMatch[3] || '').trim();
        } else {
          zh = rest;
        }
      } else {
        const spaceCjk = /^([A-Za-z][A-Za-z0-9\s\-/'&.+]{2,}?)\s+([\u4e00-\u9fff][\s\S]*)$/.exec(cleaned);
        if (spaceCjk) {
          en = spaceCjk[1].trim();
          zh = spaceCjk[2].trim();
        } else if (/[\u4e00-\u9fff]/.test(cleaned)) {
          zh = cleaned;
        } else {
          en = cleaned;
        }
      }

      return {
        abbr,
        en: en || (base ? base.en : ''),
        zh: zh || (base ? base.zh : ''),
        note: note || (base ? base.note : ''),
      };
    }

    function serializeDefinition(def) {
      if (!def) return '';
      return [def.en || '', def.zh || '', def.note || ''].filter(Boolean).join('｜');
    }

    let rescanScheduled = false;
    function scheduleSessionReuseRescan() {
      if (rescanScheduled || typeof document === 'undefined') return;
      rescanScheduled = true;
      setTimeout(() => {
        rescanScheduled = false;
        scanAllMarkdownRoots(40);
      }, 120);
    }

    function rememberSessionDefinition(def) {
      if (!def || !def.abbr || (!def.en && !def.zh)) return false;
      const upper = def.abbr.toUpperCase();
      const prev = sessionGlossary.get(upper);
      const alreadyInGlossary = lookupGlossary(def.abbr);
      if (prev && prev.en === def.en && prev.zh === def.zh && prev.note === def.note) {
        return false;
      }
      const isNewToken = !alreadyInGlossary;
      sessionGlossary.set(upper, {
        abbr: def.abbr,
        en: def.en || (prev ? prev.en : ''),
        zh: def.zh || (prev ? prev.zh : ''),
        note: def.note || (prev ? prev.note : ''),
      });
      rebuildIndexes(isNewToken);
      if (isNewToken) {
        // Propagate newly learned abbreviation across all earlier & later paragraphs in the session!
        scheduleSessionReuseRescan();
      }
      return true;
    }

    // -----------------------------------------------------------------------
    // Persistence Bridge (Preload contextBridge)
    // -----------------------------------------------------------------------

    function pullLatestBundle() {
      try {
        if (globalThis.__agyAbbrHoverBridge && typeof globalThis.__agyAbbrHoverBridge.getBundle === 'function') {
          const b = globalThis.__agyAbbrHoverBridge.getBundle();
          if (b && typeof b === 'object') {
            if (b.glossary && typeof b.glossary === 'object') builtinGlossary = b.glossary;
            if (b.settings && typeof b.settings === 'object') {
              settings = Object.assign({}, DEFAULT_SETTINGS, b.settings);
            }
          }
        }
      } catch {}
      rebuildIndexes(true);
      syncRootDatasetAttributes();
    }

    async function persistSettingsPatch(patch) {
      settings = Object.assign({}, settings, patch);
      rebuildIndexes(true);
      syncRootDatasetAttributes();
      refreshExistingChipsMutedState();
      try {
        if (globalThis.__agyAbbrHoverBridge && typeof globalThis.__agyAbbrHoverBridge.saveSettings === 'function') {
          const saved = await globalThis.__agyAbbrHoverBridge.saveSettings(patch);
          if (saved && typeof saved === 'object' && saved.settings) {
            settings = Object.assign({}, DEFAULT_SETTINGS, saved.settings);
            rebuildIndexes(true);
            syncRootDatasetAttributes();
            refreshExistingChipsMutedState();
          }
        }
      } catch {}
      scanAllMarkdownRoots(30);
    }

    function syncRootDatasetAttributes() {
      if (typeof document === 'undefined' || !document.documentElement) return;
      document.documentElement.setAttribute('data-agy-abbr-enabled', settings.enabled !== false ? '1' : '0');
      document.documentElement.setAttribute('data-agy-abbr-underline', settings.showUnderline !== false ? '1' : '0');
    }

    // -----------------------------------------------------------------------
    // Styles & SVG Vector Icons (visual-cognitive-declutter compliant)
    // -----------------------------------------------------------------------

    const ICONS = {
      mute: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2 2l12 12"/><path d="M6.5 6.6a2 2 0 0 0 2.9 2.9"/><path d="M3.6 4.7C2.4 5.7 1.5 7 1.5 8c0 0 2.5 4.5 6.5 4.5 1.3 0 2.4-.4 3.4-1"/><path d="M8 3.5c4 0 6.5 4.5 6.5 4.5-.5.9-1.2 1.9-2.1 2.7"/></svg>',
      unmute: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8s-2.5 4.5-6.5 4.5S1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/></svg>',
      copy: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="5.5" y="5.5" width="8" height="8" rx="1.6"/><path d="M10.5 5.5V3.6A1.6 1.6 0 0 0 8.9 2H3.6A1.6 1.6 0 0 0 2 3.6v5.3a1.6 1.6 0 0 0 1.6 1.6h1.9"/></svg>',
      copied: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="#22c55e" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.5l3.2 3.2L13 5"/></svg>',
      unfold: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3H3v3M10 3h3v3M6 13H3v-3M10 13h3v-3"/></svg>',
      settings: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><line x1="2.5" y1="4.5" x2="13.5" y2="4.5"/><circle cx="6" cy="4.5" r="1.5" fill="currentColor"/><line x1="2.5" y1="11.5" x2="13.5" y2="11.5"/><circle cx="10.5" cy="11.5" r="1.5" fill="currentColor"/></svg>',
      help: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6"/><path d="M6.3 6.2a1.8 1.8 0 1 1 2.5 1.7c-.6.3-.8.6-.8 1.3"/><circle cx="8" cy="11.5" r="0.6" fill="currentColor"/></svg>',
      close: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>',
    };

    function ensureStylesInjected() {
      if (typeof document === 'undefined' || !document.head) return;
      if (document.getElementById('agy-abbr-hover-styles')) return;
      const style = document.createElement('style');
      style.id = 'agy-abbr-hover-styles';
      style.textContent = `
        html[data-agy-abbr-enabled="1"] [data-markdown-root] span[abbr],
        html[data-agy-abbr-enabled="1"] [data-markdown-root] [data-agy-abbr] {
          border-bottom: none !important;
          text-decoration: underline dotted color-mix(in srgb, var(--foreground, currentColor) 38%, transparent) !important;
          text-underline-offset: 3px !important;
          text-decoration-thickness: 1.15px !important;
          border-radius: 4px;
          cursor: help !important;
          transition: background-color 100ms ease, text-decoration-color 100ms ease;
        }
        /* When underline hint is toggled off, keep hover card active with zero resting underline */
        html[data-agy-abbr-enabled="1"][data-agy-abbr-underline="0"] [data-markdown-root] span[abbr],
        html[data-agy-abbr-enabled="1"][data-agy-abbr-underline="0"] [data-markdown-root] [data-agy-abbr] {
          text-decoration: none !important;
        }
        html[data-agy-abbr-enabled="1"] [data-markdown-root] span[abbr]:hover,
        html[data-agy-abbr-enabled="1"] [data-markdown-root] [data-agy-abbr]:hover,
        html[data-agy-abbr-enabled="1"] [data-markdown-root] .agy-abbr-active {
          background-color: color-mix(in srgb, var(--primary, #3b82f6) 14%, transparent);
          text-decoration: underline dotted var(--primary, #3b82f6) !important;
        }
        html[data-agy-abbr-enabled="1"] [data-markdown-root] span[abbr][data-agy-muted="1"],
        html[data-agy-abbr-enabled="1"] [data-markdown-root] [data-agy-abbr][data-agy-muted="1"],
        html[data-agy-abbr-enabled="0"] [data-markdown-root] span[abbr],
        html[data-agy-abbr-enabled="0"] [data-markdown-root] [data-agy-abbr] {
          text-decoration: none !important;
          border-bottom: none !important;
          background-color: transparent !important;
          cursor: inherit !important;
        }
        .agy-abbr-card {
          position: fixed;
          z-index: 2147483640;
          max-width: min(360px, calc(100vw - 24px));
          min-width: 185px;
          padding: 9px 11px;
          border-radius: 10px;
          background: var(--card, var(--background, #1e1e24));
          color: var(--foreground, #f4f4f5);
          border: 1px solid var(--card-border, var(--border, rgba(128,128,138,0.28)));
          box-shadow: 0 10px 28px rgba(0, 0, 0, 0.24), 0 2px 6px rgba(0, 0, 0, 0.12);
          font-family: var(--font-sans, system-ui, -apple-system, "Segoe UI", sans-serif);
          font-size: 13px;
          line-height: 1.42;
          pointer-events: auto;
          user-select: text;
          opacity: 0;
          transform: translateY(3px);
          transition: opacity 90ms ease, transform 90ms ease;
        }
        .agy-abbr-card[data-open="1"] {
          opacity: 1;
          transform: translateY(0);
        }
        .agy-abbr-card-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          margin-bottom: 4px;
        }
        .agy-abbr-term {
          display: inline-flex;
          align-items: center;
          padding: 1px 6px;
          border-radius: 5px;
          font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
          font-size: 12px;
          font-weight: 600;
          letter-spacing: 0.02em;
          background: color-mix(in srgb, var(--primary, #3b82f6) 15%, transparent);
          color: var(--foreground, #f4f4f5);
        }
        .agy-abbr-actions {
          display: inline-flex;
          align-items: center;
          gap: 2px;
        }
        .agy-abbr-icon-btn {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: 24px;
          height: 24px;
          padding: 0;
          border: none;
          border-radius: 6px;
          background: transparent;
          color: var(--muted-foreground, #9ca3af);
          cursor: pointer;
          transition: background-color 100ms ease, color 100ms ease;
        }
        .agy-abbr-icon-btn:hover,
        .agy-abbr-icon-btn:focus-visible {
          background: color-mix(in srgb, var(--foreground, #ffffff) 10%, transparent);
          color: var(--foreground, #ffffff);
          outline: none;
        }
        .agy-abbr-en {
          font-size: 13px;
          font-weight: 500;
          color: var(--foreground, #f4f4f5);
          word-break: break-word;
        }
        .agy-abbr-zh {
          font-size: 13px;
          color: var(--foreground, #f4f4f5);
          margin-top: 1px;
          word-break: break-word;
        }
        .agy-abbr-note {
          margin-top: 5px;
          padding-top: 5px;
          border-top: 1px solid color-mix(in srgb, var(--border, rgba(128,128,138,0.25)) 70%, transparent);
          font-size: 12px;
          color: var(--muted-foreground, #a1a1aa);
          word-break: break-word;
        }
        .agy-abbr-modal-backdrop {
          position: fixed;
          inset: 0;
          z-index: 2147483645;
          background: rgba(0, 0, 0, 0.42);
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 16px;
        }
        .agy-abbr-modal {
          width: min(500px, 100%);
          max-height: min(82vh, 620px);
          display: flex;
          flex-direction: column;
          border-radius: 12px;
          background: var(--card, var(--background, #1e1e24));
          color: var(--foreground, #f4f4f5);
          border: 1px solid var(--card-border, var(--border, rgba(128,128,138,0.3)));
          box-shadow: 0 20px 50px rgba(0, 0, 0, 0.35);
          font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
          font-size: 13px;
          overflow: hidden;
        }
        .agy-abbr-modal-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 12px 14px;
          border-bottom: 1px solid var(--card-border, var(--border, rgba(128,128,138,0.25)));
          font-weight: 600;
          font-size: 14px;
        }
        .agy-abbr-modal-body {
          padding: 12px 14px;
          overflow-y: auto;
          display: flex;
          flex-direction: column;
          gap: 12px;
        }
        .agy-abbr-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
        }
        .agy-abbr-input {
          min-width: 0;
          padding: 5px 8px;
          border-radius: 6px;
          border: 1px solid var(--border, rgba(128,128,138,0.35));
          background: var(--background, rgba(0,0,0,0.15));
          color: var(--foreground, inherit);
          font-size: 12px;
        }
        .agy-abbr-btn {
          white-space: nowrap;
          padding: 5px 11px;
          border-radius: 6px;
          border: 1px solid var(--border, rgba(128,128,138,0.35));
          background: color-mix(in srgb, var(--primary, #3b82f6) 18%, transparent);
          color: var(--foreground, inherit);
          font-size: 12px;
          cursor: pointer;
        }
        .agy-abbr-btn:hover {
          background: color-mix(in srgb, var(--primary, #3b82f6) 28%, transparent);
        }
        .agy-abbr-tag-list {
          display: flex;
          flex-wrap: wrap;
          gap: 6px;
          max-height: 130px;
          overflow-y: auto;
          padding: 2px 0;
        }
        .agy-abbr-tag {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          padding: 2px 7px;
          border-radius: 6px;
          border: 1px solid var(--border, rgba(128,128,138,0.28));
          font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
          font-size: 12px;
          cursor: pointer;
          background: transparent;
          color: var(--foreground, inherit);
        }
        .agy-abbr-tag:hover {
          border-color: var(--error, #ef4444);
          color: var(--error, #ef4444);
        }
      `;
      document.head.appendChild(style);
    }

    // -----------------------------------------------------------------------
    // DOM Enhancement Engine (Explicit + Historical Folding + Full Reuse)
    // -----------------------------------------------------------------------

    const processedTextGen = new WeakMap(); // Text -> glossaryGen
    const injectedAbbrSpans = new WeakSet();
    const injectedTrailingText = new WeakSet();
    const hostTextToInjected = new WeakMap();
    const settleTimers = new WeakMap();

    function isInsideSkippedContext(node) {
      const el = node && node.nodeType === 1 ? node : node && node.parentElement;
      if (!el || typeof el.closest !== 'function') return true;
      if (el.closest(SKIP_ANCESTOR_SELECTOR)) return true;
      return false;
    }

    function hydrateExplicitElement(el) {
      if (!el || el.nodeType !== 1) return;
      const rawAbbr = normalizeKey(el.getAttribute('abbr') || el.getAttribute('data-agy-abbr') || el.textContent || '');
      if (!rawAbbr) return;
      const rawTitle = el.getAttribute('data-agy-title') || el.getAttribute('title') || '';
      if (el.hasAttribute('title')) {
        el.setAttribute('data-agy-title', rawTitle);
        el.removeAttribute('title');
      }
      const def = parseRawDefinition(rawAbbr, rawTitle);
      if (def) {
        el.setAttribute('data-agy-abbr', rawAbbr);
        el.setAttribute('data-agy-title', serializeDefinition(def));
        rememberSessionDefinition(def);
      }
      if (isMutedAbbr(rawAbbr)) {
        el.setAttribute('data-agy-muted', '1');
      } else {
        el.removeAttribute('data-agy-muted');
      }
      if (!el.hasAttribute('data-agy-counted')) {
        el.setAttribute('data-agy-counted', '1');
        stats.explicitCount++;
      }
    }

    function refreshExistingChipsMutedState() {
      if (typeof document === 'undefined') return;
      const chips = document.querySelectorAll('[data-markdown-root] span[abbr], [data-markdown-root] [data-agy-abbr]');
      for (const el of chips) {
        const abbr = normalizeKey(el.getAttribute('data-agy-abbr') || el.getAttribute('abbr') || '');
        if (!abbr) continue;
        if (isMutedAbbr(abbr)) {
          el.setAttribute('data-agy-muted', '1');
        } else {
          el.removeAttribute('data-agy-muted');
        }
      }
    }

    function isLikelyAcronymToken(tok) {
      if (typeof tok !== 'string' || tok.length < 2 || tok.length > 16) return false;
      if (AMBIGUOUS_ENGLISH_STOPWORDS.has(tok.toUpperCase())) return false;
      if (lookupGlossary(tok)) return true;
      const uppers = (tok.match(/[A-Z]/g) || []).length;
      return uppers >= 2 && /^[A-Za-z][A-Za-z0-9-]*$/.test(tok);
    }

    function isValidInlineExpansionBody(abbr, body) {
      if (!body || body.length < 4 || body.length > 130) return false;
      const hasEn = /[A-Za-z]{2,}(?:[\s-][A-Za-z0-9/'&.+]{2,})+/.test(body) ||
        (lookupGlossary(abbr) && /[A-Za-z]{4,}/.test(body));
      const hasZh = /[\u4e00-\u9fff]{2,}/.test(body);
      return !!(hasEn && hasZh);
    }

    function foldBoldElementsInRoot(root) {
      if (!settings.foldInlineExpansions) return;
      const bolds = root.querySelectorAll('strong, b');
      for (const b of bolds) {
        if (b.hasAttribute('data-agy-abbr') || isInsideSkippedContext(b) || b.closest(HEADING_SELECTOR)) {
          continue;
        }
        // Case 2B: <strong>PFZ, Precipitate-Free Zone，晶界无析出带</strong>
        if (b.childNodes.length === 1 && b.firstChild.nodeType === 3) {
          const txt = b.firstChild.data;
          const mInside = /^([A-Za-z][A-Za-z0-9-]{1,15})\s*[,，]\s*([A-Za-z][\s\S]+)$/.exec(txt.trim());
          if (mInside && isLikelyAcronymToken(mInside[1]) && isValidInlineExpansionBody(mInside[1], mInside[2])) {
            const abbr = mInside[1];
            const def = parseRawDefinition(abbr, mInside[2]);
            if (def && (def.en || def.zh)) {
              b.setAttribute('data-agy-abbr', abbr);
              b.setAttribute('data-agy-title', serializeDefinition(def));
              b.setAttribute('data-agy-folded', 'inside');
              b.setAttribute('data-agy-folded-orig', txt);
              b.firstChild.data = abbr;
              if (isMutedAbbr(abbr)) b.setAttribute('data-agy-muted', '1');
              rememberSessionDefinition(def);
              stats.foldedCount++;
              continue;
            }
          }
        }

        // Case 2A: <strong>COM</strong> followed immediately by Text("（Component Object Model，组件对象模型）...")
        const abbrCand = b.textContent ? b.textContent.trim() : '';
        if (!isLikelyAcronymToken(abbrCand)) continue;
        const next = b.nextSibling;
        if (!next || next.nodeType !== 3 || !next.data) continue;
        const mParen = /^(\s*[（(]([^（）()\r\n]{5,130})[）)])/.exec(next.data);
        if (mParen && isValidInlineExpansionBody(abbrCand, mParen[2])) {
          const def = parseRawDefinition(abbrCand, mParen[2]);
          if (def && (def.en || def.zh)) {
            const prefixRemoved = mParen[1];
            next.data = next.data.slice(prefixRemoved.length);
            b.setAttribute('data-agy-abbr', abbrCand);
            b.setAttribute('data-agy-title', serializeDefinition(def));
            b.setAttribute('data-agy-folded', 'sibling');
            b.setAttribute('data-agy-folded-orig', prefixRemoved);
            b.__agyFoldedSiblingText = next;
            if (isMutedAbbr(abbrCand)) b.setAttribute('data-agy-muted', '1');
            rememberSessionDefinition(def);
            stats.foldedCount++;
          }
        }
      }
    }

    function isAsciiWordChar(ch) {
      if (!ch) return false;
      const c = ch.charCodeAt(0);
      return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
    }

    function isCleanTokenBoundary(text, start, end) {
      const prev = start > 0 ? text[start - 1] : '';
      const next = end < text.length ? text[end] : '';
      if (isAsciiWordChar(prev) || isAsciiWordChar(next)) return false;
      if (prev === '.' || prev === '@' || prev === '#') return false;
      if (prev === '-' && start >= 2 && (text[start - 2] === '-' || isAsciiWordChar(text[start - 2]))) {
        return false;
      }
      if (next === '.' && end + 1 < text.length && isAsciiWordChar(text[end + 1])) {
        return false;
      }
      return true;
    }

    function findFoldableExpansionsInText(text) {
      if (!settings.foldInlineExpansions || text.length < 8) return [];
      const matches = [];

      // Pattern A: Parenthesized inline expansion: ABBR（English Full Name，中文全称）
      const parenRe = /([A-Za-z][A-Za-z0-9-]{1,15})(\s*[（(]([^（）()\r\n]{5,130})[）)])/g;
      let m;
      while ((m = parenRe.exec(text)) !== null) {
        const abbr = m[1];
        const start = m.index;
        const end = start + m[0].length;
        if (!isLikelyAcronymToken(abbr)) continue;
        if (!isCleanTokenBoundary(text, start, start + abbr.length)) continue;
        if (!isValidInlineExpansionBody(abbr, m[3])) continue;
        const def = parseRawDefinition(abbr, m[3]);
        if (!def || (!def.en && !def.zh)) continue;
        rememberSessionDefinition(def);
        matches.push({
          start,
          end,
          abbr,
          def,
          rawOriginal: m[0],
          kind: 'fold',
        });
      }

      // Pattern B: Comma-separated inline expansion:
      //   "PDF, Portable Document Format，便携式文档格式多页滚轮预览列"
      //   "PPT, PowerPoint 演示文稿幻灯片预览列"
      //   "TIFF, Tagged Image File Format，标签图像文件格式；"
      const commaRe = /([A-Za-z][A-Za-z0-9-]{1,15})\s*,\s*([A-Z][A-Za-z0-9\s\-/'&.+]{2,70}?)(?:\s*[,，]\s*|\s+)(?=[\u4e00-\u9fff])/g;
      while ((m = commaRe.exec(text)) !== null) {
        const abbr = m[1];
        const enPart = m[2].trim();
        const start = m.index;
        if (!isLikelyAcronymToken(abbr)) continue;
        if (!isCleanTokenBoundary(text, start, start + abbr.length)) continue;
        if (matches.some((x) => start < x.end && m.index + m[0].length > x.start)) continue;

        const zhStart = m.index + m[0].length;
        const restZh = text.slice(zhStart);
        const dictEntry = lookupGlossary(abbr);
        let consumedZhLen = 0;

        if (dictEntry && dictEntry.zh) {
          const zhCandidates = [dictEntry.zh];
          const strippedLeadEn = dictEntry.zh.replace(/^[A-Za-z0-9\s\-+.]+\s*/, '').trim();
          if (strippedLeadEn && strippedLeadEn !== dictEntry.zh && strippedLeadEn.length >= 2) {
            zhCandidates.push(strippedLeadEn);
          }
          const strippedParen = dictEntry.zh.replace(/[（(][\s\S]*$/, '').trim();
          if (strippedParen && strippedParen !== dictEntry.zh && strippedParen.length >= 2) {
            zhCandidates.push(strippedParen);
          }
          zhCandidates.sort((a, b) => b.length - a.length);
          for (const cand of zhCandidates) {
            if (restZh.startsWith(cand)) {
              consumedZhLen = cand.length;
              break;
            }
          }
        }

        if (consumedZhLen === 0) {
          const punctEnd = /^([\u4e00-\u9fff]{2,14})(?=[；;。，,）)】\]\s]|$)/.exec(restZh);
          if (punctEnd && !/[的了在是把被将通过调用支持执行打开]/.test(punctEnd[1])) {
            consumedZhLen = punctEnd[1].length;
          }
        }

        if (consumedZhLen > 0) {
          const zhPart = restZh.slice(0, consumedZhLen);
          const end = zhStart + consumedZhLen;
          const def = {
            abbr,
            en: enPart || (dictEntry ? dictEntry.en : ''),
            zh: (dictEntry && dictEntry.zh) || zhPart,
            note: dictEntry ? dictEntry.note || '' : '',
          };
          rememberSessionDefinition(def);
          matches.push({
            start,
            end,
            abbr,
            def,
            rawOriginal: text.slice(start, end),
            kind: 'fold',
          });
        }
      }

      matches.sort((a, b) => a.start - b.start);
      return matches;
    }

    function findBareGlossaryTokensInSegment(text, baseOffset, occupiedRanges) {
      if (!settings.autoHighlightGlossary || !bareTokenRegex || text.length < 2) return [];
      const found = [];
      bareTokenRegex.lastIndex = 0;
      let m;
      while ((m = bareTokenRegex.exec(text)) !== null) {
        const tok = m[1];
        const absStart = baseOffset + m.index;
        const absEnd = absStart + tok.length;
        if (!isCleanTokenBoundary(text, m.index, m.index + tok.length)) continue;
        if (occupiedRanges.some((r) => absStart < r.end && absEnd > r.start)) continue;
        const def = lookupGlossary(tok);
        if (!def) continue;
        found.push({
          start: absStart,
          end: absEnd,
          abbr: tok,
          def,
          rawOriginal: tok,
          kind: 'auto',
        });
      }
      return found;
    }

    function createAbbrSpan(spec) {
      const span = document.createElement('span');
      span.setAttribute('data-agy-abbr', spec.abbr);
      span.setAttribute('data-agy-title', serializeDefinition(spec.def));
      span.setAttribute('data-agy-injected', '1');
      if (spec.kind === 'fold') {
        span.setAttribute('data-agy-folded', 'inline');
        span.setAttribute('data-agy-folded-orig', spec.rawOriginal);
      } else {
        span.setAttribute('data-agy-auto', '1');
      }
      if (isMutedAbbr(spec.abbr)) {
        span.setAttribute('data-agy-muted', '1');
      }
      span.textContent = spec.abbr;
      injectedAbbrSpans.add(span);
      return span;
    }

    function enhanceTextNode(textNode) {
      if (!textNode || textNode.nodeType !== 3) return;
      if (processedTextGen.get(textNode) === glossaryGen) return;
      const text = textNode.data;
      if (!text || text.length < 2 || !/[A-Za-z]{2}/.test(text)) {
        processedTextGen.set(textNode, glossaryGen);
        return;
      }
      const parent = textNode.parentNode;
      if (!parent || isInsideSkippedContext(parent)) return;
      if (parent.closest && parent.closest(HEADING_SELECTOR)) return;
      if (parent.hasAttribute && (parent.hasAttribute('abbr') || parent.hasAttribute('data-agy-abbr'))) {
        return;
      }

      const folds = findFoldableExpansionsInText(text);
      const autos = findBareGlossaryTokensInSegment(text, 0, folds);
      const all = folds.concat(autos).sort((a, b) => a.start - b.start);
      if (all.length === 0) {
        processedTextGen.set(textNode, glossaryGen);
        return;
      }

      // React-Fiber-safe in-place prefix + sibling insertion:
      // Keep `textNode` attached to `parent` as the leading prefix so React's
      // HostText fiber reference `textNode.parentNode === parent` always holds!
      const anchorNext = textNode.nextSibling;
      textNode.data = text.slice(0, all[0].start);
      processedTextGen.set(textNode, glossaryGen);

      const created = [];
      let cursor = all[0].start;
      for (let i = 0; i < all.length; i++) {
        const item = all[i];
        if (item.start > cursor) {
          const mid = document.createTextNode(text.slice(cursor, item.start));
          injectedTrailingText.add(mid);
          processedTextGen.set(mid, glossaryGen);
          parent.insertBefore(mid, anchorNext);
          created.push(mid);
        }
        const chip = createAbbrSpan(item);
        parent.insertBefore(chip, anchorNext);
        created.push(chip);
        if (item.kind === 'fold') stats.foldedCount++;
        else stats.reusedAutoCount++;
        cursor = item.end;
      }
      if (cursor < text.length) {
        const tail = document.createTextNode(text.slice(cursor));
        injectedTrailingText.add(tail);
        processedTextGen.set(tail, glossaryGen);
        parent.insertBefore(tail, anchorNext);
        created.push(tail);
      }
      const existingList = hostTextToInjected.get(textNode);
      if (existingList) {
        existingList.push(...created);
      } else {
        hostTextToInjected.set(textNode, created);
      }
    }

    function enhanceSettledMarkdownRoot(root) {
      if (!root || root.nodeType !== 1 || settings.enabled === false) return;
      // 1. Hydrate explicit span[abbr] elements immediately (and harvest session definitions)
      const explicitEls = root.querySelectorAll('span[abbr], [data-agy-abbr]:not([data-agy-injected])');
      for (const el of explicitEls) {
        hydrateExplicitElement(el);
      }
      // 2. Fold bold inline expansions
      foldBoldElementsInRoot(root);
      // 3. Walk plain text nodes (including trailing split segments if glossaryGen bumped!)
      const walker = document.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
      const textNodes = [];
      let cur;
      while ((cur = walker.nextNode())) {
        if (processedTextGen.get(cur) !== glossaryGen) {
          textNodes.push(cur);
        }
      }
      for (const tn of textNodes) {
        enhanceTextNode(tn);
      }
    }

    function scheduleMarkdownRootEnhance(root, delayMs = 340) {
      if (!root || root.nodeType !== 1) return;
      const explicitEls = root.querySelectorAll('span[abbr]');
      for (const el of explicitEls) {
        hydrateExplicitElement(el);
      }
      const prevTimer = settleTimers.get(root);
      if (prevTimer) clearTimeout(prevTimer);
      const timer = setTimeout(() => {
        settleTimers.delete(root);
        enhanceSettledMarkdownRoot(root);
      }, delayMs);
      settleTimers.set(root, timer);
    }

    function scanAllMarkdownRoots(delayMs = 60) {
      if (typeof document === 'undefined') return;
      const roots = document.querySelectorAll('[data-markdown-root]');
      for (const r of roots) {
        scheduleMarkdownRootEnhance(r, delayMs);
      }
    }

    // -----------------------------------------------------------------------
    // Floating Hover Card & Unfold Toggle
    // -----------------------------------------------------------------------

    let cardEl = null;
    let activeTarget = null;
    let openTimer = null;
    let closeTimer = null;

    function clearTimers() {
      if (openTimer) { clearTimeout(openTimer); openTimer = null; }
      if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
    }

    function closeHoverCard() {
      clearTimers();
      if (activeTarget) {
        activeTarget.classList.remove('agy-abbr-active');
        activeTarget = null;
      }
      if (cardEl && cardEl.parentNode) {
        cardEl.remove();
      }
      cardEl = null;
    }

    function toggleFoldedOriginal(targetEl) {
      if (!targetEl) return;
      const mode = targetEl.getAttribute('data-agy-folded');
      const orig = targetEl.getAttribute('data-agy-folded-orig') || '';
      const abbr = targetEl.getAttribute('data-agy-abbr') || '';
      const expanded = targetEl.getAttribute('data-agy-unfolded') === '1';

      if (mode === 'inline' || mode === 'inside') {
        const textTarget = mode === 'inside' && targetEl.firstChild && targetEl.firstChild.nodeType === 3
          ? targetEl.firstChild
          : targetEl;
        if (expanded) {
          if (textTarget.nodeType === 3) textTarget.data = abbr;
          else textTarget.textContent = abbr;
          targetEl.removeAttribute('data-agy-unfolded');
        } else {
          if (textTarget.nodeType === 3) textTarget.data = orig;
          else textTarget.textContent = orig;
          targetEl.setAttribute('data-agy-unfolded', '1');
        }
      } else if (mode === 'sibling') {
        const sib = targetEl.__agyFoldedSiblingText;
        if (sib && sib.nodeType === 3) {
          if (expanded) {
            if (sib.data.startsWith(orig)) {
              sib.data = sib.data.slice(orig.length);
            }
            targetEl.removeAttribute('data-agy-unfolded');
          } else {
            sib.data = orig + sib.data;
            targetEl.setAttribute('data-agy-unfolded', '1');
          }
        }
      }
    }

    function positionCardNear(card, target) {
      const rect = target.getBoundingClientRect();
      const cardRect = card.getBoundingClientRect();
      const pad = 12;
      const gap = 7;

      let top = rect.top - cardRect.height - gap;
      if (top < pad) {
        top = rect.bottom + gap;
      }
      if (top + cardRect.height > window.innerHeight - pad) {
        top = Math.max(pad, window.innerHeight - cardRect.height - pad);
      }

      let left = rect.left + rect.width / 2 - cardRect.width / 2;
      left = Math.max(pad, Math.min(left, window.innerWidth - cardRect.width - pad));

      card.style.top = `${Math.round(top)}px`;
      card.style.left = `${Math.round(left)}px`;
    }

    function renderHoverCardFor(target) {
      if (!target || settings.enabled === false) return;
      hydrateExplicitElement(target);
      const abbr = normalizeKey(target.getAttribute('data-agy-abbr') || target.getAttribute('abbr') || target.textContent || '');
      if (!abbr || isMutedAbbr(abbr)) return;

      const rawTitle = target.getAttribute('data-agy-title') || target.getAttribute('title') || '';
      const def = parseRawDefinition(abbr, rawTitle) || lookupGlossary(abbr);
      if (!def || (!def.en && !def.zh)) return;

      closeHoverCard();
      activeTarget = target;
      activeTarget.classList.add('agy-abbr-active');
      stats.hoverOpenCount++;

      const card = document.createElement('div');
      card.className = 'agy-abbr-card';
      card.setAttribute('role', 'tooltip');

      const head = document.createElement('div');
      head.className = 'agy-abbr-card-head';

      const termEl = document.createElement('span');
      termEl.className = 'agy-abbr-term';
      termEl.textContent = abbr;
      head.appendChild(termEl);

      const actions = document.createElement('div');
      actions.className = 'agy-abbr-actions';

      // 1. Copy bilingual full name icon button
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'agy-abbr-icon-btn';
      copyBtn.innerHTML = ICONS.copy;
      copyBtn.title = '复制中英文全称';
      copyBtn.setAttribute('aria-label', '复制中英文全称');
      copyBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const copyStr = [abbr, [def.en, def.zh].filter(Boolean).join(' · ')].filter(Boolean).join(': ');
        try {
          void navigator.clipboard.writeText(copyStr);
        } catch {}
        copyBtn.innerHTML = ICONS.copied;
        setTimeout(() => {
          if (copyBtn.isConnected) copyBtn.innerHTML = ICONS.copy;
        }, 900);
      });
      actions.appendChild(copyBtn);

      // 2. Unfold/Fold original prose button (only if folded from historical inline expansion)
      if (target.hasAttribute('data-agy-folded')) {
        const unfoldBtn = document.createElement('button');
        unfoldBtn.type = 'button';
        unfoldBtn.className = 'agy-abbr-icon-btn';
        unfoldBtn.innerHTML = ICONS.unfold;
        unfoldBtn.title = '在正文中展开或收起原文';
        unfoldBtn.setAttribute('aria-label', '在正文中展开或收起原文');
        unfoldBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          toggleFoldedOriginal(target);
          closeHoverCard();
        });
        actions.appendChild(unfoldBtn);
      }

      // 3. Optional mute-this-word button (if user ever wants to silence a specific noisy token)
      const muteBtn = document.createElement('button');
      muteBtn.type = 'button';
      muteBtn.className = 'agy-abbr-icon-btn';
      muteBtn.innerHTML = ICONS.mute;
      muteBtn.title = '暂停此缩写的悬浮提示';
      muteBtn.setAttribute('aria-label', '暂停此缩写的悬浮提示');
      muteBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const upper = abbr.toUpperCase();
        const nextList = Array.from(new Set([...mutedSet, upper])).sort();
        void persistSettingsPatch({ mutedAbbreviations: nextList });
        closeHoverCard();
      });
      actions.appendChild(muteBtn);

      // 4. Open settings drawer icon button
      const setBtn = document.createElement('button');
      setBtn.type = 'button';
      setBtn.className = 'agy-abbr-icon-btn';
      setBtn.innerHTML = ICONS.settings;
      setBtn.title = '缩写悬浮设置';
      setBtn.setAttribute('aria-label', '缩写悬浮设置');
      setBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        closeHoverCard();
        openSettingsModal();
      });
      actions.appendChild(setBtn);

      head.appendChild(actions);
      card.appendChild(head);

      if (def.en) {
        const enEl = document.createElement('div');
        enEl.className = 'agy-abbr-en';
        enEl.textContent = def.en;
        card.appendChild(enEl);
      }
      if (def.zh) {
        const zhEl = document.createElement('div');
        zhEl.className = 'agy-abbr-zh';
        zhEl.textContent = def.zh;
        card.appendChild(zhEl);
      }
      if (def.note) {
        const noteEl = document.createElement('div');
        noteEl.className = 'agy-abbr-note';
        noteEl.textContent = def.note;
        card.appendChild(noteEl);
      }

      card.addEventListener('pointerenter', () => {
        if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
      });
      card.addEventListener('pointerleave', () => {
        scheduleCloseCard(110);
      });

      document.body.appendChild(card);
      cardEl = card;
      positionCardNear(card, target);
      requestAnimationFrame(() => {
        if (card.isConnected) card.setAttribute('data-open', '1');
      });
    }

    function scheduleCloseCard(ms = 135) {
      if (openTimer) { clearTimeout(openTimer); openTimer = null; }
      if (closeTimer) clearTimeout(closeTimer);
      closeTimer = setTimeout(() => {
        closeHoverCard();
      }, ms);
    }

    function findAbbrTarget(node) {
      if (!node || node.nodeType !== 1 || typeof node.closest !== 'function') return null;
      return node.closest('[data-markdown-root] span[abbr], [data-markdown-root] [data-agy-abbr]') || null;
    }

    // -----------------------------------------------------------------------
    // Settings & Custom Glossary Modal (opened from hover card icon)
    // -----------------------------------------------------------------------

    let modalBackdrop = null;

    function closeSettingsModal() {
      if (modalBackdrop && modalBackdrop.parentNode) {
        modalBackdrop.remove();
      }
      modalBackdrop = null;
    }

    function openSettingsModal() {
      pullLatestBundle();
      closeSettingsModal();

      const backdrop = document.createElement('div');
      backdrop.className = 'agy-abbr-modal-backdrop';
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) closeSettingsModal();
      });

      const modal = document.createElement('div');
      modal.className = 'agy-abbr-modal';
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-label', '缩写悬浮设置');

      const header = document.createElement('div');
      header.className = 'agy-abbr-modal-header';
      const titleSpan = document.createElement('span');
      titleSpan.textContent = '缩写悬浮设置';
      header.appendChild(titleSpan);

      const headRight = document.createElement('div');
      headRight.className = 'agy-abbr-actions';

      const helpIcon = document.createElement('span');
      helpIcon.className = 'agy-abbr-icon-btn';
      helpIcon.innerHTML = ICONS.help;
      helpIcon.title = '鼠标移到任意缩写上直接查看全称 · 点击卡片右上角图标复制或打开设置 · Esc 关闭';
      helpIcon.setAttribute('aria-label', '操作说明');
      headRight.appendChild(helpIcon);

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'agy-abbr-icon-btn';
      closeBtn.innerHTML = ICONS.close;
      closeBtn.title = '关闭';
      closeBtn.setAttribute('aria-label', '关闭');
      closeBtn.addEventListener('click', closeSettingsModal);
      headRight.appendChild(closeBtn);

      header.appendChild(headRight);
      modal.appendChild(header);

      const body = document.createElement('div');
      body.className = 'agy-abbr-modal-body';

      function makeCheckboxRow(label, checked, onChange) {
        const row = document.createElement('label');
        row.className = 'agy-abbr-row';
        const txt = document.createElement('span');
        txt.textContent = label;
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = !!checked;
        cb.addEventListener('change', () => onChange(cb.checked));
        row.appendChild(txt);
        row.appendChild(cb);
        return row;
      }

      body.appendChild(makeCheckboxRow('启用缩写悬浮卡片（全会话所有位置均可直接查看）', settings.enabled !== false, (val) => {
        void persistSettingsPatch({ enabled: val });
      }));
      body.appendChild(makeCheckboxRow('显示缩写底部淡虚线提示（关闭后悬停依然弹窗）', settings.showUnderline !== false, (val) => {
        void persistSettingsPatch({ showUnderline: val });
      }));
      body.appendChild(makeCheckboxRow('自动折叠旧消息中的括号与逗号中英文展开', settings.foldInlineExpansions !== false, (val) => {
        void persistSettingsPatch({ foldInlineExpansions: val });
      }));
      body.appendChild(makeCheckboxRow('对上下文后续出现的纯文本缩写自动复用悬浮对象', settings.autoHighlightGlossary !== false, (val) => {
        void persistSettingsPatch({ autoHighlightGlossary: val });
      }));

      // Custom glossary quick-add
      const customWrap = document.createElement('div');
      const customTitle = document.createElement('div');
      customTitle.style.fontWeight = '600';
      customTitle.style.marginBottom = '6px';
      customTitle.textContent = `新增或覆盖缩写词条（当前词库共 ${mergedGlossary.size} 项）`;
      const grid = document.createElement('div');
      grid.style.display = 'grid';
      grid.style.gridTemplateColumns = '90px 1fr 1fr auto';
      grid.style.gap = '6px';

      const inAbbr = document.createElement('input');
      inAbbr.className = 'agy-abbr-input';
      inAbbr.placeholder = '缩写';
      const inEn = document.createElement('input');
      inEn.className = 'agy-abbr-input';
      inEn.placeholder = '英文全称';
      const inZh = document.createElement('input');
      inZh.className = 'agy-abbr-input';
      inZh.placeholder = '中文全称';
      const saveTermBtn = document.createElement('button');
      saveTermBtn.type = 'button';
      saveTermBtn.className = 'agy-abbr-btn';
      saveTermBtn.textContent = '保存';
      saveTermBtn.addEventListener('click', () => {
        const k = inAbbr.value.trim();
        const en = inEn.value.trim();
        const zh = inZh.value.trim();
        if (!k || (!en && !zh)) return;
        const nextCustom = Object.assign({}, settings.customGlossary || {}, {
          [k]: { en, zh },
        });
        inAbbr.value = '';
        inEn.value = '';
        inZh.value = '';
        void persistSettingsPatch({ customGlossary: nextCustom }).then(() => {
          customTitle.textContent = `新增或覆盖缩写词条（当前词库共 ${mergedGlossary.size} 项）`;
        });
      });

      grid.appendChild(inAbbr);
      grid.appendChild(inEn);
      grid.appendChild(inZh);
      grid.appendChild(saveTermBtn);
      customWrap.appendChild(customTitle);
      customWrap.appendChild(grid);
      body.appendChild(customWrap);

      // Muted abbreviations section (empty by default so ALL abbreviations show on hover)
      const mutedWrap = document.createElement('div');
      const mutedTitle = document.createElement('div');
      mutedTitle.style.fontWeight = '600';
      mutedTitle.style.marginBottom = '6px';
      const tagContainer = document.createElement('div');
      tagContainer.className = 'agy-abbr-tag-list';

      function renderMutedTags() {
        const sorted = Array.from(mutedSet).sort();
        mutedTitle.textContent = sorted.length > 0
          ? `已暂停悬浮的缩写（${sorted.length} 项，点击恢复）`
          : '已暂停悬浮的缩写（无，当前所有缩写均可悬停查看）';
        tagContainer.innerHTML = '';
        for (const item of sorted) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'agy-abbr-tag';
          btn.title = `恢复悬浮提示: ${item}`;
          btn.textContent = `${item} ×`;
          btn.addEventListener('click', () => {
            const next = Array.from(mutedSet).filter((x) => x !== item);
            void persistSettingsPatch({ mutedAbbreviations: next }).then(renderMutedTags);
          });
          tagContainer.appendChild(btn);
        }
      }
      renderMutedTags();

      mutedWrap.appendChild(mutedTitle);
      mutedWrap.appendChild(tagContainer);
      body.appendChild(mutedWrap);

      modal.appendChild(body);
      backdrop.appendChild(modal);
      document.body.appendChild(backdrop);
      modalBackdrop = backdrop;
    }

    // -----------------------------------------------------------------------
    // Event Delegation & MutationObserver Boot
    // -----------------------------------------------------------------------

    function bootDomIntegration() {
      if (typeof document === 'undefined' || !document.documentElement) return;
      ensureStylesInjected();
      syncRootDatasetAttributes();

      document.addEventListener('pointerover', (ev) => {
        if (settings.enabled === false) return;
        const target = findAbbrTarget(ev.target);
        if (!target) return;
        if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
        if (activeTarget === target && cardEl) return;
        if (target.hasAttribute('title')) {
          target.setAttribute('data-agy-title', target.getAttribute('title') || '');
          target.removeAttribute('title');
        }
        if (openTimer) clearTimeout(openTimer);
        const delay = Math.max(0, Number(settings.hoverDelayMs ?? 35));
        openTimer = setTimeout(() => {
          openTimer = null;
          renderHoverCardFor(target);
        }, delay);
      }, true);

      document.addEventListener('pointerout', (ev) => {
        const fromAbbr = findAbbrTarget(ev.target);
        if (!fromAbbr) return;
        const rel = ev.relatedTarget;
        if (rel && cardEl && (rel === cardEl || cardEl.contains(rel))) return;
        if (rel && fromAbbr.contains(rel)) return;
        scheduleCloseCard(135);
      }, true);

      document.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape') {
          if (modalBackdrop) closeSettingsModal();
          else if (cardEl) closeHoverCard();
        }
      }, true);

      window.addEventListener('scroll', () => {
        if (cardEl) closeHoverCard();
      }, true);

      const observer = new MutationObserver((mutations) => {
        if (settings.enabled === false) return;
        const dirtyRoots = new Set();
        for (const m of mutations) {
          if (m.type === 'characterData') {
            const tn = m.target;
            if (hostTextToInjected.has(tn)) {
              const oldSibs = hostTextToInjected.get(tn) || [];
              for (const s of oldSibs) {
                if (s && s.parentNode) s.parentNode.removeChild(s);
              }
              hostTextToInjected.delete(tn);
              processedTextGen.delete(tn);
            }
            const r = tn.parentElement && tn.parentElement.closest && tn.parentElement.closest('[data-markdown-root]');
            if (r) dirtyRoots.add(r);
          } else if (m.type === 'childList') {
            const el = m.target && m.target.nodeType === 1 ? m.target : null;
            if (!el) continue;
            if (el.classList && (el.classList.contains('agy-abbr-card') || el.classList.contains('agy-abbr-modal-backdrop'))) {
              continue;
            }
            const enclosingRoot = el.closest && el.closest('[data-markdown-root]');
            if (enclosingRoot) {
              let onlyOurs = m.addedNodes.length > 0;
              for (const n of m.addedNodes) {
                if (!injectedAbbrSpans.has(n) && !injectedTrailingText.has(n)) {
                  onlyOurs = false;
                  break;
                }
              }
              if (!onlyOurs) dirtyRoots.add(enclosingRoot);
            } else {
              for (const n of m.addedNodes) {
                if (n.nodeType !== 1) continue;
                if (n.hasAttribute && n.hasAttribute('data-markdown-root')) {
                  dirtyRoots.add(n);
                } else if (n.querySelectorAll) {
                  for (const sub of n.querySelectorAll('[data-markdown-root]')) {
                    dirtyRoots.add(sub);
                  }
                }
              }
            }
          }
        }
        for (const r of dirtyRoots) {
          scheduleMarkdownRootEnhance(r, 340);
        }
      });

      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
      });

      scanAllMarkdownRoots(50);
    }

    rebuildIndexes(false);

    if (typeof document !== 'undefined') {
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bootDomIntegration, { once: true });
      } else {
        bootDomIntegration();
      }
    }

    globalThis.__AGY_ABBR_HOVER__ = {
      version: '1.1.0',
      getStatus: () => ({
        enabled: settings.enabled !== false,
        settings: JSON.parse(JSON.stringify(settings)),
        glossarySize: mergedGlossary.size,
        mutedCount: mutedSet.size,
        sessionLearnedCount: sessionGlossary.size,
        glossaryGeneration: glossaryGen,
        stats: { ...stats },
      }),
      enhanceRoot: enhanceSettledMarkdownRoot,
      scanAll: () => scanAllMarkdownRoots(0),
      openSettings: openSettingsModal,
      closeCard: closeHoverCard,
      parseDefinition: parseRawDefinition,
    };
  }

  return __agyInstallAbbrHoverMainWorld.toString();
}

// ---------------------------------------------------------------------------
// Preload & IPC Patch Builders (isolated markers, coexistence-safe)
// ---------------------------------------------------------------------------

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function stripExistingPatch(src) {
  const blockRe = new RegExp(
    `${escapeRegExp(MARKER_START)}[\\s\\S]*?${escapeRegExp(MARKER_END)}\\r?\\n?`,
    'g',
  );
  return src.replace(blockRe, '');
}

export function patchPreloadJs(originalSrc) {
  const cleanSrc = stripExistingPatch(originalSrc);
  if (!cleanSrc.includes('require("electron")') && !cleanSrc.includes("require('electron')")) {
    throw new Error('Unexpected dist/preload.js format: electron require not found');
  }

  const mainWorldFnSrc = buildMainWorldHookSource();
  const patchedBlock = `${MARKER_START}
function __agyAbbrHoverGetBundle() {
    try {
        const res = electron_1.ipcRenderer.sendSync?.('agy-abbr-hover:get-bundle-sync');
        if (res && typeof res === 'object') {
            return res;
        }
    }
    catch {
        // Fall back to empty bundle if IPC is unavailable.
    }
    return { settings: {}, glossary: {} };
}
function __agyInstallAbbrHoverPreload() {
    try {
        const g = globalThis;
        const h = g.location?.hostname;
        const okHost = !g.location ||
            (/^https?:$/.test(g.location.protocol ?? '') &&
                (h === '127.0.0.1' || h === 'localhost' || h === '[::1]'));
        if (!okHost || (g.top && g.self && g.top !== g.self)) {
            return;
        }
        try {
            electron_1.contextBridge?.exposeInMainWorld?.('__agyAbbrHoverBridge', {
                getBundle: () => __agyAbbrHoverGetBundle(),
                saveSettings: (patch) => electron_1.ipcRenderer.invoke('agy-abbr-hover:save-settings', patch),
            });
        }
        catch {
            // Ignore duplicate contextBridge key errors.
        }
        const bundle = __agyAbbrHoverGetBundle();
        const js = '(' + ${JSON.stringify(mainWorldFnSrc)} + ')(' + JSON.stringify(bundle) + ');';
        void Promise.resolve(electron_1.webFrame.executeJavaScript?.(js)).catch(() => { });
    }
    catch {
        // Fail open on unexpected preload hook error.
    }
}
__agyInstallAbbrHoverPreload();
${MARKER_END}
`;

  const sep = cleanSrc.endsWith('\n') ? '' : '\n';
  return cleanSrc + sep + patchedBlock;
}

export function patchIpcHandlersJs(originalSrc) {
  const cleanSrc = stripExistingPatch(originalSrc);

  const notifAnchor = "    electron_1.ipcMain.handle('notification:send', (event, options) => {";
  if (!cleanSrc.includes(notifAnchor)) {
    throw new Error("Could not locate ipcMain.handle('notification:send') anchor in dist/ipcHandlers.js");
  }

  const handlerRegistration = `${MARKER_START}
    electron_1.ipcMain.removeAllListeners('agy-abbr-hover:get-bundle-sync');
    electron_1.ipcMain.on('agy-abbr-hover:get-bundle-sync', (event) => {
        event.returnValue = __agyAbbrHoverReadBundle();
    });
    electron_1.ipcMain.removeHandler?.('agy-abbr-hover:save-settings');
    electron_1.ipcMain.handle('agy-abbr-hover:save-settings', (event, patch) => {
        if ((0, remoteWindowSecurity_1.isRemoteContents)(event?.sender)) {
            return { ok: false, error: 'remote_denied' };
        }
        return __agyAbbrHoverSaveSettings(patch);
    });
${MARKER_END}
${notifAnchor}`;

  const helperBlock = `${MARKER_START}
const __AGY_ABBR_HOVER_DEFAULT_SETTINGS = {
    enabled: true,
    foldInlineExpansions: true,
    autoHighlightGlossary: true,
    showUnderline: true,
    hoverDelayMs: 35,
    mutedAbbreviations: [],
    customGlossary: {},
};
let __agyAbbrHoverCache = { settingsMtime: -1, glossaryMtime: -1, bundle: null };
function __agyAbbrHoverPaths() {
    const osMod = require('os');
    const pluginsRoot = path.join(osMod.homedir(), '.gemini', 'config', 'plugins');
    const preferred = path.join(pluginsRoot, ${JSON.stringify(path.basename(getPluginRoot()))});
    const base = fsSync.existsSync(preferred)
        ? preferred
        : (fsSync.existsSync(path.join(pluginsRoot, 'abbr-hover'))
            ? path.join(pluginsRoot, 'abbr-hover')
            : path.join(pluginsRoot, 'agy-abbr-hover'));
    return {
        base,
        settingsPath: path.join(base, 'settings.json'),
        glossaryPath: path.join(base, 'glossary.json'),
    };
}
function __agyAbbrHoverReadBundle() {
    try {
        const { settingsPath, glossaryPath } = __agyAbbrHoverPaths();
        const sStat = fsSync.existsSync(settingsPath) ? fsSync.statSync(settingsPath) : null;
        const gStat = fsSync.existsSync(glossaryPath) ? fsSync.statSync(glossaryPath) : null;
        const sMtime = sStat ? sStat.mtimeMs : 0;
        const gMtime = gStat ? gStat.mtimeMs : 0;
        if (__agyAbbrHoverCache.bundle &&
            __agyAbbrHoverCache.settingsMtime === sMtime &&
            __agyAbbrHoverCache.glossaryMtime === gMtime) {
            return __agyAbbrHoverCache.bundle;
        }
        let settings = Object.assign({}, __AGY_ABBR_HOVER_DEFAULT_SETTINGS);
        if (sStat) {
            const parsed = JSON.parse(fsSync.readFileSync(settingsPath, 'utf8'));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                settings = Object.assign(settings, parsed);
            }
        }
        let glossary = {};
        if (gStat) {
            const parsedG = JSON.parse(fsSync.readFileSync(glossaryPath, 'utf8'));
            if (parsedG && typeof parsedG === 'object' && !Array.isArray(parsedG)) {
                glossary = parsedG;
            }
        }
        const bundle = { settings, glossary };
        __agyAbbrHoverCache = { settingsMtime: sMtime, glossaryMtime: gMtime, bundle };
        return bundle;
    }
    catch {
        return { settings: Object.assign({}, __AGY_ABBR_HOVER_DEFAULT_SETTINGS), glossary: {} };
    }
}
function __agyAbbrHoverSaveSettings(patch) {
    try {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
            return { ok: false, error: 'invalid_patch' };
        }
        const { base, settingsPath } = __agyAbbrHoverPaths();
        const cur = __agyAbbrHoverReadBundle().settings;
        const next = Object.assign({}, __AGY_ABBR_HOVER_DEFAULT_SETTINGS, cur);
        if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
        if (typeof patch.foldInlineExpansions === 'boolean') next.foldInlineExpansions = patch.foldInlineExpansions;
        if (typeof patch.autoHighlightGlossary === 'boolean') next.autoHighlightGlossary = patch.autoHighlightGlossary;
        if (typeof patch.showUnderline === 'boolean') next.showUnderline = patch.showUnderline;
        if (typeof patch.hoverDelayMs === 'number' && Number.isFinite(patch.hoverDelayMs)) {
            next.hoverDelayMs = Math.max(0, Math.min(1000, Math.round(patch.hoverDelayMs)));
        }
        if (Array.isArray(patch.mutedAbbreviations)) {
            next.mutedAbbreviations = Array.from(new Set(
                patch.mutedAbbreviations.map((x) => String(x || '').trim().toUpperCase()).filter(Boolean)
            )).sort();
        }
        if (patch.customGlossary && typeof patch.customGlossary === 'object' && !Array.isArray(patch.customGlossary)) {
            next.customGlossary = patch.customGlossary;
        }
        fsSync.mkdirSync(base, { recursive: true });
        const tmp = settingsPath + '.tmp.' + process.pid;
        fsSync.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\\n', 'utf8');
        fsSync.renameSync(tmp, settingsPath);
        __agyAbbrHoverCache.bundle = null;
        return { ok: true, settings: next };
    }
    catch (err) {
        return { ok: false, error: String(err?.message || err) };
    }
}
${MARKER_END}
`;

  const out = cleanSrc.replace(notifAnchor, handlerRegistration);
  const sep = out.endsWith('\n') ? '' : '\n';
  return out + sep + helperBlock;
}

function syntaxCheckJs(label, code) {
  const tmpFile = path.join(
    os.tmpdir(),
    `agy-abbr-check-${process.pid}-${Date.now()}-${label.replace(/[^a-z0-9._-]/gi, '_')}`,
  );
  fs.writeFileSync(tmpFile, code, 'utf8');
  try {
    execFileSync(process.execPath, ['--check', tmpFile], { stdio: 'pipe' });
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
}

export function inspectStatus(asarPath) {
  const version = readAntigravityVersion(asarPath);
  const exists = fs.existsSync(asarPath);
  if (!exists) {
    return { exists: false, asarPath, version };
  }
  const asar = readAsar(asarPath);
  const preload = readAsarFile(asar, 'dist/preload.js').toString('utf8');
  const ipc = readAsarFile(asar, 'dist/ipcHandlers.js').toString('utf8');
  const preloadPatched = preload.includes(MARKER_START) && preload.includes(MARKER_END);
  const ipcPatched = ipc.includes(MARKER_START) && ipc.includes(MARKER_END);
  const muteSoundCoexisting =
    preload.includes('/* __AGY_MUTE_REMOTE_SOUND_START__ */') &&
    ipc.includes('/* __AGY_MUTE_REMOTE_SOUND_START__ */');
  const backupPath = `${asarPath}.bak.${version}`;

  let settings = null;
  let glossaryCount = 0;
  try {
    if (fs.existsSync(getSettingsPath())) {
      settings = JSON.parse(fs.readFileSync(getSettingsPath(), 'utf8'));
    }
    if (fs.existsSync(getGlossaryPath())) {
      glossaryCount = Object.keys(JSON.parse(fs.readFileSync(getGlossaryPath(), 'utf8'))).length;
    }
  } catch {}

  return {
    exists: true,
    asarPath,
    version,
    patched: preloadPatched && ipcPatched,
    preloadPatched,
    ipcPatched,
    coexistingPlugins: { muteRemoteSound: muteSoundCoexisting },
    backupPath,
    backupExists: fs.existsSync(backupPath),
    settingsPath: getSettingsPath(),
    glossaryPath: getGlossaryPath(),
    glossaryCount,
    mutedCount: Array.isArray(settings?.mutedAbbreviations) ? settings.mutedAbbreviations.length : 0,
    settings,
  };
}

export function buildPatchedAsar(asarPath, outputPath) {
  const origAsar = readAsar(asarPath);
  const origPreload = readAsarFile(origAsar, 'dist/preload.js').toString('utf8');
  const origIpc = readAsarFile(origAsar, 'dist/ipcHandlers.js').toString('utf8');

  const newPreload = patchPreloadJs(origPreload);
  const newIpc = patchIpcHandlersJs(origIpc);

  syntaxCheckJs('preload.js', newPreload);
  syntaxCheckJs('ipcHandlers.js', newIpc);

  const replacements = new Map([
    ['dist/preload.js', Buffer.from(newPreload, 'utf8')],
    ['dist/ipcHandlers.js', Buffer.from(newIpc, 'utf8')],
  ]);
  repackAsar(origAsar, replacements, outputPath);
  const verification = verifyRepackedAsar(origAsar, outputPath, replacements);
  return {
    outputPath,
    checkedCount: verification.checkedCount,
    preloadDeltaBytes: Buffer.byteLength(newPreload, 'utf8') - Buffer.byteLength(origPreload, 'utf8'),
    ipcDeltaBytes: Buffer.byteLength(newIpc, 'utf8') - Buffer.byteLength(origIpc, 'utf8'),
  };
}

export function buildUnpatchedAsar(asarPath, outputPath) {
  const curAsar = readAsar(asarPath);
  const curPreload = readAsarFile(curAsar, 'dist/preload.js').toString('utf8');
  const curIpc = readAsarFile(curAsar, 'dist/ipcHandlers.js').toString('utf8');

  const cleanPreload = stripExistingPatch(curPreload);
  const cleanIpc = stripExistingPatch(curIpc);

  syntaxCheckJs('preload.js', cleanPreload);
  syntaxCheckJs('ipcHandlers.js', cleanIpc);

  const replacements = new Map([
    ['dist/preload.js', Buffer.from(cleanPreload, 'utf8')],
    ['dist/ipcHandlers.js', Buffer.from(cleanIpc, 'utf8')],
  ]);
  repackAsar(curAsar, replacements, outputPath);
  return verifyRepackedAsar(curAsar, outputPath, replacements);
}

function safeSwapFile(targetPath, stagedPath, backupPath, keepBackup) {
  const tempOld = keepBackup && !fs.existsSync(backupPath)
    ? backupPath
    : `${targetPath}.old.${Date.now()}`;
  try {
    fs.renameSync(targetPath, tempOld);
  } catch (err) {
    return { swapped: false, reason: 'locked', error: err.message, stagedPath };
  }
  try {
    fs.renameSync(stagedPath, targetPath);
  } catch (err) {
    try { fs.renameSync(tempOld, targetPath); } catch {}
    return { swapped: false, reason: 'move_failed', error: err.message, stagedPath };
  }
  const keptOldAsBackup = tempOld === backupPath;
  if (!keptOldAsBackup) {
    try { fs.unlinkSync(tempOld); } catch {}
  }
  return {
    swapped: true,
    backupPath: keptOldAsBackup ? backupPath : (fs.existsSync(backupPath) ? backupPath : null),
    tempOld: keptOldAsBackup ? null : tempOld,
  };
}

function parseArgs(argv) {
  const args = argv.slice(2);
  const cmd = args[0] || 'status';
  let asarPath = getDefaultAsarPath();
  const positional = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--asar' && args[i + 1]) {
      asarPath = args[++i];
    } else {
      positional.push(args[i]);
    }
  }
  return { cmd, asarPath, positional };
}

function main() {
  const { cmd, asarPath, positional } = parseArgs(process.argv);

  if (cmd === 'status') {
    console.log(JSON.stringify(inspectStatus(asarPath), null, 2));
    return;
  }

  if (cmd === 'stage') {
    const outPath = positional[0] || `${asarPath}.abbr.patched`;
    const res = buildPatchedAsar(asarPath, outPath);
    console.log(JSON.stringify({ ok: true, action: 'stage', ...res }, null, 2));
    return;
  }

  if (cmd === 'install') {
    const st = inspectStatus(asarPath);
    if (!st.exists) {
      console.error(`ERROR: app.asar not found at ${asarPath}`);
      process.exit(1);
    }
    const stagedPath = `${asarPath}.abbr.patched`;
    const buildRes = buildPatchedAsar(asarPath, stagedPath);
    const hasAnyCustomMarkers =
      st.patched || st.coexistingPlugins.muteRemoteSound;
    const keepAsBackup = !hasAnyCustomMarkers && !st.backupExists;
    const swapRes = safeSwapFile(asarPath, stagedPath, st.backupPath, keepAsBackup);
    if (!swapRes.swapped) {
      console.log(JSON.stringify({
        ok: false,
        action: 'install',
        needsRestartSwap: true,
        stagedPath,
        backupPath: st.backupPath,
        error: swapRes.error,
      }, null, 2));
      process.exitCode = 2;
      return;
    }
    const postSt = inspectStatus(asarPath);
    console.log(JSON.stringify({
      ok: true,
      action: 'install',
      version: st.version,
      checkedCount: buildRes.checkedCount,
      patched: postSt.patched,
      coexistingPlugins: postSt.coexistingPlugins,
      backupPath: swapRes.backupPath,
      tempOld: swapRes.tempOld,
      restartRequired: true,
    }, null, 2));
    return;
  }

  if (cmd === 'uninstall') {
    const st = inspectStatus(asarPath);
    if (!st.exists) {
      console.error(`ERROR: app.asar not found at ${asarPath}`);
      process.exit(1);
    }
    const stagedPath = `${asarPath}.abbr.unpatched`;
    buildUnpatchedAsar(asarPath, stagedPath);
    const swapRes = safeSwapFile(asarPath, stagedPath, `${asarPath}.unused`, false);
    if (!swapRes.swapped) {
      console.log(JSON.stringify({
        ok: false,
        action: 'uninstall',
        needsRestartSwap: true,
        stagedPath,
        error: swapRes.error,
      }, null, 2));
      process.exitCode = 2;
      return;
    }
    const postSt = inspectStatus(asarPath);
    console.log(JSON.stringify({
      ok: true,
      action: 'uninstall',
      patched: postSt.patched,
      coexistingPlugins: postSt.coexistingPlugins,
      restartRequired: true,
    }, null, 2));
    return;
  }

  console.error(`Unknown command: ${cmd}. Use: status | stage | install | uninstall`);
  process.exit(1);
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  main();
}

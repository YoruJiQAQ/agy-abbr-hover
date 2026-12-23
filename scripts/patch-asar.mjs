#!/usr/bin/env node
/**
 * Antigravity Abbreviation & Formula Hover (`abbr-hover`) — ASAR Patcher
 *
 * 1. Turns all prose abbreviations across Antigravity conversations into
 *    reusable 35 ms bilingual hover cards and folds historical inline expansions.
 * 2. Optional Formula Symbol & Merged-Unit Hover (`enableFormulaHover`):
 *    - Automatically extracts equation symbol definitions from natural textbook
 *      prose (`其中 $C_V$ 为...`, `临界电流密度 $J_c \approx 110\ \mathrm{A/mm^2}$`)
 *      with zero prompt/HTML burden on the AI model.
 *    - Merges compound physical units (such as `A/mm^2`, `mol/(m^2·s)`, `V/m`,
 *      `50 μm`, `352 °C`) into ONE unified DOM element across both KaTeX and
 *      plain prose.
 *
 * Coexists non-destructively with sibling `app.asar` patches (such as
 * `mute-remote-sound`) via isolated `__AGY_ABBR_HOVER_START__..END` markers.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const PATCH_VERSION = '1.3.0';
export const MARKER_START = '/* __AGY_ABBR_HOVER_START__ */';
export const MARKER_END = '/* __AGY_ABBR_HOVER_END__ */';

const BLOCK_SIZE = 4 * 1024 * 1024; // 4 MiB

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
// Main-world Hub Renderer Abbreviation, Formula Symbol & Merged-Unit Engine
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
      enableFormulaHover: true,
      foldInlineExpansions: true,
      autoHighlightGlossary: true,
      showUnderline: true,
      hoverDelayMs: 35,
      mutedAbbreviations: [],
      customGlossary: {},
      customSymbols: {},
    };

    let builtinGlossary = Object.assign({}, (initialBundle && initialBundle.glossary) || {});
    let settings = Object.assign(
      {},
      DEFAULT_SETTINGS,
      (initialBundle && initialBundle.settings) || {},
    );

    const sessionGlossary = new Map(); // UPPER -> { abbr, en, zh, note }
    const sessionSymbols = new Map();  // canonicalSym -> { sym, en, zh, unit, note, priority, defs: [{ order, priority, en, zh, unit, note }] }
    let mutedSet = new Set();
    let mergedGlossary = new Map();
    let upperLookup = new Map();
    let bareTokenRegex = null;
    let glossaryGen = 1;
    let symbolGen = 1;

    const SKIP_PROSE_ANCESTOR_SELECTOR =
      'pre, code, kbd, samp, var, a, button, input, textarea, select, option, svg, math, script, style, .katex, [contenteditable="true"], [data-testid="search-highlight"], .agy-abbr-card, .agy-abbr-modal-backdrop';
    const HEADING_SELECTOR = 'h1, h2, h3, h4, h5, h6';
    const AMBIGUOUS_ENGLISH_STOPWORDS = new Set([
      'AM', 'AN', 'AS', 'AT', 'BE', 'BY', 'DO', 'GO', 'HE', 'IF', 'IN', 'IS',
      'IT', 'ME', 'MY', 'NO', 'OF', 'OK', 'ON', 'OR', 'PM', 'SO', 'TO', 'UP',
      'US', 'VS', 'WE', 'ID',
    ]);

    // -----------------------------------------------------------------------
    // Physical Units Dictionary & Compositional Compound-Unit Resolver
    // -----------------------------------------------------------------------

    const SUP_TO_ASCII = {
      '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4',
      '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9', '⁻': '-', '⁺': '+',
    };
    const ASCII_TO_SUP = {
      '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴',
      '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹', '-': '⁻', '+': '⁺',
    };

    const GREEK_TEX_TO_CHAR = {
      alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ϵ', varepsilon: 'ε',
      zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ',
      lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', varrho: 'ϱ',
      sigma: 'σ', tau: 'τ', upsilon: 'υ', phi: 'ϕ', varphi: 'φ', chi: 'χ',
      psi: 'ψ', omega: 'ω', Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ',
      Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
      nabla: '∇', ell: 'ℓ', hbar: 'ℏ',
    };

    const UNIT_DICT = {
      'A/mm^2': { en: 'Ampere per square millimeter', zh: '安培每平方毫米（电流密度单位）', note: '1 A/mm² = 10⁶ A/m² = 100 A/cm²' },
      'A·mm^-2': { en: 'Ampere per square millimeter', zh: '安培每平方毫米（电流密度单位）', note: '1 A·mm⁻² = 10⁶ A/m² = 100 A/cm²' },
      'A/cm^2': { en: 'Ampere per square centimeter', zh: '安培每平方厘米（电流密度单位）', note: '1 A/cm² = 10⁴ A/m²' },
      'mA/cm^2': { en: 'Milliampere per square centimeter', zh: '毫安每平方厘米（电流密度单位）', note: '1 mA/cm² = 10 A/m²' },
      'A/m^2': { en: 'Ampere per square meter', zh: '安培每平方米（SI 电流密度单位）' },
      'V/m': { en: 'Volt per meter', zh: '伏特每米（电场强度单位）' },
      'V/cm': { en: 'Volt per centimeter', zh: '伏特每厘米（电场强度单位）', note: '1 V/cm = 100 V/m' },
      'kV/mm': { en: 'Kilovolt per millimeter', zh: '千伏每毫米（电场强度单位）', note: '1 kV/mm = 10⁶ V/m' },
      'mol/m^3': { en: 'Mole per cubic meter', zh: '摩尔每立方米（体积摩尔浓度单位）' },
      'mol·m^-3': { en: 'Mole per cubic meter', zh: '摩尔每立方米（体积摩尔浓度单位）' },
      'mol/cm^3': { en: 'Mole per cubic centimeter', zh: '摩尔每立方厘米（体积摩尔浓度单位）' },
      'mol/L': { en: 'Mole per liter', zh: '摩尔每升（物质的量浓度单位）', note: '1 mol/L = 10³ mol/m³' },
      'mol/(m^2·s)': { en: 'Mole per square meter per second', zh: '摩尔每平方米每秒（摩尔通量密度单位）' },
      'mol·m^-2·s^-1': { en: 'Mole per square meter per second', zh: '摩尔每平方米每秒（摩尔通量密度单位）' },
      'mol/(m^3·s)': { en: 'Mole per cubic meter per second', zh: '摩尔每立方米每秒（体积摩尔产生率或反应速率单位）' },
      'mol·m^-3·s^-1': { en: 'Mole per cubic meter per second', zh: '摩尔每立方米每秒（体积摩尔产生率或反应速率单位）' },
      'm^2/s': { en: 'Square meter per second', zh: '平方米每秒（扩散系数 / 热扩散率单位）' },
      'm^2·s^-1': { en: 'Square meter per second', zh: '平方米每秒（扩散系数 / 热扩散率单位）' },
      'cm^2/s': { en: 'Square centimeter per second', zh: '平方厘米每秒（扩散系数单位）', note: '1 cm²/s = 10⁻⁴ m²/s' },
      'mm^2/s': { en: 'Square millimeter per second', zh: '平方毫米每秒（运动黏度 / 扩散率单位）', note: '1 mm²/s = 10⁻⁶ m²/s' },
      'eV': { en: 'Electronvolt', zh: '电子伏特（原子尺度能量 / 势垒单位）', note: '1 eV ≈ 1.602×10⁻¹⁹ J ≈ 96.485 kJ/mol' },
      'meV': { en: 'Millielectronvolt', zh: '毫电子伏特（能量单位）', note: '1 meV = 10⁻³ eV' },
      'keV': { en: 'Kiloelectronvolt', zh: '千电子伏特（射线 / 电子束能量单位）' },
      'MeV': { en: 'Megaelectronvolt', zh: '兆电子伏特（高能粒子能量单位）' },
      'eV/atom': { en: 'Electronvolt per atom', zh: '电子伏特每原子（形成能 / 结合能单位）' },
      'meV/atom': { en: 'Millielectronvolt per atom', zh: '毫电子伏特每原子（相稳定性 / 能量误差单位）' },
      'eV/Å': { en: 'Electronvolt per angstrom', zh: '电子伏特每埃（原子受力单位）', note: '1 eV/Å ≈ 1.602 nN' },
      'eV/Å^3': { en: 'Electronvolt per cubic angstrom', zh: '电子伏特每立方埃（原子尺度应力单位）', note: '1 eV/Å³ ≈ 160.218 GPa' },
      'J/mol': { en: 'Joule per mole', zh: '焦耳每摩尔（摩尔热力学能 / 驱动力单位）' },
      'kJ/mol': { en: 'Kilojoule per mole', zh: '千焦每摩尔（激活能 / 反应焓单位）', note: '96.485 kJ/mol ≈ 1 eV/atom' },
      'J/(mol·K)': { en: 'Joule per mole kelvin', zh: '焦耳每摩尔开尔文（摩尔熵 / 摩尔热容单位）' },
      'J·mol^-1·K^-1': { en: 'Joule per mole kelvin', zh: '焦耳每摩尔开尔文（摩尔熵 / 摩尔热容单位）' },
      'J/(kg·K)': { en: 'Joule per kilogram kelvin', zh: '焦耳每千克开尔文（比热容单位）' },
      'J/m^2': { en: 'Joule per square meter', zh: '焦耳每平方米（界面能 / 表面能单位）' },
      'mJ/m^2': { en: 'Millijoule per square meter', zh: '毫焦每平方米（层错能 / 界面能单位）' },
      'W/(m·K)': { en: 'Watt per meter kelvin', zh: '瓦特每米开尔文（热导率单位）' },
      'W·m^-1·K^-1': { en: 'Watt per meter kelvin', zh: '瓦特每米开尔文（热导率单位）' },
      'W/(m^2·K)': { en: 'Watt per square meter kelvin', zh: '瓦特每平方米开尔文（表面对流换热系数单位）' },
      'W/m^2': { en: 'Watt per square meter', zh: '瓦特每平方米（热流密度单位）' },
      'W/m^3': { en: 'Watt per cubic meter', zh: '瓦特每立方米（体积焦耳热功率密度单位）' },
      'Pa': { en: 'Pascal', zh: '帕斯卡（压强 / 应力单位）', note: '1 Pa = 1 N/m²' },
      'kPa': { en: 'Kilopascal', zh: '千帕（压强单位）' },
      'MPa': { en: 'Megapascal', zh: '兆帕（机械应力 / 强度单位）', note: '1 MPa = 1 N/mm² = 10⁶ Pa' },
      'GPa': { en: 'Gigapascal', zh: '吉帕（弹性模量 / 高压应力单位）', note: '1 GPa = 10³ MPa = 10⁹ Pa' },
      's^-1': { en: 'Reciprocal second', zh: '每秒（一阶速率常数 / 跃迁频率单位）' },
      '1/s': { en: 'Reciprocal second', zh: '每秒（速率常数 / 频率单位）' },
      'Hz': { en: 'Hertz', zh: '赫兹（频率单位）', note: '1 Hz = 1 s⁻¹' },
      'kHz': { en: 'Kilohertz', zh: '千赫兹（频率单位）' },
      'MHz': { en: 'Megahertz', zh: '兆赫兹（频率单位）' },
      'GHz': { en: 'Gigahertz', zh: '吉赫兹（频率单位）' },
      'ppm': { en: 'Parts per million', zh: '百万分率（10⁻⁶ 缺陷或微量成分分数）' },
      'ppb': { en: 'Parts per billion', zh: '十亿分率（10⁻⁹ 痕量分数）' },
      'ppm/s': { en: 'Parts per million per second', zh: '百万分率每秒（缺陷浓度净产生/消纳速率单位）' },
      'at.%': { en: 'Atomic percent', zh: '原子百分比' },
      'wt.%': { en: 'Weight percent', zh: '质量百分比' },
      '°C': { en: 'Degree Celsius', zh: '摄氏度（温度单位）', note: 'T(K) = t(°C) + 273.15' },
      'K': { en: 'Kelvin', zh: '开尔文（SI 热力学绝对温度单位）' },
      'K/s': { en: 'Kelvin per second', zh: '开尔文每秒（升温 / 冷却速率单位）' },
      '°C/s': { en: 'Degree Celsius per second', zh: '摄氏度每秒（升温 / 冷却速率单位）' },
      'Å': { en: 'Angstrom', zh: '埃（晶格常数 / 原子间距单位）', note: '1 Å = 0.1 nm = 10⁻¹⁰ m' },
      'pm': { en: 'Picometer', zh: '皮米（长度单位）', note: '1 pm = 10⁻¹² m' },
      'nm': { en: 'Nanometer', zh: '纳米（长度单位）', note: '1 nm = 10⁻⁹ m' },
      'μm': { en: 'Micrometer', zh: '微米（长度单位）', note: '1 μm = 10⁻⁶ m' },
      'mm': { en: 'Millimeter', zh: '毫米（长度单位）', note: '1 mm = 10⁻³ m' },
      'cm': { en: 'Centimeter', zh: '厘米（长度单位）' },
      'm': { en: 'Meter', zh: '米（SI 长度基本单位）' },
      'nm^2': { en: 'Square nanometer', zh: '平方纳米（面积单位）' },
      'μm^2': { en: 'Square micrometer', zh: '平方微米（面积单位）' },
      'mm^2': { en: 'Square millimeter', zh: '平方毫米（截面积单位）', note: '1 mm² = 10⁻⁶ m²' },
      'cm^2': { en: 'Square centimeter', zh: '平方厘米（面积单位）' },
      'm^2': { en: 'Square meter', zh: '平方米（面积单位）' },
      'nm^3': { en: 'Cubic nanometer', zh: '立方纳米（体积单位）' },
      'μm^3': { en: 'Cubic micrometer', zh: '立方微米（体积单位）' },
      'mm^3': { en: 'Cubic millimeter', zh: '立方毫米（体积单位）' },
      'cm^3': { en: 'Cubic centimeter', zh: '立方厘米（体积单位）' },
      'm^3': { en: 'Cubic meter', zh: '立方米（体积单位）' },
      'm^-3': { en: 'Reciprocal cubic meter', zh: '每立方米（体数密度单位）' },
      'm^-2': { en: 'Reciprocal square meter', zh: '每平方米（位错密度 / 面数密度单位）' },
      'fs': { en: 'Femtosecond', zh: '飞秒（10⁻¹⁵ s 时间单位）' },
      'ps': { en: 'Picosecond', zh: '皮秒（10⁻¹² s 时间单位）' },
      'ns': { en: 'Nanosecond', zh: '纳秒（10⁻⁹ s 时间单位）' },
      'μs': { en: 'Microsecond', zh: '微秒（10⁻⁶ s 时间单位）' },
      'ms': { en: 'Millisecond', zh: '毫秒（10⁻³ s 时间单位）' },
      's': { en: 'Second', zh: '秒（SI 时间基本单位）' },
      'min': { en: 'Minute', zh: '分钟（时间单位）', note: '1 min = 60 s' },
      'h': { en: 'Hour', zh: '小时（时间单位）', note: '1 h = 3600 s' },
      'A': { en: 'Ampere', zh: '安培（SI 电流基本单位）' },
      'mA': { en: 'Milliampere', zh: '毫安（电流单位）' },
      'V': { en: 'Volt', zh: '伏特（电压 / 电势差单位）' },
      'mV': { en: 'Millivolt', zh: '毫伏（电压单位）' },
      'W': { en: 'Watt', zh: '瓦特（功率单位）', note: '1 W = 1 J/s' },
      'kW': { en: 'Kilowatt', zh: '千瓦（功率单位）' },
      'J': { en: 'Joule', zh: '焦耳（能量 / 热量单位）' },
      'kJ': { en: 'Kilojoule', zh: '千焦（能量 / 热量单位）' },
      'N': { en: 'Newton', zh: '牛顿（力单位）' },
      'kN': { en: 'Kilonewton', zh: '千牛（力单位）' },
      'Ω': { en: 'Ohm', zh: '欧姆（电阻单位）' },
      'Ω·m': { en: 'Ohm meter', zh: '欧姆·米（电阻率单位）' },
      'S/m': { en: 'Siemens per meter', zh: '西门子每米（电导率单位）' },
      'g/cm^3': { en: 'Gram per cubic centimeter', zh: '克每立方厘米（质量密度单位）', note: '1 g/cm³ = 10³ kg/m³' },
      'kg/m^3': { en: 'Kilogram per cubic meter', zh: '千克每立方米（SI 质量密度单位）' },
      'mol': { en: 'Mole', zh: '摩尔（SI 物质的量基本单位）' },
      'g': { en: 'Gram', zh: '克（质量单位）' },
      'kg': { en: 'Kilogram', zh: '千克（SI 质量基本单位）' },
      'dpi': { en: 'Dots per inch', zh: '每英寸点数（图像输出空间分辨率单位）' },
      'cps': { en: 'Counts per second', zh: '每秒计数（衍射或谱学信号强度单位）' },
    };

    const BASE_UNIT_ATOMS = {
      m: { en: 'meter', zh: '米' },
      g: { en: 'gram', zh: '克' },
      s: { en: 'second', zh: '秒' },
      A: { en: 'ampere', zh: '安培' },
      K: { en: 'kelvin', zh: '开尔文' },
      mol: { en: 'mole', zh: '摩尔' },
      Hz: { en: 'hertz', zh: '赫兹' },
      N: { en: 'newton', zh: '牛顿' },
      Pa: { en: 'pascal', zh: '帕斯卡' },
      J: { en: 'joule', zh: '焦耳' },
      W: { en: 'watt', zh: '瓦特' },
      C: { en: 'coulomb', zh: '库仑' },
      V: { en: 'volt', zh: '伏特' },
      F: { en: 'farad', zh: '法拉' },
      Ω: { en: 'ohm', zh: '欧姆' },
      S: { en: 'siemens', zh: '西门子' },
      T: { en: 'tesla', zh: '特斯拉' },
      eV: { en: 'electronvolt', zh: '电子伏特' },
      L: { en: 'liter', zh: '升' },
      Å: { en: 'angstrom', zh: '埃' },
      min: { en: 'minute', zh: '分钟' },
      h: { en: 'hour', zh: '小时' },
      atom: { en: 'atom', zh: '原子' },
      ppm: { en: 'parts per million', zh: '百万分率' },
    };

    const SI_PREFIXES = {
      f: { en: 'femto', zh: '飞' },
      p: { en: 'pico', zh: '皮' },
      n: { en: 'nano', zh: '纳' },
      μ: { en: 'micro', zh: '微' },
      m: { en: 'milli', zh: '毫' },
      c: { en: 'centi', zh: '厘' },
      k: { en: 'kilo', zh: '千' },
      M: { en: 'mega', zh: '兆' },
      G: { en: 'giga', zh: '吉' },
      T: { en: 'tera', zh: '太' },
    };

    const PROTECTED_CONSTANTS = new Set(['R', 'k_B', 'N_A', 'F']);

    // Universal fallback definitions for common equation variables when not explicitly redefined in prose
    const DEFAULT_SYMBOL_FALLBACKS = {
      t: { en: 'Time', zh: '时间' },
      x: { en: 'Spatial coordinate', zh: '空间位置坐标' },
      T: { en: 'Temperature', zh: '热力学温度', unit: 'K' },
      R: { en: 'Universal gas constant', zh: '摩尔气体常数', unit: '8.31446 J/(mol·K)' },
      k_B: { en: 'Boltzmann constant', zh: '玻尔兹曼常数', unit: '1.38065×10⁻²³ J/K' },
      N_A: { en: 'Avogadro constant', zh: '阿伏伽德罗常数', unit: '6.02214×10²³ mol⁻¹' },
      F: { en: 'Faraday constant', zh: '法拉第常数', unit: '96485 C/mol' },
      E: { en: 'Electric field', zh: '电场强度', unit: 'V/m' },
      v: { en: 'Lattice velocity', zh: '晶格迁移速度', unit: 'm/s' },
      k_m: { en: 'Dislocation-climb vacancy source/sink rate constant', zh: '位错攀移空位源汇速率常数', unit: 's⁻¹' },
      k_p: { en: 'Pore/void vacancy sink rate constant', zh: '孔洞空位汇速率常数', unit: 's⁻¹' },
      k_eff: { en: 'Effective vacancy annihilation rate constant', zh: '有效空位湮灭速率常数', unit: 's⁻¹' },
      'ρ_d': { en: 'Dislocation density', zh: '位错密度', unit: 'm⁻²' },
      'ΔZ_k^*': { en: 'Effective valence difference', zh: '组元 k 相对有效电荷数差（电迁移驱动因子）' },
      'Z_k^*': { en: 'Effective valence number', zh: '组元 k 电迁移有效电荷数' },
      'G_EP': { en: 'Electropulsing net vacancy generation rate', zh: '电脉冲引入的净空位产生率', unit: 'mol/(m³·s)' },
      'C_V': { en: 'Vacancy molar concentration', zh: '实际空位体积摩尔浓度', unit: 'mol/m³' },
      'C_V^eq': { en: 'Equilibrium vacancy concentration', zh: '热平衡空位体积摩尔浓度', unit: 'mol/m³' },
      's_V': { en: 'Vacancy supersaturation ratio', zh: '空位过饱和度（C_V / C_V^eq）' },
      'Ω': { en: 'Molar / atomic volume', zh: '原子体积 / 摩尔体积', unit: 'm³/mol' },
      'τ_m': { en: 'Vacancy relaxation time via dislocation climb', zh: '位错攀移控制的空位弛豫时间', unit: 's' },
      'τ_rec': { en: 'Post-pulse vacancy recovery relaxation time', zh: '断电后空位弛豫恢复时间', unit: 's' },
    };

    const stats = {
      explicitCount: 0,
      foldedCount: 0,
      reusedAutoCount: 0,
      formulaSymbolCount: 0,
      mergedUnitCount: 0,
      hoverOpenCount: 0,
    };

    function normalizeKey(raw) {
      return typeof raw === 'string' ? raw.trim() : '';
    }

    function escapeRe(s) {
      return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    function normalizeUnitKey(raw) {
      if (typeof raw !== 'string') return '';
      let s = raw.replace(/[\u200b\u00a0]/g, ' ').trim();
      if (!s) return '';
      // Convert Unicode superscripts (e.g. A/mm², s⁻¹) to ^2, ^-1
      s = s.replace(/([⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺]+)/g, (_m, seq) => {
        let out = '';
        for (const ch of seq) out += SUP_TO_ASCII[ch] || ch;
        return '^' + out;
      });
      s = s
        .replace(/\u2212/g, '-')
        .replace(/\u00b5/g, 'μ')
        .replace(/[⋅∙·*]/g, '·')
        .replace(/\^?\s*[∘°]\s*C\b/g, '°C')
        .replace(/\s*\/\s*/g, '/')
        .replace(/\s*·\s*/g, '·')
        .replace(/\s*\^\s*/g, '^')
        .replace(/^\((.+)\)$/, '$1')
        .replace(/\s+/g, '');
      // Strip braces around exponents like mm^{-2} -> mm^-2
      s = s.replace(/\^\{([^}]+)\}/g, '^$1');
      return s;
    }

    function formatUnitPretty(normUnit) {
      if (!normUnit) return '';
      return normUnit.replace(/\^([+-]?\d+)/g, (_m, exp) => {
        let out = '';
        for (const ch of exp) out += ASCII_TO_SUP[ch] || ch;
        return out;
      });
    }

    function parseUnitFactorAtom(factor) {
      const m = /^([A-Za-zμΩÅ°]+)(?:\^([+-]?\d+))?$/.exec(factor);
      if (!m) return null;
      const word = m[1];
      const power = m[2] ? parseInt(m[2], 10) : 1;
      if (!Number.isFinite(power) || power === 0 || Math.abs(power) > 6) return null;

      let baseInfo = BASE_UNIT_ATOMS[word] || null;
      let prefixInfo = null;
      if (!baseInfo && word.length >= 2) {
        const p = word[0];
        const rest = word.slice(1);
        if (SI_PREFIXES[p] && BASE_UNIT_ATOMS[rest] && rest !== 'min' && rest !== 'atom' && rest !== 'ppm') {
          prefixInfo = SI_PREFIXES[p];
          baseInfo = BASE_UNIT_ATOMS[rest];
        }
      }
      if (!baseInfo) return null;

      const absP = Math.abs(power);
      const enBase = (prefixInfo ? prefixInfo.en : '') + baseInfo.en;
      const zhBase = (prefixInfo ? prefixInfo.zh : '') + baseInfo.zh;
      const enPow = absP === 1 ? enBase : absP === 2 ? `square ${enBase}` : absP === 3 ? `cubic ${enBase}` : `${enBase}^${absP}`;
      const zhPow = absP === 1 ? zhBase : absP === 2 ? `平方${zhBase}` : absP === 3 ? `立方${zhBase}` : `${zhBase}的${absP}次方`;
      return { power, enPow, zhPow };
    }

    function composeCompoundUnit(normKey) {
      if (!normKey || (!normKey.includes('/') && !normKey.includes('·') && !normKey.includes('^'))) {
        return null;
      }
      const slashParts = normKey.split('/');
      if (slashParts.length > 2) return null;
      const numRaw = slashParts[0].replace(/^\(|\)$/g, '');
      const denRaw = slashParts[1] ? slashParts[1].replace(/^\(|\)$/g, '') : '';
      if (!numRaw) return null;

      const numTokens = numRaw === '1' ? [] : numRaw.split('·').filter(Boolean);
      const denTokens = denRaw ? denRaw.split('·').filter(Boolean) : [];
      if (numTokens.length === 0 && denTokens.length === 0) return null;

      const pos = [];
      const neg = [];
      for (const t of numTokens) {
        const parsed = parseUnitFactorAtom(t);
        if (!parsed) return null;
        if (parsed.power > 0) pos.push(parsed);
        else neg.push({ ...parsed, power: -parsed.power });
      }
      for (const t of denTokens) {
        const parsed = parseUnitFactorAtom(t);
        if (!parsed) return null;
        if (parsed.power > 0) neg.push(parsed);
        else pos.push({ ...parsed, power: -parsed.power });
      }
      if (pos.length + neg.length < 2 && !(pos.length === 1 && pos[0].power > 1) && !(neg.length === 1)) {
        return null;
      }

      const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : '');
      const enPos = pos.length > 0 ? pos.map((x) => x.enPow).join(' ') : 'Reciprocal';
      const enNeg = neg.map((x) => x.enPow).join(' per ');
      const en = pos.length > 0
        ? cap(enPos) + (enNeg ? ` per ${enNeg}` : '')
        : `Reciprocal ${neg.map((x) => x.enPow).join(' ')}`;

      const zhPos = pos.map((x) => x.zhPow).join('·');
      const zhNeg = neg.map((x) => `每${x.zhPow}`).join('');
      const zh = (zhPos ? zhPos + zhNeg : zhNeg) + '（复合物理单位）';
      return { en, zh, note: '' };
    }

    function resolveUnitDefinition(rawUnitStr) {
      const norm = normalizeUnitKey(rawUnitStr);
      if (!norm) return null;
      const pretty = formatUnitPretty(norm);
      if (UNIT_DICT[norm]) {
        return { unitKey: norm, display: pretty, ...UNIT_DICT[norm] };
      }
      const composed = composeCompoundUnit(norm);
      if (composed) {
        return { unitKey: norm, display: pretty, ...composed };
      }
      return null;
    }

    // -----------------------------------------------------------------------
    // TeX & KaTeX Canonical Symbol Normalization
    // -----------------------------------------------------------------------

    function cleanLatexFragmentToPlain(tex) {
      if (!tex) return '';
      let s = tex.trim();
      // Unwrap formatting macros \mathrm{...}, \text{...}, \mathbf{...}, \mathit{...} (supporting 1-level nested braces e.g. \mathrm{m^{-3}})
      for (let k = 0; k < 4; k++) {
        const next = s.replace(
          /\\(?:mathrm|text|textrm|textbf|mathbf|mathit|mathsf|operatorname)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g,
          '$1',
        );
        if (next === s) break;
        s = next;
      }
      // Replace Greek & common text-math macros (\tau -> τ, \min -> min, \max -> max, \cdot -> ·)
      s = s.replace(/\\([A-Za-z]+)/g, (full, name) => {
        if (GREEK_TEX_TO_CHAR[name]) return GREEK_TEX_TO_CHAR[name];
        if (name === 'tilde' || name === 'widetilde' || name === 'hat' || name === 'widehat' || name === 'bar' || name === 'vec' || name === 'dot') return '';
        if (name === 'min' || name === 'max' || name === 'eff' || name === 'eq' || name === 'lat' || name === 'lab' || name === 'int' || name === 'exp') return name;
        if (name === 'cdot') return '·';
        if (name === 'circ') return '°';
        return full;
      });
      s = s.replace(/[{}]/g, '').replace(/\u2217/g, '*').replace(/\s+/g, '');
      return s;
    }

    function stripTrailingFunctionArgs(tex) {
      // Strip function call arguments such as `(X_{\mathrm{Cu}}, T)` or `(y_{\mathrm{Va}}, y_{\mathrm{Cu}}, y_{\mathrm{Ni}}, T)`
      let s = tex.trim();
      const m = /^([\s\S]+?)\s*(?:\\left)?\(([^()]{1,84})(?:\\right)?\)\s*$/.exec(s);
      if (m && !/[=<>≈~+\-*/]/.test(m[1])) {
        const inner = m[2];
        // Arguments should be comma-separated variables/numbers, not an algebraic expression with + - /
        if (!/[+\-*/=<>]/.test(inner)) {
          return m[1].trim();
        }
      }
      return s;
    }

    function parseSingleTexSymbol(tex) {
      if (typeof tex !== 'string') return null;
      let s = stripTrailingFunctionArgs(tex.trim());
      if (!s || s.length > 104) return null;
      // Reject pure unit macros like \mathrm{mol}
      if (/^\\(?:mathrm|text)\b/.test(s)) return null;
      // Strip outer accent macro like \tilde{D}, \widetilde{D}
      let accent = '';
      const accMatch = /^\\(tilde|widetilde|hat|widehat|bar|vec|dot)\s*\{([^{}]+)\}(.*)$/.exec(s);
      if (accMatch) {
        const mapAcc = { tilde: '\u0303', widetilde: '\u0303', hat: '\u0302', widehat: '\u0302', bar: '\u0304', vec: '\u20d7', dot: '\u0307' };
        accent = mapAcc[accMatch[1]] || '';
        s = accMatch[2] + accMatch[3];
      }
      // Optional leading \Delta or \delta attached directly to a symbol (e.g. \Delta G_v)
      let prefix = '';
      const deltaMatch = /^(?:\\Delta|Δ|\\delta|δ)\s*(?=[A-Za-z\\])/.exec(s);
      if (deltaMatch) {
        prefix = deltaMatch[0].includes('d') || deltaMatch[0] === 'δ' ? 'δ' : 'Δ';
        s = s.slice(deltaMatch[0].length).trim();
      }
      // Match base symbol (1 Latin letter or 1 Greek macro/char) + optional _sub / ^sup in either order
      const baseRe = /^(\\[A-Za-z]+|[A-Za-z\u0391-\u03c9ℓℏ])(.*)$/.exec(s);
      if (!baseRe) return null;
      let base = cleanLatexFragmentToPlain(baseRe[1]);
      if (!base || base.length > 2) return null;
      base = prefix + base + accent;

      let rest = baseRe[2].trim();
      let sub = '';
      let sup = '';
      for (let step = 0; step < 2 && rest.length > 0; step++) {
        if (rest[0] === '_' || rest[0] === '^') {
          const kind = rest[0];
          rest = rest.slice(1).trim();
          let val = '';
          if (rest[0] === '{') {
            let depth = 0;
            let idx = 0;
            for (; idx < rest.length; idx++) {
              if (rest[idx] === '{') depth++;
              else if (rest[idx] === '}') {
                depth--;
                if (depth === 0) break;
              }
            }
            if (depth !== 0) return null;
            val = cleanLatexFragmentToPlain(rest.slice(1, idx));
            rest = rest.slice(idx + 1).trim();
          } else if (rest[0] === '\\') {
            const m = /^\\[A-Za-z]+/.exec(rest);
            if (!m) return null;
            val = cleanLatexFragmentToPlain(m[0]);
            rest = rest.slice(m[0].length).trim();
          } else {
            val = rest[0];
            rest = rest.slice(1).trim();
          }
          if (kind === '_') sub = val;
          else sup = val;
        } else {
          return null;
        }
      }
      if (rest.length > 0) return null;
      // Reject pure unit macros like \mathrm{mol}
      if (/^\\(?:mathrm|text)\b/.test(tex.trim())) return null;
      const canonical = base + (sub ? `_${sub}` : '') + (sup ? `^${sup}` : '');
      return { canonical, base, sub, sup };
    }

    function parseSymbolListTex(tex) {
      // Supports single symbol OR comma-separated symbol list like `L_0(T), L_1(T)` or `M_{\mathrm{Cu}}^{\mathrm{eq}}, M_{\mathrm{Ni}}^{\mathrm{eq}}`
      if (typeof tex !== 'string') return [];
      const single = parseSingleTexSymbol(tex);
      if (single) return [single];
      // Split on top-level commas (depth 0 of {} and ())
      const parts = [];
      let buf = '';
      let braceD = 0;
      let parenD = 0;
      for (const ch of tex) {
        if (ch === '{') braceD++;
        else if (ch === '}') braceD--;
        else if (ch === '(') parenD++;
        else if (ch === ')') parenD--;
        if (ch === ',' && braceD === 0 && parenD === 0) {
          parts.push(buf.trim());
          buf = '';
        } else {
          buf += ch;
        }
      }
      if (buf.trim()) parts.push(buf.trim());
      if (parts.length < 2 || parts.length > 4) return [];
      const syms = [];
      for (const p of parts) {
        const parsed = parseSingleTexSymbol(p);
        if (!parsed) return [];
        syms.push(parsed);
      }
      return syms;
    }

    function parseLeadingSymbolAndUnitFromEquationTex(tex) {
      if (typeof tex !== 'string') return null;
      const relSplit = /^([^=≈~<>≤≥]+?)\s*(?:=|\\approx|≈|\\sim|~|\\simeq|\\equiv|<|>|\\le|\\ge|\\ll|\\gg)\s*([\s\S]+)$/.exec(tex.trim());
      if (!relSplit) return null;
      const lhsSym = parseSingleTexSymbol(relSplit[1].trim());
      if (!lhsSym) return null;
      const rhsRaw = relSplit[2].trim();
      const rhsSym = parseSingleTexSymbol(rhsRaw);

      let unitPretty = '';
      const unitMacro = /\\(?:mathrm|text|textrm)\s*\{((?:[^{}]|\{[^{}]*\})+)\}(\s*\^\s*(?:\{[^{}]+\}|[+-]?\d+))?\s*$/.exec(rhsRaw);
      if (unitMacro) {
        let cand = cleanLatexFragmentToPlain(unitMacro[1]) + (unitMacro[2] ? cleanLatexFragmentToPlain(unitMacro[2]) : '');
        if (/\\mu\s*$/.test(rhsRaw.slice(0, unitMacro.index))) cand = 'μ' + cand;
        if (/\^\s*\\circ\s*$/.test(rhsRaw.slice(0, unitMacro.index))) cand = '°' + cand;
        const u = resolveUnitDefinition(cand);
        if (u) unitPretty = u.display;
      }
      return { lhsSym, rhsSym, unitPretty };
    }

    function mergeProtectedConstantFallback(canonicalSym, def) {
      if (!def) return def;
      const fb = DEFAULT_SYMBOL_FALLBACKS[canonicalSym];
      if (!fb) return def;
      const shouldInherit =
        PROTECTED_CONSTANTS.has(canonicalSym) ||
        (canonicalSym === 'T' && /温度$/.test(def.zh || '')) ||
        (canonicalSym === 't' && /时间$/.test(def.zh || '')) ||
        (canonicalSym === 'x' && /坐标$/.test(def.zh || ''));
      if (!shouldInherit) return def;
      return {
        ...def,
        en: def.en || fb.en || '',
        unit: def.unit || fb.unit || '',
      };
    }

    function lookupSymbolDefinition(canonicalSym, atOrder = null) {
      if (!canonicalSym) return null;
      if (settings.customSymbols && settings.customSymbols[canonicalSym]) {
        const c = settings.customSymbols[canonicalSym];
        return { sym: canonicalSym, en: c.en || '', zh: c.zh || '', unit: c.unit || '', note: c.note || '' };
      }
      const rec = sessionSymbols.get(canonicalSym);
      if (rec) {
        // Section-scoped resolution: pick the nearest preceding definition (or immediate post-equation order === atOrder + 1)
        if (atOrder !== null && Array.isArray(rec.defs) && rec.defs.length > 1) {
          // 1) Prefer immediate post-equation "其中..." right after this display block (order === atOrder + 1, priority >= 3)
          const postDef = rec.defs.find((d) => d.order === atOrder + 1 && d.priority >= 3);
          if (postDef) return mergeProtectedConstantFallback(canonicalSym, { sym: canonicalSym, ...postDef });
          // 2) Nearest preceding definition (order <= atOrder), preferring highest order
          let best = null;
          for (const d of rec.defs) {
            if (d.order <= atOrder) {
              if (!best || d.order > best.order || (d.order === best.order && d.priority > best.priority)) {
                best = d;
              }
            }
          }
          if (best) return mergeProtectedConstantFallback(canonicalSym, { sym: canonicalSym, ...best });
          // 3) If occurring before all definitions (e.g. section heading), use earliest definition
          return mergeProtectedConstantFallback(canonicalSym, { sym: canonicalSym, ...rec.defs[0] });
        }
        return mergeProtectedConstantFallback(canonicalSym, { sym: canonicalSym, en: rec.en, zh: rec.zh, unit: rec.unit, note: rec.note });
      }
      if (DEFAULT_SYMBOL_FALLBACKS[canonicalSym]) {
        return { sym: canonicalSym, ...DEFAULT_SYMBOL_FALLBACKS[canonicalSym] };
      }
      return null;
    }

    function rememberSymbolDefinition(canonicalSym, info, order = 0, priority = 2) {
      if (!canonicalSym || !info || (!info.zh && !info.en)) return false;
      // Protect fundamental physical constants (R, k_B, N_A, F) from weak H2 heuristic overwrites!
      if (PROTECTED_CONSTANTS.has(canonicalSym) && priority < 3) {
        const defConst = DEFAULT_SYMBOL_FALLBACKS[canonicalSym];
        const candZh = info.zh || '';
        // Only allow H2 on a protected constant if it actually mentions its standard Chinese name (e.g. "阿伏伽德罗常数")
        if (!defConst || !candZh.includes(defConst.zh.slice(0, 3))) {
          return false;
        }
      }
      const prev = sessionSymbols.get(canonicalSym);
      const nextEntry = {
        order,
        priority,
        en: info.en || '',
        zh: info.zh || '',
        unit: info.unit || '',
        note: info.note || '',
      };

      if (!prev) {
        sessionSymbols.set(canonicalSym, {
          sym: canonicalSym,
          en: nextEntry.en,
          zh: nextEntry.zh,
          unit: nextEntry.unit,
          note: nextEntry.note,
          priority,
          defs: [nextEntry],
        });
        symbolGen++;
        return true;
      }

      // Deduplicate only against the most recent active definition (so restoring an earlier meaning in a later section is preserved)
      const lastDef = prev.defs[prev.defs.length - 1];
      if (lastDef && lastDef.zh === nextEntry.zh && lastDef.en === nextEntry.en) {
        let changed = false;
        if (priority > lastDef.priority) {
          lastDef.priority = priority;
          changed = true;
        }
        if (!lastDef.unit && nextEntry.unit) {
          lastDef.unit = nextEntry.unit;
          if (!prev.unit) prev.unit = nextEntry.unit;
          changed = true;
        }
        if (changed) symbolGen++;
        return changed;
      }

      // Record scoped definition
      prev.defs.push(nextEntry);
      if (priority > prev.priority || (!prev.zh && nextEntry.zh)) {
        prev.priority = Math.max(prev.priority, priority);
        if (nextEntry.zh) prev.zh = nextEntry.zh;
        if (nextEntry.en) prev.en = nextEntry.en;
        if (nextEntry.unit) prev.unit = nextEntry.unit;
        if (nextEntry.note) prev.note = nextEntry.note;
      } else if (!prev.unit && nextEntry.unit) {
        prev.unit = nextEntry.unit;
      }
      symbolGen++;
      return true;
    }

    // -----------------------------------------------------------------------
    // Prose-Context Equation Symbol Harvester (Zero LLM Markup Needed!)
    // -----------------------------------------------------------------------

    function getKatexAnnotationTex(katexEl) {
      if (!katexEl || !katexEl.querySelector) return '';
      const ann = katexEl.querySelector('annotation');
      return ann && ann.textContent ? ann.textContent.trim() : '';
    }

    // Strict high-precision noun-phrase extractor for Chinese/bilingual appositive definitions before a formula
    const INVALID_LABEL_TAIL_RE =
      /(?:为|是|正是|即|即为|记作|记为|位于|降至|升至|跌至|趋于|趋近|等于|大于|小于|超过|低于|高于|给出|得到|产生|乘以|除以|取|设|令|约|的|了|中|下|处|时|后|前|态|测量值|计算值|极小值|极大值|近似值)$/;
    const INVALID_LABEL_CONTAINS_RE =
      /(?:记作|位于|降至|升至|跌至|给出|仅差|比.{1,10}[高低]|绝对测量|计算值|时间过短|完全没有|若不存在|归档至)/;
    const VALID_ZH_QUANTITY_HEAD_RE =
      /(?:分数|比例|浓度|体积|密度|质量|常数|系数|因子|率|速率|通量|速度|时间|温度|压强|压力|应力|应变|能量|自由能|势能|动能|形成能|迁移能|激活能|能垒|势垒|焓|熵|势|电势|电位|电压|电流|电场|电阻|电导|功率|功|热量|热容|长度|宽度|厚度|高度|半径|直径|间距|面积|截面积|位移|坐标|梯度|散度|曲率|频率|脉宽|周期|波长|步长|参数|变量|函数|项|源汇|源项|汇|弛豫|强度|平方|立方|代价|极限|比|数|度|量)$/;

    function extractPrecedingQuantityAppositive(prefixText) {
      if (!prefixText) return null;
      // 1. Bilingual appositive right before symbol: e.g. "...即为热力学因子（Darken thermodynamic factor）"
      const biMatch = /([\u4e00-\u9fff]{2,20})\s*[（(]([A-Za-z][A-Za-z0-9\s\-/']{3,44})[）)]\s*$/.exec(prefixText);
      if (biMatch) {
        let zh = biMatch[1]
          .replace(/^.*(?:即为|就是|便是|称为|记为|记作|定义为|改用|采用|引入|换算为|对应|由|将|把|的)/, '')
          .trim();
        if (zh.length >= 2 && VALID_ZH_QUANTITY_HEAD_RE.test(zh) && !INVALID_LABEL_TAIL_RE.test(zh)) {
          return { zh, en: biMatch[2].trim() };
        }
      }

      // 2. Check if formula sits right inside an opening parenthesis `（` or `(`:
      //    NEVER cross `（` unless text immediately before `（` is "<quantity noun> + qualitative degree" (e.g. "自间隙原子迁移能极低（")!
      const endsWithOpenParen = /[（(]\s*$/.test(prefixText);
      let s = prefixText.trim();
      if (endsWithOpenParen) {
        const beforeParen = s.replace(/[（(]\s*$/, '').trim();
        const qualMatch = /([\u4e00-\u9fffA-Za-z0-9\s\-]{2,20})(?:极低|极高|很高|很低|高得多|低得多|较高|较低|过大|过小|显著|明显)$/.exec(beforeParen);
        if (!qualMatch) {
          return null; // Refuse to cross `（` on general clauses like "热平衡态（" or "给出玻尔兹曼平衡分布（"!
        }
        s = qualMatch[1].trim();
      }

      // Split on ALL punctuation, parentheses, quotes, and Chinese enumeration comma `、`
      const parts = s.split(/[，,。；;：:！!？?、（）()“”"‘’「」『』\n]/);
      s = (parts[parts.length - 1] || '').trim();
      if (!s) return null;

      // Strip leading list markers (① ② 1. 2.1)
      s = s.replace(/^[①②③④⑤⑥⑦⑧⑨⑩\d.\s]+/, '').trim();
      // Multi-pass cleanup of clause verbs, section/figure pointers, and leading function words
      for (let step = 0; step < 5; step++) {
        const prevS = s;
        s = s
          .replace(/^.*?(?:图\s*\d+[a-z]?[^，。；]*?轴|§\s*\d+(?:\.\d+)*|表\s*\d+|式\s*\d+|非理想晶格下|实际进入通量方程|实际输入求解器|反算出|转化|所写|所用)\s*的\s*/, '')
          .replace(/^.*?(?:即得到|得到|即为|就是|便是|正是改用|改用|显式保留|定位了论文中|原子越过|准确反推|反推|随即在计算|计算(?!域|网格|步长)|换算(?!系数|因子)|计入|生成(?!率|速率|速度|能|焓|熵|项|源)|构成|拆分为|拆分|直接进入|进入|耦合|进而直接导致|直接导致|导致|向求解器提供|提供|程序由|按(?=控制体|晶格|位置|成分|温度))\s*/, '')
          .replace(
            /^(?:其中|在|当地|当(?=前|局部|局域|温度|成分)|若|设|令|取|由于|因为|满足|超过|低于|高于|达到|施加|测得|维持|对应|例如|比如|如|以及|并且|而且|同时|而是对|是对|而是|而|且|与|或|和|则|即|为|是|对|本身就是|正是|使|把|将|按|由|定位了|确定了|给出了|引入|接入|及对应|及|你的|您的|论文中|本体系|乘以|除以|再乘|再除|乘|加|减|用|含|同一个|同一|同一种|单一的|单一|固定实测|固定|实测|自洽的|统一的|在低|约为|约|也|还|再|仍|仅|并|的)\s*/,
            '',
          )
          .trim();
        if (s === prevS) break;
      }
      // Strip leading "形成 1 mol " style quantifier prefix cleanly without breaking "空位的..."
      s = s.replace(/^形成\s*\d+(?:\.\d+)?\s*(?:mol|个)?\s*/, '').trim();
      s = s.replace(/(?:极低|极高|很高|很低|高得多|低得多|较高|较低|过大|过小|显著|明显)$/, '').trim();

      if (/[\u4e00-\u9fff]/.test(s)) {
        if (s.length < 2 || s.length > 22) return null;
        if (INVALID_LABEL_TAIL_RE.test(s) || INVALID_LABEL_CONTAINS_RE.test(s)) return null;
        if (!VALID_ZH_QUANTITY_HEAD_RE.test(s)) return null;
        return { zh: s, en: '' };
      }

      // English quantity noun phrase
      const enCleaned = s.replace(/^(?:where|with|and|or|vs\.?|versus|for|the|a|an)\s+/i, '').trim();
      if (/^[A-Za-z][A-Za-z0-9\s\-]{3,52}$/.test(enCleaned) && enCleaned.split(/\s+/).length <= 7) {
        return { zh: '', en: enCleaned };
      }
      return null;
    }

    const INLINE_FLATTEN_TAGS = new Set(['STRONG', 'B', 'EM', 'I', 'SPAN', 'MARK', 'DEL', 'INS', 'SMALL']);

    function collectInlineTokensForHarvest(container, out = []) {
      for (const node of Array.from(container.childNodes || [])) {
        if (node.nodeType === 3) {
          const d = node.data || '';
          if (d) {
            if (out.length > 0 && out[out.length - 1].type === 'text') {
              out[out.length - 1].text += d;
            } else {
              out.push({ type: 'text', text: d });
            }
          }
        } else if (node.nodeType === 1) {
          if (node.classList && node.classList.contains('katex')) {
            out.push({ type: 'katex', el: node });
            continue;
          }
          if (node.tagName === 'UL' || node.tagName === 'OL' || node.tagName === 'P' ||
              node.tagName === 'CODE' || node.tagName === 'PRE' || node.tagName === 'A' ||
              node.tagName === 'DIV') {
            if (node.tagName === 'DIV' && node.classList && node.classList.contains('katex-display')) {
              const k = node.querySelector && node.querySelector('.katex');
              if (k) out.push({ type: 'katex', el: k });
            }
            continue;
          }
          if (INLINE_FLATTEN_TAGS.has(node.tagName)) {
            collectInlineTokensForHarvest(node, out);
          }
        }
      }
      return out;
    }

    function harvestFormulaDefinitionsFromRoot(root) {
      if (!root || !settings.enableFormulaHover) return false;
      let learnedAny = false;
      const blocks = root.querySelectorAll('h1, h2, h3, h4, h5, h6, p, li, td, blockquote, .katex-display');
      let blockOrder = 0;
      for (const blk of blocks) {
        blockOrder++;
        blk.__agyBlockOrder = blockOrder;
        if (blk.classList && blk.classList.contains('katex-display')) {
          continue; // Display equations consume definitions; they don't carry prose definitions
        }
        const tokens = collectInlineTokensForHarvest(blk, []);
        for (let i = 0; i < tokens.length; i++) {
          if (tokens[i].type !== 'katex') continue;
          const katexEl = tokens[i].el;
          katexEl.__agyBlockOrder = blockOrder;
          const tex = getKatexAnnotationTex(katexEl);
          if (!tex) continue;

          const symList = parseSymbolListTex(tex);
          const singleSym = symList.length === 1 ? symList[0] : null;
          const eqParsed = symList.length === 0 ? parseLeadingSymbolAndUnitFromEquationTex(tex) : null;
          const primaryTarget = singleSym || (eqParsed && eqParsed.lhsSym);

          // Pattern H1 (Highest priority = 3): "$SYM [= val unit]$ 为/是/表示/定义为 <meaning> [(<unit>) | ，<unit>]"
          // NOTE: Strictly excludes "即为" (e.g. "乘阿伏伽德罗常数 $N_A = ...$ 即为空位数密度 $n_V$")!
          if (primaryTarget && i + 1 < tokens.length && tokens[i + 1].type === 'text') {
            const afterTxt = tokens[i + 1].text || '';
            const mDef = /^\s*(?:为|是|表示|代表|指|定义为|denotes|represents|is)\s*([^，,；;。.\n（()）]{2,48})/.exec(afterTxt);
            if (mDef && !/^\s*即为/.test(afterTxt)) {
              let meaning = mDef[1].trim().replace(/[“”"「」]/g, '');
              const isEquationH1 = !singleSym && !!eqParsed;
              // Reject tautological continuations AND reject non-quantity boundary statements on coordinate instantiations (`$x = -1000\ \mu m$ 为左外端封闭边界`)
              const okEqMeaning = !isEquationH1 || !/[\u4e00-\u9fff]/.test(meaning) || VALID_ZH_QUANTITY_HEAD_RE.test(meaning);
              if (meaning.length >= 2 && okEqMeaning && !/^(?:该|此|其|无量纲|正比于|等于)/.test(meaning)) {
                let unitStr = (eqParsed && eqParsed.unitPretty) || '';
                const remAfterMeaning = afterTxt.slice(mDef[0].length);
                if (!unitStr) {
                  const plainUnit = /^\s*(?:[（(]\s*|[，,]\s*(?:单位\s*)?)([A-Za-zμΩÅ°0-9/^·⋅\-+⁰¹²³⁴⁵⁶⁷⁸⁹⁻()]+)\s*[）)；;。，,]?/.exec(remAfterMeaning);
                  if (plainUnit) {
                    const u = resolveUnitDefinition(plainUnit[1]);
                    if (u) unitStr = u.display;
                  } else if (
                    /^\s*(?:[（(]\s*|[，,]\s*(?:单位\s*)?)$/.test(remAfterMeaning) &&
                    i + 2 < tokens.length &&
                    tokens[i + 2].type === 'katex'
                  ) {
                    const uCand = cleanLatexFragmentToPlain(getKatexAnnotationTex(tokens[i + 2].el));
                    const u = resolveUnitDefinition(uCand);
                    if (u) unitStr = u.display;
                  }
                }
                const isCjk = /[\u4e00-\u9fff]/.test(meaning);
                if (rememberSymbolDefinition(primaryTarget.canonical, {
                  zh: isCjk ? meaning : '',
                  en: isCjk ? '' : meaning,
                  unit: unitStr,
                }, blockOrder, 3)) {
                  learnedAny = true;
                }
                continue;
              }
            }
          }

          // Pattern H2 (Priority = 2): Preceding clean physical-quantity noun appositive
          const appositiveTargets = symList.length > 0 ? symList : (eqParsed && eqParsed.lhsSym ? [eqParsed.lhsSym] : []);
          if (appositiveTargets.length > 0 && i > 0 && tokens[i - 1].type === 'text') {
            const app = extractPrecedingQuantityAppositive(tokens[i - 1].text || '');
            if (app && (app.zh || app.en)) {
              // Also check trailing parenthesized unit right after `$SYM$` e.g. `空位数密度 $n_V$（$\mathrm{m^{-3}}$）` or `（单位 $\mathrm{s^{-1}}$）`
              let unitStr = (eqParsed && eqParsed.unitPretty) || '';
              if (!unitStr && i + 1 < tokens.length && tokens[i + 1].type === 'text') {
                const afterT = tokens[i + 1].text || '';
                if (
                  /^\s*[（(]\s*(?:(?:[A-Za-z][A-Za-z0-9\s\-/']{2,36}[，,]\s*)?单位\s*[：:]?\s*)?$/.test(afterT) &&
                  i + 2 < tokens.length &&
                  tokens[i + 2].type === 'katex'
                ) {
                  const u = resolveUnitDefinition(cleanLatexFragmentToPlain(getKatexAnnotationTex(tokens[i + 2].el)));
                  if (u) unitStr = u.display;
                }
              }
              for (const symObj of appositiveTargets) {
                if (rememberSymbolDefinition(symObj.canonical, {
                  zh: app.zh,
                  en: app.en,
                  unit: unitStr,
                }, blockOrder, 2)) {
                  learnedAny = true;
                }
              }
            }
          }

          // Pattern H3 (Priority = 2): Conditional symbol alias "若<条件>，则 $k_eff = k_m$"
          if (eqParsed && eqParsed.lhsSym && eqParsed.rhsSym) {
            const knownLeft = lookupSymbolDefinition(eqParsed.lhsSym.canonical, blockOrder);
            const knownRight = sessionSymbols.get(eqParsed.rhsSym.canonical);
            if (knownLeft && !knownRight) {
              let condPrefix = '';
              for (let p = i - 1; p >= 0; p--) {
                if (tokens[p].type === 'text') {
                  const cm = /若([^，,；;]+)[，,]\s*则/.exec(tokens[p].text || '');
                  if (cm) {
                    condPrefix = cm[1].trim();
                    break;
                  }
                }
              }
              const baseDesc = knownLeft.zh || knownLeft.en;
              if (baseDesc) {
                const aliasDesc = condPrefix
                  ? `${condPrefix}条件下的${baseDesc}（对应 ${eqParsed.lhsSym.canonical}）`
                  : `${baseDesc}（对应 ${eqParsed.lhsSym.canonical}）`;
                if (rememberSymbolDefinition(eqParsed.rhsSym.canonical, {
                  zh: aliasDesc,
                  unit: knownLeft.unit || '',
                }, blockOrder, 2)) {
                  learnedAny = true;
                }
              }
            }
          }
        }
      }
      return learnedAny;
    }

    // -----------------------------------------------------------------------
    // KaTeX `.katex-html` Single-DOM Unit Merger & Symbol Decorator
    // -----------------------------------------------------------------------

    function cleanKatexText(node) {
      if (!node) return '';
      return (node.textContent || '').replace(/[\u200b\u00a0]/g, '').trim();
    }

    function extractAtomPartsFromKatexSpan(el) {
      if (!el || el.nodeType !== 1) return null;
      if (el.classList.contains('katex-strut') || el.classList.contains('mspace') || el.classList.contains('pstrut')) {
        return null;
      }
      // Find direct child `.msupsub` (or 1-level wrapper `.mord > .msupsub`)
      let supsub = null;
      let baseNodes = [];
      const kids = Array.from(el.childNodes || []).filter((c) => c.nodeType === 1);
      const directSupIdx = kids.findIndex((c) => c.classList && c.classList.contains('msupsub'));
      if (directSupIdx !== -1) {
        supsub = kids[directSupIdx];
        baseNodes = kids.slice(0, directSupIdx);
      }

      let sub = '';
      let sup = '';
      if (supsub) {
        const vt = supsub.querySelector && supsub.querySelector('.vlist-t');
        const isTwoRow = !!(vt && vt.classList && vt.classList.contains('vlist-t2'));
        const firstVlist = vt && vt.querySelector && vt.querySelector('.vlist-r > .vlist');
        if (firstVlist) {
          const rowEls = Array.from(firstVlist.childNodes || []).filter(
            (n) => n.nodeType === 1 && !n.classList.contains('vlist-s'),
          );
          if (isTwoRow) {
            if (rowEls.length >= 2) {
              sub = cleanKatexText(rowEls[0]);
              sup = cleanKatexText(rowEls[1]);
            } else if (rowEls.length === 1) {
              sub = cleanKatexText(rowEls[0]);
            }
          } else if (rowEls.length >= 1) {
            sup = cleanKatexText(rowEls[0]);
          }
        }
      }

      let baseStr = '';
      let accentHint = '';
      const accentEl = (el.classList.contains('katex-accent') || el.classList.contains('accent'))
        ? el
        : (baseNodes.length === 1 && (baseNodes[0].classList.contains('katex-accent') || baseNodes[0].classList.contains('accent'))
          ? baseNodes[0]
          : null);
      if (accentEl) {
        const vtAcc = getDirectChildElements(accentEl).find((c) => c.classList.contains('vlist-t'));
        const vrAcc = vtAcc && getDirectChildElements(vtAcc).find((c) => c.classList.contains('vlist-r'));
        const vlAcc = vrAcc && getDirectChildElements(vrAcc).find((c) => c.classList.contains('vlist'));
        if (vlAcc) {
          for (const row of getDirectChildElements(vlAcc)) {
            if (row.classList.contains('svg-align')) {
              accentHint = 'wide';
              continue;
            }
            for (const ch of getDirectChildElements(row)) {
              if (ch.classList.contains('pstrut')) continue;
              if (ch.classList.contains('accent-body')) {
                const ab = cleanKatexText(ch);
                if (ab.includes('~') || ab.includes('˜')) accentHint = '\u0303';
                else if (ab.includes('^') || ab.includes('ˆ')) accentHint = '\u0302';
                else if (ab.includes('¯') || ab.includes('ˉ')) accentHint = '\u0304';
                else if (ab.includes('˙') || ab.includes('.')) accentHint = '\u0307';
                else accentHint = 'wide';
              } else {
                baseStr += cleanKatexText(ch);
              }
            }
          }
        }
        if (accentHint && accentHint !== 'wide') {
          baseStr = baseStr + accentHint;
          accentHint = '';
        }
      } else if (supsub) {
        baseStr = baseNodes.map(retrieveUnitTextRecursive).join('');
      } else {
        baseStr = cleanKatexText(el);
      }
      sub = sub.replace(/\u2212/g, '-').replace(/\u2217/g, '*');
      sup = sup.replace(/\u2212/g, '-').replace(/\u2217/g, '*');

      // Check upright font status (.mathrm or .text, and no italic .mathnormal except Greek μ)
      const hasUpright = el.classList.contains('mathrm') ||
        el.classList.contains('text') ||
        !!(el.querySelector && el.querySelector('.mathrm, .text'));
      let hasItalicLatin = false;
      if (el.classList.contains('mathnormal') && /^[A-Za-z]$/.test(cleanKatexText(el))) {
        hasItalicLatin = true;
      } else if (el.querySelectorAll) {
        for (const mn of el.querySelectorAll('.mathnormal')) {
          // Ignore italic sub/superscripts when checking base uprightness only if inside msupsub
          if (supsub && supsub.contains(mn)) continue;
          if (/^[A-Za-z]$/.test(cleanKatexText(mn))) {
            hasItalicLatin = true;
            break;
          }
        }
      }

      return {
        base: baseStr,
        sub,
        sup,
        accentHint,
        isUpright: hasUpright && !hasItalicLatin,
        hasItalicLatin,
      };
    }

    function retrieveUnitTextRecursive(el) {
      if (!el || el.nodeType !== 1) return '';
      if (el.classList.contains('katex-strut') || el.classList.contains('pstrut') || el.classList.contains('vlist-s')) {
        return '';
      }
      if (el.classList.contains('mspace')) return '';
      const kids = Array.from(el.childNodes || []).filter((c) => c.nodeType === 1);
      const supIdx = kids.findIndex((c) => c.classList && c.classList.contains('msupsub'));
      if (supIdx !== -1) {
        const bText = kids.slice(0, supIdx).map(retrieveUnitTextRecursive).join('');
        const parts = extractAtomPartsFromKatexSpan(el);
        if (parts && parts.sub) return ''; // physical units never carry subscripts!
        if (parts && parts.sup === '∘' && !bText) return '°';
        return bText + (parts && parts.sup ? `^${parts.sup}` : '');
      }
      if (kids.length === 0) {
        return cleanKatexText(el);
      }
      return kids.map(retrieveUnitTextRecursive).join('');
    }

    function isUnitJoinerSpan(el) {
      if (!el || el.nodeType !== 1) return false;
      if (el.classList.contains('mspace')) return true;
      const t = cleanKatexText(el);
      return t === '/' || t === '⋅' || t === '·' || t === '(' || t === ')';
    }

    function isPotentialKatexUnitSpan(el) {
      if (!el || el.nodeType !== 1) return false;
      if (el.classList.contains('mspace')) return true;
      const t = cleanKatexText(el);
      if (t === '/' || t === '⋅' || t === '·' || t === '(' || t === ')') return true;
      if (t === 'μ' || t === 'Ω' || t === 'Å') return true;
      const parts = extractAtomPartsFromKatexSpan(el);
      if (!parts || parts.sub) return false;
      if (!parts.base && parts.sup === '∘') return true; // ^\circ before C
      return parts.isUpright;
    }

    function stitchCrossBaseKatexUnits(katexHtml) {
      // KaTeX splits `.katex-base` after `\cdot` (e.g. `110\ \mathrm{A}\cdot\mathrm{mm}^{-2}`).
      // Stitch adjacent `.katex-base` spans when the split falls inside an upright compound unit!
      const bases = Array.from(katexHtml.childNodes || []).filter(
        (n) => n.nodeType === 1 && n.classList && n.classList.contains('katex-base'),
      );
      for (let i = 0; i < bases.length - 1; i++) {
        const b1 = bases[i];
        const b2 = bases[i + 1];
        const c1 = Array.from(b1.childNodes || []).filter((n) => n.nodeType === 1 && !n.classList.contains('katex-strut'));
        const c2 = Array.from(b2.childNodes || []).filter((n) => n.nodeType === 1 && !n.classList.contains('katex-strut'));
        if (c1.length < 2 || c2.length < 1) continue;
        // Check if b1 ends with `[uprightUnit, optional mspace, mbin(⋅), optional mspace]`
        let idx = c1.length - 1;
        while (idx >= 0 && c1[idx].classList.contains('mspace')) idx--;
        if (idx < 1) continue;
        const opTxt = cleanKatexText(c1[idx]);
        if (opTxt !== '⋅' && opTxt !== '·' && opTxt !== '/') continue;
        let prevIdx = idx - 1;
        while (prevIdx >= 0 && c1[prevIdx].classList.contains('mspace')) prevIdx--;
        if (prevIdx < 0 || !isPotentialKatexUnitSpan(c1[prevIdx])) continue;
        if (!isPotentialKatexUnitSpan(c2[0]) || c2[0].classList.contains('mspace')) continue;

        // Move b2's non-strut children into b1 and remove b2
        for (const ch of Array.from(b2.childNodes || [])) {
          if (ch.nodeType === 1 && ch.classList.contains('katex-strut')) continue;
          b1.appendChild(ch);
        }
        b2.remove();
        bases.splice(i + 1, 1);
        i--;
      }
    }

    function getDirectChildElements(el) {
      return Array.from(el && el.childNodes ? el.childNodes : []).filter((n) => n.nodeType === 1);
    }

    function extractDirectFractionContainers(mfracEl) {
      // Walk strictly `.mfrac > .vlist-t > .vlist-r > .vlist > span` -> direct `.mord` or `.katex-sizing > .mord`
      // NEVER descend into `.msupsub` (prevents subscript `f` in `G_{f,Va}` from being mis-tagged!)
      const out = [];
      const vt = getDirectChildElements(mfracEl).find((c) => c.classList.contains('vlist-t'));
      if (!vt) return out;
      const vr = getDirectChildElements(vt).find((c) => c.classList.contains('vlist-r'));
      if (!vr) return out;
      const vlist = getDirectChildElements(vr).find((c) => c.classList.contains('vlist'));
      if (!vlist) return out;
      for (const row of getDirectChildElements(vlist)) {
        if (row.classList.contains('vlist-s')) continue;
        for (const ch of getDirectChildElements(row)) {
          if (ch.classList.contains('pstrut') || ch.classList.contains('frac-line')) continue;
          if (ch.classList.contains('mord')) {
            out.push(ch);
          } else if (ch.classList.contains('katex-sizing')) {
            const innerMord = getDirectChildElements(ch).find((g) => g.classList.contains('mord'));
            if (innerMord) out.push(innerMord);
          }
        }
      }
      return out;
    }

    function extractDirectUnderbraceBody(wrapperEl) {
      // Handles KaTeX 0.19 `.minner.munder`, `.mover`, `.op-limits` (`\underbrace`, `\overbrace`, `\underset`, `\overset`)
      const out = [];
      const vt = getDirectChildElements(wrapperEl).find((c) => c.classList.contains('vlist-t'));
      if (!vt) return out;
      const vr = getDirectChildElements(vt).find((c) => c.classList.contains('vlist-r'));
      if (!vr) return out;
      const vlist = getDirectChildElements(vr).find((c) => c.classList.contains('vlist'));
      if (!vlist) return out;
      for (const row of getDirectChildElements(vlist)) {
        if (row.classList.contains('vlist-s') || row.classList.contains('svg-align')) continue;
        for (const ch of getDirectChildElements(row)) {
          if (ch.classList.contains('pstrut') || ch.classList.contains('svg-align') || ch.classList.contains('katex-stretchy')) {
            continue;
          }
          if (ch.classList.contains('munder') || ch.classList.contains('mover') || ch.classList.contains('op-limits')) {
            out.push(...extractDirectUnderbraceBody(ch));
          } else if (ch.classList.contains('katex-sizing')) {
            const innerMord = getDirectChildElements(ch).find((g) => g.classList.contains('mord'));
            if (innerMord) out.push(innerMord);
          } else if (ch.classList.contains('mord') || ch.classList.contains('minner')) {
            if (getDirectChildElements(ch).some((g) => g.classList.contains('vlist-t'))) {
              out.push(...extractDirectUnderbraceBody(ch));
            } else {
              out.push(ch);
            }
          }
        }
      }
      return out;
    }

    function extractDirectSqrtBodies(sqrtEl) {
      const out = [];
      const vt = getDirectChildElements(sqrtEl).find((c) => c.classList.contains('vlist-t'));
      if (!vt) return out;
      const vr = getDirectChildElements(vt).find((c) => c.classList.contains('vlist-r'));
      if (!vr) return out;
      const vlist = getDirectChildElements(vr).find((c) => c.classList.contains('vlist'));
      if (!vlist) return out;
      for (const row of getDirectChildElements(vlist)) {
        if (row.classList.contains('vlist-s')) continue;
        for (const ch of getDirectChildElements(row)) {
          if (ch.classList.contains('pstrut') || ch.classList.contains('hide-tail')) {
            continue;
          }
          if (ch.classList.contains('mord')) {
            out.push(ch);
          }
        }
      }
      return out;
    }

    function decorateKatexAtomContainer(container, isWholeFormulaPureUnit, atOrder = null) {
      if (!container || container.nodeType !== 1) return;
      // Ironclad subscript/superscript guard: NEVER decorate atoms inside `.msupsub`!
      if (container.closest && container.closest('.msupsub')) return;

      const children = getDirectChildElements(container);
      let i = 0;
      while (i < children.length) {
        const el = children[i];
        if (
          el.classList.contains('katex-strut') ||
          el.classList.contains('mspace') ||
          el.classList.contains('msupsub') ||
          el.hasAttribute('data-agy-unit') ||
          el.hasAttribute('data-agy-sym')
        ) {
          i++;
          continue;
        }

        // 1A. Recurse into `\underbrace` / `\overbrace` / `\underset` (`.munder`, `.mover`, `.op-limits`) BEFORE plain `.minner`!
        const directMunder = (el.classList.contains('munder') || el.classList.contains('mover') || el.classList.contains('op-limits'))
          ? el
          : getDirectChildElements(el).find((c) => c.classList.contains('munder') || c.classList.contains('mover') || c.classList.contains('op-limits'));
        if (directMunder) {
          for (const ub of extractDirectUnderbraceBody(directMunder)) {
            decorateKatexAtomContainer(ub, false, atOrder);
          }
          i++;
          continue;
        }

        // 1B. Recurse into `\sqrt{...}` radicand
        if (el.classList.contains('sqrt')) {
          for (const sq of extractDirectSqrtBodies(el)) {
            decorateKatexAtomContainer(sq, false, atOrder);
          }
          i++;
          continue;
        }

        // 1C. Recurse into `\left(...\right)` / `\left[...\right]` (`.minner`)
        if (el.classList.contains('minner')) {
          decorateKatexAtomContainer(el, false, atOrder);
          i++;
          continue;
        }

        // 1D. Recurse into direct `.mfrac` numerator/denominator ONLY (zero `.msupsub` leakage!)
        const directMfrac = el.classList.contains('mfrac')
          ? el
          : getDirectChildElements(el).find((c) => c.classList.contains('mfrac'));
        if (directMfrac) {
          for (const fc of extractDirectFractionContainers(directMfrac)) {
            decorateKatexAtomContainer(fc, false, atOrder);
          }
          i++;
          continue;
        }

        // 1E. Recurse into nested grouping `<span class="mord">` containing `.minner` / `.mfrac` / `.sqrt` / `.munder` without `.msupsub`
        const elKids = getDirectChildElements(el);
        const hasDirectSupSub = elKids.some((c) => c.classList.contains('msupsub'));
        if (
          !hasDirectSupSub &&
          elKids.some((c) =>
            c.classList.contains('minner') ||
            c.classList.contains('mfrac') ||
            c.classList.contains('sqrt') ||
            c.classList.contains('munder') ||
            c.classList.contains('mover') ||
            c.classList.contains('op-limits'),
          )
        ) {
          decorateKatexAtomContainer(el, false, atOrder);
          i++;
          continue;
        }

        // 2. Greedy Maximal Contiguous Compound-Unit Run [i .. bestJ] -> ONE single DOM element!
        if (isPotentialKatexUnitSpan(el) && !isUnitJoinerSpan(el)) {
          let bestJ = -1;
          let bestUnitDef = null;
          let maxEnd = i;
          while (maxEnd < children.length && isPotentialKatexUnitSpan(children[maxEnd])) {
            maxEnd++;
          }
          for (let candEnd = maxEnd - 1; candEnd >= i; candEnd--) {
            if (isUnitJoinerSpan(children[candEnd]) && cleanKatexText(children[candEnd]) !== ')') {
              continue;
            }
            const slice = children.slice(i, candEnd + 1);
            const rawUnitStr = slice.map(retrieveUnitTextRecursive).join('');
            if (!rawUnitStr) continue;
            const uDef = resolveUnitDefinition(rawUnitStr);
            if (!uDef) continue;

            if (uDef.unitKey.length === 1) {
              let prevNonSpace = null;
              for (let p = i - 1; p >= 0; p--) {
                if (!children[p].classList.contains('mspace') && !children[p].classList.contains('katex-strut')) {
                  prevNonSpace = children[p];
                  break;
                }
              }
              const prevTxt = prevNonSpace ? cleanKatexText(prevNonSpace) : '';
              const afterNumber = /[0-9]$/.test(prevTxt);
              if (!afterNumber && !isWholeFormulaPureUnit) {
                continue;
              }
            }
            bestJ = candEnd;
            bestUnitDef = uDef;
            break;
          }

          if (bestJ !== -1 && bestUnitDef) {
            const titleStr = serializeDefinition({
              en: bestUnitDef.en,
              zh: bestUnitDef.zh,
              note: bestUnitDef.note || '',
            });
            if (bestJ === i) {
              el.setAttribute('data-agy-unit', bestUnitDef.display);
              el.setAttribute('data-agy-title', titleStr);
            } else {
              const wrapper = document.createElement('span');
              wrapper.className = 'mord agy-unit-merged';
              wrapper.setAttribute('data-agy-unit', bestUnitDef.display);
              wrapper.setAttribute('data-agy-title', titleStr);
              container.insertBefore(wrapper, el);
              for (let k = i; k <= bestJ; k++) {
                wrapper.appendChild(children[k]);
              }
            }
            stats.mergedUnitCount++;
            i = bestJ + 1;
            continue;
          }
        }

        // 3. Equation Symbol Detection (including \Delta + variable merge and sub/superscripted symbols)
        const curTxt = cleanKatexText(el);
        if ((curTxt === 'Δ' || curTxt === 'δ') && i + 1 < children.length) {
          const nextEl = children[i + 1];
          const nextParts = extractAtomPartsFromKatexSpan(nextEl);
          if (nextParts && nextParts.base && /^[A-Za-z\u0391-\u03c9]$/.test(nextParts.base)) {
            const mergedSym = curTxt + nextParts.base +
              (nextParts.sub ? `_${nextParts.sub}` : '') +
              (nextParts.sup ? `^${nextParts.sup}` : '');
            const symDef = lookupSymbolDefinition(mergedSym, atOrder);
            if (symDef) {
              const wrapSym = document.createElement('span');
              wrapSym.className = 'mord agy-sym-merged';
              wrapSym.setAttribute('data-agy-sym', mergedSym);
              if (atOrder !== null) wrapSym.setAttribute('data-agy-order', String(atOrder));
              wrapSym.setAttribute('data-agy-title', serializeSymbolDefinition(symDef));
              container.insertBefore(wrapSym, el);
              wrapSym.appendChild(el);
              wrapSym.appendChild(nextEl);
              stats.formulaSymbolCount++;
              i += 2;
              continue;
            }
          }
        }

        // Skip operators, delimiters, numbers, and partial derivative symbol ∂
        if (
          !el.classList.contains('mrel') &&
          !el.classList.contains('mbin') &&
          !el.classList.contains('mop') &&
          !el.classList.contains('mopen') &&
          !el.classList.contains('mclose') &&
          !el.classList.contains('mpunct') &&
          curTxt !== '∂' &&
          !/^[0-9.,]+$/.test(curTxt)
        ) {
          const parts = extractAtomPartsFromKatexSpan(el);
          if (parts && parts.base && /^[A-Za-z\u0391-\u03c9ℓℏ][\u0300-\u036f\u20d7]?$/.test(parts.base)) {
            const suffix = (parts.sub ? `_${parts.sub}` : '') + (parts.sup ? `^${parts.sup}` : '');
            const candidates = parts.accentHint === 'wide'
              ? [parts.base + '\u0303' + suffix, parts.base + '\u0302' + suffix, parts.base + suffix]
              : [parts.base + suffix];
            for (const candSym of candidates) {
              const symDef = lookupSymbolDefinition(candSym, atOrder);
              if (symDef) {
                el.setAttribute('data-agy-sym', candSym);
                if (atOrder !== null) el.setAttribute('data-agy-order', String(atOrder));
                el.setAttribute('data-agy-title', serializeSymbolDefinition(symDef));
                stats.formulaSymbolCount++;
                break;
              }
            }
          }
        }

        i++;
      }
    }

    function serializeSymbolDefinition(symDef) {
      if (!symDef) return '';
      const unitNote = symDef.unit ? `单位: ${symDef.unit}` : '';
      const combinedNote = [unitNote, symDef.note || ''].filter(Boolean).join(' · ');
      return [symDef.en || '', symDef.zh || '', combinedNote].filter(Boolean).join('｜');
    }

    const processedKatexGen = new WeakMap();

    function enhanceKatexElementsInRoot(root) {
      if (!root || !settings.enableFormulaHover) return;
      const katexList = root.querySelectorAll('.katex');
      for (const kEl of katexList) {
        if (processedKatexGen.get(kEl) === symbolGen) continue;
        const kHtml = kEl.querySelector('.katex-html');
        if (!kHtml) continue;
        // Resolve blockOrder from kEl or its closest block ancestor for section-scoped symbol lookup
        let atOrder = kEl.__agyBlockOrder ?? null;
        if (atOrder === null) {
          let anc = kEl.parentElement;
          while (anc && anc !== root) {
            if (anc.__agyBlockOrder !== undefined) {
              atOrder = anc.__agyBlockOrder;
              break;
            }
            anc = anc.parentElement;
          }
        }
        const rawTex = getKatexAnnotationTex(kEl);
        const pureUnitCheck = resolveUnitDefinition(cleanLatexFragmentToPlain(rawTex));
        if (!kHtml.hasAttribute('data-agy-stitched')) {
          stitchCrossBaseKatexUnits(kHtml);
          kHtml.setAttribute('data-agy-stitched', '1');
        }
        const bases = getDirectChildElements(kHtml).filter((c) => c.classList.contains('katex-base'));
        if (bases.length > 0) {
          for (const b of bases) {
            decorateKatexAtomContainer(b, !!pureUnitCheck, atOrder);
          }
        } else {
          decorateKatexAtomContainer(kHtml, !!pureUnitCheck, atOrder);
        }
        processedKatexGen.set(kEl, symbolGen);
      }
    }

    // -----------------------------------------------------------------------
    // Plain-Text Compound Unit Detector (Single DOM Node per Unit!)
    // -----------------------------------------------------------------------

    // Matches:
    //   1) Explicit compound units anywhere at clean word boundaries: `A/mm^2`, `A/mm²`, `mol/(m^2·s)`, `W/(m·K)`, `ppm/s`, `kJ/mol`, `°C`, `μm`, `mm^2`, `mm²`, `eV`, `GPa`, `MPa`, `s^-1`, `s⁻¹`
    //   2) Short single units ONLY right after a number: `33 A`, `1.8 s`, `5 ms`, `130–530 ppm`, `300 K`
    const PLAIN_COMPOUND_UNIT_RE =
      /(?:[A-Za-zμΩÅ]+\s*\/\s*(?:\([A-Za-zμΩÅ0-9^·⋅\-+⁰¹²³⁴⁵⁶⁷⁸⁹⁻\s]+\)|[A-Za-zμΩÅ]+(?:\^[+-]?\d+|[⁰¹²³⁴⁵⁶⁷⁸⁹⁻]+)?))|(?:[A-Za-zμΩÅ]+(?:\^[+-]?\d+|[⁰¹²³⁴⁵⁶⁷⁸⁹⁻]+)(?:[·⋅][A-Za-zμΩÅ]+(?:\^[+-]?\d+|[⁰¹²³⁴⁵⁶⁷⁸⁹⁻]+))*)|(?:°C|[nmμkMG]eV|[kMG]Pa|μm|nm|Å|ppm|ppb)/g;
    const PLAIN_NUMBER_SHORT_UNIT_RE =
      /(?:^|[^\w.])(\d+(?:\.\d+)?)\s*(mA|A|mV|kV|V|kW|W|kJ|J|kN|N|fs|ps|ns|μs|ms|min|s|h|K|mm|cm|m|kg|g|mol|Hz|dpi|cps)(?=$|[^A-Za-z0-9_/^⁰¹²³⁴⁵⁶⁷⁸⁹⁻])/g;

    function findPlainTextUnits(text, occupiedRanges) {
      if (!settings.enableFormulaHover || text.length < 2) return [];
      const results = [];

      PLAIN_COMPOUND_UNIT_RE.lastIndex = 0;
      let m;
      while ((m = PLAIN_COMPOUND_UNIT_RE.exec(text)) !== null) {
        const raw = m[0];
        const start = m.index;
        const end = start + raw.length;
        if (!isCleanTokenBoundary(text, start, end)) continue;
        if (occupiedRanges.some((r) => start < r.end && end > r.start)) continue;
        // Skip file paths like `api/actions` or `src/app`
        if (prevCharIsPathLike(text, start, end)) continue;
        const uDef = resolveUnitDefinition(raw);
        if (!uDef) continue;
        results.push({
          start,
          end,
          unitDisplay: uDef.display,
          rawOriginal: raw,
          def: { en: uDef.en, zh: uDef.zh, note: uDef.note || '' },
          kind: 'unit',
        });
      }

      PLAIN_NUMBER_SHORT_UNIT_RE.lastIndex = 0;
      while ((m = PLAIN_NUMBER_SHORT_UNIT_RE.exec(text)) !== null) {
        const unitTok = m[2];
        const end = m.index + m[0].length;
        const start = end - unitTok.length;
        if (occupiedRanges.some((r) => start < r.end && end > r.start)) continue;
        if (results.some((r) => start < r.end && end > r.start)) continue;
        const uDef = resolveUnitDefinition(unitTok);
        if (!uDef) continue;
        results.push({
          start,
          end,
          unitDisplay: uDef.display,
          rawOriginal: unitTok,
          def: { en: uDef.en, zh: uDef.zh, note: uDef.note || '' },
          kind: 'unit',
        });
      }

      return results;
    }

    function prevCharIsPathLike(text, start, end) {
      const prev = start > 0 ? text[start - 1] : '';
      const next = end < text.length ? text[end] : '';
      return prev === '/' || next === '/';
    }

    // -----------------------------------------------------------------------
    // Abbreviation Glossary Indexing & Session Reuse
    // -----------------------------------------------------------------------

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

      if (raw.includes('｜') || raw.includes('|')) {
        const parts = raw.split(/[｜|]/).map((s) => s.trim()).filter(Boolean);
        let en = '';
        let zh = '';
        let note = '';
        for (const p of parts) {
          if (!en && /[A-Za-z]{2,}/.test(p) && !/[\u4e00-\u9fff]/.test(p) && !p.startsWith('单位:')) {
            en = p;
          } else if (!zh && /[\u4e00-\u9fff]/.test(p) && !p.startsWith('单位:')) {
            zh = p;
          } else if (!note) {
            note = p;
          } else {
            note += ' · ' + p;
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

      let cleaned = raw;
      const leadRe = new RegExp('^' + escapeRe(abbr) + '\\s*[,，:：—\\-–]\\s*', 'i');
      cleaned = cleaned.replace(leadRe, '').trim();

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
      }, 100);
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
      symbolGen++;
      syncRootDatasetAttributes();
    }

    async function persistSettingsPatch(patch) {
      settings = Object.assign({}, settings, patch);
      rebuildIndexes(true);
      symbolGen++;
      syncRootDatasetAttributes();
      refreshExistingChipsMutedState();
      try {
        if (globalThis.__agyAbbrHoverBridge && typeof globalThis.__agyAbbrHoverBridge.saveSettings === 'function') {
          const saved = await globalThis.__agyAbbrHoverBridge.saveSettings(patch);
          if (saved && typeof saved === 'object' && saved.settings) {
            settings = Object.assign({}, DEFAULT_SETTINGS, saved.settings);
            rebuildIndexes(true);
            symbolGen++;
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
      document.documentElement.setAttribute('data-agy-formula-enabled', settings.enableFormulaHover !== false ? '1' : '0');
      document.documentElement.setAttribute('data-agy-abbr-underline', settings.showUnderline !== false ? '1' : '0');
    }

    // -----------------------------------------------------------------------
    // Styles & SVG Vector Icons (visual-cognitive-declutter compliant)
    // -----------------------------------------------------------------------

    const ICONS = {
      mute: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2 2l12 12"/><path d="M6.5 6.6a2 2 0 0 0 2.9 2.9"/><path d="M3.6 4.7C2.4 5.7 1.5 7 1.5 8c0 0 2.5 4.5 6.5 4.5 1.3 0 2.4-.4 3.4-1"/><path d="M8 3.5c4 0 6.5 4.5 6.5 4.5-.5.9-1.2 1.9-2.1 2.7"/></svg>',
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
        /* Prose abbreviations & plain-text merged units */
        html[data-agy-abbr-enabled="1"] [data-markdown-root] span[abbr],
        html[data-agy-abbr-enabled="1"] [data-markdown-root] [data-agy-abbr],
        html[data-agy-abbr-enabled="1"][data-agy-formula-enabled="1"] [data-markdown-root] [data-agy-prose-unit] {
          border-bottom: none !important;
          text-decoration: underline dotted color-mix(in srgb, var(--foreground, currentColor) 38%, transparent) !important;
          text-underline-offset: 3px !important;
          text-decoration-thickness: 1.15px !important;
          border-radius: 4px;
          cursor: help !important;
          transition: background-color 100ms ease, text-decoration-color 100ms ease;
        }
        html[data-agy-abbr-enabled="1"][data-agy-abbr-underline="0"] [data-markdown-root] span[abbr],
        html[data-agy-abbr-enabled="1"][data-agy-abbr-underline="0"] [data-markdown-root] [data-agy-abbr],
        html[data-agy-abbr-enabled="1"][data-agy-abbr-underline="0"] [data-markdown-root] [data-agy-prose-unit] {
          text-decoration: none !important;
        }
        html[data-agy-abbr-enabled="1"] [data-markdown-root] span[abbr]:hover,
        html[data-agy-abbr-enabled="1"] [data-markdown-root] [data-agy-abbr]:hover,
        html[data-agy-abbr-enabled="1"][data-agy-formula-enabled="1"] [data-markdown-root] [data-agy-prose-unit]:hover,
        html[data-agy-abbr-enabled="1"] [data-markdown-root] .agy-abbr-active:not(.katex *) {
          background-color: color-mix(in srgb, var(--primary, #3b82f6) 14%, transparent);
          text-decoration: underline dotted var(--primary, #3b82f6) !important;
        }
        /* KaTeX Equation Symbols & Merged Units: whisper-subtle zero-layout-shift cue when underline enabled; unified highlight box on hover */
        html[data-agy-abbr-enabled="1"][data-agy-formula-enabled="1"] [data-markdown-root] .katex [data-agy-sym],
        html[data-agy-abbr-enabled="1"][data-agy-formula-enabled="1"] [data-markdown-root] .katex [data-agy-unit] {
          border-radius: 3px;
          cursor: help !important;
          box-shadow: inset 0 -1px 0 color-mix(in srgb, var(--primary, #3b82f6) 36%, transparent);
          transition: background-color 95ms ease, box-shadow 95ms ease;
        }
        html[data-agy-abbr-enabled="1"][data-agy-abbr-underline="0"] [data-markdown-root] .katex [data-agy-sym],
        html[data-agy-abbr-enabled="1"][data-agy-abbr-underline="0"] [data-markdown-root] .katex [data-agy-unit] {
          box-shadow: none;
        }
        html[data-agy-abbr-enabled="1"][data-agy-formula-enabled="1"] [data-markdown-root] .katex [data-agy-sym]:hover,
        html[data-agy-abbr-enabled="1"][data-agy-formula-enabled="1"] [data-markdown-root] .katex [data-agy-unit]:hover,
        html[data-agy-abbr-enabled="1"][data-agy-formula-enabled="1"] [data-markdown-root] .katex .agy-abbr-active {
          background-color: color-mix(in srgb, var(--primary, #3b82f6) 20%, transparent);
          box-shadow: 0 0 0 1px color-mix(in srgb, var(--primary, #3b82f6) 42%, transparent);
        }
        html[data-agy-abbr-enabled="1"] [data-markdown-root] span[abbr][data-agy-muted="1"],
        html[data-agy-abbr-enabled="1"] [data-markdown-root] [data-agy-abbr][data-agy-muted="1"],
        html[data-agy-formula-enabled="0"] [data-markdown-root] [data-agy-prose-unit],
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
          width: min(510px, 100%);
          max-height: min(82vh, 640px);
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
          gap: 11px;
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
          max-height: 120px;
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
    // Prose DOM Enhancement Engine (Explicit + Folding + Reuse + Merged Units)
    // -----------------------------------------------------------------------

    const processedTextGen = new WeakMap();
    const injectedAbbrSpans = new WeakSet();
    const injectedTrailingText = new WeakSet();
    const hostTextToInjected = new WeakMap();
    const hostTextExpectedData = new WeakMap();
    const settleTimers = new WeakMap();

    function isInsideSkippedProseContext(node) {
      const el = node && node.nodeType === 1 ? node : node && node.parentElement;
      if (!el || typeof el.closest !== 'function') return true;
      if (el.closest(SKIP_PROSE_ANCESTOR_SELECTOR)) return true;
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
        if (b.hasAttribute('data-agy-abbr') || isInsideSkippedProseContext(b) || b.closest(HEADING_SELECTOR)) {
          continue;
        }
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
              hostTextExpectedData.set(b.firstChild, abbr);
              b.firstChild.data = abbr;
              if (isMutedAbbr(abbr)) b.setAttribute('data-agy-muted', '1');
              rememberSessionDefinition(def);
              stats.foldedCount++;
              continue;
            }
          }
        }

        const abbrCand = b.textContent ? b.textContent.trim() : '';
        if (!isLikelyAcronymToken(abbrCand)) continue;
        const next = b.nextSibling;
        if (!next || next.nodeType !== 3 || !next.data) continue;
        const mParen = /^(\s*[（(]([^（）()\r\n]{5,130})[）)])/.exec(next.data);
        if (mParen && isValidInlineExpansionBody(abbrCand, mParen[2])) {
          const def = parseRawDefinition(abbrCand, mParen[2]);
          if (def && (def.en || def.zh)) {
            const prefixRemoved = mParen[1];
            const nextTrimmed = next.data.slice(prefixRemoved.length);
            hostTextExpectedData.set(next, nextTrimmed);
            next.data = nextTrimmed;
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

      // Pattern C: Chinese-term before parenthesized bilingual/English acronym:
      //   e.g. "雷诺输运定理（RTT, Reynolds Transport Theorem）" -> keeps "雷诺输运定理（", folds "RTT, Reynolds Transport Theorem" -> "RTT"
      //   e.g. "修正置换固溶体模型（modified substitutional solution model，mSSM）" -> folds inner text -> "mSSM"
      const zhPrefixParenRe = /([\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff\-·]{1,18})([（(])([^（）()\r\n]{6,130})([）)])/g;
      while ((m = zhPrefixParenRe.exec(text)) !== null) {
        const innerStart = m.index + m[1].length + m[2].length;
        const innerEnd = innerStart + m[3].length;
        if (matches.some((x) => innerStart < x.end && innerEnd > x.start)) continue;
        const zhRaw = m[1].replace(/^(?:基于|采用|结合|引入|对应|称为|即|的|与|和|及|在|由|按|以|其|该)/, '').trim();
        const inner = m[3].trim();
        if (!zhRaw || zhRaw.length < 2) continue;

        let abbr = '';
        let en = '';
        let note = '';
        // Sub-pattern C1: "RTT, Reynolds Transport Theorem" or "FAST, Field-Assisted Sintering Technique，..."
        const c1 = /^(?:\d+%\s+)?([A-Za-z][A-Za-z0-9-]{1,15})\s*[,，]\s*([A-Za-z][A-Za-z0-9\s\-/'&.+]{3,80})(?:[,，;；]\s*([\s\S]+))?$/.exec(inner);
        if (c1 && isLikelyAcronymToken(c1[1]) && /[A-Za-z]{2,}\s+[A-Za-z]{2,}/.test(c1[2])) {
          abbr = c1[1];
          en = c1[2].trim();
          note = (c1[3] || '').trim();
        } else {
          // Sub-pattern C2: "modified substitutional solution model，mSSM"
          const c2 = /^([A-Za-z][A-Za-z0-9\s\-/'&.+]{4,80}?)\s*[,，]\s*([A-Za-z][A-Za-z0-9-]{1,15})$/.exec(inner);
          if (c2 && isLikelyAcronymToken(c2[2]) && /[A-Za-z]{2,}\s+[A-Za-z]{2,}/.test(c2[1])) {
            abbr = c2[2];
            en = c2[1].trim();
          }
        }
        if (abbr && en) {
          const dictEntry = lookupGlossary(abbr);
          const def = {
            abbr,
            en: en || (dictEntry ? dictEntry.en : ''),
            zh: zhRaw || (dictEntry ? dictEntry.zh : ''),
            note: note || (dictEntry ? dictEntry.note || '' : ''),
          };
          rememberSessionDefinition(def);
          matches.push({
            start: innerStart,
            end: innerEnd,
            abbr,
            def,
            rawOriginal: m[3],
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

    function createProseTokenSpan(spec) {
      const span = document.createElement('span');
      span.setAttribute('data-agy-injected', '1');
      if (spec.kind === 'unit') {
        span.setAttribute('data-agy-unit', spec.unitDisplay);
        span.setAttribute('data-agy-prose-unit', '1');
        span.setAttribute('data-agy-title', serializeDefinition(spec.def));
        span.textContent = spec.rawOriginal;
      } else {
        span.setAttribute('data-agy-abbr', spec.abbr);
        span.setAttribute('data-agy-title', serializeDefinition(spec.def));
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
      }
      injectedAbbrSpans.add(span);
      return span;
    }

    function enhanceTextNode(textNode) {
      if (!textNode || textNode.nodeType !== 3) return;
      const combinedGen = glossaryGen * 10000 + symbolGen;
      if (processedTextGen.get(textNode) === combinedGen) return;
      const text = textNode.data;
      if (!text || text.length < 2 || !/[A-Za-zμΩÅ°]/.test(text)) {
        processedTextGen.set(textNode, combinedGen);
        return;
      }
      const parent = textNode.parentNode;
      if (!parent || isInsideSkippedProseContext(parent)) return;
      if (parent.closest && parent.closest(HEADING_SELECTOR)) return;
      if (
        parent.hasAttribute &&
        (parent.hasAttribute('abbr') ||
          parent.hasAttribute('data-agy-abbr') ||
          parent.hasAttribute('data-agy-unit'))
      ) {
        return;
      }

      // Priority order: 1) Inline expansions to fold -> 2) Merged compound/numeric units -> 3) Bare glossary abbreviations
      // Notice compound units run BEFORE bare glossary abbreviations so `33 A` or `A/mm^2` or `352 °C` merges as ONE unit DOM node!
      const folds = findFoldableExpansionsInText(text);
      const units = findPlainTextUnits(text, folds);
      const occupied = folds.concat(units);
      const autos = findBareGlossaryTokensInSegment(text, 0, occupied);
      const all = occupied.concat(autos).sort((a, b) => a.start - b.start);
      if (all.length === 0) {
        processedTextGen.set(textNode, combinedGen);
        return;
      }

      // React-Fiber-safe in-place prefix + sibling insertion
      const anchorNext = textNode.nextSibling;
      const newPrefix = text.slice(0, all[0].start);
      hostTextExpectedData.set(textNode, newPrefix);
      textNode.data = newPrefix;
      processedTextGen.set(textNode, combinedGen);

      const created = [];
      let cursor = all[0].start;
      for (let i = 0; i < all.length; i++) {
        const item = all[i];
        if (item.start > cursor) {
          const mid = document.createTextNode(text.slice(cursor, item.start));
          injectedTrailingText.add(mid);
          processedTextGen.set(mid, combinedGen);
          parent.insertBefore(mid, anchorNext);
          created.push(mid);
        }
        const chip = createProseTokenSpan(item);
        parent.insertBefore(chip, anchorNext);
        created.push(chip);
        if (item.kind === 'fold') stats.foldedCount++;
        else if (item.kind === 'unit') stats.mergedUnitCount++;
        else stats.reusedAutoCount++;
        cursor = item.end;
      }
      if (cursor < text.length) {
        const tail = document.createTextNode(text.slice(cursor));
        injectedTrailingText.add(tail);
        processedTextGen.set(tail, combinedGen);
        parent.insertBefore(tail, anchorNext);
        created.push(tail);
      }
      const existingList = hostTextToInjected.get(textNode);
      if (existingList) existingList.push(...created);
      else hostTextToInjected.set(textNode, created);
    }

    function enhanceSettledMarkdownRoot(root) {
      if (!root || root.nodeType !== 1 || settings.enabled === false) return;
      // 1. Hydrate explicit span[abbr] elements immediately
      const explicitEls = root.querySelectorAll('span[abbr], [data-agy-abbr]:not([data-agy-injected])');
      for (const el of explicitEls) {
        hydrateExplicitElement(el);
      }
      // 2. Harvest formula symbol definitions from natural prose BEFORE decorating KaTeX
      const learnedNewSymbols = harvestFormulaDefinitionsFromRoot(root);
      // 3. Fold bold inline expansions
      foldBoldElementsInRoot(root);
      // 4. Decorate KaTeX equations (single-DOM compound units + formula symbols)
      enhanceKatexElementsInRoot(root);
      if (learnedNewSymbols) {
        scheduleSessionReuseRescan();
      }
      // 5. Walk plain prose text nodes (skipping .katex, code, pre, etc.)
      const combinedGen = glossaryGen * 10000 + symbolGen;
      const walker = document.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
      const textNodes = [];
      let cur;
      while ((cur = walker.nextNode())) {
        if (processedTextGen.get(cur) !== combinedGen) {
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
          if (textTarget.nodeType === 3) {
            hostTextExpectedData.set(textTarget, abbr);
            textTarget.data = abbr;
          } else {
            textTarget.textContent = abbr;
          }
          targetEl.removeAttribute('data-agy-unfolded');
        } else {
          if (textTarget.nodeType === 3) {
            hostTextExpectedData.set(textTarget, orig);
            textTarget.data = orig;
          } else {
            textTarget.textContent = orig;
          }
          targetEl.setAttribute('data-agy-unfolded', '1');
        }
      } else if (mode === 'sibling') {
        const sib = targetEl.__agyFoldedSiblingText;
        if (sib && sib.nodeType === 3) {
          if (expanded) {
            if (sib.data.startsWith(orig)) {
              const nextVal = sib.data.slice(orig.length);
              hostTextExpectedData.set(sib, nextVal);
              sib.data = nextVal;
            }
            targetEl.removeAttribute('data-agy-unfolded');
          } else {
            const nextVal = orig + sib.data;
            hostTextExpectedData.set(sib, nextVal);
            sib.data = nextVal;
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
      const isFormulaItem = target.hasAttribute('data-agy-sym') || target.hasAttribute('data-agy-unit');
      if (isFormulaItem && settings.enableFormulaHover === false) return;

      if (!isFormulaItem) {
        hydrateExplicitElement(target);
      }
      const symKey = target.getAttribute('data-agy-sym') || '';
      const unitKey = target.getAttribute('data-agy-unit') || '';
      const abbrKey = normalizeKey(target.getAttribute('data-agy-abbr') || target.getAttribute('abbr') || '');
      const headerToken = symKey || unitKey || abbrKey || normalizeKey(target.textContent || '');
      if (!headerToken) return;
      if (abbrKey && isMutedAbbr(abbrKey)) return;

      let def = null;
      if (symKey) {
        const orderAttr = target.getAttribute('data-agy-order');
        const atOrder = orderAttr !== null ? parseInt(orderAttr, 10) : null;
        const latestSym = lookupSymbolDefinition(symKey, Number.isFinite(atOrder) ? atOrder : null);
        if (latestSym) {
          const rawSer = serializeSymbolDefinition(latestSym);
          def = parseRawDefinition(symKey, rawSer);
        }
      }
      if (!def) {
        const rawTitle = target.getAttribute('data-agy-title') || target.getAttribute('title') || '';
        def = parseRawDefinition(headerToken, rawTitle) || (abbrKey ? lookupGlossary(abbrKey) : null);
      }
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
      termEl.textContent = headerToken;
      head.appendChild(termEl);

      const actions = document.createElement('div');
      actions.className = 'agy-abbr-actions';

      // 1. Copy button
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'agy-abbr-icon-btn';
      copyBtn.innerHTML = ICONS.copy;
      copyBtn.title = '复制释义';
      copyBtn.setAttribute('aria-label', '复制释义');
      copyBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const copyStr = [headerToken, [def.en, def.zh, def.note].filter(Boolean).join(' · ')].filter(Boolean).join(': ');
        try {
          void navigator.clipboard.writeText(copyStr);
        } catch {}
        copyBtn.innerHTML = ICONS.copied;
        setTimeout(() => {
          if (copyBtn.isConnected) copyBtn.innerHTML = ICONS.copy;
        }, 900);
      });
      actions.appendChild(copyBtn);

      // 2. Unfold original prose button (only on folded prose expansions)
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

      // 3. Mute word button (for prose abbreviations)
      if (abbrKey) {
        const muteBtn = document.createElement('button');
        muteBtn.type = 'button';
        muteBtn.className = 'agy-abbr-icon-btn';
        muteBtn.innerHTML = ICONS.mute;
        muteBtn.title = '暂停此缩写的悬浮提示';
        muteBtn.setAttribute('aria-label', '暂停此缩写的悬浮提示');
        muteBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const upper = abbrKey.toUpperCase();
          const nextList = Array.from(new Set([...mutedSet, upper])).sort();
          void persistSettingsPatch({ mutedAbbreviations: nextList });
          closeHoverCard();
        });
        actions.appendChild(muteBtn);
      }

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

    function findHoverTarget(node) {
      if (!node || node.nodeType !== 1 || typeof node.closest !== 'function') return null;
      const selector = settings.enableFormulaHover !== false
        ? '[data-markdown-root] [data-agy-unit], [data-markdown-root] [data-agy-sym], [data-markdown-root] span[abbr], [data-markdown-root] [data-agy-abbr]'
        : '[data-markdown-root] span[abbr], [data-markdown-root] [data-agy-abbr]';
      return node.closest(selector) || null;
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
      titleSpan.textContent = '缩写与公式符号悬浮设置';
      header.appendChild(titleSpan);

      const headRight = document.createElement('div');
      headRight.className = 'agy-abbr-actions';

      const helpIcon = document.createElement('span');
      helpIcon.className = 'agy-abbr-icon-btn';
      helpIcon.innerHTML = ICONS.help;
      helpIcon.title = '鼠标移到缩写、公式符号或复合单位上即可查看释义 · Esc 关闭';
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
      body.appendChild(makeCheckboxRow('启用公式符号与合并复合单位悬浮定义（如 A/mm² 合并为单节点）', settings.enableFormulaHover !== false, (val) => {
        void persistSettingsPatch({ enableFormulaHover: val });
      }));
      body.appendChild(makeCheckboxRow('显示正文缩写底部淡虚线提示（关闭后悬停依然弹窗）', settings.showUnderline !== false, (val) => {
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
          : '已暂停悬浮的缩写（无，当前所有缩写与公式符号均可悬停查看）';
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
        const target = findHoverTarget(ev.target);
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
        const fromTarget = findHoverTarget(ev.target);
        if (!fromTarget) return;
        const rel = ev.relatedTarget;
        if (rel && cardEl && (rel === cardEl || cardEl.contains(rel))) return;
        if (rel && fromTarget.contains(rel)) return;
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
            // CRITICAL: Ignore self-triggered characterData notifications from our own in-place prefix/fold edits!
            if (hostTextExpectedData.has(tn) && tn.data === hostTextExpectedData.get(tn)) {
              continue;
            }
            if (hostTextToInjected.has(tn)) {
              const oldSibs = hostTextToInjected.get(tn) || [];
              for (const s of oldSibs) {
                if (s && s.parentNode) s.parentNode.removeChild(s);
              }
              hostTextToInjected.delete(tn);
              hostTextExpectedData.delete(tn);
              processedTextGen.delete(tn);
            }
            const r = tn.parentElement && tn.parentElement.closest && tn.parentElement.closest('[data-markdown-root]');
            if (r) dirtyRoots.add(r);
          } else if (m.type === 'childList') {
            const el = m.target && m.target.nodeType === 1 ? m.target : null;
            if (!el) continue;
            if (
              el.classList &&
              (el.classList.contains('agy-abbr-card') ||
                el.classList.contains('agy-abbr-modal-backdrop') ||
                el.classList.contains('agy-unit-merged') ||
                el.classList.contains('agy-sym-merged'))
            ) {
              continue;
            }
            const enclosingRoot = el.closest && el.closest('[data-markdown-root]');
            if (enclosingRoot) {
              let onlyOurs = m.addedNodes.length > 0;
              for (const n of m.addedNodes) {
                const isOurMerged = n.nodeType === 1 && n.classList &&
                  (n.classList.contains('agy-unit-merged') || n.classList.contains('agy-sym-merged'));
                if (!injectedAbbrSpans.has(n) && !injectedTrailingText.has(n) && !isOurMerged) {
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
      version: '1.3.0',
      getStatus: () => ({
        enabled: settings.enabled !== false,
        enableFormulaHover: settings.enableFormulaHover !== false,
        settings: JSON.parse(JSON.stringify(settings)),
        glossarySize: mergedGlossary.size,
        mutedCount: mutedSet.size,
        sessionLearnedAbbrCount: sessionGlossary.size,
        sessionLearnedSymbolCount: sessionSymbols.size,
        sessionSymbols: Object.fromEntries(sessionSymbols.entries()),
        stats: { ...stats },
      }),
      enhanceRoot: enhanceSettledMarkdownRoot,
      scanAll: () => scanAllMarkdownRoots(0),
      openSettings: openSettingsModal,
      closeCard: closeHoverCard,
      parseDefinition: parseRawDefinition,
      resolveUnit: resolveUnitDefinition,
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
    enableFormulaHover: true,
    foldInlineExpansions: true,
    autoHighlightGlossary: true,
    showUnderline: true,
    hoverDelayMs: 35,
    mutedAbbreviations: [],
    customGlossary: {},
    customSymbols: {},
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
        if (typeof patch.enableFormulaHover === 'boolean') next.enableFormulaHover = patch.enableFormulaHover;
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
        if (patch.customSymbols && typeof patch.customSymbols === 'object' && !Array.isArray(patch.customSymbols)) {
            next.customSymbols = patch.customSymbols;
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

#!/usr/bin/env node
/**
 * CLI manager for `abbr-hover` settings, bilingual abbreviation glossary, and formula symbols.
 * Changes take effect immediately without restarting Antigravity.
 *
 * Commands:
 *   node abbr-ctl.mjs status
 *   node abbr-ctl.mjs add-term --abbr <ABBR> --en "<English>" --zh "<中文>" [--note "<说明>"]
 *   node abbr-ctl.mjs remove-term <ABBR>
 *   node abbr-ctl.mjs add-symbol --sym "<C_V>" --zh "<中文含义>" [--en "<English>"] [--unit "<mol/m³>"]
 *   node abbr-ctl.mjs mute <ABBR...>
 *   node abbr-ctl.mjs unmute <ABBR...>
 *   node abbr-ctl.mjs set [--enabled true|false] [--formula true|false] [--underline true|false] [--fold true|false] [--auto true|false]
 */

import fs from 'node:fs';
import { getGlossaryPath, getSettingsPath } from './patch-asar.mjs';

function readJson(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch {}
  return fallback;
}

function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

function parseFlags(args) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) {
      const key = args[i].slice(2);
      const val = args[i + 1] && !args[i + 1].startsWith('--') ? args[++i] : 'true';
      flags[key] = val;
    } else {
      rest.push(args[i]);
    }
  }
  return { flags, rest };
}

const argv = process.argv.slice(2);
const cmd = argv[0] || 'status';
const { flags, rest } = parseFlags(argv.slice(1));

const settingsPath = getSettingsPath();
const glossaryPath = getGlossaryPath();
const settings = readJson(settingsPath, {
  enabled: true,
  enableFormulaHover: true,
  foldInlineExpansions: true,
  autoHighlightGlossary: true,
  showUnderline: true,
  hoverDelayMs: 35,
  mutedAbbreviations: [],
  customGlossary: {},
  customSymbols: {},
});

if (cmd === 'status' || cmd === 'list') {
  const muted = Array.isArray(settings.mutedAbbreviations) ? settings.mutedAbbreviations : [];
  console.log(JSON.stringify({
    enabled: settings.enabled !== false,
    enableFormulaHover: settings.enableFormulaHover !== false,
    showUnderline: settings.showUnderline !== false,
    foldInlineExpansions: settings.foldInlineExpansions !== false,
    autoHighlightGlossary: settings.autoHighlightGlossary !== false,
    builtinGlossaryCount: Object.keys(readJson(glossaryPath, {})).length,
    customGlossaryCount: Object.keys(settings.customGlossary || {}).length,
    customSymbolsCount: Object.keys(settings.customSymbols || {}).length,
    mutedCount: muted.length,
    mutedAbbreviations: muted,
  }, null, 2));
} else if (cmd === 'mute') {
  if (rest.length === 0) {
    console.error('Usage: node abbr-ctl.mjs mute <ABBR...>');
    process.exit(1);
  }
  const set = new Set((settings.mutedAbbreviations || []).map((s) => String(s).trim().toUpperCase()));
  for (const tok of rest) {
    const clean = tok.trim().toUpperCase();
    if (clean) set.add(clean);
  }
  settings.mutedAbbreviations = Array.from(set).sort();
  writeJsonAtomic(settingsPath, settings);
  console.log(JSON.stringify({ ok: true, muted: rest, totalMuted: settings.mutedAbbreviations.length }, null, 2));
} else if (cmd === 'unmute') {
  if (rest.length === 0) {
    console.error('Usage: node abbr-ctl.mjs unmute <ABBR...>');
    process.exit(1);
  }
  const remove = new Set(rest.map((s) => s.trim().toUpperCase()));
  settings.mutedAbbreviations = (settings.mutedAbbreviations || [])
    .map((s) => String(s).trim().toUpperCase())
    .filter((s) => s && !remove.has(s))
    .sort();
  writeJsonAtomic(settingsPath, settings);
  console.log(JSON.stringify({ ok: true, unmuted: Array.from(remove), totalMuted: settings.mutedAbbreviations.length }, null, 2));
} else if (cmd === 'add-term') {
  const abbr = (flags.abbr || rest[0] || '').trim();
  const en = (flags.en || '').trim();
  const zh = (flags.zh || '').trim();
  const note = (flags.note || '').trim();
  if (!abbr || (!en && !zh)) {
    console.error('Usage: node abbr-ctl.mjs add-term --abbr <ABBR> --en "<English>" --zh "<中文>" [--note "<说明>"]');
    process.exit(1);
  }
  settings.customGlossary = settings.customGlossary || {};
  settings.customGlossary[abbr] = note ? { en, zh, note } : { en, zh };
  writeJsonAtomic(settingsPath, settings);
  console.log(JSON.stringify({ ok: true, abbr, entry: settings.customGlossary[abbr] }, null, 2));
} else if (cmd === 'add-symbol') {
  const sym = (flags.sym || rest[0] || '').trim();
  const en = (flags.en || '').trim();
  const zh = (flags.zh || '').trim();
  const unit = (flags.unit || '').trim();
  const note = (flags.note || '').trim();
  if (!sym || (!en && !zh)) {
    console.error('Usage: node abbr-ctl.mjs add-symbol --sym "<C_V>" --zh "<中文含义>" [--en "<English>"] [--unit "<mol/m³>"]');
    process.exit(1);
  }
  settings.customSymbols = settings.customSymbols || {};
  settings.customSymbols[sym] = { ...(en ? { en } : {}), ...(zh ? { zh } : {}), ...(unit ? { unit } : {}), ...(note ? { note } : {}) };
  writeJsonAtomic(settingsPath, settings);
  console.log(JSON.stringify({ ok: true, sym, entry: settings.customSymbols[sym] }, null, 2));
} else if (cmd === 'remove-term') {
  const abbr = (flags.abbr || rest[0] || '').trim();
  if (!abbr) {
    console.error('Usage: node abbr-ctl.mjs remove-term <ABBR>');
    process.exit(1);
  }
  if (settings.customGlossary && abbr in settings.customGlossary) {
    delete settings.customGlossary[abbr];
    writeJsonAtomic(settingsPath, settings);
    console.log(JSON.stringify({ ok: true, removed: abbr }, null, 2));
  } else {
    console.log(JSON.stringify({ ok: false, reason: 'not_found_in_custom_glossary', abbr }, null, 2));
  }
} else if (cmd === 'set') {
  if (flags.enabled !== undefined) settings.enabled = flags.enabled === 'true';
  if (flags.formula !== undefined) settings.enableFormulaHover = flags.formula === 'true';
  if (flags.underline !== undefined) settings.showUnderline = flags.underline === 'true';
  if (flags.fold !== undefined) settings.foldInlineExpansions = flags.fold === 'true';
  if (flags.auto !== undefined) settings.autoHighlightGlossary = flags.auto === 'true';
  if (flags.delay !== undefined && Number.isFinite(Number(flags.delay))) {
    settings.hoverDelayMs = Math.max(0, Math.min(1000, Math.round(Number(flags.delay))));
  }
  writeJsonAtomic(settingsPath, settings);
  console.log(JSON.stringify({ ok: true, settings }, null, 2));
} else {
  console.error(`Unknown command: ${cmd}`);
  process.exit(1);
}

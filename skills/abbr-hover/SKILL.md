---
name: abbr-hover
description: >-
  Manage the Antigravity Abbreviation Hover plugin: check or re-apply the Hub
  renderer hover-card patch after Antigravity updates, add/override bilingual
  glossary definitions, or toggle resting underline visibility while keeping all
  abbreviations hoverable across long conversations.
---

# Abbreviation Hover (`abbr-hover`)

Replaces verbose inline bilingual abbreviation expansions in Antigravity conversations (such as `PDF, Portable Document Format，便携式文档格式` or `COM（Component Object Model，组件对象模型）`) with compact, reusable interactive abbreviation objects. Every occurrence of every abbreviation across the entire conversation is directly hoverable so long contexts remain self-contained without scrolling back to earlier paragraphs.

## Components

1. **Prompt Rule (`rules/AGENTS.md`)**:
   - Eliminates inline full-name expansion in visible prose.
   - Renders **every prose occurrence of all abbreviations** (both first mention and all subsequent mentions, covering domain terms and general acronyms alike) as a `rehype-sanitize`-compatible hover object:
     `<span abbr="PFZ" title="Precipitate-Free Zone｜晶界无析出带｜晶界两侧溶质耗尽或空位湮灭形成的无析出物区域" style="border-bottom:1px dotted;cursor:help">PFZ</span>`

2. **Hub Renderer Enhancer (`scripts/patch-asar.mjs`)**:
   - Coexists non-destructively with sibling `app.asar` plugins (`mute-remote-sound`) via isolated `__AGY_ABBR_HOVER_START__..END` markers.
   - Displays an instant (`35 ms`) theme-adaptive floating hover card showing the abbreviation badge, English full name, standard Chinese term, and concise domain note, plus vector-icon actions (copy bilingual full name, unfold historical inline prose, mute individual word, or open settings).
   - Automatically folds historical inline expansions (`ABBR（English Full Name，中文全称）` and `ABBR, English Full Name，中文全称`) and reuses both the 170+ term built-in glossary and session-learned definitions across **all** earlier and later bare occurrences in the conversation.

## CLI Commands

Run from PowerShell:

```powershell
# 1. Check ASAR patch status, coexistence status, and glossary count
node "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\patch-asar.mjs" status

# 2. Add or override a custom bilingual abbreviation entry (takes effect live)
node "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\abbr-ctl.mjs" add-term --abbr "DPA4C" --en "Deep Potential with Attention (4-Component)" --zh "四组元注意力深度势能模型"

# 3. Toggle resting dotted underline while keeping hover popups active everywhere
node "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\abbr-ctl.mjs" set --underline true

# 4. Install or re-apply renderer patch (e.g. after an Antigravity app update)
node "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\patch-asar.mjs" install

# 5. Close Antigravity, apply patch (or -Uninstall), and relaunch
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\apply-and-restart.ps1"

# 6. Run automated verification suite (ASAR integrity, coexistence, folding & reuse)
node "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\test-patch.mjs"
```

## Runtime Inspection & Settings

- Click the sliders icon on any abbreviation hover card to open the settings and custom glossary drawer (no global keyboard shortcut is bound, avoiding hotkey conflicts with screenshot tools).
- Inspect status in DevTools console: `window.__AGY_ABBR_HOVER__.getStatus()`

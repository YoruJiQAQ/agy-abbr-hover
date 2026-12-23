---
name: abbr-hover
description: >-
  Manage the Antigravity Abbreviation & Formula Hover plugin: check or re-apply
  the Hub renderer hover-card patch after Antigravity updates, toggle optional
  equation symbol and merged compound-unit hover cards (e.g. single-DOM A/mm²),
  or add custom bilingual glossary and symbol definitions.
---

# Abbreviation & Formula Hover (`abbr-hover`)

Replaces verbose inline bilingual abbreviation expansions in Antigravity conversations with compact, reusable `35 ms` hover objects across all scroll positions, and optionally turns mathematical symbols (`$C_V$`, `$J_V^{\mathrm{lat}}$`, `$\tau_{\mathrm{rec}}$`) and merged compound physical units (`A/mm²`, `mol/(m²·s)`, `eV`, `352 °C`) into single-DOM hover targets with zero extra markup burden on the AI model.

## Components

1. **Ultra-Minimal Agent Rule (`rules/AGENTS.md`)**:
   - Keeps AI reasoning completely unencumbered: no inline full-name clutter, no repetitive HTML tags, and pure standard LaTeX math (`$...$` / `$$...$$`).
   - Only rare/uncommon abbreviations get a 1-time `<span abbr="PALS" title="Positron Annihilation Lifetime Spectroscopy｜正电子湮灭寿命谱">PALS</span>`; all 270+ built-in terms, repeated mentions, equation symbols, and units are wired automatically by the renderer.

2. **Hub Renderer Enhancer (`scripts/patch-asar.mjs`)**:
   - **Prose Abbreviations**: Retroactively folds historical `ABBR (English, 中文)` / `ABBR, English, 中文` prose and attaches `35 ms` hover cards to every occurrence.
   - **Optional Formula Symbols & Single-DOM Merged Units (`enableFormulaHover`)**:
     - Harvests symbol meanings & units directly from natural prose (`其中 $C_V$ 为实际空位体积摩尔浓度 ($\mathrm{mol/m^3}$)`, `临界电流密度 $J_c \approx 110\ \mathrm{A/mm^2}$`, conditional aliases `若...，则 $k_{\mathrm{eff}} = k_m$`) and lights up each symbol across display and inline equations on hover.
     - Merges compound physical units (`\mathrm{A/mm^2}`, `\mathrm{A}/\mathrm{mm}^2`, `\mathrm{A}\cdot\mathrm{mm}^{-2}`, `\mathrm{mol/(m^2\cdot s)}`, `50\ \mu\mathrm{m}`, `352\ ^\circ\mathrm{C}`, and plain-text `A/mm^2` / `ppm/s`) into **one single DOM node**.

## CLI Commands

Run from PowerShell:

```powershell
# 1. Check ASAR patch status, coexistence status, and settings
node "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\patch-asar.mjs" status

# 2. Toggle optional formula symbol & merged-unit hover on or off (live, no restart)
node "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\abbr-ctl.mjs" set --formula true

# 3. Add custom glossary or formula symbol entries
node "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\abbr-ctl.mjs" add-term --abbr "DPA4C" --en "Deep Potential with Attention (4-Component)" --zh "四组元注意力深度势能模型"
node "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\abbr-ctl.mjs" add-symbol --sym "J_V^lat" --zh "晶格参考系下的空位通量" --unit "mol/(m²·s)"

# 4. Close Antigravity, apply patch (or -Uninstall), and relaunch
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\apply-and-restart.ps1"

# 5. Run automated verification suite (DOM folding, real KaTeX symbol/unit merging & ASAR coexistence)
node "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\test-patch.mjs"
```

# Reusable Abbreviation Hover Objects Convention

To keep prose visually concise while ensuring the user can inspect any abbreviation immediately at any scroll position in long conversations (without hunting back through earlier messages):

1. **Zero Inline Full-Name Expansion in Prose**
   - Never print parenthetical or comma-separated bilingual expansions inline in sentences (e.g., never write `PDF, Portable Document Format，便携式文档格式` or `COM（Component Object Model，组件对象模型）`). Keep the visible sentence text strictly to the concise abbreviation itself.

2. **Reuse Hover Objects on Every Prose Abbreviation Occurrence**
   - Render **every prose occurrence of all abbreviations** (both specialized domain/scientific/engineering abbreviations and general IT/file/protocol abbreviations, on first appearance **and** on all subsequent occurrences) as a hoverable inline `<span>` object:
     - Domain term with concise physical/technical meaning:
       `<span abbr="PFZ" title="Precipitate-Free Zone｜晶界无析出带｜晶界两侧溶质耗尽或空位湮灭形成的无析出物区域" style="border-bottom:1px dotted;cursor:help">PFZ</span>`
     - Standard format/system/general acronym:
       `<span abbr="COM" title="Component Object Model｜组件对象模型" style="border-bottom:1px dotted;cursor:help">COM</span>`
   - Reuse the exact same `<span abbr="..." title="..." style="border-bottom:1px dotted;cursor:help">ABBR</span>` object whenever the abbreviation appears again in prose so every paragraph is self-contained on mouse hover.
   - Format `title` as `English Full Name｜中文标准全称` (plus optional `｜简要物理或技术含义` for specialized terms). Never put unescaped `"` inside `title`.

3. **Safe Syntax Boundaries**
   - Never insert HTML `<span>` tags inside Markdown backtick code spans (`` `...` ``), fenced code blocks (` ``` `), Mermaid diagrams, LaTeX math (`$...$` / `$$...$$`), Markdown link targets `[...]`, or heading lines (`#`–`######`).
   - Mathematical variables, subscripts/superscripts, and physical units in equations (such as $R_c$ vs. $r_c$, $D_0$, $Q$) are formula symbols rather than text acronyms: continue defining mathematical symbols and units explicitly around equations.

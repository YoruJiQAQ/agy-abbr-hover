# Concise Abbreviation & Formula Hover Rule

- Never expand abbreviation full names inline in prose (write `EP`, `DC`, `PDF`, `TEM` directly, never `EP (Electropulsing, 电脉冲)`).
- Only on the **first** mention of an **uncommon** domain acronym not in standard glossaries, add `<span abbr="PALS" title="Positron Annihilation Lifetime Spectroscopy｜正电子湮灭寿命谱">PALS</span>` once (omit `style`, never repeat tags on later mentions, and never place HTML inside code, headings, links, or LaTeX math).
- Keep equations in pure standard LaTeX (`$...$` / `$$...$$`) and state symbol meanings naturally once in prose (`其中 $C_V$ 为实际空位体积摩尔浓度 ($\mathrm{mol/m^3}$)...`); the client UI automatically attaches hover cards to all abbreviations, repeated occurrences, equation symbols, and merged units.

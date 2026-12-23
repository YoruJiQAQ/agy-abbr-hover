<div align="center">
  <img src="assets/logo.svg" width="84" height="84" alt="abbr-hover logo" />
  <h1>agy-abbr-hover</h1>
  <p><strong>Antigravity 会话缩写、公式符号与合并复合单位悬浮插件</strong> — 极简智能体规则零推理干扰，全会话任意位置鼠标移入即看全称、符号物理量与复合单位</p>
  <p>
    <a href="#安装与启用">安装与启用</a> ·
    <a href="#核心特性">核心特性</a> ·
    <a href="#命令行与自定义词库">命令行与开关</a> ·
    <a href="#english-quick-start">English</a> ·
    <a href="LICENSE">MIT License</a>
  </p>
</div>

<p align="center">
  <img src="assets/demo.gif" width="860" alt="agy-abbr-hover 缩写、公式符号与合并复合单位悬浮演示动图" />
</p>

---

## 解决什么问题？

在科研与工程长对话中，缩写和公式符号往往面临三重痛点：

| 痛点 | 传统做法的弊端 | `agy-abbr-hover` 的方案 |
| :--- | :--- | :--- |
| **正文缩写刷屏 vs. 长对话遗忘** | 每次内联展开 `COM（Component Object Model，组件对象模型）` 占满视觉；若只展开首次，第 50 轮对话又找不到前文定义。 | 正文仅显示缩写本身（旧消息长串自动折叠）；**首次与后续所有位置均自动复用 `35 ms` 悬浮卡片**，滚到任意位置悬停即看。 |
| **复杂公式符号与复合单位碎片化** | 偏微分方程与后续定量段落中符号（如 $J_V^{\mathrm{lat}}$、$\tau_{\mathrm{rec}}$、$E_m^i$）众多；复合单位如 `A/mm²` 在 DOM 中被拆成 `A`、`/`、`mm`、`²` 零散节点。 | **可选开启公式符号与合并单位悬浮**：自动从自然上下文（`其中 $C_V$ 为...`、`临界电流密度 $J_c \approx 110\ \mathrm{A/mm^2}$`）提取符号定义与单位；**将 `A/mm²`、`mol/(m²·s)`、`50 μm`、`352 °C` 等复合单位合并为单个 DOM 节点**整体高亮并给出单位换算。 |
| **繁琐提示词影响模型智能** | 强迫智能体在每个词与公式周围输出复杂 HTML 标签，既浪费 Token 又干扰数学推导。 | **三行极简输出规则**：模型只需按正常教科书标准书写纯正 LaTeX 公式与自然语句，仅对罕见新缩写首次加一次最简 `<span abbr="..." title="...">`，其余全部由前端渲染层自动完成。 |

---

## 核心特性

1. **极简智能体规则（零推理干扰）**
   - `rules/AGENTS.md` 仅 3 条极简约定：不要求内联展开全称、不刷屏重复 HTML 属性、严禁在公式或代码块中掺入标签，确保大模型保持 100% 原生数学推导与写作能力。
2. **可选的公式符号与单节点合并单位悬浮（`enableFormulaHover`）**
   - **自然上下文符号提取**：自动识别 `其中 $C_V$ 为实际空位体积摩尔浓度 ($\mathrm{mol/m^3}$)`、同位语 `临界电流密度 $J_c \approx 110\ \mathrm{A/mm^2}$` 及条件别名 `若仅考虑位错攀移湮灭，则 $k_{\mathrm{eff}} = k_m$`，无需回翻即可在任意独立公式或行内公式中悬停查看物理含义与单位。
   - **复合单位单 DOM 合并**：无论是 KaTeX 中的 `\mathrm{A/mm^2}`、`\text{A/mm}^2`、`\mathrm{A}/\mathrm{mm}^2`、`\mathrm{A}\cdot\mathrm{mm}^{-2}`、`\mathrm{mol/(m^2\cdot s)}`、`50\ \mu\mathrm{m}`、`352\ ^\circ\mathrm{C}`，还是纯文本中的 `110 A/mm^2`、`1363 A/mm²`、`0.6 ppm/s`，均自动缝合并包裹为**唯一一个整体 DOM 节点**，内置 80+ 常用单位与 SI 词头自动组合解析器。
   - **静态零干扰排版**：公式内部平时不加任何下划线（避免与分式线和上下标碰撞），仅在鼠标移入符号或复合单位时显示柔和圆角高亮框；该功能可在设置弹窗或命令行中随时一键开启或关闭。
3. **全会话缩写复用与历史消息自动折叠**
   - 内置 `275+` 双语科研与工程词条（材料表征、相变与原子模拟、正电子湮灭谱学、基因组学、系统工程及常用文件协议），会话中新出现的缩写自动向前后所有段落传播复用。
   - 自动将旧消息中的括号/逗号中英文长串收起为紧凑缩写对象（不吞吃后续中文），卡片上支持一键原位展开原文。
4. **零全局热键冲突 & 无后台常驻进程 & 多补丁无损共存**
   - 不占用 `Ctrl+Alt+A` 等易与微信/系统截图冲突的全局快捷键，点击任意悬浮卡片右上角的设置图标即可打开配置面板。
   - 纯前端渲染层钩子 + `mtime` 缓存的 Electron `IPC` 配置同步，`0 MB` 后台常驻进程；采用独立标记块 `/* __AGY_ABBR_HOVER_START__ */ ... /* __AGY_ABBR_HOVER_END__ */` 与全量 `1,194` 文件 `SHA-256` 块校验，与 `mute-remote-sound` 等其他本地插件无损共存。

---

## 安装与启用

### 1. 克隆到 Antigravity 全局插件目录

**Windows (PowerShell)：**

```powershell
git clone https://github.com/YoruJiQAQ/agy-abbr-hover.git "$env:USERPROFILE\.gemini\config\plugins\abbr-hover"
```

**macOS / Linux：**

```bash
git clone https://github.com/YoruJiQAQ/agy-abbr-hover.git ~/.gemini/config/plugins/abbr-hover
```

### 2. 应用渲染层悬浮卡片补丁

- **Windows 一键关闭客户端、注入补丁并自动重启：**

  ```powershell
  powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\apply-and-restart.ps1"
  ```

- **macOS / Linux（先完全退出 Antigravity 客户端，再执行）：**

  ```bash
  node ~/.gemini/config/plugins/abbr-hover/scripts/patch-asar.mjs install
  ```

> **提示**：客户端大版本更新覆盖 `app.asar` 后，重新执行一次上述命令即可恢复增强悬浮卡片。

### 3. 卸载渲染层补丁

卸载仅移除本插件自身标记块，完整保留其他本地插件补丁：

```powershell
# Windows
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\apply-and-restart.ps1" -Uninstall

# macOS / Linux（退出客户端后执行）
node ~/.gemini/config/plugins/abbr-hover/scripts/patch-asar.mjs uninstall
```

---

## 命令行与自定义词库

除点击任意悬浮卡片右上角的设置图标进行可视化开关外，也可通过命令行实时调整配置（无需重启客户端立即生效）：

```powershell
# 查看补丁状态、公式悬浮开关与词库统计
node "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\patch-asar.mjs" status

# 开启或关闭可选的“公式符号与合并复合单位悬浮”（实时生效）
node "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\abbr-ctl.mjs" set --formula true
node "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\abbr-ctl.mjs" set --formula false

# 新增或覆盖自定义缩写词条 / 公式符号释义
node "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\abbr-ctl.mjs" add-term --abbr "DPA4C" --en "Deep Potential with Attention (4-Component)" --zh "四组元注意力深度势能模型"
node "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\abbr-ctl.mjs" add-symbol --sym "J_V^lat" --zh "晶格参考系下的空位通量" --unit "mol/(m²·s)"

# 隐藏正文缩写底部淡虚线（关闭虚线后悬停依然弹窗）
node "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\abbr-ctl.mjs" set --underline false

# 运行自动化测试套件（含真实 KaTeX 偏微分方程符号与 6 种复合单位单节点合并校验）
node "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\test-patch.mjs"
```

---

## 目录结构

```text
abbr-hover/
├── plugin.json                  # Antigravity 插件清单
├── glossary.json                # 内置 275+ 科研/工程/通用双语缩写词典
├── settings.json                # 实时配置文件（含 enableFormulaHover 开关、自定义词条与符号）
├── assets/
│   ├── logo.svg                 # 插件矢量图标
│   └── demo.gif                 # 真实 KaTeX 渲染的缩写、公式符号与单节点复合单位演示动图
├── rules/
│   └── AGENTS.md                # 三行极简无干扰智能体输出规则
├── skills/
│   └── abbr-hover/SKILL.md      # 供 Antigravity 智能体调用的管理技能说明
└── scripts/
    ├── patch-asar.mjs           # ASAR 解包/注入/SHA-256 块校验 + 缩写与公式单节点合并渲染引擎
    ├── abbr-ctl.mjs             # 缩写、公式开关与自定义符号命令行配置工具
    ├── apply-and-restart.ps1    # Windows 一键应用/卸载并重启脚本
    └── test-patch.mjs           # DOM 折叠、真实 KaTeX 符号/复合单位合并与多补丁共存测试套件
```

---

## English Quick Start

**`agy-abbr-hover`** is a local plugin for **Google Antigravity** that keeps technical conversations visually clean and self-contained at every scroll depth without encumbering model reasoning:

- **Ultra-minimal agent rule**: No inline full-name clutter and no repetitive HTML tags—models write natural prose and pure standard LaTeX math at full reasoning capacity.
- **Reusable abbreviation hover cards**: Retroactively folds verbose inline expansions in older messages and makes every occurrence of `275+` built-in + session-learned acronyms hoverable in `35 ms`.
- **Optional Formula Symbol & Single-DOM Merged Unit Hover (`enableFormulaHover`)**: Automatically harvests symbol meanings from surrounding textbook prose (`where $C_V$ is...`, `$J_c \approx 110\ \mathrm{A/mm^2}$`) and merges compound units (`A/mm²`, `mol/(m²·s)`, `50 μm`, `352 °C`) into **one unified DOM element** across both KaTeX and plain text.

```bash
git clone https://github.com/YoruJiQAQ/agy-abbr-hover.git ~/.gemini/config/plugins/abbr-hover
node ~/.gemini/config/plugins/abbr-hover/scripts/patch-asar.mjs install
node ~/.gemini/config/plugins/abbr-hover/scripts/test-patch.mjs
```

---

## License

Released under the [MIT License](LICENSE).

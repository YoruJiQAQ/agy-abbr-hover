<div align="center">
  <img src="assets/logo.svg" width="84" height="84" alt="abbr-hover logo" />
  <h1>agy-abbr-hover</h1>
  <p><strong>Antigravity 会话缩写悬浮对象插件</strong> — 告别占满正文的括号中英文重复展开，全会话任意位置鼠标移入即看全称</p>
  <p>
    <a href="#安装与启用">安装与启用</a> ·
    <a href="#核心特性">核心特性</a> ·
    <a href="#命令行与自定义词库">自定义词库</a> ·
    <a href="#english-quick-start">English</a> ·
    <a href="LICENSE">MIT License</a>
  </p>
</div>

<p align="center">
  <img src="assets/demo.gif" width="860" alt="agy-abbr-hover 功能演示动图" />
</p>

---

## 解决什么问题？

在科研与工程长对话中，如果要求模型解释缩写，传统提示词往往会把整段正文撑满重复的中英文括号说明；而如果只允许“首次出现展开”，对话进行到第 40–50 轮时又必须来回翻找前文：

| 模式 | 正文视觉效果与长上下文体验 |
| :--- | :--- |
| **传统正文展开** | `在所有带页码预览条（PDF, Portable Document Format，便携式文档格式多页滚轮预览列；PPT, PowerPoint 演示文稿；多页 TIFF, Tagged Image File Format，标签图像文件格式）中通过 COM（Component Object Model，组件对象模型）接口跳转……` —— **视觉信息严重拥挤，已知缩写也反复刷屏**。 |
| **`agy-abbr-hover`** | `在所有带页码预览条（PDF 多页滚轮预览列；PPT 幻灯片预览列；多页 TIFF）中通过 COM 接口跳转……` —— **正文中仅保留干净的缩写本身，首次与后续每一次出现均复用悬浮对象，滚到任何位置鼠标移上去立即显示中英文全称与释义**。 |

---

## 核心特性

1. **全会话处处复用（长上下文无需回翻）**
   - 内置 `rules/AGENTS.md` 规则使模型在输出时将每一处正文缩写编码为原生兼容 `rehype-sanitize` 的紧凑悬浮对象（即使未打客户端补丁或通过移动端网页查看，也能保留原生悬停提示）。
   - 会话中任意位置首次出现的新专业缩写，渲染层会自动提取并同步给当前会话**此前与后续所有段落**中的同名纯文本缩写。
2. **历史对话冗长展开自动折叠**
   - 自动识别旧消息中形如 `COM（Component Object Model，组件对象模型）` 或 `PDF, Portable Document Format，便携式文档格式` 的内联展开并收起为紧凑缩写对象，精确识别中文边界（不吞吃后续中文词语），且支持在悬浮卡片上一键原位展开/收起。
3. **`35 ms` 零延迟主题自适应悬浮卡片（零全局热键冲突）**
   - 消除浏览器原生 `title` 约 `800 ms` 的迟滞，自动适配深色/浅色主题。
   - 不绑定 `Ctrl+Alt+A` 等易与微信/系统截图冲突的全局快捷键；所有操作（复制中英文全称、原位展开原文、单独暂停某词提示、打开设置弹窗）均通过卡片右上角矢量图标触发。
4. **内置 `270+` 双语专业与通用词库**
   - 开箱覆盖材料科学与电子显微表征（`PFZ`、`HAADF-STEM`、`HRTEM`、`SAED`、`EBSD`、`GIXRD`、`APT` 等）、热力学与原子尺度模拟（`CALPHAD`、`DFT`、`CI-NEB`、`KMC`、`DPA`、`MLIP` 等）、生物信息与基因组学（`LOEUF`、`pLI`、`eQTL`、`AVI`、`VCF` 等）以及系统工程与常用文件协议缩写。
   - 严格避开代码块（`` `code` `` / `<pre>`）、标题、链接域名（`.com`）、命令行参数（`--com`）、英文单词子串（`COMMAND`）与 LaTeX 公式。
5. **无后台常驻进程 & 多补丁无损共存**
   - 纯渲染层轻量钩子 + Electron `IPC` 按文件修改时间缓存读写 `settings.json`，`0 MB` 额外后台常驻进程开销。
   - 采用独立标记块 `/* __AGY_ABBR_HOVER_START__ */ ... /* __AGY_ABBR_HOVER_END__ */` 并内置全量文件 `SHA-256` 块完整性校验，与 `mute-remote-sound` 等其他本地 `app.asar` 插件安装、升级或卸载互不干扰。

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

> 克隆完成后，Antigravity 语言服务器会自动发现该插件并立即激活 `rules/AGENTS.md` 缩写对象输出规则（无需重启即可生效）。

### 2. 应用 `35 ms` 渲染层悬浮卡片与历史折叠补丁

- **Windows 一键关闭客户端、注入补丁并自动重启：**

  ```powershell
  powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\apply-and-restart.ps1"
  ```

- **macOS / Linux（先完全退出 Antigravity 客户端，再执行）：**

  ```bash
  node ~/.gemini/config/plugins/abbr-hover/scripts/patch-asar.mjs install
  ```

> **提示**：当 Antigravity 客户端版本更新覆盖了 `app.asar` 后，重新执行一次上述命令即可恢复增强悬浮卡片。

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

除了点击任意缩写悬浮卡片右上角的设置图标在界面内直接添加词条外，也可以通过命令行实时修改配置（无需重启客户端立即生效）：

```powershell
# 查看补丁状态、共存插件状态与词库数量
node "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\patch-asar.mjs" status

# 新增或覆盖自定义双语缩写词条
node "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\abbr-ctl.mjs" add-term --abbr "DPA4C" --en "Deep Potential with Attention (4-Component)" --zh "四组元注意力深度势能模型" --note "多组元合金预训练原子间势"

# 隐藏正文缩写底部的淡虚线提示（关闭虚线后鼠标移上去依然正常弹出悬浮卡片）
node "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\abbr-ctl.mjs" set --underline false

# 单独暂停或恢复某个缩写的悬浮弹窗
node "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\abbr-ctl.mjs" mute OK
node "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\abbr-ctl.mjs" unmute OK

# 运行自动化回归与 ASAR 完整性校验测试套件
node "$env:USERPROFILE\.gemini\config\plugins\abbr-hover\scripts\test-patch.mjs"
```

---

## 目录结构

```text
abbr-hover/
├── plugin.json                  # Antigravity 插件清单
├── glossary.json                # 内置 270+ 科研/工程/通用双语缩写词典
├── settings.json                # 用户实时配置文件（自定义词条、虚线开关、暂停列表）
├── assets/
│   ├── logo.svg                 # 插件矢量图标
│   └── demo.gif                 # 真实渲染功能演示动图
├── rules/
│   └── AGENTS.md                # 全会话缩写悬浮对象复用规则（启用插件即自动注入）
├── skills/
│   └── abbr-hover/SKILL.md      # 供 Antigravity 智能体自动调用的管理技能说明
└── scripts/
    ├── patch-asar.mjs           # 零外部依赖 ASAR 解包/注入/SHA-256 块校验工具
    ├── abbr-ctl.mjs             # 词库与开关命令行配置工具
    ├── apply-and-restart.ps1    # Windows 一键应用/卸载并重启脚本
    └── test-patch.mjs           # DOM 折叠、React 节点不变式与多补丁共存测试套件
```

---

## English Quick Start

**`agy-abbr-hover`** is a local plugin for **Google Antigravity** that replaces repetitive inline abbreviation expansions (e.g., `COM (Component Object Model, 组件对象模型)`) with compact, reusable hover objects across the entire conversation:

- **Self-contained at any scroll depth**: Every occurrence of every abbreviation in prose is hoverable—no scrolling back through 50+ messages to find where an acronym was first defined.
- **Retroactive folding**: Automatically collapses verbose parenthetical/comma expansions in older messages while preserving React Fiber `HostText` parent invariants and skipping `<code>`, `<pre>`, URLs, CLI flags, and LaTeX math.
- **Zero background daemons & hotkey-conflict-free**: Lightweight Electron renderer hook + `mtime`-cached IPC config sync, coexisting non-destructively with sibling `app.asar` patches.

```bash
# 1. Clone into Antigravity's global plugins directory
git clone https://github.com/YoruJiQAQ/agy-abbr-hover.git ~/.gemini/config/plugins/abbr-hover

# 2. Close Antigravity, apply the renderer hover-card patch, and relaunch
node ~/.gemini/config/plugins/abbr-hover/scripts/patch-asar.mjs install

# 3. Verify integrity & run test suite
node ~/.gemini/config/plugins/abbr-hover/scripts/test-patch.mjs
```

---

## License

Released under the [MIT License](LICENSE).

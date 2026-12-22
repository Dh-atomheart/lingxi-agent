# 01 · 交互与视觉设计规范（融合样板 C + D）

> 面向角色：产品、设计、前端样式开发。
> 风格基调：**极简高对比工具感**（Linear / Raycast / Magpie 取向），明暗双主题，本地打包字体，零 Emoji，零紫蓝渐变，零霓虹发光。

---

## 1. 布局骨架与空间几何

### 1.1 全局导航（6 个一级入口）

原 15 个平铺入口收敛为 6 个主导航，所有旧 `#hash` 路由 100% 兼容并归入二级分组条（`.lx-subnav`）：

| 一级导航 | 默认 Hash | 归入的二级路由 |
|---|---|---|
| 对话（Chat） | `#chat` | —（默认首屏） |
| 运行与观测（Observability） | `#observability` | `#overview`、`#gateway`、`#loop`、`#graph` |
| 评测（Evals） | `#evals` | `#compare/models`、`#compare/memory`、`#judgment` |
| 记忆（Memory） | `#memory` | — |
| 工具（Tools） | `#tools` | `#connections` |
| 设置（Settings） | `#settings` | `#models`、`#database` |

> 顺序约束：`Observability` 必须紧邻在 `Evals` 之前，以满足 `evals/deterministic/test_observability.py` 既有断言。

### 1.2 两种布局模式

- **对话模式（`body.mode-chat`，默认 `#chat`）**
  - 左栏 `#nav`：`224px`（折叠后 `58px` 仅显示图标与首字母 `data-short`），顶部放置 `Ctrl+K` 搜索触发条。
  - 中栏 `#dock`：自适应占据主区域，内部对话流与输入框水平居中，最大宽度 `780px`；底部输入框下方展示精简快捷键提示（`Ctrl+K` 命令、`Ctrl+I` 透视、`Ctrl+Shift+L` 快速唤起）。
  - 右栏 `#lx-inspector`：`320px`，可折叠（偏好写入 `localStorage.lxInspectorClosed`），展示当前回合实时链路微图、上下文占用（字符口径）、会话指标与最近工具耗时。
- **工程/管理模式（`body:not(.mode-chat)`）**
  - 左栏 `#nav` 保持一致。
  - 中栏 `<main>` 承载 `#lx-subnav` 与 `#view`。
  - 右栏 `#dock` 恢复为可拖拽/可折叠的伴随对话栏。

### 1.3 样板 C：全局命令面板（`Ctrl+K`）

- 居中浮层，宽度 `min(620px, calc(100vw - 32px))`，圆角 `10px`，1px 强边框 `--lx-border-strong`，遮罩 `--lx-bg-scrim`。
- 顶部单行输入 + 右侧 `Esc` 键帽提示；列表按四组分隔：
  1. 快捷操作（新建对话、展开/收起透视栏、切换主题、切换中/英）
  2. 前往视图（全部 6 主入口 + `#overview` 与观测子页直达）
  3. 切换模型（仅列出已启用且已 pin 模型）
  4. 最近会话（最多 6 条，标示当前打开项）
- 底部固定快捷键栏：`↑↓` 选择、`↵` 执行、`Esc` 关闭。

### 1.4 样板 D：运行与观测 Hero（`#observability` 顶部）

三段式高对比信息层次（置于 `obsWindowBar` / `obsCards` 上方）：
1. **Live Routing Flow 通栏卡片**：4 个 DOM 节点卡（`Gateway` → `Loop: LLM #n ⇄ Tools` → `Memory gate` → `Provider / Model`），由位于节点间隙的 CSS 连接线串联（随网格自适应，不再使用固定坐标的覆盖 SVG）；运行态连接线与箭头脉冲，右上角诚实状态胶囊（`Live · <run_id>` 或 `Idle`）。
2. **中层双栏（1:1 或 3:2）**：
   - 左：**上下文窗口分布**（默认按比例 Treemap 瓦片图，右上角可切换 `瓦片 / 400格`，模式写入 localStorage），粗分 5 层（`system`、`tools`、`memory`、`results`、`chat`），显式标注 `Estimated · chars` 或 `Counted · N tok`。
   - 右：**跨请求上下文趋势**（简洁 SVG 折线，未知点断线不画 0；若有显式 `trim` 记录，底部标注 `-N chars trimmed (<reason>)`）。
3. **底层瀑布流**：复用既有 `obsTurns` / `obsWaterfall`，在 LLM 行补充显示真实 `ttft_ms`（当后端回报非 `null` 时）。

---

## 2. 视觉令牌规范（`--lx-*` 扩展层）

所有新增视觉值统一定义在 `lingxi/ops/static/desktop-theme.css`（加载于 `style.css` 之后），**不修改** `design/tokens.css` 与 `design/controls.css`。

| 类别 | Light（Crisp Precision） | Dark（High-Contrast Neutral） |
|---|---|---|
| 画布 `--lx-bg-canvas` | `#ffffff` | `#0d0e10` |
| 侧栏/透视 `--lx-bg-panel` | `#f7f7f8` | `#121316` |
| 卡片/浮层 `--lx-bg-elevated` | `#ffffff` | `#181a1f` |
| 悬停 / 激活 | `#efefef` / `#e9eaee` | `#1e2026` / `#23262e` |
| 发丝线 `subtle / default / strong` | `#eceef2` / `#e2e4ea` / `#c9cdd6` | `#1e2026` / `#262932` / `#363a45` |
| 文字 `primary / secondary / tertiary` | `#141518` / `#585d68` / `#888e99` | `#f2f3f5` / `#9a9fa9` / `#666c77` |
| 唯一强调色 `--lx-accent` | `#c2820a`（仅点/活跃边） | `#d9a441`（仅点/活跃边） |
| 语义色 `ok / warn / bad` | `#1f8a5b` / `#c2820a` / `#c93b3b` | `#3ab37c` / `#d9a441` / `#e05d5d` |

- **圆角层级**：`--lx-radius-sm: 6px`（按钮/导航项）、`--lx-radius-md: 8px`（输入框/卡片/子导航）、`--lx-radius-lg: 10px`（命令面板/弹窗/菜单）。
- **阴影层级**：仅用于真实浮层（输入框、子导航激活块、命令面板、下拉菜单、模态框），不使用无意义卡片阴影。
- **数字排版**：所有耗时、token、字符数、计数徽章强制 `font-variant-numeric: tabular-nums`。
- **可选中纪律**：Chrome（侧栏、工具栏、键帽、状态栏）设置 `user-select: none`；正文消息、表格、日志、代码保持可选中。

---

## 3. 动效规范与降级策略

- **时长与曲线**：
  - `--lx-dur-fast: 120ms`（hover、焦点、按钮按压）
  - `--lx-dur-base: 200ms`（侧栏/透视栏收展、命令面板位移动效）
  - `--lx-dur-slow: 300ms`（上下文分段条宽度变化、瓦片重排）
  - `--lx-ease-out: cubic-bezier(0.22, 1, 0.36, 1)`
  - `--lx-ease-spring: cubic-bezier(0.34, 1.24, 0.64, 1)`（仅用于轻微按压与状态指示）
- **禁止项**：
  - 禁止整页路由淡入（`native-feel-skill`：切换页面必须立即可读）。
  - 禁止紫蓝渐变、发光光晕、假 skeleton、弹跳 hover。
  - 禁止页面隐藏时继续跑 `requestAnimationFrame` 动画。
- **无障碍降级**：`@media (prefers-reduced-motion: reduce)` 下所有过渡与虚线流动动画降为即时/静止状态。

---

## 4. 诚实可视化红线（来源于 Magpie 调研）

1. **绝不伪造窗口百分比**：后端未提供 `window` 上限或 provider 未报 token 时，禁止显示任何猜测 `%`。
2. **口径显式区分**：预调用字符估算一律标注 `Estimated · chars`；provider 实际回报的 `usage.in`/`out` 一律标注 `Counted · tok`。
3. **缺失值断线**：趋势折线遇到 `null` 时断开 `<polyline>`，绝不连向假 `0`。
4. **裁剪不冒充压缩**：只报告实际发生的 `shrink_seen` / `shrink_read` / `history_window`，无证据不画“压缩回落”标签。

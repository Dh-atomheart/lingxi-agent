# 03 · 前端架构与组件规范（零构建静态层）

> 面向角色：前端 / JavaScript / CSS 开发。
> 核心约束：经典全局 `<script>`、无打包器、无新依赖；严禁修改 `design/tokens.css`、`design/controls.css` 与 `diagram.js` 的 SHA-256 锁定区间。

---

## 1. 脚本加载顺序（`lingxi/ops/static/index.html`）

```text
util.js -> i18n.js -> i18n-zh.js -> theme.js -> ui.js -> blocks.js ->
memory.js -> models.js -> render.js -> runs.js -> runflow.js ->
contextviz.js (NEW) -> diagram.js -> graph.js -> views.js ->
observe.js -> compare.js -> judgment.js -> setup.js -> memorychoice.js ->
dock.js -> palette.js -> main.js (LAST)
```

样式表加载顺序：
```text
design/fonts.css -> design/tokens.css -> design/type.css -> design/controls.css ->
style.css -> desktop-theme.css
```

---

## 2. 关键模块改动与修复规格

### 2.1 修复 `js/palette.js` 与 `js/runflow.js` 的 5 处不对齐

前序调研发现 `palette.js` 初稿存在以下 5 个 bug，必须在 Phase 1 收口修复：

| # | 问题 | 正确写法 |
|---|---|---|
| 1 | 读取了不存在的全局名 `runflowState` | 读取 `RUNFLOW`（`runflow.js:9`） |
| 2 | 读取了不存在的 `rf.lastContext` | 读取 `RUNFLOW.llms[RUNFLOW.llms.length - 1]` 的 `context_messages` / `context_chars` |
| 3 | 读取了不存在的 `rf.stage` | 在 `runflow.js` 维护 `RUNFLOW.stage`，并在 `palette.js` 做安全回退 |
| 4 | 读取了 `t.ms` | 读取 `t.duration_ms ?? t.ms`（`runflow.js:52` 使用 `duration_ms`） |
| 5 | 流式期间 `updateInspector()` 不会刷新 | 在 `runFlowRefresh()` 中调用（仅在 `body.mode-chat` 且函数存在时执行） |

### 2.2 扩展 `js/runflow.js`（严守持久 DOM 契约）

- 在 `RUNFLOW` 状态中新增可选字段：
  - `stage`: `"idle" | "gate" | "llm" | "tool" | "done" | "error"`
  - `run_id`: `string`（从 `ev.run_id` 提取）
  - `inFlight`: `null | {kind: "llm"|"tool", tool?: string, iteration?: number}`
  - `trimmed`: `Array<{reason, call_id, before_chars, after_chars}>`
- 在 `runFlowOnEvent(ev)` 中支持 `llm_start` 与 `tool_start`（同样受 `if (!RUNFLOW.active) return;` 保护，确保 `done` 后迟到事件不复活卡片）。
- 在 `RUNFLOW.llms[i]` 记录可选的 `context_layers` 与 `accounting`。
- 在 `runFlowRefresh()` 中通知：
  - `if (document.body.classList.contains("mode-chat") && typeof updateInspector === "function") updateInspector();`
  - `if (typeof contextVizRefresh === "function") contextVizRefresh();`
- **保护红线**：绝不删除或重命名 `runFlowInner()` 中既有的 16 个 `#rf-*` DOM ID，绝不在 `#runflow` 内显示任何猜测的窗口百分比，确保 `desktop/tests/runflow.test.mjs` 与 `runflow-persistent.test.mjs` 全绿。

### 2.3 新增 `js/contextviz.js`（样板 D Hero 组件）

独立零依赖模块，挂载于 `#observability`，完全不改动 `diagram.js`：

1. **`lxHeroFlowCard()`（Magpie 风格 4 段实时链路）**
   - 节点：`Gateway`、`Loop (LLM #n ⇄ Tools)`、`Memory gate`、`Provider / Model`。
   - 用 `getBoundingClientRect()` 一次性读取所有节点位置后绘制 SVG `<path>` 贝塞尔连线，避免读写交错重排。
   - 运行态启用虚线流动（CSS `stroke-dasharray` 动画）与余弦缓动圆点飞行（`requestAnimationFrame`）；错误态施加轻量抖动。
   - `document.hidden` 或 `prefers-reduced-motion: reduce` 时停止 rAF 循环。
2. **`lxContextCard()`（上下文分布：Squarified Treemap / 400 格）**
   - 顶部提供 `Tiles`（瓦片）与 `400-cell`（50×8 网格）切换按钮，偏好保存在模块状态或 `localStorage`。
   - 按 `system`、`tools`、`memory`、`results`、`chat` 5 层绘制；若无分层数据则诚实显示空态说明，不伪造比例。
   - 口径徽章：`Estimated · chars` 或 `Counted · N tok`；窗口未知时不显示 `%`。
3. **`lxTrendCard()`（跨请求上下文趋势）**
   - 使用 `RUNFLOW.llms`（当前回合）或最近 `OBS.data.turns` 中的已知数值绘制 SVG 折线。
   - 遇 `null` 必须断开 `<polyline>`，禁止填 `0`。
   - 若存在显式 `trimmed` 记录，显示 `-N chars trimmed (<reason>)`。

### 2.4 `js/observe.js`

- 在 `VIEWS.observability(D, sub)` 顶部挂载 `${lxObservabilityHero()}`（保留既有 `obsWindowBar`、`obsCards`、`subtabBar`、`class="obs-bar seg"` 与 `class="wf-track seg"`）。
- 在 `obsWaterfall()` 的 LLM 步骤行中，当 `step.ttft_ms != null` 时渲染 `TTFT <n>ms` 等宽标签。

### 2.5 `desktop-theme.css` 与 `i18n-zh.js`

- 所有新增样板 D 样式统一写入 `desktop-theme.css`，使用 `--lx-*` 变量。
- 新增所有界面文案（`Tiles`、`400-cell`、`Context Breakdown`、`Context Trend`、`Estimated`、`Counted`、`Live`、`Idle`、`Recent turns` 等）须同步补入 `i18n-zh.js`。

---

## 3. 严禁触碰的冻结边界

| 文件 | 锁定范围 | 校验测试 |
|---|---|---|
| `lingxi/ops/static/design/tokens.css` | 全文 SHA-256 | `test_design_system.py::test_copied_files_match_source` |
| `lingxi/ops/static/design/controls.css` | 全文 SHA-256 | `test_design_system.py::test_copied_files_match_source` |
| `lingxi/ops/static/js/diagram.js` | `function archSVG(d){` 到 `<!-- LLM OPS` | `test_observability.py` (`ARCH_OUTSIDE_PANEL`) |
| `lingxi/ops/static/js/runflow.js` | 16 个 `#rf-*` ID 与无 `%` 文案 | `desktop/tests/runflow*.test.mjs` |
| `lingxi/ops/static/style.css` | `.rf-stream[hidden]{display:none}` 与 token 纪律 | `test_static_assets.py`、`test_design_system.py` |

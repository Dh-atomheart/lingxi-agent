# 04 · 任务拆解、并行分工与验收路线图

> 面向角色：Tech Lead、项目管理、多 Agent 并行协作调度。
> 拆解目标：**按文件写锁切分任务包，最大化并行度、零合并冲突、每包可独立验收**。

---

## 1. 任务包矩阵与文件所有权（互斥写锁）

| 任务包 | 负责角色 | 可修改文件（独占写锁） | 前置依赖 | 并行性 |
|---|---|---|---|---|
| **WP-1 · 后端 P0 事件与上下文** | Backend Agent | `lingxi/loop/trim.py`<br>`lingxi/loop/agent.py`<br>`lingxi/ops/tracing.py`<br>`lingxi/daemon/runs.py`<br>`lingxi/ops/observability.py` | 无 | 可与 WP-2、WP-3、WP-4 **完全并行** |
| **WP-2 · `runflow.js` 与 `palette.js` 集成修复** | Frontend Core Agent | `lingxi/ops/static/js/runflow.js`<br>`lingxi/ops/static/js/palette.js` | 无（按约定字段写可选读取） | 可与 WP-1、WP-4 **完全并行** |
| **WP-3 · 样板 D Hero 可视化** | Frontend Viz Agent | `lingxi/ops/static/js/contextviz.js`（新建）<br>`lingxi/ops/static/js/observe.js`<br>`lingxi/ops/static/desktop-theme.css`<br>`lingxi/ops/static/index.html`<br>`lingxi/ops/static/js/i18n-zh.js` | 建议与 WP-2 对齐 `RUNFLOW` 接口后合并 | 与 WP-1 并行；合并前与 WP-2 做一次接口核对 |
| **WP-4 · 可复用桌面界面模板** | Template / Docs Agent | `desktop/template/*`（新建） | 无 | 可与 WP-1、WP-2、WP-3 **完全并行** |
| **WP-5 · 确定性测试与验收** | QA / Verification Agent | `evals/deterministic/test_p0_runflow_events.py`（新建）<br>`desktop/tests/contextviz.test.mjs`（新建）<br>`desktop/tests/runflow.test.mjs` | 依赖 WP-1、WP-2、WP-3 全部就绪 | 收尾阶段串行执行 |

---

## 2. 执行阶段与依赖图

```mermaid
flowchart LR
    WP1["WP-1 后端 P0<br/>(trim/agent/tracing/runs/obs)"]
    WP2["WP-2 RunFlow + Palette 修复<br/>(runflow.js / palette.js)"]
    WP3["WP-3 样板 D 可视化<br/>(contextviz.js / observe.js / CSS)"]
    WP4["WP-4 桌面 UI 模板<br/>(desktop/template/)"]
    WP5["WP-5 测试与验收<br/>(pytest / node --test / ruff / 实机)"]

    WP1 --> WP5
    WP2 --> WP3
    WP2 --> WP5
    WP3 --> WP5
    WP4 --> WP5
```

> 若只有一个主 Agent 顺序执行，推荐顺序：`WP-2` → `WP-1` → `WP-3` → `WP-4` → `WP-5`（先把已知 `palette.js` 缺陷修绿，再补后端事件，最后叠加样板 D Hero 与模板）。

---

## 3. 各任务包完成定义（DoD）

### WP-1 完成标准
- `llm_start` / `tool_start` 在正确时机触发；`tool_start` 不含原始 `args`。
- `Tracer.event` 跳过 `llm_start` / `tool_start`，JSONL 格式不变。
- `RunManager._execute` 在事件副本上注入 `run_id`。
- `_measure_context` 保留 `messages` 与 `chars`，新增 `layers` 与 `accounting: "estimated"`。
- `trim.py` 支持上报 `shrink_seen` 截断记录；`observability._step` 透传 `duration_ms` / `ttft_ms` / `context`。

### WP-2 完成标准
- `palette.js` 5 处 `RUNFLOW` 对齐缺陷全部修复，流式期间右侧 Inspector 实时刷新。
- `runflow.js` 兼容 `llm_start` / `tool_start` / `stage` / `run_id` / `context_layers` / `trimmed`，且 16 个 `#rf-*` ID 与无 `%` 规则原样保留。

### WP-3 完成标准
- `contextviz.js` 实现 4 段动态 SVG 贝塞尔链路、Squarified Treemap 与 400 格切换、趋势折线（`null` 断线）与显式 `trim` 标注。
- `#observability` 成功挂载 Hero，保留既有 `obs-bar seg`、`wf-track seg` 与 `OBS_TABS`。
- 中英文切换无遗漏英文 UI chrome；`prefers-reduced-motion` 下动画停止。

### WP-4 完成标准
- 输出 `desktop/template/` 独立模板包（`DESIGN_SPEC.md`、`tokens.template.css`、`shell.template.html`、`components.md`、`AGENT_GUIDE.md`），其他 Agent 可直接复制使用。

### WP-5 验收门禁
1. **Python 确定性测试**：
   ```powershell
   python -m pytest -q evals/deterministic/test_design_system.py evals/deterministic/test_i18n_zh.py evals/deterministic/test_first_run_setup.py evals/deterministic/test_observability.py evals/deterministic/test_static_assets.py evals/deterministic/test_loop_timing_events.py evals/deterministic/test_daemon_runs.py evals/deterministic/test_dashboard_routes.py evals/deterministic/test_p0_runflow_events.py
   ```
2. **Node 前端测试**：
   ```powershell
   node --test desktop/tests/*.test.mjs
   ```
3. **Lint**：
   ```powershell
   python -m ruff check lingxi evals scripts
   ```
4. **人工双主题验收**：Light / Dark 下走查 `#chat`（含空状态、`Ctrl+K`、`Ctrl+I` 实时刷新）与 `#observability`（4 段链路、`Tiles`/`400-cell`、趋势折线、瀑布流），确认零 console error。

---

## 4. 风险与应对

| 风险 | 影响 | 缓解措施 |
|---|---|---|
| 误改 `diagram.js` `archSVG` | `test_observability.py` SHA-256 失败 | 样板 D 链路独立写在 `contextviz.js`，绝不触碰 `diagram.js` |
| `runflow.js` DOM 重建破坏流式焦点 | `runflow-persistent.test.mjs` 失败 | 只在 `RUNFLOW` 增字段并调用外部 refresh，不动 `#rf-*` 节点结构 |
| `desktop-theme.css` 与 `style.css` 优先级冲突 | 局部圆角或边框回退 | 确保 `desktop-theme.css` 在 `index.html` 中位于 `style.css` 之后加载，并在 Light/Dark 实机核验 |
| 后端事件携带未脱敏参数 | 敏感信息泄露 | `tool_start` 省略 `args`；live-only `*_start` 不写入 JSONL |

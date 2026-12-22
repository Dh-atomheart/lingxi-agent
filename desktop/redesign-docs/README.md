# Lingxi 桌面端重设计 · 开发文档包

> 状态：设计决策已通过 `/grill-me` 与四套样板图对齐，本目录沉淀**融合样板 C（`Ctrl+K` 命令面板）与样板 D（Magpie 级实时 RunFlow / 上下文可视化）**的完整设计与技术文档，并按职责拆分为可并行执行的任务包。

## 文档地图与职责分工

按工程角色拆分文档，避免设计与实现混杂、前后端契约重叠或并行 Agent 改动同一文件产生冲突：

| 文档 | 面向角色 | 职责范围 | 不负责 |
|---|---|---|---|
| [01-design-spec.md](01-design-spec.md) | 产品 / 设计 / UI | 视觉系统（`--lx-*`）、三栏对话优先布局、样板 C/D 融合界面、动效参数与诚实展示规则 | 后端事件实现、JS 模块细节 |
| [02-backend-tech-spec.md](02-backend-tech-spec.md) | 后端 / Daemon | `trim.py`、`agent.py`、`tracing.py`、`runs.py`、`observability.py` 的 P0 最小增强与安全边界 | CSS 样式、DOM 结构、图表渲染 |
| [03-frontend-tech-spec.md](03-frontend-tech-spec.md) | 前端 / JS | 零构建脚本架构、`palette.js` 修复、`runflow.js` 扩展、`contextviz.js`、`observe.js` 与测试保护边界 | Python 循环逻辑、路由改动 |
| [04-task-allocation-and-roadmap.md](04-task-allocation-and-roadmap.md) | Tech Lead / 多 Agent 调度 | 可并行任务包拆解、文件写锁边界、依赖关系、风险缓解、自动化与人工验收门禁 | 细粒度 token 定义 |
| [05-agent-template-guide.md](05-agent-template-guide.md) | 其他 Coding Agent | 可复用的桌面端界面模板指南、标准交接清单与硬性红线 | 灵犀特定历史上下文 |

## 核心架构共识（一页速览）

1. **统一零构建前端**：直接演进 `lingxi/ops/static/`（Tauri WebView 与浏览器 dashboard 同源），不引入 React/Vite/打包器或新依赖。
2. **样板 C + D 融合**：
   - **对话优先（Chat-First）**：默认 `#chat` 三栏布局（224px 可折叠侧栏 + 居中 780px 对话区 + 320px 可折叠实时透视栏）。
   - **样板 C（键盘流）**：`Ctrl+K` / `Cmd+K` 全局命令面板 + `Ctrl+I` 透视栏切换 + 既有 `Ctrl+Shift+L` 桌面快速唤起。
   - **样板 D（诚实可观测）**：`#observability` 顶部挂载 Magpie 风格 4 段 SVG 贝塞尔实时链路图、可切换的上下文 **Squarified Treemap / 400 格**、跨请求趋势折线与 Recent Turns 瀑布流。
3. **最小 P0 后端增强**：仅补齐 live-only `llm_start` / `tool_start`、在 `RunManager` 注入 `run_id`、上报 `context.layers`（`estimated` vs `counted`）与显式 `trim` 原因，并将既有 `ttft_ms` 透传到 `observability._step()`。
4. **不可突破的仓库红线**：
   - `lingxi/ops/static/design/tokens.css` 与 `controls.css` 字节冻结，绝不修改。
   - `lingxi/ops/static/js/diagram.js` 的 `archSVG` 区间（SHA-256 锁定）绝不修改。
   - `#runflow` 既有的 16 个持久 `#rf-*` DOM ID 与无伪造 `%` 不变量绝不破坏。
   - `lingxi/ops/dashboard.py` 不新增 HTTP 路由；无新 Python / JS 依赖；无 Emoji；不触碰 `.lingxi-agent/` 数据。

## 推荐阅读顺序

- **新接手的 Agent**：`README.md` -> `04-task-allocation-and-roadmap.md` -> 对应职责分册（`02` 或 `03`） -> `05-agent-template-guide.md`。
- **设计师 / 审稿人**：`README.md` -> `01-design-spec.md`。
- **项目负责人**：`README.md` -> `04-task-allocation-and-roadmap.md`。

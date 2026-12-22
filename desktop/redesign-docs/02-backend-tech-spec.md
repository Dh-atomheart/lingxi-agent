# 02 · 后端技术规范（P0 最小事件与上下文增强）

> 面向角色：Python Core / Daemon / 可观测性后端开发。
> 核心原则：**零新依赖、零新 HTTP 路由、向后兼容旧 trace JSONL、不泄露密钥或工具原始参数**。

---

## 1. 现状盘点（已核实基线）

- `lingxi/loop/agent.py`：
  - **已实现 `ttft_ms`**（`run_loop` 约第 229 行、`_final_answer` 第 304 行），流式首字耗时真实上报，非流式或回退时为 `None`。
  - **已实现基础 `context`**：`{"messages": sent_messages, "chars": sent_chars}`（但未拆分 `system`/`tools`/`memory`/`results`/`chat` 层）。
  - **缺失**：`llm_start`、`tool_start`、`trim` 结构化记录。
- `lingxi/loop/trim.py`：
  - `shrink_seen(messages)` 原地截断 `messages[:-1]` 中超长 `tool_result`，当前无返回值、无事件。
- `lingxi/ops/tracing.py`：
  - `Tracer.event(kind, event)` 已跳过 `kind == "text"`；`tool` 事件经 `observability.trace_record()` 脱敏并截断 `args`。
- `lingxi/daemon/runs.py`：
  - `RunManager.submit()` 已生成 `run_<hex>`，但 `events_after()` 返回的单条事件 dict 中未注入 `run_id`。
- `lingxi/ops/observability.py`：
  - `_step()` 处理 `kind == "llm"` 时未透传 `duration_ms`、`ttft_ms`、`context`。

---

## 2. 目标改动清单（精确到文件）

### 2.1 `lingxi/loop/trim.py`

保持 `shrink_seen(messages)` 和 `chain(*steps)` 既有签名完全向后兼容；新增可选 `report: list[dict] | None = None` 收集通道（或独立辅助函数 `shrink_seen_with_report`）：

```python
# 仅在实际发生截断时追加记录，绝不伪造事件
{
    "reason": "shrink_seen",     # 或 "shrink_read"
    "call_id": str,
    "before_chars": int,
    "after_chars": int,
}
```

### 2.2 `lingxi/loop/agent.py`

1. 新增纯函数 `_measure_context(system, messages, tool_schemas=None, memory_chars=None)`：
   - **严格保留**既有 `messages` 与 `chars` 计算口径（`test_loop_timing_events.py` 锁定）：
     `sent_chars = len(system) + sum(len(json.dumps(m, ensure_ascii=False, default=str)) for m in messages)`
   - 新增粗分层字段 `layers` 与口径标记 `accounting`：
     ```python
     {
         "messages": sent_messages,
         "chars": sent_chars,
         "layers": {
             "system": int,    # system 减去 memory 部分
             "tools": int,     # tool schemas JSON 字符数（不可得时为 0）
             "memory": int,    # 若未单独传入则为 0
             "results": int,   # messages 中的 tool_result 块字符数
             "chat": int,      # messages 中的其余块字符数
         },
         "accounting": "estimated",  # 预调用字符估算；provider usage.in/out 为 counted
     }
     ```
2. **发送 live-only `llm_start`**（在 `client.messages.stream` / `create` 之前，以及 `_final_answer` 调用前）：
   ```python
   notify("llm_start", {
       "iteration": iteration,
       "kind": "loop",  # 或 "final"
       "model": model,
       "context": ctx,
       # 仅非空时附带 trimmed
       **({"trimmed": trim_records} if trim_records else {}),
   })
   ```
3. **发送 live-only `tool_start`**（在 `before_tool` / `tools.execute` 之前）：
   ```python
   notify("tool_start", {
       "tool": call.name,
       "call_id": call.id,
       "iteration": iteration,
   })
   ```
   > 安全红线：`tool_start` **故意不携带原始 `args`**，避免未脱敏参数通过实时流暴露。
4. 既有 `llm` 与 `tool` 完成事件字段保持不变；仅在 `llm` 中携带扩展后的 `context`（兼容旧测试只读 `messages` / `chars`）。

### 2.3 `lingxi/ops/tracing.py`

在 `Tracer.event()` 中跳过 `llm_start` 与 `tool_start`（与既有 `text` 相同策略）：

```python
if kind in ("text", "llm_start", "tool_start"):
    return
```

原因：避免 JSONL 膨胀、保持旧 trace 契约不变、确保 `test_observability.py` 中对 `tool` / `llm` 行的校验零回归。

### 2.4 `lingxi/daemon/runs.py`

在 `RunManager._execute` 的 `emit(kind, ev)` 包装器内，对写入 `run_events` 的事件副本注入 `run_id`：

```python
payload = {**ev, "run_id": run_id} if isinstance(ev, dict) and "run_id" not in ev else ev
```

优势：不改动 `run_loop` 函数签名，所有经 daemon 的实时事件与回放事件自动携带关联 ID。

### 2.5 `lingxi/ops/observability.py`

在 `_step()` 的 `kind == "llm"` 分支中，安全透传（不存在时为 `None`）：
- `duration_ms`: `ev.get("duration_ms")`
- `ttft_ms`: `ev.get("ttft_ms")`
- `context`: `ev.get("context")`

---

## 3. 禁止事项与受保护测试

- 禁止在 `lingxi/ops/dashboard.py` 新增 HTTP 路由（受 `evals/deterministic/test_dashboard_routes.py` AST 锁定）。
- 禁止把 `None` 耗时或缺失 token 改成 `0`（受 `evals/deterministic/test_loop_timing_events.py` 锁定）。
- 禁止在 `runs` 表保存用户明文消息（受 `evals/deterministic/test_daemon_runs.py` 锁定）。
- 禁止新增第三方 Python 依赖。

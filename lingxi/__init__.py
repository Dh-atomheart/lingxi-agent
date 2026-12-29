"""lingxi-agent — a minimal, transparent, local-first Lingxi.

Four pillars, one module each:
  harness  → lingxi/runtime + lingxi/gateway  (scaffolding around the raw LLM)
  loop     → lingxi/loop                      (observe → reason → act → repeat)
             lingxi/graph                     (opt-in structure around the loop — extends this pillar)
  memory   → lingxi/memory                    (procedural / semantic / episodic)
  ops      → lingxi/ops + evals/              (trace → eval → gate → release)
"""

__version__ = "desktop-v0.1.12"

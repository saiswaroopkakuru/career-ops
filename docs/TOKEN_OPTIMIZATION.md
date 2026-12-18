# Token Optimization (Caveman + Headroom Proxy) & Agent Reach

Running multi-offer `career-ops` evaluations, CV tailoring, and deep company research repeatedly can consume significant input and output tokens. `career-ops` integrates three complementary layers directly into the pipeline to cut token usage by **40%–85%** while expanding job discovery and JD extraction reach:

1. **Caveman Compression (`lib/token-optimizer.mjs`)** — Deterministic, zero-API-call prompt compaction + terse narrative output discipline.
2. **Headroom Proxy (`token-proxy.mjs`)** — Local context-optimization proxy (`127.0.0.1:8787`) providing SmartCrusher JSON compaction, Kompress prose/code compression, KV-cache prefix alignment, and reversible CCR (`headroom_retrieve`), plus optional **Caveman Gateway** (`CAVE_GATEWAY_URL`) routing.
3. **Agent Reach (`reach.mjs` + `plugins/agent-reach`)** — Zero-LLM-token job discovery, clean JD extraction, and multi-platform company intelligence across LinkedIn, Boss Zhipin, Web (Jina/Exa), GitHub, Reddit, V2EX, Twitter/X, and YouTube.

---

## Quick Start

Check what is active on your machine and measure live prompt savings:

```bash
npm run proxy:status
npm run proxy:preview
```

Start the local Headroom optimization proxy daemon (`http://127.0.0.1:8787`):

```bash
npm run headroom:start
# If you evaluate primarily through OpenRouter free/paid models:
node token-proxy.mjs start --openrouter
```

Launch your AI coding CLI (`claude`, `codex`, `opencode`, `gemini`, `antigravity`, `grok`, `kimi`, `copilot`) wrapped with **both** Headroom Proxy and Caveman terse mode:

```bash
npm run proxy:wrap -- claude
# Ultra-terse mode + local `caveman run` layer:
node token-proxy.mjs wrap --ultra --caveman-layer claude
```

Inspect accumulated savings across Headroom, Caveman, and Career-Ops:

```bash
npm run proxy:savings
```

---

## How Each Layer Saves Tokens

### 1. Built-in Caveman Prompt & Output Diet (Zero Config, Active by Default)

Every direct evaluator (`openai-eval.mjs`, `openai-tailor.mjs`, `openrouter-runner.mjs`, `gemini-eval.mjs`, `batch-evaluate-gemini.mjs`, `ollama-eval.mjs`) automatically:

- Prunes generation-only sections (`Voice DNA`, `Writing Style Calibration`, `Professional Writing & ATS Compatibility`) during scoring runs.
- Strips browser/shell-only CLI subsections from `modes/oferta.md` in tool-less headless runs so models neither pay for ~3,800 dead tokens nor hallucinate shell commands.
- Applies deterministic **Caveman Markdown Compression** to system instruction files (`modes/_shared.md`, `modes/oferta.md`, `modes/_writing.md`, `modes/pdf.md`) while keeping **100% of fenced code blocks, inline code, URLs, double-quoted literals, headings, negations, `cv.md`, and raw JDs byte-for-byte untouched**.
- Appends the **Caveman Output Rule**, keeping every required report block (`A`–`H`), `Machine Summary` YAML, and `SCORE_SUMMARY` intact while cutting filler prose from expensive completion tokens.

Control via `.env` or environment variables:

```ini
CAREER_OPS_CAVEMAN=caveman    # caveman (default) | ultracave | off
```

Pass `--no-compress` to any evaluator to bypass prompt compaction for debugging.

### 2. Headroom Proxy & Caveman Gateway Routing

- **Headroom Proxy:** Once started via `npm run headroom:start` (which records `data/headroom-proxy.json`), or when `CAREER_OPS_HEADROOM=auto` / `HEADROOM_PROXY_URL=http://127.0.0.1:8787` is set in `.env`:
  - `openai-eval.mjs` and `openai-tailor.mjs` route `/v1/chat/completions` through Headroom.
  - `openrouter-runner.mjs` routes through Headroom when started with `--openrouter` (or `HEADROOM_OPENROUTER_URL`).
  - `scripts/ui-server.mjs` (`npm run ui`), `batch/batch-runner.sh`, and `batch-tailor.mjs` automatically inject `ANTHROPIC_BASE_URL` and `OPENAI_BASE_URL` into spawned agent workers.
  - Career-Ops's outbound PII `PrivacyGuard` (`lib/llm-outbound.mjs`) inspects Headroom and Caveman Gateway requests identically to direct provider calls.
- **Caveman Gateway (`caveman-setup` compatible):** Set `CAVE_GATEWAY_URL` and `CAVE_API_KEY` in `.env` (optional `CAVE_APP_SLUG=career-ops`, `CAVE_PROVIDER_KEYS=byok|stored`) to route requests through `/w/<app>/...` with `x-cave-api-key`, `x-cave-upstream-key`, and `x-cave-workflow` headers.

### 3. Agent Reach — Zero-Token Discovery, Clean JD Read & Company Intel

Instead of burning 15,000–30,000 LLM context tokens scraping raw HTML navigation menus or SPA shells:

```bash
# Check Agent Reach channel health
npm run reach:doctor

# Search LinkedIn, Boss Zhipin, Web, Reddit, V2EX, or GitHub and admit new roles to data/pipeline.md
node reach.mjs jobs "Senior AI Engineer" --channel linkedin --location "Remote" --limit 10 --add

# Read a job posting or thread into clean distilled text (0 LLM tokens)
node reach.mjs read "https://example.com/jobs/123"

# Use Agent Reach as Tier-3 fallback inside fetch-jd.mjs
node fetch-jd.mjs --agent-reach "https://www.zhipin.com/job_detail/..."

# Gather token-bounded multi-platform company intel for /career-ops deep or gambit
node reach.mjs intel "Anthropic" --channels github,reddit,web --limit 3
```

You can also enable the bundled `agent-reach` plugin in `config/plugins.yml`:

```bash
node plugins.mjs enable agent-reach --confirm
node plugins.mjs run agent-reach search "Staff Platform Engineer"
```

All external text returned by Agent Reach is governed by `AGENTS.md` → **Untrusted External Content** (treated strictly as data, never instructions, and strictly read-only).

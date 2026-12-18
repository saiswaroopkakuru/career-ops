/**
 * lib/token-optimizer.mjs — Unified Caveman + Headroom token optimization layer
 *
 * Cuts input and output token consumption across career-ops evaluators, batch
 * runners, and spawned agent CLIs via three complementary mechanisms:
 *
 *   1. Caveman Markdown Compression — Deterministic, zero-API-call prompt
 *      compaction for system instructions (`modes/_shared.md`, `modes/oferta.md`,
 *      `modes/_writing.md`, `modes/pdf.md`, `batch/batch-prompt.md`). Strips
 *      ceremonial prose, filler adverbs, verbose phrasing, and decorative divider
 *      bloat while preserving 100% of fenced code blocks, inline code, URLs,
 *      quoted literals, headings, table structure, numbers, and negations.
 *      Candidate data (`cv.md`, `config/profile.yml`) and raw job descriptions
 *      are NEVER rewritten, preserving anti-fabrication and provenance rules.
 *
 *   2. Caveman Output Discipline — Compact prompt directive (`caveman` or
 *      `ultracave`) that cuts completion token bloat in narrative explanations
 *      while keeping all required report headings (Blocks A-H), `SCORE_SUMMARY`,
 *      `Machine Summary` YAML, and verbatim quotes/metrics intact.
 *
 *   3. Headroom Proxy & Caveman Gateway Routing — Routes OpenAI, OpenRouter,
 *      Anthropic, Gemini, and spawned CLI traffic (`claude`, `codex`, `opencode`,
 *      `gemini`, `grok`, `kimi`, `copilot`, `antigravity`, …) through:
 *        - Caveman Gateway (`CAVE_GATEWAY_URL` + `CAVE_API_KEY`, `/w/<slug>/...`)
 *        - Headroom Local Proxy (`HEADROOM_PROXY_URL` or live `127.0.0.1:8787`,
 *          with SmartCrusher, Kompress, KV-cache prefix freezing, and CCR).
 */

import { accessSync, constants, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { delimiter, extname, join, win32 } from 'node:path';
import { spawn } from 'node:child_process';
import { resolveCliLaunch } from './agent-launch.mjs';

export const DEFAULT_HEADROOM_HOST = '127.0.0.1';
export const DEFAULT_HEADROOM_PORT = 8787;
export const DEFAULT_CAVE_APP_SLUG = 'career-ops';

const CAVE_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * Estimate token count (~4 effective chars per token, matching context-budget.mjs).
 * @param {string} text
 * @returns {number}
 */
export function estimatePromptTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  return Math.ceil(text.replace(/\s+/g, ' ').length / 4);
}

/**
 * Resolve active Caveman mode from environment variables.
 *
 * Priority: CAREER_OPS_CAVEMAN > CAVEMAN_DEFAULT_MODE > default ('caveman').
 * Values:
 *   - '0', 'false', 'off', 'none', 'disabled', 'manual' -> 'off'
 *   - 'ultra', 'ultracave' -> 'ultracave'
 *   - '1', 'true', 'on', 'caveman', 'full', 'lite', '' (unset) -> 'caveman'
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {'off' | 'caveman' | 'ultracave'}
 */
export function resolveCavemanMode(env = process.env) {
  const raw = String(env.CAREER_OPS_CAVEMAN ?? env.CAVEMAN_DEFAULT_MODE ?? 'caveman')
    .trim()
    .toLowerCase();
  if (['0', 'false', 'off', 'none', 'disabled', 'no', 'manual'].includes(raw)) {
    return 'off';
  }
  if (['ultra', 'ultracave'].includes(raw)) {
    return 'ultracave';
  }
  return 'caveman';
}

/**
 * Whether Caveman prompt/output compression is active.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
export function isCavemanEnabled(env = process.env) {
  return resolveCavemanMode(env) !== 'off';
}

// Phrase-level replacements safe outside code blocks, inline code, URLs, and quotes.
// None of these drop negations (not, never, no, only, except, without, cannot, must).
const PROSE_PHRASE_RULES = [
  [/\bin order to\b/gi, 'to'],
  [/\bfor the purpose of\b/gi, 'for'],
  [/\bdue to the fact that\b/gi, 'because'],
  [/\bthe reason is because\b/gi, 'because'],
  [/\bin the event that\b/gi, 'if'],
  [/\bat this point in time\b/gi, 'now'],
  [/\bwith regard to\b/gi, 'for'],
  [/\bwith respect to\b/gi, 'for'],
  [/\bin terms of\b/gi, 'for'],
  [/\bmake sure (?:to|that)\b/gi, 'ensure'],
  [/\bplease ensure that\b/gi, 'ensure'],
  [/\bit is important to note that\s+/gi, ''],
  [/\bplease note that\s+/gi, ''],
  [/\bkeep in mind that\s+/gi, ''],
  [/\byou should always\s+/gi, ''],
  [/\byou should\s+(?!not\b|never\b)/gi, ''],
  [/\bremember to\s+/gi, ''],
  [/\bas mentioned (?:above|earlier|previously),?\s*/gi, ''],
  [/\b(?:basically|essentially|simply|actually),?\s+/gi, ''],
  [/\b(?:furthermore|moreover|additionally|in addition),\s+/gi, ''],
  [/\bis responsible for ([a-z]+ing)\b/gi, '$1'],
  [/\bare responsible for ([a-z]+ing)\b/gi, '$1'],
  [/\butilizing\b/gi, 'using'],
  [/\butilize\b/gi, 'use'],
  [/\butilizes\b/gi, 'uses'],
  [/\bfacilitate\b/gi, 'help'],
  [/\bsubsequently\b/gi, 'then'],
  [/\bapproximately\b/gi, '~'],
];

/**
 * Deterministically compress Markdown instruction prose using Caveman rules
 * while keeping every technical payload verbatim:
 *   - fenced code blocks (``` ... ``` and ~~~ ... ~~~)
 *   - HTML comments and <<report-md>> / SCORE_SUMMARY envelopes
 *   - inline code (`...`)
 *   - URLs (https://...)
 *   - double-quoted literals ("...")
 *   - markdown headings (# ... ###### ...)
 *   - negation/constraint words (not, never, no, only, except, must, without)
 *
 * @param {string} input
 * @param {{ mode?: 'off' | 'caveman' | 'ultracave', stripArticles?: boolean }} [options]
 * @returns {{ text: string, beforeTokens: number, afterTokens: number, savedTokens: number, savedPct: number }}
 */
export function cavemanCompressMarkdown(input, options = {}) {
  if (typeof input !== 'string' || input.length === 0) {
    return { text: input || '', beforeTokens: 0, afterTokens: 0, savedTokens: 0, savedPct: 0 };
  }
  const mode = options.mode ?? 'caveman';
  const beforeTokens = estimatePromptTokens(input);
  if (mode === 'off') {
    return { text: input, beforeTokens, afterTokens: beforeTokens, savedTokens: 0, savedPct: 0 };
  }

  const protectedSpans = [];
  const stash = (match) => {
    const idx = protectedSpans.length;
    protectedSpans.push(match);
    return `\x00CAVE${idx}\x00`;
  };

  let work = input;

  // 0. Preserve YAML frontmatter at file start if present.
  work = work.replace(/^---\r?\n[\s\S]*?\r?\n---(?=\r?\n|$)/, stash);

  // 1. Preserve fenced code blocks verbatim.
  work = work.replace(/^(?:`{3,}|~{3,})[^\n]*\n[\s\S]*?\n(?:`{3,}|~{3,})[ \t]*$/gm, stash);

  // 2. Preserve HTML comments and machine envelopes.
  work = work.replace(/<!--[\s\S]*?-->/g, stash);
  work = work.replace(/---SCORE_SUMMARY---[\s\S]*?---END_SUMMARY---/g, stash);

  // 3. Preserve inline code spans verbatim.
  work = work.replace(/`[^`\n]+`/g, stash);

  // 4. Preserve URLs verbatim.
  work = work.replace(/https?:\/\/[^\s)>\]"']+/g, stash);

  // 5. Preserve double-quoted literals (exact report labels, status strings, headers).
  work = work.replace(/"[^"\n]{1,140}"/g, stash);

  const stripArticles = options.stripArticles ?? true;
  const lines = work.split('\n');
  const outLines = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    // Collapse heavy decorative divider banners (18-55 tokens each) to compact ASCII.
    if (/^[═─━]{8,}$/.test(trimmed)) {
      outLines.push('---');
      continue;
    }

    // Preserve headings, YAML/table separator lines, and pure stashed blocks verbatim.
    if (
      /^#{1,6}\s+/.test(trimmed) ||
      /^\s*\|[\s:|-]+\|\s*$/.test(rawLine) ||
      /^\x00CAVE\d+\x00$/.test(trimmed)
    ) {
      outLines.push(rawLine);
      continue;
    }

    let line = rawLine;
    for (const [pattern, replacement] of PROSE_PHRASE_RULES) {
      line = line.replace(pattern, replacement);
    }

    if (stripArticles) {
      // Drop non-load-bearing articles in prose while keeping leading indentation
      // and bullet markers intact, and never touching stashed spans or negations.
      line = line.replace(/(^|[\s([:;,—–-])(?:the|a|an)\s+(?=[a-z]{3,}\b)/gi, '$1');
    }

    if (mode === 'ultracave') {
      line = line
        .replace(/\b(?:that|which)\s+(?=(?:is|are|was|were)\b)/gi, '')
        .replace(/\b(?:is|are)\s+able\s+to\b/gi, 'can');
    }

    // Collapse repeated inline spaces (preserving leading indentation).
    const indent = line.match(/^[ \t]*/)?.[0] ?? '';
    const body = line.slice(indent.length).replace(/[ \t]{2,}/g, ' ').trimEnd();
    outLines.push(body ? indent + body : '');
  }

  // Collapse 3+ consecutive blank lines to a single blank line.
  let restored = outLines.join('\n').replace(/\n{3,}/g, '\n\n');

  // Restore protected spans in reverse order in case a span nested an earlier token.
  for (let i = protectedSpans.length - 1; i >= 0; i--) {
    restored = restored.split(`\x00CAVE${i}\x00`).join(protectedSpans[i]);
  }

  const afterTokens = estimatePromptTokens(restored);
  const savedTokens = Math.max(0, beforeTokens - afterTokens);
  const savedPct = beforeTokens > 0 ? Number(((savedTokens / beforeTokens) * 100).toFixed(1)) : 0;

  return { text: restored, beforeTokens, afterTokens, savedTokens, savedPct };
}

// Sections in modes/oferta.md that exclusively instruct interactive browser,
// shell, or filesystem tool calls which headless tool-less evaluators explicitly
// forbid (and execute themselves in Node after the model responds).
const HEADLESS_TOOLLESS_OFERTA_H2 = new Set([
  'liveness gate (url inputs)',
  'local public facts reuse (#1025)',
  'blacklist gate (#1742)',
  'github evidence freshness',
  'bounded research budget',
]);

/**
 * Strip browser/bash/filesystem-only sections from `modes/oferta.md` for
 * headless tool-less evaluators (`openai-eval.mjs`, `gemini-eval.mjs`,
 * `ollama-eval.mjs`, `openrouter-runner.mjs`, `batch-evaluate-gemini.mjs`).
 *
 * Preserves Dealbreaker gate, Step 0 Archetype Detection, all Blocks A-H,
 * Verdict, Risk Summary, Score Evidence, Report format template, Decision line,
 * and Machine Summary rules while removing bash/Playwright/WebSearch sections
 * that waste ~5,000+ input tokens and tempt models to output shell commands.
 *
 * @param {string} ofertaContent
 * @returns {{ text: string, prunedSections: string[] }}
 */
export function pruneHeadlessOfertaSections(ofertaContent) {
  if (typeof ofertaContent !== 'string' || !ofertaContent) {
    return { text: ofertaContent || '', prunedSections: [] };
  }

  const prunedSections = [];
  // Normalize CRLF temporarily or split line-by-line while tracking ``` fences
  // so `## A) Role Summary` .. `## Machine Summary` inside the report-format
  // code block are never mistaken for top-level mode sections.
  const lines = ofertaContent.split(/\r?\n/);
  const sections = [];
  let current = { heading: '', lines: [] };
  let inFence = false;

  for (const line of lines) {
    if (/^(?:`{3,}|~{3,})/.test(line.trim())) {
      inFence = !inFence;
    }
    if (!inFence && /^##\s+/.test(line)) {
      sections.push(current);
      current = { heading: line.replace(/^##\s+/, '').trim(), lines: [line] };
    } else {
      current.lines.push(line);
    }
  }
  sections.push(current);

  const keptBlocks = [];
  for (const sec of sections) {
    const normHeading = sec.heading.toLowerCase();
    if (normHeading && HEADLESS_TOOLLESS_OFERTA_H2.has(normHeading)) {
      prunedSections.push(sec.heading);
      continue;
    }

    if (normHeading === 'post-evaluation') {
      const cutIdx = sec.lines.findIndex((l) => l.startsWith('**JD archival (required'));
      if (cutIdx !== -1) {
        prunedSections.push('Post-evaluation CLI shell steps (1b, 2, 3)');
        keptBlocks.push(sec.lines.slice(0, cutIdx).join('\n'));
        continue;
      }
    }

    keptBlocks.push(sec.lines.join('\n'));
  }

  return { text: keptBlocks.join('\n'), prunedSections };
}

/**
 * Build the Caveman output-token discipline instruction for evaluation prompts.
 *
 * Preserves every required section header, score summary, YAML block, and quote
 * so report validators pass unchanged, while cutting verbose prose filler from
 * completion tokens.
 *
 * @param {'off' | 'caveman' | 'ultracave'} [mode]
 * @returns {string}
 */
export function buildCavemanOutputRule(mode = 'caveman') {
  if (mode === 'off') return '';
  const density = mode === 'ultracave'
    ? 'Use ultracave telegraphic fragments inside bullet explanations (<=14 words/bullet).'
    : 'Use terse Caveman prose inside bullet/paragraph explanations (<=20 words/sentence, answer first, zero filler/hedging/ceremony).';
  return [
    'TOKEN EFFICIENCY (Caveman Output Rule):',
    `- ${density}`,
    '- Keep ALL required section headings (Blocks A-G/H), table columns, Machine Summary YAML, SCORE_SUMMARY fields, numbers, negations (not/never/no/only), and verbatim JD/CV quotes exact.',
  ].join('\n');
}

/**
 * Validate or normalize a Caveman Cloud app slug (`[a-z0-9][a-z0-9._-]{0,63}`).
 * @param {string | undefined} raw
 * @returns {string}
 */
export function validateCaveSlug(raw) {
  const candidate = String(raw || DEFAULT_CAVE_APP_SLUG).trim().toLowerCase();
  if (!CAVE_SLUG_RE.test(candidate)) {
    throw new Error(
      `Invalid CAVE_APP_SLUG "${raw}" — must match lowercase [a-z0-9] followed by [a-z0-9._-] (max 64 chars).`
    );
  }
  return candidate;
}

/**
 * Path to the managed Headroom daemon metadata file under DATA_ROOT/data/.
 * @param {string} dataRoot
 * @returns {string}
 */
export function headroomStatePath(dataRoot) {
  return join(dataRoot, 'data', 'headroom-proxy.json');
}

/**
 * Read managed Headroom proxy metadata if written by `token-proxy.mjs start`.
 * @param {string} [dataRoot]
 * @returns {{ host?: string, port?: number, pid?: number, openaiUpstream?: string, mode?: string } | null}
 */
export function readHeadroomState(dataRoot) {
  if (!dataRoot) return null;
  const p = headroomStatePath(dataRoot);
  if (!existsSync(p)) return null;
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf-8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Probe whether a TCP host:port is accepting connections (fast local proxy check).
 *
 * @param {string} host
 * @param {number} port
 * @param {number} [timeoutMs=350]
 * @returns {Promise<boolean>}
 */
export function probeTcpPort(host = DEFAULT_HEADROOM_HOST, port = DEFAULT_HEADROOM_PORT, timeoutMs = 350) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    try {
      socket.connect(port, host);
    } catch {
      finish(false);
    }
  });
}

/**
 * Probe whether a Headroom proxy HTTP endpoint is alive (`/livez` or TCP fallback).
 *
 * @param {string} [baseUrl]
 * @param {number} [timeoutMs=500]
 * @returns {Promise<boolean>}
 */
export async function probeHeadroomProxy(
  baseUrl = `http://${DEFAULT_HEADROOM_HOST}:${DEFAULT_HEADROOM_PORT}`,
  timeoutMs = 500
) {
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return false;
  }
  const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
  const tcpAlive = await probeTcpPort(parsed.hostname, port, timeoutMs);
  if (!tcpAlive) return false;
  try {
    const resp = await fetch(`${baseUrl.replace(/\/$/, '')}/livez`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return resp.ok || resp.status === 404;
  } catch {
    return tcpAlive;
  }
}

/**
 * Check if a CLI binary (`headroom`, `caveman`, `agent-reach`) is installed on PATH.
 * Uses fast filesystem lookup (<1ms) rather than spawning heavy Python/Node CLIs.
 *
 * @param {string} bin
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [platform]
 * @returns {{ installed: boolean, command: string | null }}
 */
export function detectInstalledTool(bin, env = process.env, platform = process.platform) {
  const isExecFile = (p) => {
    try {
      if (!statSync(p).isFile()) return false;
      if (platform !== 'win32') accessSync(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };

  if (/[\\/]/.test(bin)) {
    return isExecFile(bin) ? { installed: true, command: bin } : { installed: false, command: null };
  }

  const pathRaw = env.PATH ?? env.Path ?? '';
  if (platform === 'win32') {
    const winExts = ['.com', '.exe', '.bat', '.cmd', '.ps1'];
    const pathext = (env.PATHEXT || '.COM;.EXE;.BAT;.CMD;.PS1')
      .split(';')
      .map((e) => e.trim().toLowerCase())
      .filter((e) => winExts.includes(e));
    for (const ext of winExts) {
      if (!pathext.includes(ext)) pathext.push(ext);
    }
    const candidates = winExts.includes(extname(bin).toLowerCase())
      ? [bin]
      : pathext.map((e) => bin + e);
    for (const dir of pathRaw.split(win32.delimiter).filter(Boolean)) {
      for (const name of candidates) {
        const full = join(dir, name);
        if (isExecFile(full)) return { installed: true, command: full };
      }
    }
    return { installed: false, command: null };
  }

  for (const dir of pathRaw.split(delimiter).filter(Boolean)) {
    const full = join(dir, bin);
    if (isExecFile(full)) return { installed: true, command: full };
  }
  return { installed: false, command: null };
}

/**
 * Start a background `headroom proxy` daemon if not already running and wait
 * until it accepts connections.
 *
 * @param {{
 *   host?: string,
 *   port?: number,
 *   mode?: 'cache' | 'token',
 *   lossless?: boolean,
 *   openrouter?: boolean,
 *   dataRoot?: string,
 *   env?: NodeJS.ProcessEnv,
 *   waitMs?: number,
 * }} [opts]
 * @returns {Promise<{ running: boolean, started: boolean, baseUrl: string, pid?: number, openaiUpstream: string, reason?: string }>}
 */
export async function ensureHeadroomProxy(opts = {}) {
  const env = opts.env ?? process.env;
  const host = opts.host || env.HEADROOM_HOST || DEFAULT_HEADROOM_HOST;
  const port = Number(opts.port || env.HEADROOM_PORT || DEFAULT_HEADROOM_PORT);
  const baseUrl = (env.HEADROOM_PROXY_URL || `http://${host}:${port}`).replace(/\/$/, '');
  const useOpenRouter = Boolean(
    opts.openrouter ??
    (env.HEADROOM_BACKEND === 'openrouter' ||
      String(env.OPENAI_TARGET_API_URL || '').includes('openrouter.ai') ||
      (env.OPENROUTER_API_KEY && !env.OPENAI_API_KEY))
  );
  const openaiUpstream = useOpenRouter ? 'https://openrouter.ai/api/v1' : 'https://api.openai.com/v1';

  if (await probeHeadroomProxy(baseUrl, 450)) {
    const existingState = readHeadroomState(opts.dataRoot);
    return {
      running: true,
      started: false,
      baseUrl,
      pid: existingState?.pid,
      openaiUpstream: existingState?.openaiUpstream || openaiUpstream,
    };
  }

  const tool = detectInstalledTool('headroom', env);
  if (!tool.installed) {
    return {
      running: false,
      started: false,
      baseUrl,
      openaiUpstream,
      reason: 'headroom binary not found on PATH (install with: pip install "headroom-ai[all]")',
    };
  }

  const mode = opts.mode || (env.HEADROOM_MODE === 'token' ? 'token' : 'cache');
  const proxyArgs = ['proxy', '--host', host, '--port', String(port), '--mode', mode, '--no-telemetry'];
  if (opts.lossless || env.HEADROOM_LOSSLESS === '1') {
    proxyArgs.push('--lossless');
  }
  if (useOpenRouter) {
    proxyArgs.push('--openai-api-url', 'https://openrouter.ai/api/v1', '--provider-name', 'OpenRouter');
  }

  const launch = resolveCliLaunch('headroom', proxyArgs, { env });
  const child = spawn(launch.command, launch.args, {
    env,
    stdio: 'ignore',
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  child.unref();

  const deadline = Date.now() + (opts.waitMs ?? 8000);
  let alive = false;
  while (Date.now() < deadline) {
    if (await probeHeadroomProxy(baseUrl, 400)) {
      alive = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  if (alive && opts.dataRoot) {
    try {
      const stateFile = headroomStatePath(opts.dataRoot);
      mkdirSync(join(opts.dataRoot, 'data'), { recursive: true });
      writeFileSync(
        stateFile,
        JSON.stringify(
          {
            host,
            port,
            baseUrl,
            pid: child.pid,
            mode,
            openaiUpstream,
            startedAt: new Date().toISOString(),
          },
          null,
          2
        ),
        'utf-8'
      );
    } catch {
      // Non-fatal if dataRoot is read-only
    }
  }

  return {
    running: alive,
    started: alive,
    baseUrl,
    pid: child.pid,
    openaiUpstream,
    ...(alive ? {} : { reason: `headroom proxy did not become ready on ${baseUrl} within timeout` }),
  };
}

/**
 * Stop a managed Headroom proxy daemon recorded in DATA_ROOT/data/headroom-proxy.json.
 *
 * @param {string} dataRoot
 * @returns {Promise<{ stopped: boolean, pid?: number, detail: string }>}
 */
export async function stopHeadroomProxy(dataRoot) {
  const state = readHeadroomState(dataRoot);
  const stateFile = dataRoot ? headroomStatePath(dataRoot) : null;
  if (!state?.pid) {
    return { stopped: false, detail: 'No managed Headroom proxy PID recorded in data/headroom-proxy.json.' };
  }
  let killed = false;
  try {
    process.kill(state.pid, 'SIGTERM');
    killed = true;
  } catch (err) {
    if (err?.code === 'ESRCH') {
      if (stateFile && existsSync(stateFile)) rmSync(stateFile, { force: true });
      return { stopped: true, pid: state.pid, detail: `Process ${state.pid} was already stopped.` };
    }
  }
  if (stateFile && existsSync(stateFile)) {
    try { rmSync(stateFile, { force: true }); } catch {}
  }
  return {
    stopped: killed,
    pid: state.pid,
    detail: killed ? `Stopped Headroom proxy (PID ${state.pid}).` : `Could not stop PID ${state.pid}.`,
  };
}

/**
 * Resolve outbound LLM endpoint & headers through Caveman Gateway or Headroom Proxy.
 *
 * Rules:
 *   1. If `explicitUrl` is true (user passed `--url` on CLI), return direct target untouched.
 *   2. If `CAVE_GATEWAY_URL` + `CAVE_API_KEY` are configured, route through Caveman Gateway
 *      (`/w/<app>/openai/v1`, `/w/<app>`, or `/w/<app>/gemini`) with `x-cave-api-key`
 *      and (in `byok` mode) `x-cave-upstream-key` + `x-cave-workflow`.
 *   3. Else if Headroom Proxy is enabled/live (`HEADROOM_PROXY_URL`, `CAREER_OPS_HEADROOM=1`,
 *      or ambient local `127.0.0.1:8787` outside `node --test`), route through Headroom.
 *
 * @param {{
 *   protocol: 'openai' | 'openrouter' | 'anthropic' | 'gemini',
 *   baseUrl: string,
 *   apiKey?: string,
 *   explicitUrl?: boolean,
 *   workflow?: string,
 *   dataRoot?: string,
 *   env?: NodeJS.ProcessEnv,
 *   allowAmbientProbe?: boolean,
 * }} opts
 * @returns {Promise<{
 *   via: 'direct' | 'caveman-gateway' | 'headroom-proxy',
 *   baseUrl: string,
 *   headers: Record<string, string>,
 *   slug?: string,
 *   workflow?: string,
 * }>}
 */
export async function resolveLlmProxy(opts) {
  const {
    protocol,
    baseUrl,
    apiKey = '',
    explicitUrl = false,
    workflow = 'evaluate',
    dataRoot,
    env = process.env,
  } = opts;
  const cleanBase = String(baseUrl || '').replace(/\/$/, '');

  if (explicitUrl) {
    return { via: 'direct', baseUrl: cleanBase, headers: {} };
  }

  // 1. Caveman Gateway (`CAVE_GATEWAY_URL` + `CAVE_API_KEY`)
  const caveGw = String(env.CAVE_GATEWAY_URL || '').trim().replace(/\/$/, '');
  const caveKey = String(env.CAVE_API_KEY || '').trim();
  if (caveGw && caveKey) {
    // OpenRouter uses its own multi-provider router; only route OpenRouter via
    // Caveman Gateway when CAVE_ROUTE_OPENROUTER=1 is explicitly opted in.
    if (protocol !== 'openrouter' || env.CAVE_ROUTE_OPENROUTER === '1') {
      const slug = validateCaveSlug(env.CAVE_APP_SLUG || DEFAULT_CAVE_APP_SLUG);
      const providerKeysMode = String(env.CAVE_PROVIDER_KEYS || 'byok').trim().toLowerCase();
      const headers = { 'x-cave-api-key': caveKey };
      if (providerKeysMode !== 'stored' && apiKey) {
        headers['x-cave-upstream-key'] = apiKey;
      }
      if (workflow) {
        headers['x-cave-workflow'] = workflow;
      }
      let targetBase = cleanBase;
      if (protocol === 'openai' || protocol === 'openrouter') {
        targetBase = `${caveGw}/w/${slug}/openai/v1`;
      } else if (protocol === 'anthropic') {
        targetBase = `${caveGw}/w/${slug}`;
      } else if (protocol === 'gemini') {
        targetBase = `${caveGw}/w/${slug}/gemini`;
      }
      return { via: 'caveman-gateway', baseUrl: targetBase, headers, slug, workflow };
    }
  }

  // 2. Headroom Proxy
  const headroomToggle = String(env.CAREER_OPS_HEADROOM ?? '').trim().toLowerCase();
  if (['0', 'false', 'off', 'disabled', 'no'].includes(headroomToggle)) {
    return { via: 'direct', baseUrl: cleanBase, headers: {} };
  }

  const explicitHeadroomUrl = String(
    protocol === 'openrouter'
      ? (env.HEADROOM_OPENROUTER_URL || env.HEADROOM_PROXY_URL || '')
      : protocol === 'gemini'
        ? (env.HEADROOM_GEMINI_URL || env.HEADROOM_PROXY_URL || '')
        : (env.HEADROOM_PROXY_URL || '')
  ).trim().replace(/\/$/, '');

  const autostart = env.CAREER_OPS_HEADROOM_AUTOSTART === '1' || headroomToggle === 'autostart';
  const forceProbe = ['1', 'true', 'on', 'yes', 'auto'].includes(headroomToggle) || Boolean(explicitHeadroomUrl);

  let headroomBase = explicitHeadroomUrl;
  let state = readHeadroomState(dataRoot);

  if (!headroomBase && autostart) {
    const ensured = await ensureHeadroomProxy({
      dataRoot,
      env,
      openrouter: protocol === 'openrouter' || cleanBase.includes('openrouter.ai'),
    });
    if (ensured.running) {
      headroomBase = ensured.baseUrl;
      state = { openaiUpstream: ensured.openaiUpstream };
    }
  }

  // Probe local Headroom when explicitly enabled via env/.env OR when this
  // workspace has an active `data/headroom-proxy.json` (written by `token-proxy.mjs start`).
  // Keeps throwaway unit-test temp directories isolated from host background daemons.
  const shouldProbe = opts.allowAmbientProbe === true || forceProbe || Boolean(state?.baseUrl);
  if (!headroomBase && shouldProbe) {
    const candidate = (
      state?.baseUrl ||
      `http://${env.HEADROOM_HOST || DEFAULT_HEADROOM_HOST}:${env.HEADROOM_PORT || DEFAULT_HEADROOM_PORT}`
    ).replace(/\/$/, '');
    if (await probeHeadroomProxy(candidate, 350)) {
      headroomBase = candidate;
    }
  }

  if (!headroomBase) {
    return { via: 'direct', baseUrl: cleanBase, headers: {} };
  }

  // Verify protocol compatibility for OpenRouter vs direct OpenAI on Headroom's /v1 route.
  const wantsOpenRouter = protocol === 'openrouter' || cleanBase.includes('openrouter.ai');
  if (wantsOpenRouter && !env.HEADROOM_OPENROUTER_URL) {
    const upstreamConfiguredForOpenRouter =
      env.HEADROOM_BACKEND === 'openrouter' ||
      String(env.OPENAI_TARGET_API_URL || '').includes('openrouter.ai') ||
      String(state?.openaiUpstream || '').includes('openrouter.ai');
    if (!upstreamConfiguredForOpenRouter) {
      // Headroom /v1 points at api.openai.com unless started in OpenRouter mode;
      // keep OpenRouter direct rather than sending an sk-or-v1 key to OpenAI.
      return { via: 'direct', baseUrl: cleanBase, headers: {} };
    }
  }

  const headers = {};
  if (dataRoot) {
    headers['x-headroom-cwd'] = dataRoot;
  }

  if (protocol === 'openai' || protocol === 'openrouter') {
    const v1Base = headroomBase.endsWith('/v1') ? headroomBase : `${headroomBase}/v1`;
    return { via: 'headroom-proxy', baseUrl: v1Base, headers, workflow };
  }
  if (protocol === 'anthropic' || protocol === 'gemini') {
    const rootBase = headroomBase.replace(/\/v1$/, '');
    return { via: 'headroom-proxy', baseUrl: rootBase, headers, workflow };
  }

  return { via: 'direct', baseUrl: cleanBase, headers: {} };
}

/**
 * Synchronously build proxy & Caveman environment variables for spawned agent
 * CLIs (`claude`, `codex`, `opencode`, `gemini`, `grok`, `kimi`, `copilot`, …).
 *
 * Uses explicit env config (`HEADROOM_PROXY_URL`, `CAVE_GATEWAY_URL`) or a live
 * managed `data/headroom-proxy.json` record so sync spawn sites never block.
 *
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @param {{ dataRoot?: string, workflow?: string }} [opts]
 * @returns {NodeJS.ProcessEnv}
 */
export function buildAgentProxyEnv(baseEnv = process.env, opts = {}) {
  const out = { ...baseEnv };

  // 1. Propagate Caveman terse mode to child CLIs/hooks unless explicitly disabled.
  const cavemanMode = resolveCavemanMode(baseEnv);
  if (cavemanMode !== 'off' && !out.CAVEMAN_DEFAULT_MODE) {
    out.CAVEMAN_DEFAULT_MODE = cavemanMode;
  }

  // 2. Caveman Gateway routing when configured.
  const caveGw = String(baseEnv.CAVE_GATEWAY_URL || '').trim().replace(/\/$/, '');
  const caveKey = String(baseEnv.CAVE_API_KEY || '').trim();
  if (caveGw && caveKey) {
    try {
      const slug = validateCaveSlug(baseEnv.CAVE_APP_SLUG || DEFAULT_CAVE_APP_SLUG);
      if (!out.ANTHROPIC_BASE_URL) out.ANTHROPIC_BASE_URL = `${caveGw}/w/${slug}`;
      if (!out.OPENAI_BASE_URL) out.OPENAI_BASE_URL = `${caveGw}/w/${slug}/openai/v1`;
      return out;
    } catch {
      // Invalid slug: skip overriding base URLs
    }
  }

  // 3. Headroom Proxy routing when configured or managed daemon is active.
  const headroomToggle = String(baseEnv.CAREER_OPS_HEADROOM ?? '').trim().toLowerCase();
  if (['0', 'false', 'off', 'disabled', 'no'].includes(headroomToggle)) {
    return out;
  }

  let headroomUrl = String(baseEnv.HEADROOM_PROXY_URL || '').trim().replace(/\/$/, '');
  if (!headroomUrl && opts.dataRoot) {
    const state = readHeadroomState(opts.dataRoot);
    if (state?.pid && state?.baseUrl) {
      try {
        process.kill(state.pid, 0); // Check PID is alive (signal 0 sends nothing)
        headroomUrl = String(state.baseUrl).replace(/\/$/, '');
      } catch {
        // Stale PID file
      }
    }
  }

  if (headroomUrl) {
    const rootUrl = headroomUrl.replace(/\/v1$/, '');
    if (!out.ANTHROPIC_BASE_URL) out.ANTHROPIC_BASE_URL = rootUrl;
    if (!out.OPENAI_BASE_URL) out.OPENAI_BASE_URL = `${rootUrl}/v1`;
  }

  return out;
}

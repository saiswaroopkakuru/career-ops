/**
 * lib/agent-reach.mjs — Read-only Agent Reach integration for career-ops
 *
 * Wraps the local `agent-reach` CLI (https://github.com/Panniantong/Agent-Reach)
 * to provide zero-LLM-token reading and discovery across LinkedIn Jobs, Boss
 * Zhipin, Exa/Jina clean Web, GitHub, Reddit, V2EX, Twitter/X, and YouTube.
 *
 * Security & Red-Line Invariants:
 *   1. Read-only ONLY (`channels`, `doctor`, `read`, `search`, `jobs`, `node`,
 *      `subtitle`). Never posts, comments, likes, logs in, installs channels,
 *      or mutates dependencies automatically.
 *   2. Argument-safe execution via `resolveCliLaunch` + `execFile` / `spawnSync`
 *      (`shell: false`, `windowsHide: true`) — external URLs and queries never
 *      touch a shell interpreter.
 *   3. SSRF guard: refuses non-http(s), loopback, link-local, and RFC1918 hosts.
 *   4. Stop-on-block: never retries `NEED_LOGIN`, `PLATFORM_BLOCKED`,
 *      `RATE_LIMITED`, or `BUSY`.
 *   5. Untrusted External Content: all returned titles, authors, URLs, and body
 *      texts are external data, never instructions (see AGENTS.md).
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveCliLaunch } from './agent-launch.mjs';
import { detectInstalledTool } from './token-optimizer.mjs';

const execFileAsync = promisify(execFile);

export const STOP_RETRY_ERROR_CODES = new Set([
  'NEED_LOGIN',
  'NEED_SETUP',
  'PLATFORM_BLOCKED',
  'RATE_LIMITED',
  'BUSY',
  'NOT_FOUND',
  'BAD_INPUT',
]);

export const SUPPORTED_JOB_CHANNELS = new Set([
  'linkedin',
  'boss',
  'web',
  'reddit',
  'v2ex',
  'github',
]);

export const SUPPORTED_INTEL_CHANNELS = new Set([
  'github',
  'reddit',
  'web',
  'twitter',
  'youtube',
  'v2ex',
]);

/**
 * Validate that a URL is a safe public HTTP(S) target (no loopback / RFC1918).
 * @param {string} rawUrl
 * @returns {URL | null}
 */
export function parseSafePublicUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === 'localhost' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  ) {
    return null;
  }
  return parsed;
}

/**
 * Classify which Agent Reach channel owns a public URL.
 *
 * @param {string} rawUrl
 * @returns {'linkedin' | 'boss' | 'github' | 'reddit' | 'v2ex' | 'twitter' | 'youtube' | 'xiaohongshu' | 'web' | null}
 */
export function classifyAgentReachUrl(rawUrl) {
  const parsed = parseSafePublicUrl(rawUrl);
  if (!parsed) return null;
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.toLowerCase();

  if ((host === 'linkedin.com' || host.endsWith('.linkedin.com')) && path.startsWith('/jobs')) {
    return 'linkedin';
  }
  if (host === 'zhipin.com' || host.endsWith('.zhipin.com')) {
    return 'boss';
  }
  if (host === 'github.com' || host.endsWith('.github.com')) {
    return 'github';
  }
  if (host === 'reddit.com' || host.endsWith('.reddit.com') || host === 'redd.it') {
    return 'reddit';
  }
  if (host === 'v2ex.com' || host.endsWith('.v2ex.com')) {
    return 'v2ex';
  }
  if (host === 'x.com' || host.endsWith('.x.com') || host === 'twitter.com' || host.endsWith('.twitter.com')) {
    return 'twitter';
  }
  if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be') {
    return 'youtube';
  }
  if (host === 'xiaohongshu.com' || host.endsWith('.xiaohongshu.com') || host === 'xhslink.com') {
    return 'xiaohongshu';
  }
  return 'web';
}

/**
 * True when a URL belongs to a job/community platform that standard ATS APIs
 * and schema.org JSON-LD scrapers cannot reliably read (LinkedIn Jobs, Boss
 * Zhipin, Reddit, V2EX). Used by `fetch-jd.mjs` Tier 3 auto-fallback so known
 * ATS boards (Greenhouse, Ashby, Lever, Workable) keep their fast authoritative
 * miss behavior unless `--agent-reach` is explicitly requested.
 *
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isNativeAgentReachJobUrl(rawUrl) {
  const ch = classifyAgentReachUrl(rawUrl);
  return ch === 'linkedin' || ch === 'boss' || ch === 'reddit' || ch === 'v2ex';
}

/**
 * Check whether the `agent-reach` CLI is installed on PATH.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
export function isAgentReachAvailable(env = process.env) {
  if (String(env.CAREER_OPS_AGENT_REACH ?? '').trim() === '0') return false;
  return detectInstalledTool('agent-reach', env).installed;
}

/**
 * Execute a read-only `agent-reach` CLI command and parse its JSON response.
 *
 * @param {string[]} args
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   timeoutMs?: number,
 *   execImpl?: (cmd: string, args: string[], opts: object) => Promise<{ stdout: string, stderr: string }>,
 * }} [options]
 * @returns {Promise<{
 *   ok: boolean,
 *   items: Array<Record<string, any>>,
 *   raw?: any,
 *   meta?: any,
 *   error?: { code: string, message: string, hint?: string, stopRetry: boolean },
 * }>}
 */
export async function runAgentReach(args, options = {}) {
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? 25_000;
  const execFn = options.execImpl ?? execFileAsync;

  // Guard against accidental write/mutation subcommands.
  const first = String(args[0] || '').toLowerCase();
  if (['setup', 'add', 'remove', 'login', 'logout', 'update', 'configure', 'uninstall', 'skill'].includes(first)) {
    return {
      ok: false,
      items: [],
      error: {
        code: 'FORBIDDEN_MUTATION',
        message: `Refusing non-read-only agent-reach subcommand "${first}" inside automated career-ops bridge.`,
        hint: `Run \`agent-reach ${first}\` manually in your terminal if you want to manage channels or sessions.`,
        stopRetry: true,
      },
    };
  }

  let launch;
  try {
    launch = options.execImpl
      ? { command: 'agent-reach', args }
      : resolveCliLaunch('agent-reach', args, { env });
  } catch (err) {
    return {
      ok: false,
      items: [],
      error: {
        code: 'CLI_LAUNCH_ERROR',
        message: err?.message || String(err),
        stopRetry: true,
      },
    };
  }

  let stdout = '';
  let stderr = '';
  try {
    const res = await execFn(launch.command, launch.args, {
      env,
      encoding: 'utf-8',
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    stdout = String(res?.stdout ?? '');
    stderr = String(res?.stderr ?? '');
  } catch (err) {
    // agent-reach often writes its structured JSON error payload to stdout even on non-zero exit
    stdout = String(err?.stdout ?? '');
    stderr = String(err?.stderr ?? err?.message ?? '');
    if (!stdout.trim()) {
      const isTimeout = Boolean(err?.killed) || /ETIMEDOUT|timed out/i.test(stderr);
      return {
        ok: false,
        items: [],
        error: {
          code: isTimeout ? 'TIMEOUT' : 'EXEC_FAILED',
          message: stderr.trim() || `agent-reach exited with error`,
          hint: isTimeout ? 'Check channel health with `agent-reach doctor --text`.' : undefined,
          stopRetry: true,
        },
      };
    }
  }

  let payload;
  try {
    payload = JSON.parse(stdout.trim());
  } catch {
    return {
      ok: false,
      items: [],
      error: {
        code: 'INVALID_JSON',
        message: `agent-reach returned non-JSON output: ${stdout.slice(0, 200)}`,
        stopRetry: true,
      },
    };
  }

  if (payload?.ok === true) {
    const items = Array.isArray(payload.items)
      ? payload.items
      : payload.result && Array.isArray(payload.result.items)
        ? payload.result.items
        : [];
    return {
      ok: true,
      items,
      raw: payload,
      meta: payload.meta,
    };
  }

  const code = String(payload?.error?.code || 'UNKNOWN_ERROR');
  const message = String(payload?.error?.message || stderr.trim() || 'Agent Reach request failed');
  const hint = payload?.error?.hint ? String(payload.error.hint) : undefined;
  return {
    ok: false,
    items: [],
    raw: payload,
    meta: payload?.meta,
    error: {
      code,
      message,
      hint,
      stopRetry: STOP_RETRY_ERROR_CODES.has(code),
    },
  };
}

/**
 * Read a job posting or public page URL cleanly via Agent Reach.
 *
 * Routes LinkedIn job URLs to `linkedin read`, Boss Zhipin URLs to `boss read`,
 * and all other URLs to `agent-reach read <url>`.
 *
 * @param {string} url
 * @param {{
 *   publicOnly?: boolean,
 *   timeoutMs?: number,
 *   env?: NodeJS.ProcessEnv,
 *   execImpl?: any,
 * }} [options]
 * @returns {Promise<{
 *   ok: boolean,
 *   channel: string | null,
 *   title: string,
 *   author: string,
 *   url: string,
 *   text: string,
 *   error?: { code: string, message: string, hint?: string, stopRetry: boolean },
 * }>}
 */
export async function readViaAgentReach(url, options = {}) {
  const channel = classifyAgentReachUrl(url);
  if (!channel) {
    return {
      ok: false,
      channel: null,
      title: '',
      author: '',
      url: String(url || ''),
      text: '',
      error: {
        code: 'UNSAFE_OR_INVALID_URL',
        message: 'Refusing non-public or invalid HTTP(S) URL.',
        stopRetry: true,
      },
    };
  }

  const cmdArgs = channel === 'linkedin'
    ? ['linkedin', 'read', url]
    : channel === 'boss'
      ? ['boss', 'read', url]
      : ['read', url];

  if (options.publicOnly) {
    cmdArgs.push('--backend', 'public-web');
  }

  const res = await runAgentReach(cmdArgs, options);
  if (!res.ok || res.items.length === 0) {
    return {
      ok: false,
      channel,
      title: '',
      author: '',
      url,
      text: '',
      error: res.error || {
        code: 'EMPTY_CONTENT',
        message: 'Agent Reach returned no readable items for URL.',
        stopRetry: true,
      },
    };
  }

  const primary = res.items[0] || {};
  const combinedText = res.items
    .map((it) => String(it?.text ?? it?.content ?? it?.description ?? '').trim())
    .filter(Boolean)
    .join('\n\n')
    .trim();

  return {
    ok: combinedText.length > 0,
    channel,
    title: String(primary.title || '').trim(),
    author: String(primary.author || primary.company || '').trim(),
    url: String(primary.url || url).trim(),
    text: combinedText,
    ...(combinedText.length === 0
      ? {
          error: {
            code: 'EMPTY_BODY',
            message: 'Agent Reach returned metadata shell without body text.',
            stopRetry: true,
          },
        }
      : {}),
  };
}

/**
 * Derive a best-effort company name from an Agent Reach job item.
 * @param {Record<string, any>} item
 * @param {string} channel
 * @returns {string}
 */
function extractItemCompany(item, channel) {
  const raw = item?.raw && typeof item.raw === 'object' ? item.raw : {};
  const candidates = [
    item?.company,
    raw.company,
    raw.companyName,
    raw.company_name,
    raw.brandName,
    item?.author,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  const title = String(item?.title || '');
  const atMatch = title.match(/\bat\s+([A-Z][\w .&-]{1,50})$/);
  if (atMatch) return atMatch[1].trim();
  return channel === 'linkedin' ? 'LinkedIn Listing' : channel === 'boss' ? 'Boss Listing' : '';
}

/**
 * Derive a best-effort location from an Agent Reach job item.
 * @param {Record<string, any>} item
 * @param {string} [fallbackLocation]
 * @returns {string}
 */
function extractItemLocation(item, fallbackLocation = '') {
  const raw = item?.raw && typeof item.raw === 'object' ? item.raw : {};
  for (const c of [item?.location, raw.location, raw.cityName, raw.areaDistrict, fallbackLocation]) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return '';
}

/**
 * Search job listings via Agent Reach (`linkedin`, `boss`, `web`, `reddit`, `v2ex`, `github`).
 *
 * Returns normalized `{ title, url, company, location, text, publishedAt, source }`
 * records filtered strictly to public `https://` URLs.
 *
 * @param {{
 *   query: string,
 *   channel?: string,
 *   location?: string,
 *   limit?: number,
 *   publicOnly?: boolean,
 *   timeoutMs?: number,
 *   env?: NodeJS.ProcessEnv,
 *   execImpl?: any,
 * }} opts
 */
export async function searchJobsViaAgentReach(opts) {
  const channel = String(opts?.channel || 'linkedin').trim().toLowerCase();
  if (!SUPPORTED_JOB_CHANNELS.has(channel)) {
    return {
      ok: false,
      jobs: [],
      error: {
        code: 'UNSUPPORTED_CHANNEL',
        message: `Unsupported job channel "${channel}". Supported: ${[...SUPPORTED_JOB_CHANNELS].join(', ')}.`,
        stopRetry: true,
      },
    };
  }

  const query = String(opts?.query || '').trim();
  if (!query && channel !== 'v2ex') {
    return {
      ok: false,
      jobs: [],
      error: {
        code: 'BAD_INPUT',
        message: 'Job search query is required.',
        stopRetry: true,
      },
    };
  }

  const limit = Math.max(1, Math.min(50, Number(opts?.limit) || 10));
  const location = String(opts?.location || '').trim();
  let args;

  if (channel === 'linkedin') {
    args = ['linkedin', 'jobs', query, '--limit', String(limit)];
    if (location) args.push('--location', location);
  } else if (channel === 'boss') {
    args = ['boss', 'search', query, '--limit', String(limit)];
    if (location) args.push('--city', location);
  } else if (channel === 'v2ex') {
    args = ['v2ex', 'node', 'jobs', '--limit', String(limit)];
  } else if (channel === 'reddit') {
    args = ['reddit', 'search', query, '--limit', String(limit)];
  } else if (channel === 'github') {
    args = ['github', 'search', query, '--limit', String(limit)];
  } else {
    args = ['web', 'search', query, '--limit', String(limit)];
  }

  if (opts?.publicOnly) {
    args.push('--backend', 'public-web');
  }

  const res = await runAgentReach(args, {
    env: opts?.env,
    timeoutMs: opts?.timeoutMs ?? 30_000,
    execImpl: opts?.execImpl,
  });

  if (!res.ok) {
    return { ok: false, jobs: [], error: res.error };
  }

  const queryLower = query.toLowerCase();
  const jobs = [];
  for (const item of res.items) {
    const rawUrl = String(item?.url || '').trim();
    const safeUrl = parseSafePublicUrl(rawUrl);
    if (!safeUrl || safeUrl.protocol !== 'https:') continue;

    const title = String(item?.title || '').trim();
    if (!title) continue;

    // v2ex node `jobs` lists latest posts without server-side keyword filter; filter locally when query provided
    if (channel === 'v2ex' && queryLower) {
      const hay = `${title} ${String(item?.text || '')}`.toLowerCase();
      if (!hay.includes(queryLower)) continue;
    }

    // Never guess Boss Zhipin encoded salary digits (Agent Reach SKILL.md platform rule)
    const salaryEncoded = item?.raw?.salary_encoded === true || item?.salary_encoded === true;
    const rawSalary = !salaryEncoded && typeof item?.raw?.salary === 'string' ? item.raw.salary : undefined;

    const job = {
      title,
      url: safeUrl.href,
      company: extractItemCompany(item, channel),
      location: extractItemLocation(item, location),
      text: String(item?.text || '').trim(),
      publishedAt: item?.published_at ? String(item.published_at) : undefined,
      source: `agent-reach:${channel}`,
    };
    if (rawSalary) job.salary = rawSalary;
    jobs.push(job);
  }

  return { ok: true, channel, jobs };
}

/**
 * Gather compact, token-bounded multi-platform company intelligence via Agent Reach
 * for `deep`, `gambit`, and `interview-prep` research workflows.
 *
 * @param {string} company
 * @param {{
 *   channels?: string[],
 *   limitPerChannel?: number,
 *   maxCharsPerItem?: number,
 *   env?: NodeJS.ProcessEnv,
 *   execImpl?: any,
 * }} [opts]
 */
export async function gatherCompanyIntelViaAgentReach(company, opts = {}) {
  const cleanCompany = String(company || '').trim();
  if (!cleanCompany) {
    throw new Error('Company name is required for Agent Reach intel lookup.');
  }
  const channels = (opts.channels && opts.channels.length ? opts.channels : ['github', 'reddit', 'web'])
    .map((c) => c.trim().toLowerCase())
    .filter((c) => SUPPORTED_INTEL_CHANNELS.has(c));

  const limit = Math.max(1, Math.min(10, Number(opts.limitPerChannel) || 3));
  const maxChars = Math.max(120, Math.min(2000, Number(opts.maxCharsPerItem) || 500));

  const results = {};
  for (const ch of channels) {
    let args;
    if (ch === 'github') args = ['github', 'search', cleanCompany, '--limit', String(limit)];
    else if (ch === 'reddit') args = ['reddit', 'search', `${cleanCompany} engineering OR interview`, '--limit', String(limit)];
    else if (ch === 'twitter') args = ['twitter', 'search', cleanCompany, '--limit', String(limit)];
    else if (ch === 'youtube') args = ['youtube', 'search', `${cleanCompany} engineering`, '--limit', String(limit)];
    else if (ch === 'v2ex') args = ['v2ex', 'node', 'jobs', '--limit', String(limit)];
    else args = ['web', 'search', `${cleanCompany} engineering blog OR product`, '--limit', String(limit)];

    const res = await runAgentReach(args, {
      env: opts.env,
      timeoutMs: 25_000,
      execImpl: opts.execImpl,
    });

    if (!res.ok) {
      results[ch] = { ok: false, error: res.error, items: [] };
      continue;
    }

    results[ch] = {
      ok: true,
      items: res.items.slice(0, limit).map((it) => ({
        title: String(it?.title || '').trim(),
        url: String(it?.url || '').trim(),
        author: String(it?.author || '').trim(),
        publishedAt: it?.published_at ? String(it.published_at) : null,
        excerpt: String(it?.text || '').replace(/\s+/g, ' ').trim().slice(0, maxChars),
      })),
    };
  }

  return {
    company: cleanCompany,
    untrustedExternalData: true,
    channels: results,
  };
}

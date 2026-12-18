// @ts-check
/**
 * plugins/agent-reach/index.mjs — Bundled Agent Reach plugin for career-ops
 *
 * Bridges the local `agent-reach` CLI into career-ops's official plugin system:
 *   - `search`:   `node plugins.mjs run agent-reach search "Senior AI Engineer"`
 *   - `ingest`:   `node plugins.mjs run agent-reach ingest` (reads queries/channels from config/plugins.yml)
 *   - `provider`: `provider: agent-reach` entries inside `portals.yml` during `node scan.mjs`
 *
 * When a returned job item also carries description text >= 50 chars, caches it
 * under `{DATA_ROOT}/jds/{slug}-{hash}.md` so downstream evaluators read the JD
 * locally at zero fetch/LLM token cost.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as yaml from 'js-yaml';
import { localToday } from '../../lib/local-today.mjs';
import {
  isAgentReachAvailable,
  searchJobsViaAgentReach,
} from '../../lib/agent-reach.mjs';

const JDS_DIR = 'jds';
const MIN_JD_BODY_CHARS = 50;

function slugify(text) {
  const slug = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  if (slug) return slug;
  const hash = createHash('sha1').update(String(text || '')).digest('hex').slice(0, 10);
  return `jd-${hash}`;
}

function maybeCacheJd(job, root, dryRun = false) {
  if (dryRun || !root || !job?.text || job.text.length < MIN_JD_BODY_CHARS) return;
  try {
    const jdsDir = join(root, JDS_DIR);
    mkdirSync(jdsDir, { recursive: true });
    const baseSlug = slugify(`${job.company || 'job'}-${job.title}`);
    const urlHash = createHash('sha1')
      .update(String(job.url || `${job.company}-${job.title}`))
      .digest('hex')
      .slice(0, 10);
    const filepath = join(jdsDir, `${baseSlug}-${urlHash}.md`);
    if (existsSync(filepath)) return;
    const frontmatter = yaml.dump({
      title: job.title,
      company: job.company || 'Unknown',
      url: job.url,
      location: job.location || '',
      scraped: localToday(),
      source: job.source || 'agent-reach',
    });
    const content = `---\n${frontmatter}---\n\n# ${job.title}${job.company ? ` — ${job.company}` : ''}\n\n${job.text}\n`;
    writeFileSync(filepath, content, { encoding: 'utf-8', flag: 'wx' });
  } catch {
    // Non-fatal cache miss
  }
}

function ensureInstalledOrThrow(ctx) {
  const execImpl = ctx?.execImpl;
  if (!execImpl && !isAgentReachAvailable(ctx?.env || process.env)) {
    throw new Error(
      'agent-reach CLI not found on PATH. Install Agent Reach (https://github.com/Panniantong/Agent-Reach) or run `node reach.mjs doctor`.'
    );
  }
}

export default {
  provider: {
    id: 'agent-reach',
    detect() {
      return null;
    },

    /**
     * portals.yml provider entry:
     *   - name: "LinkedIn — Applied AI Engineer"
     *     provider: agent-reach
     *     channel: linkedin
     *     query: "Applied AI Engineer"
     *     location: "San Francisco"
     *     limit: 15
     */
    async fetch(entry, ctx) {
      ensureInstalledOrThrow(ctx);
      const channel = String(entry.channel || ctx?.settings?.channel || ctx?.env?.AGENT_REACH_CHANNEL || 'linkedin');
      const query = String(entry.query || entry.keywords || '').trim();
      if (!query && channel !== 'v2ex') {
        throw new Error(`agent-reach: entry "${entry.name}" is missing 'query'`);
      }
      const location = String(entry.location || entry.city || ctx?.settings?.location || ctx?.env?.AGENT_REACH_LOCATION || '');
      const limit = Number(entry.limit || ctx?.settings?.limit || 10);
      const res = await searchJobsViaAgentReach({
        query,
        channel,
        location,
        limit,
        publicOnly: Boolean(entry.public_only ?? ctx?.settings?.public_only),
        timeoutMs: entry.timeout_ms ?? 30_000,
        env: ctx?.env || process.env,
        execImpl: ctx?.execImpl,
      });

      if (!res.ok) {
        const hint = res.error?.hint ? ` (${res.error.hint})` : '';
        throw new Error(`agent-reach (${channel}) [${res.error?.code}]: ${res.error?.message}${hint}`);
      }

      const dataRoot = ctx?.dataRoot || ctx?.root;
      for (const job of res.jobs) {
        maybeCacheJd(job, dataRoot, Boolean(ctx?.dryRun));
      }
      return res.jobs.map(({ title, url, company, location: loc, salary }) => ({
        title,
        url,
        ...(company ? { company } : {}),
        ...(loc ? { location: loc } : {}),
        ...(salary !== undefined ? { salary } : {}),
      }));
    },
  },

  /**
   * search hook:
   *   node plugins.mjs run agent-reach search "Staff AI Engineer"
   */
  async search(query, ctx) {
    ensureInstalledOrThrow(ctx);
    const channel = String(ctx?.settings?.channel || ctx?.env?.AGENT_REACH_CHANNEL || 'linkedin');
    const location = String(ctx?.settings?.location || ctx?.env?.AGENT_REACH_LOCATION || '');
    const limit = Number(ctx?.settings?.limit || 10);

    const res = await searchJobsViaAgentReach({
      query: String(query || '').trim(),
      channel,
      location,
      limit,
      publicOnly: Boolean(ctx?.settings?.public_only),
      env: ctx?.env || process.env,
      execImpl: ctx?.execImpl,
    });

    if (!res.ok) {
      const hint = res.error?.hint ? ` (${res.error.hint})` : '';
      throw new Error(`agent-reach (${channel}) [${res.error?.code}]: ${res.error?.message}${hint}`);
    }

    const dataRoot = ctx?.dataRoot || ctx?.root;
    for (const job of res.jobs) {
      maybeCacheJd(job, dataRoot, Boolean(ctx?.dryRun));
    }
    return res.jobs;
  },

  /**
   * ingest hook:
   *   node plugins.mjs run agent-reach ingest
   * Reads `queries` (array of strings or `{ query, channel, location, limit }`)
   * from `config/plugins.yml` -> `plugins.agent-reach`.
   */
  async ingest(_payload, ctx) {
    ensureInstalledOrThrow(ctx);
    const settings = ctx?.settings || {};
    const defaultChannel = String(settings.channel || ctx?.env?.AGENT_REACH_CHANNEL || 'linkedin');
    const defaultLocation = String(settings.location || ctx?.env?.AGENT_REACH_LOCATION || '');
    const defaultLimit = Number(settings.limit || 10);
    const rawQueries = Array.isArray(settings.queries) ? settings.queries : [];

    if (rawQueries.length === 0) {
      ctx?.log?.(
        'agent-reach ingest: no queries configured under plugins.agent-reach.queries in config/plugins.yml. ' +
        'Add queries there or run: node plugins.mjs run agent-reach search "<query>" (or: node reach.mjs jobs "<query>" --add).'
      );
      return [];
    }

    const collected = [];
    const dataRoot = ctx?.dataRoot || ctx?.root;
    for (const entry of rawQueries) {
      const spec = typeof entry === 'string' ? { query: entry } : (entry || {});
      const q = String(spec.query || '').trim();
      const ch = String(spec.channel || defaultChannel);
      if (!q && ch !== 'v2ex') continue;

      const res = await searchJobsViaAgentReach({
        query: q,
        channel: ch,
        location: String(spec.location ?? defaultLocation),
        limit: Number(spec.limit || defaultLimit),
        publicOnly: Boolean(spec.public_only ?? settings.public_only),
        env: ctx?.env || process.env,
        execImpl: ctx?.execImpl,
      });

      if (!res.ok) {
        ctx?.log?.(`⚠️ agent-reach (${ch}) skipped "${q}": [${res.error?.code}] ${res.error?.message}`);
        continue;
      }
      for (const job of res.jobs) {
        maybeCacheJd(job, dataRoot, Boolean(ctx?.dryRun));
        collected.push(job);
      }
    }
    return collected;
  },
};

#!/usr/bin/env node
/**
 * reach.mjs — Zero-LLM Agent Reach CLI for career-ops
 *
 * Read-only job discovery, clean JD extraction, and multi-platform company
 * intelligence powered by `agent-reach` — saving 15k-30k HTML tokens per page
 * and feeding deduplicated listings directly into `data/pipeline.md`.
 *
 * Usage:
 *   node reach.mjs doctor
 *   node reach.mjs jobs "<query>" [--channel linkedin|boss|web|reddit|v2ex|github] [--location "<loc>"] [--limit 10] [--public-only] [--add] [--json]
 *   node reach.mjs read <url> [--public-only] [--json]
 *   node reach.mjs intel "<company>" [--channels github,reddit,web,twitter,youtube] [--limit 3] [--json]
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { getCareerOpsRoot } from './path-resolver.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import { resolveCliLaunch } from './lib/agent-launch.mjs';
import { loadYaml } from './lib/yaml-document.mjs';
import { createAdmissionGate, formatSkipCounts } from './lib/admission-gate.mjs';
import { localToday } from './lib/local-today.mjs';
import { appendToPipeline, appendToScanHistory, PORTALS_PATH } from './scan.mjs';
import { canonicalJobKey } from './url-key.mjs';
import {
  SUPPORTED_INTEL_CHANNELS,
  SUPPORTED_JOB_CHANNELS,
  gatherCompanyIntelViaAgentReach,
  isAgentReachAvailable,
  readViaAgentReach,
  searchJobsViaAgentReach,
} from './lib/agent-reach.mjs';

const DATA_ROOT = getCareerOpsRoot();

try {
  const { config } = await import('dotenv');
  config({ path: [join(DATA_ROOT, '.env'), join(process.cwd(), '.env')], quiet: true });
} catch {
  // dotenv optional
}

const USAGE = `Usage: node reach.mjs <command> [options]

Commands:
  doctor                     Check installed Agent Reach channels & tool versions
  jobs "<query>" [options]   Search jobs across LinkedIn, Boss Zhipin, Web, Reddit, V2EX, GitHub
  read <url> [options]       Read a job posting or public post as clean, low-token text
  intel "<company>" [opts]   Gather compact multi-platform company intel (GitHub, Reddit, Web, X, YouTube)

Jobs options:
  --channel <name>           Channel (${[...SUPPORTED_JOB_CHANNELS].join('|')}; default: linkedin)
  --location "<loc>"         City or country filter (passed to linkedin --location / boss --city)
  --limit <N>                Maximum results (default: 10, max: 50)
  --public-only              Use anonymous public-web access only (--backend public-web)
  --add                      Admit new postings into data/pipeline.md through the career-ops gate
  --json                     Print structured JSON output

Read options:
  --public-only              Use anonymous public-web access only
  --json                     Print structured JSON output

Intel options:
  --channels <csv>           Comma-separated channels (${[...SUPPORTED_INTEL_CHANNELS].join(',')}; default: github,reddit,web)
  --limit <N>                Max items per channel (default: 3)
  --json                     Print structured JSON output
  --help, -h                 Show this help message
`;

function loadPortalsConfig() {
  if (!existsSync(PORTALS_PATH)) return {};
  try {
    return loadYaml(readFileSync(PORTALS_PATH, 'utf-8')) || {};
  } catch {
    return {};
  }
}

function existingPipelineKeys(pipelinePath) {
  const keys = new Set();
  if (!existsSync(pipelinePath)) return keys;
  const text = readFileSync(pipelinePath, 'utf-8');
  for (const m of text.matchAll(/- \[[ xX!]\]\s+(\S+)/g)) {
    keys.add(canonicalJobKey(m[1]) || m[1]);
  }
  return keys;
}

function cmdDoctor(args) {
  if (!isAgentReachAvailable()) {
    console.error('✗ agent-reach CLI is not installed on PATH.');
    console.error('  Install: https://github.com/Panniantong/Agent-Reach');
    process.exit(1);
  }
  const doctorArgs = args.includes('--json') ? ['doctor'] : ['doctor', '--text'];
  const launch = resolveCliLaunch('agent-reach', doctorArgs);
  const res = spawnSync(launch.command, launch.args, { stdio: 'inherit', windowsHide: false });
  process.exitCode = res.status ?? 1;
}

async function cmdJobs(args) {
  let channel = process.env.AGENT_REACH_CHANNEL || 'linkedin';
  let location = process.env.AGENT_REACH_LOCATION || '';
  let limit = 10;
  let publicOnly = false;
  let addToPipe = false;
  let jsonOut = false;
  const queryParts = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--channel' && args[i + 1]) channel = args[++i];
    else if (a.startsWith('--channel=')) channel = a.slice('--channel='.length);
    else if (a === '--location' && args[i + 1]) location = args[++i];
    else if (a.startsWith('--location=')) location = a.slice('--location='.length);
    else if (a === '--limit' && args[i + 1]) limit = Number(args[++i]);
    else if (a.startsWith('--limit=')) limit = Number(a.slice('--limit='.length));
    else if (a === '--public-only') publicOnly = true;
    else if (a === '--add') addToPipe = true;
    else if (a === '--json') jsonOut = true;
    else if (!a.startsWith('--')) queryParts.push(a);
  }

  const query = queryParts.join(' ').trim();
  const res = await searchJobsViaAgentReach({
    query,
    channel,
    location,
    limit,
    publicOnly,
  });

  if (!res.ok) {
    if (jsonOut) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.error(`✗ Agent Reach (${channel}) [${res.error?.code}]: ${res.error?.message}`);
      if (res.error?.hint) console.error(`  Hint: ${res.error.hint}`);
    }
    process.exitCode = 1;
    return;
  }

  let admittedCount = 0;
  let skippedSummary = '';
  if (addToPipe && res.jobs.length > 0) {
    const pipelinePath = process.env.CAREER_OPS_PIPELINE || join(DATA_ROOT, 'data', 'pipeline.md');
    const seenInPipe = existingPipelineKeys(pipelinePath);
    const deduped = res.jobs.filter((j) => {
      const k = canonicalJobKey(j.url) || j.url;
      if (seenInPipe.has(k)) return false;
      seenInPipe.add(k);
      return true;
    });
    const gate = createAdmissionGate({ config: loadPortalsConfig() });
    const { admitted } = gate.partition(deduped);
    skippedSummary = formatSkipCounts(gate.counts);
    admittedCount = admitted.length;
    if (admitted.length > 0) {
      await appendToPipeline(admitted, { pipelinePath });
      await appendToScanHistory(admitted, localToday(), 'added');
    }
  }

  if (jsonOut) {
    console.log(JSON.stringify({ ...res, admittedCount, skippedSummary }, null, 2));
    return;
  }

  console.log(`\nAgent Reach (${channel}) — ${res.jobs.length} listing(s) found`);
  for (const j of res.jobs) {
    const meta = [j.company, j.location, j.salary].filter(Boolean).join(' · ');
    console.log(`  • ${j.title}${meta ? ` (${meta})` : ''}\n    ${j.url}`);
  }
  if (addToPipe) {
    console.log(
      `\n→ Pipeline admission: ${admittedCount} added${skippedSummary ? ` (skipped: ${skippedSummary})` : ''}.`
    );
  }
}

async function cmdRead(args) {
  const publicOnly = args.includes('--public-only');
  const jsonOut = args.includes('--json');
  const url = args.find((a) => !a.startsWith('--'));
  if (!url) {
    console.error('Usage: node reach.mjs read <url> [--public-only] [--json]');
    process.exit(1);
  }

  const res = await readViaAgentReach(url, { publicOnly });
  if (!res.ok) {
    if (jsonOut) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.error(`✗ Agent Reach read [${res.error?.code}]: ${res.error?.message}`);
      if (res.error?.hint) console.error(`  Hint: ${res.error.hint}`);
    }
    process.exitCode = 1;
    return;
  }

  if (jsonOut) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (res.title) console.log(`# ${res.title}${res.author ? ` — ${res.author}` : ''}\n`);
  console.log(res.text);
}

async function cmdIntel(args) {
  let channels = ['github', 'reddit', 'web'];
  let limit = 3;
  let jsonOut = false;
  const companyParts = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--channels' && args[i + 1]) channels = args[++i].split(',');
    else if (a.startsWith('--channels=')) channels = a.slice('--channels='.length).split(',');
    else if (a === '--limit' && args[i + 1]) limit = Number(args[++i]);
    else if (a.startsWith('--limit=')) limit = Number(a.slice('--limit='.length));
    else if (a === '--json') jsonOut = true;
    else if (!a.startsWith('--')) companyParts.push(a);
  }

  const company = companyParts.join(' ').trim();
  if (!company) {
    console.error('Usage: node reach.mjs intel "<company>" [--channels github,reddit,web] [--limit 3] [--json]');
    process.exit(1);
  }

  const intel = await gatherCompanyIntelViaAgentReach(company, {
    channels,
    limitPerChannel: limit,
  });

  if (jsonOut) {
    console.log(JSON.stringify(intel, null, 2));
    return;
  }

  console.log(`\nAgent Reach Company Intel: ${intel.company} (untrusted external data)`);
  console.log('===================================================================');
  for (const [ch, block] of Object.entries(intel.channels)) {
    console.log(`\n[${ch}]`);
    if (!block.ok) {
      console.log(`  ⚠️ ${block.error?.code}: ${block.error?.message}`);
      continue;
    }
    if (block.items.length === 0) {
      console.log('  (no items)');
      continue;
    }
    for (const it of block.items) {
      console.log(`  • ${it.title || '(untitled)'}${it.url ? ` — ${it.url}` : ''}`);
      if (it.excerpt) console.log(`    ${it.excerpt}`);
    }
  }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log(USAGE);
    return;
  }
  switch (cmd) {
    case 'doctor':
      return cmdDoctor(rest);
    case 'jobs':
    case 'search':
      return cmdJobs(rest);
    case 'read':
      return cmdRead(rest);
    case 'intel':
    case 'company':
      return cmdIntel(rest);
    default:
      console.error(`Unknown command "${cmd}".\n\n${USAGE}`);
      process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(`reach error: ${err?.message || err}`);
    process.exitCode = 1;
  });
}

// tests/token-optimizer.test.mjs — Unit tests for Caveman compression,
// Headroom Proxy routing, Caveman Gateway routing, and context-budget integration.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import {
  assertSafeProxyUrl,
  buildAgentProxyEnv,
  buildCavemanOutputRule,
  cavemanCompressMarkdown,
  inspectHeadroomHealth,
  isCavemanEnabled,
  pruneHeadlessOfertaSections,
  resolveCavemanMode,
  resolveLlmProxy,
  validateCaveSlug,
} from '../lib/token-optimizer.mjs';
import { buildBudgetedPrompt } from '../lib/context-budget.mjs';
import { isLlmRequestUrl } from '../lib/llm-outbound.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

test('resolveCavemanMode honors env precedence and off/ultracave aliases', () => {
  assert.equal(resolveCavemanMode({}), 'caveman');
  assert.equal(resolveCavemanMode({ CAREER_OPS_CAVEMAN: '0' }), 'off');
  assert.equal(resolveCavemanMode({ CAREER_OPS_CAVEMAN: 'off' }), 'off');
  assert.equal(resolveCavemanMode({ CAVEMAN_DEFAULT_MODE: 'manual' }), 'off');
  assert.equal(resolveCavemanMode({ CAREER_OPS_CAVEMAN: 'ultra' }), 'ultracave');
  assert.equal(resolveCavemanMode({ CAREER_OPS_CAVEMAN: 'ultracave', CAVEMAN_DEFAULT_MODE: 'off' }), 'ultracave');
  assert.equal(isCavemanEnabled({ CAREER_OPS_CAVEMAN: 'caveman' }), true);
  assert.equal(isCavemanEnabled({ CAREER_OPS_CAVEMAN: 'false' }), false);
});

test('cavemanCompressMarkdown shrinks prose while preserving code, quotes, headings, URLs, and negations verbatim', () => {
  const sample = [
    '---',
    'name: sample-doc',
    '---',
    '',
    '## Scoring System',
    '',
    '═══════════════════════════════════════════════════════',
    'You should always make sure to run the verification script in order to check that the output is valid.',
    'Furthermore, it is important to note that you must NEVER invent metrics or drop not/no/only rules.',
    'Keep exact status "Proceed with Caution" and URL https://openrouter.ai/api/v1/models intact.',
    'Inline command `node reserve-report-num.mjs --release 001` stays untouched.',
    '',
    '```bash',
    '# Comment inside fenced block must survive byte-for-byte',
    'node verify-cv-facts.mjs   --strict "the exact spacing"',
    '```',
  ].join('\n');

  const res = cavemanCompressMarkdown(sample, { mode: 'caveman' });
  assert.ok(res.afterTokens < res.beforeTokens, `expected token reduction (${res.beforeTokens} -> ${res.afterTokens})`);
  assert.ok(res.savedTokens > 15);
  assert.ok(res.text.includes('## Scoring System'));
  assert.ok(res.text.includes('"Proceed with Caution"'));
  assert.equal(res.text.match(/https?:\/\/\S+/)?.[0], 'https://openrouter.ai/api/v1/models');
  assert.ok(res.text.includes('`node reserve-report-num.mjs --release 001`'));
  assert.ok(res.text.includes('# Comment inside fenced block must survive byte-for-byte'));
  assert.ok(res.text.includes('node verify-cv-facts.mjs   --strict "the exact spacing"'));
  assert.ok(res.text.includes('NEVER'));
  assert.ok(res.text.includes('not/no/only'));
  assert.ok(!res.text.includes('══════════'));

  const indentedSample = [
    '- Step 1:',
    '  ```bash',
    '  echo "You should always utilize the tool in order to test"',
    '  ```',
    '- Outside prose should still utilize shorter wording.',
  ].join('\n');
  const indentedRes = cavemanCompressMarkdown(indentedSample, { mode: 'caveman' });
  assert.ok(indentedRes.text.includes('echo "You should always utilize the tool in order to test"'));
  assert.ok(indentedRes.text.includes('- Outside prose should still use shorter wording.'));
});

test('pruneHeadlessOfertaSections strips tool-only sections while keeping all A-H report rules', () => {
  const rawOferta = readFileSync(join(ROOT, 'modes', 'oferta.md'), 'utf-8');
  const { text, prunedSections } = pruneHeadlessOfertaSections(rawOferta);

  assert.ok(prunedSections.length >= 4, `expected >=4 pruned sections, got ${prunedSections.join(', ')}`);
  assert.ok(!text.includes('## Liveness gate (URL inputs)'));
  assert.ok(!text.includes('## Bounded Research Budget'));
  assert.ok(!text.includes('### 1b. Embed ATS keyword coverage'));

  for (const required of [
    '## Dealbreaker gate',
    '## Step 0 — Archetype Detection',
    '## Block A — Role Summary',
    '## Block B — Match with CV',
    '## Block G — Posting Legitimacy',
    '## Verdict (lead)',
    '## Risk Summary',
    '## Score Evidence',
    '## H) Draft Application Answers (draft)',
    '## Machine Summary',
  ]) {
    assert.ok(text.includes(required), `pruned oferta.md lost required section: ${required}`);
  }
});

test('buildBudgetedPrompt with cavemanMode compacts system instructions without altering CV or JD', () => {
  const shared = readFileSync(join(ROOT, 'modes', '_shared.md'), 'utf-8');
  const oferta = readFileSync(join(ROOT, 'modes', 'oferta.md'), 'utf-8');
  const cv = '# Exact Candidate\n\n### Acme Corp — Austin, TX\n- Reduced latency by 42.7% across 19 services in order to save cost.';
  const jd = 'We are looking for a Staff Engineer who will basically utilize Rust and Kubernetes in order to scale.';

  const baseline = buildBudgetedPrompt({
    sharedContent: shared,
    ofertaContent: oferta,
    cvContent: cv,
    jdText: jd,
    jdInContext: true,
    noCompress: true,
  });

  const optimized = buildBudgetedPrompt({
    sharedContent: shared,
    ofertaContent: oferta,
    cvContent: cv,
    jdText: jd,
    jdInContext: true,
    cavemanMode: 'caveman',
    pruneGenerationSections: true,
    headlessToolless: true,
  });

  assert.ok(
    optimized.budgetReport.afterTokens < baseline.budgetReport.beforeTokens - 2500,
    `expected >2500 token savings, got ${baseline.budgetReport.beforeTokens} -> ${optimized.budgetReport.afterTokens}`
  );
  // Candidate CV and raw JD must NEVER be altered by Caveman compression.
  assert.ok(optimized.contextBody.includes(cv), 'cv.md must remain byte-exact');
  assert.ok(optimized.contextBody.includes(jd), 'JD text must remain byte-exact');
  assert.match(buildCavemanOutputRule('caveman'), /Caveman Output Rule/);
  assert.equal(buildCavemanOutputRule('off'), '');

  const indiaShared = `${shared}\n\n## Indian market rules (IMPORTANT)\n\nNotice periods of 60-90 days are standard; do not penalize.\n`;
  const indiaPrompt = buildBudgetedPrompt({
    sharedContent: indiaShared,
    ofertaContent: oferta,
    cvContent: cv,
    jdText: jd,
    cavemanMode: 'caveman',
    pruneGenerationSections: true,
    headlessToolless: true,
  });
  assert.ok(indiaPrompt.contextBody.includes('## Indian market rules (IMPORTANT)'));
  assert.ok(indiaPrompt.contextBody.includes('Notice periods of 60-90 days'));
});

test('resolveLlmProxy routes through Caveman Gateway and Headroom Proxy while honoring explicit --url and OpenRouter guard', async () => {
  // 1. Explicit --url CLI flag always wins
  const directOverride = await resolveLlmProxy({
    protocol: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    apiKey: 'gsk_123',
    explicitUrl: true,
    env: {
      CAVE_GATEWAY_URL: 'https://gateway.caveman.so',
      CAVE_API_KEY: 'cave_secret',
      HEADROOM_PROXY_URL: 'http://127.0.0.1:8787',
    },
  });
  assert.equal(directOverride.via, 'direct');
  assert.equal(directOverride.baseUrl, 'https://api.groq.com/openai/v1');

  // 2. Caveman Gateway (byok + stored)
  const caveByok = await resolveLlmProxy({
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-openai-key',
    workflow: 'evaluate',
    env: {
      CAVE_GATEWAY_URL: 'https://gateway.caveman.so/',
      CAVE_API_KEY: 'cave_key_1',
      CAVE_APP_SLUG: 'career-ops',
    },
  });
  assert.equal(caveByok.via, 'caveman-gateway');
  assert.equal(caveByok.baseUrl, 'https://gateway.caveman.so/w/career-ops/openai/v1');
  assert.equal(caveByok.headers['x-cave-api-key'], 'cave_key_1');
  assert.equal(caveByok.headers['x-cave-upstream-key'], 'sk-openai-key');
  assert.equal(caveByok.headers['x-cave-workflow'], 'evaluate');

  const caveStored = await resolveLlmProxy({
    protocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com',
    apiKey: 'gem-key',
    env: {
      CAVE_GATEWAY_URL: 'https://gateway.caveman.so',
      CAVE_API_KEY: 'cave_key_2',
      CAVE_PROVIDER_KEYS: 'stored',
    },
  });
  assert.equal(caveStored.via, 'caveman-gateway');
  assert.equal(caveStored.baseUrl, 'https://gateway.caveman.so/w/career-ops/gemini');
  assert.equal(caveStored.headers['x-cave-upstream-key'], undefined);

  // 3. Headroom Proxy for OpenAI vs OpenRouter upstream safety
  const headroomOpenAi = await resolveLlmProxy({
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    env: { HEADROOM_PROXY_URL: 'http://127.0.0.1:8787' },
  });
  assert.equal(headroomOpenAi.via, 'headroom-proxy');
  assert.equal(headroomOpenAi.baseUrl, 'http://127.0.0.1:8787/v1');

  const headroomOpenRouterDefault = await resolveLlmProxy({
    protocol: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    env: { HEADROOM_PROXY_URL: 'http://127.0.0.1:8787' },
  });
  assert.equal(headroomOpenRouterDefault.via, 'direct');

  const headroomOpenRouterEnabled = await resolveLlmProxy({
    protocol: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    env: {
      HEADROOM_PROXY_URL: 'http://127.0.0.1:8787',
      HEADROOM_BACKEND: 'openrouter',
    },
  });
  assert.equal(headroomOpenRouterEnabled.via, 'headroom-proxy');
  assert.equal(headroomOpenRouterEnabled.baseUrl, 'http://127.0.0.1:8787/v1');

  // 4. Spawned CLI proxy env + outbound PII host detection
  const agentEnv = buildAgentProxyEnv({
    HEADROOM_PROXY_URL: 'http://127.0.0.1:8787',
    CAREER_OPS_CAVEMAN: 'ultracave',
  });
  assert.equal(agentEnv.ANTHROPIC_BASE_URL, 'http://127.0.0.1:8787');
  assert.equal(agentEnv.OPENAI_BASE_URL, 'http://127.0.0.1:8787/v1');
  assert.equal(agentEnv.CAVEMAN_DEFAULT_MODE, 'ultracave');

  assert.throws(() => validateCaveSlug('Bad Slug!'), /Invalid CAVE_APP_SLUG/);
  assert.equal(isLlmRequestUrl('http://127.0.0.1:8787/v1/chat/completions'), true);
  assert.equal(isLlmRequestUrl('https://gateway.caveman.so/w/career-ops/openai/v1/chat/completions'), true);

  assert.throws(() => assertSafeProxyUrl('http://proxy.lan:8787'), /non-HTTPS remote/);
  assert.equal(assertSafeProxyUrl('https://proxy.lan:8787/'), 'https://proxy.lan:8787');
  await assert.rejects(
    () =>
      resolveLlmProxy({
        protocol: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        env: { HEADROOM_OPENROUTER_URL: 'http://proxy.lan:8787' },
      }),
    /non-HTTPS remote/
  );
});

test('inspectHeadroomHealth rejects 404/foreign services and accepts Headroom /health JSON', async () => {
  let mode = 'foreign404';
  const srv = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (mode === 'foreign404') {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: { type: 'cave_gateway_error', code: 'cave_route_not_found' } }));
      return;
    }
    res.statusCode = 200;
    res.end(JSON.stringify({ status: 'healthy', service: 'headroom', mode: 'cache' }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const addr = srv.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const foreign = await inspectHeadroomHealth(baseUrl, 500);
    assert.equal(foreign.ok, false);

    mode = 'headroom200';
    const healthy = await inspectHeadroomHealth(baseUrl, 500);
    assert.equal(healthy.ok, true);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

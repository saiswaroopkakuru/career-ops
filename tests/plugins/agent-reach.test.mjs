// tests/plugins/agent-reach.test.mjs — Unit tests for Agent Reach bridge and bundled plugin
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  classifyAgentReachUrl,
  gatherCompanyIntelViaAgentReach,
  isNativeAgentReachJobUrl,
  parseSafePublicUrl,
  readViaAgentReach,
  runAgentReach,
  searchJobsViaAgentReach,
} from '../../lib/agent-reach.mjs';
import agentReachPlugin from '../../plugins/agent-reach/index.mjs';

const tempDirs = [];
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

test('parseSafePublicUrl and classifyAgentReachUrl enforce SSRF safety and channel routing', () => {
  assert.equal(parseSafePublicUrl('http://localhost:8080/jobs'), null);
  assert.equal(parseSafePublicUrl('http://127.0.0.1/admin'), null);
  assert.equal(parseSafePublicUrl('http://169.254.169.254/latest/meta-data'), null);
  assert.equal(parseSafePublicUrl('https://192.168.1.10/careers'), null);
  assert.equal(parseSafePublicUrl('javascript:alert(1)'), null);

  assert.equal(classifyAgentReachUrl('https://www.linkedin.com/jobs/view/4123456789'), 'linkedin');
  assert.equal(classifyAgentReachUrl('https://www.zhipin.com/job_detail/abc123.html'), 'boss');
  assert.equal(classifyAgentReachUrl('https://github.com/acme/platform/issues/12'), 'github');
  assert.equal(classifyAgentReachUrl('https://www.reddit.com/r/golang/comments/xyz'), 'reddit');
  assert.equal(classifyAgentReachUrl('https://www.v2ex.com/t/102938'), 'v2ex');
  assert.equal(classifyAgentReachUrl('https://careers.acme.example/jobs/staff-ai'), 'web');

  assert.equal(isNativeAgentReachJobUrl('https://www.linkedin.com/jobs/view/123'), true);
  assert.equal(isNativeAgentReachJobUrl('https://www.zhipin.com/job_detail/123'), true);
  assert.equal(isNativeAgentReachJobUrl('https://job-boards.greenhouse.io/acme/jobs/1'), false);
});

test('runAgentReach blocks non-read-only mutation subcommands and surfaces NEED_LOGIN without retry', async () => {
  for (const forbidden of ['login', 'setup', 'add', 'remove', 'uninstall', 'configure', 'update']) {
    const res = await runAgentReach([forbidden, 'linkedin'], {
      execImpl: async () => {
        throw new Error('must never execute forbidden mutation');
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, 'FORBIDDEN_MUTATION');
    assert.equal(res.error?.stopRetry, true);
  }

  const loginErr = await runAgentReach(['linkedin', 'jobs', 'AI Engineer'], {
    execImpl: async () => ({
      stdout: JSON.stringify({
        ok: false,
        error: {
          code: 'NEED_LOGIN',
          message: 'LinkedIn session required',
          hint: 'Run agent-reach login linkedin',
        },
      }),
      stderr: '',
    }),
  });
  assert.equal(loginErr.ok, false);
  assert.equal(loginErr.error?.code, 'NEED_LOGIN');
  assert.equal(loginErr.error?.stopRetry, true);
  assert.match(loginErr.error?.hint || '', /agent-reach login linkedin/);
});

test('readViaAgentReach and searchJobsViaAgentReach normalize items and respect Boss salary_encoded red line', async () => {
  const readRes = await readViaAgentReach('https://www.zhipin.com/job_detail/999.html', {
    publicOnly: true,
    execImpl: async (_cmd, argv) => {
      assert.deepEqual(argv, ['boss', 'read', 'https://www.zhipin.com/job_detail/999.html', '--backend', 'public-web']);
      return {
        stdout: JSON.stringify({
          ok: true,
          items: [
            {
              title: 'Principal LLM Infrastructure Engineer',
              author: 'DeepScale Labs',
              url: 'https://www.zhipin.com/job_detail/999.html',
              text: 'Build distributed inference engines and KV-cache routers.',
            },
          ],
        }),
        stderr: '',
      };
    },
  });
  assert.equal(readRes.ok, true);
  assert.equal(readRes.channel, 'boss');
  assert.equal(readRes.title, 'Principal LLM Infrastructure Engineer');
  assert.match(readRes.text, /KV-cache routers/);

  const searchRes = await searchJobsViaAgentReach({
    query: 'AI Engineer',
    channel: 'boss',
    location: 'Shanghai',
    limit: 5,
    execImpl: async (_cmd, argv) => {
      assert.deepEqual(argv, ['boss', 'search', 'AI Engineer', '--limit', '5', '--city', 'Shanghai']);
      return {
        stdout: JSON.stringify({
          ok: true,
          items: [
            {
              title: 'Senior AI Engineer',
              url: 'https://www.zhipin.com/job_detail/encoded.html',
              author: 'Encoded Corp',
              text: 'Role description body that is over fifty characters long for local JD caching.',
              raw: { salary: '-K', salary_encoded: true, cityName: 'Shanghai' },
            },
            {
              title: 'Applied AI Engineer',
              url: 'https://www.zhipin.com/job_detail/plain.html',
              author: 'ClearPay AI',
              text: 'Build agentic workflows.',
              raw: { salary: '40-65K', salary_encoded: false, cityName: 'Shanghai' },
            },
            {
              title: 'Insecure HTTP link dropped',
              url: 'http://www.zhipin.com/job_detail/http.html',
              author: 'BadLink',
            },
          ],
        }),
        stderr: '',
      };
    },
  });

  assert.equal(searchRes.ok, true);
  assert.equal(searchRes.jobs.length, 2);
  assert.equal(searchRes.jobs[0].salary, undefined, 'encoded Boss salary must never be forwarded');
  assert.equal(searchRes.jobs[1].salary, '40-65K');
});

test('bundled plugins/agent-reach caches JDs to dataRoot/jds and supports search, ingest, and provider hooks', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'co-agent-reach-plugin-'));
  tempDirs.push(dataRoot);

  const mockExec = async (_cmd, argv) => ({
    stdout: JSON.stringify({
      ok: true,
      items: [
        {
          title: 'Staff Agent Engineer',
          company: 'Acme Robotics',
          location: 'Remote',
          url: 'https://www.linkedin.com/jobs/view/888888',
          text: 'Design multi-agent orchestration pipelines, evaluation harnesses, and low-latency tool execution.',
        },
      ],
    }),
    stderr: argv.join(' '),
  });

  const searchJobs = await agentReachPlugin.search('Staff Agent Engineer', {
    dataRoot,
    settings: { channel: 'linkedin', location: 'Remote', limit: 5 },
    execImpl: mockExec,
  });
  assert.equal(searchJobs.length, 1);
  assert.equal(searchJobs[0].company, 'Acme Robotics');

  const cachedFiles = readdirSync(join(dataRoot, 'jds'));
  assert.equal(cachedFiles.length, 1);
  const cachedText = readFileSync(join(dataRoot, 'jds', cachedFiles[0]), 'utf-8');
  assert.match(cachedText, /Staff Agent Engineer/);
  assert.match(cachedText, /multi-agent orchestration/);

  const providerJobs = await agentReachPlugin.provider.fetch(
    { name: 'LinkedIn AI', channel: 'linkedin', query: 'Staff Agent Engineer' },
    { dataRoot, execImpl: mockExec }
  );
  assert.equal(providerJobs.length, 1);
  assert.equal(providerJobs[0].url, 'https://www.linkedin.com/jobs/view/888888');

  const intel = await gatherCompanyIntelViaAgentReach('Acme Robotics', {
    channels: ['github', 'web'],
    limitPerChannel: 2,
    execImpl: mockExec,
  });
  assert.equal(intel.untrustedExternalData, true);
  assert.equal(intel.channels.github.ok, true);
  assert.equal(intel.channels.web.ok, true);
});

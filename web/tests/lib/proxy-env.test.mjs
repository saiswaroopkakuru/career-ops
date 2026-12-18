import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWebSpawnEnv } from "../../src/lib/proxy-env.mjs";

test("buildWebSpawnEnv preserves env reference identity when no proxy or caveman override is configured", () => {
  const env = { PATH: "/usr/bin", HOME: "/tmp" };
  assert.equal(buildWebSpawnEnv(env, undefined), env);
});

test("buildWebSpawnEnv injects Caveman Gateway and Headroom Proxy URLs without overwriting explicit base URLs", () => {
  const caveEnv = buildWebSpawnEnv({
    CAREER_OPS_CAVEMAN: "ultra",
    CAVE_GATEWAY_URL: "https://gateway.caveman.so/",
    CAVE_API_KEY: "cave_test",
    CAVE_APP_SLUG: "career-ops",
  });
  assert.equal(caveEnv.CAVEMAN_DEFAULT_MODE, "ultracave");
  assert.equal(caveEnv.ANTHROPIC_BASE_URL, "https://gateway.caveman.so/w/career-ops");
  assert.equal(caveEnv.OPENAI_BASE_URL, "https://gateway.caveman.so/w/career-ops/openai/v1");

  const headroomEnv = buildWebSpawnEnv({
    HEADROOM_PROXY_URL: "http://127.0.0.1:8787",
    ANTHROPIC_BASE_URL: "https://custom-anthropic.example",
  });
  assert.equal(headroomEnv.ANTHROPIC_BASE_URL, "https://custom-anthropic.example");
  assert.equal(headroomEnv.OPENAI_BASE_URL, "http://127.0.0.1:8787/v1");
});

test("buildWebSpawnEnv discovers live managed Headroom daemon from data/headroom-proxy.json", () => {
  const dir = mkdtempSync(join(tmpdir(), "co-web-proxy-env-"));
  try {
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(
      join(dir, "data", "headroom-proxy.json"),
      JSON.stringify({ pid: process.pid, baseUrl: "http://127.0.0.1:8787" }),
      "utf8"
    );
    const out = buildWebSpawnEnv({ PATH: "/usr/bin" }, dir);
    assert.equal(out.ANTHROPIC_BASE_URL, "http://127.0.0.1:8787");
    assert.equal(out.OPENAI_BASE_URL, "http://127.0.0.1:8787/v1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

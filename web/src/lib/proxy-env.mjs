import fs from "node:fs";
import path from "node:path";

const CAVE_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * Enrich spawned agent CLI environment with Caveman terse mode and active
 * Headroom Proxy / Caveman Gateway base URLs without overwriting explicit caller
 * overrides. Returns `baseEnv` by reference when no proxy/caveman overrides apply.
 *
 * @param {NodeJS.ProcessEnv | undefined} baseEnv
 * @param {string | URL | undefined} cwd
 * @returns {NodeJS.ProcessEnv | undefined}
 */
export function buildWebSpawnEnv(baseEnv, cwd) {
  if (!baseEnv) return baseEnv;
  /** @type {Record<string, string>} */
  const additions = {};

  if (baseEnv.CAREER_OPS_CAVEMAN !== undefined && !baseEnv.CAVEMAN_DEFAULT_MODE) {
    const rawCave = String(baseEnv.CAREER_OPS_CAVEMAN).trim().toLowerCase();
    if (!["0", "false", "off", "none", "disabled", "no", "manual"].includes(rawCave)) {
      additions.CAVEMAN_DEFAULT_MODE = ["ultra", "ultracave"].includes(rawCave) ? "ultracave" : "caveman";
    }
  }

  const caveGw = String(baseEnv.CAVE_GATEWAY_URL || "").trim().replace(/\/$/, "");
  const caveKey = String(baseEnv.CAVE_API_KEY || "").trim();
  let routedViaCave = false;
  if (caveGw && caveKey) {
    const slug = String(baseEnv.CAVE_APP_SLUG || "career-ops").trim().toLowerCase();
    if (CAVE_SLUG_RE.test(slug)) {
      if (!baseEnv.ANTHROPIC_BASE_URL) additions.ANTHROPIC_BASE_URL = `${caveGw}/w/${slug}`;
      if (!baseEnv.OPENAI_BASE_URL) additions.OPENAI_BASE_URL = `${caveGw}/w/${slug}/openai/v1`;
      routedViaCave = true;
    }
  }

  const headroomToggle = String(baseEnv.CAREER_OPS_HEADROOM ?? "").trim().toLowerCase();
  if (!routedViaCave && !["0", "false", "off", "disabled", "no"].includes(headroomToggle)) {
    let headroomUrl = String(baseEnv.HEADROOM_PROXY_URL || "").trim().replace(/\/$/, "");
    if (!headroomUrl && typeof cwd === "string" && cwd) {
      const stateFile = path.join(/* turbopackIgnore: true */ cwd, "data", "headroom-proxy.json");
      try {
        if (fs.existsSync(/* turbopackIgnore: true */ stateFile)) {
          const parsed = JSON.parse(fs.readFileSync(/* turbopackIgnore: true */ stateFile, "utf8"));
          if (parsed?.pid && parsed?.baseUrl) {
            process.kill(parsed.pid, 0);
            headroomUrl = String(parsed.baseUrl).replace(/\/$/, "");
          }
        }
      } catch {
        // Stale or absent daemon record — leave direct
      }
    }

    if (headroomUrl) {
      const rootUrl = headroomUrl.replace(/\/v1$/, "");
      if (!baseEnv.ANTHROPIC_BASE_URL) additions.ANTHROPIC_BASE_URL = rootUrl;
      if (!baseEnv.OPENAI_BASE_URL) additions.OPENAI_BASE_URL = `${rootUrl}/v1`;
    }
  }

  return Object.keys(additions).length === 0 ? baseEnv : { ...baseEnv, ...additions };
}

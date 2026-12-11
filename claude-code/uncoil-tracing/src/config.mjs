import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export const DEFAULT_HOSTS = {
  eu: "https://eu.cloud.uncoil.dev",
  us: "https://us.cloud.uncoil.dev",
};

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

/** Name of the folder that holds .git above cwd, or of cwd itself outside a repository. Only the name is sent, never the path. */
export function repoName(cwd) {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return basename(dir);
    if (dirname(dir) === dir) return basename(cwd);
  }
}

function regionOfKey(key) {
  const match = /^uncoil_sk_live_(eu|us)_/.exec(key ?? "");
  return match ? match[1] : "eu";
}

/**
 * Settings come from ~/.claude/uncoil.json, then <project>/.claude/uncoil.json,
 * then environment variables. Later sources win.
 */
/** Key saved by `npx @uncoil.dev/sdk login --env-file ~/.uncoil/.env`, shared by every coding-agent plugin. */
function sharedCredentials(home) {
  const out = {};
  try {
    for (const line of readFileSync(join(home, ".uncoil", ".env"), "utf8").split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?(UNCOIL_API_KEY|UNCOIL_REGION)\s*=\s*"?([^"\s]*)"?\s*$/.exec(line);
      if (match) out[match[1]] = match[2];
    }
  } catch { /* no shared sign-in */ }
  return out;
}

export function loadConfig({ env = process.env, cwd = process.cwd(), home = homedir() } = {}) {
  const file = { ...readJson(join(home, ".claude", "uncoil.json")), ...readJson(join(cwd, ".claude", "uncoil.json")) };
  const shared = sharedCredentials(home);
  const apiKey = env.UNCOIL_API_KEY || file.api_key || shared.UNCOIL_API_KEY || "";
  const host = (env.UNCOIL_HOST || file.host || DEFAULT_HOSTS[env.UNCOIL_REGION || file.region || shared.UNCOIL_REGION || regionOfKey(apiKey)] || DEFAULT_HOSTS.eu).replace(/\/+$/, "");
  const enabledSetting = env.UNCOIL_CLAUDE_CODE_ENABLED ?? file.enabled;
  const tags = env.UNCOIL_CLAUDE_CODE_TAGS ? env.UNCOIL_CLAUDE_CODE_TAGS.split(",") : file.tags;
  return {
    apiKey,
    host,
    enabled: enabledSetting === undefined ? true : String(enabledSetting) !== "false",
    environment: env.UNCOIL_ENVIRONMENT || file.environment || undefined,
    endUserId: env.UNCOIL_USER_ID || file.user_id || undefined,
    repo: String(env.UNCOIL_REPO ?? file.repo ?? repoName(cwd)).trim(),
    tags: Array.isArray(tags) ? tags.map((t) => String(t).trim()).filter(Boolean) : [],
    // Prompts, answers and tool text are only sent when this is "full"; otherwise only their length is.
    content: String(env.UNCOIL_CLAUDE_CODE_CONTENT ?? file.content ?? "redacted").trim() === "full" ? "full" : "redacted",
    maxChars: Number(env.UNCOIL_CLAUDE_CODE_MAX_CHARS || file.max_chars || 20000),
    debug: String(env.UNCOIL_CLAUDE_CODE_DEBUG ?? file.debug ?? "false") === "true",
    stateDir: join(home, ".claude", "uncoil-state"),
  };
}

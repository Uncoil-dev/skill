#!/usr/bin/env node
// Checks the plugin manifests and every skill's frontmatter.
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const errors = [];
const fail = (message) => errors.push(message);
const json = (path) => {
  try {
    return JSON.parse(readFileSync(join(root, path), "utf8"));
  } catch (error) {
    fail(`${path}: ${error.message}`);
    return {};
  }
};

const plugin = json(".claude-plugin/plugin.json");
for (const key of ["name", "description", "version", "license"]) {
  if (!plugin[key]) fail(`plugin.json: missing "${key}"`);
}
if (plugin.version && !/^\d+\.\d+\.\d+$/.test(plugin.version)) fail("plugin.json: version must be x.y.z");

const market = json(".claude-plugin/marketplace.json");
const listed = (market.plugins ?? []).find((entry) => entry.name === plugin.name);
if (!listed) fail("marketplace.json: plugin is not listed");

const cursor = json(".cursor-plugin/plugin.json");
if (cursor.name !== plugin.name) fail("cursor plugin.json: name must match the Claude plugin");
if (cursor.version !== plugin.version) fail("cursor plugin.json: version must match the Claude plugin");
if (!(json(".cursor-plugin/marketplace.json").plugins ?? []).some((entry) => entry.name === cursor.name)) {
  fail("cursor marketplace.json: plugin is not listed");
}
if (JSON.stringify(json("mcp.json")) !== JSON.stringify(json(".mcp.json"))) fail("mcp.json must match .mcp.json");

const mcp = json(".mcp.json");
if (!mcp.mcpServers || !Object.keys(mcp.mcpServers).length) fail(".mcp.json: no servers");

const codex = json("codex/uncoil/.codex-plugin/plugin.json");
for (const key of ["name", "version", "description", "hooks"]) {
  if (!codex[key]) fail(`codex plugin.json: missing "${key}"`);
}
const codexMarket = json(".agents/plugins/marketplace.json");
if (!(codexMarket.plugins ?? []).some((entry) => entry.name === codex.name)) fail("codex marketplace.json: plugin is not listed");
if (!existsSync(join(root, "codex/uncoil", codex.hooks ?? "missing"))) fail("codex plugin: hooks file not found");
else for (const name of ["UserPromptSubmit", "Stop"]) if (!json(join("codex/uncoil", codex.hooks)).hooks?.[name]?.[0]?.hooks?.[0]?.command?.includes("${PLUGIN_ROOT}/src/hook.mjs")) fail(`codex plugin: ${name} hook must run src/hook.mjs`);

const tracing = json("claude-code/uncoil-tracing/.claude-plugin/plugin.json");
for (const key of ["name", "version", "description"]) {
  if (!tracing[key]) fail(`claude-code tracing plugin.json: missing "${key}"`);
}
const tracingListed = (market.plugins ?? []).find((entry) => entry.name === tracing.name);
if (tracingListed?.source !== "./claude-code/uncoil-tracing") fail("marketplace.json: tracing plugin is not listed with its folder");
const tracingHooks = json("claude-code/uncoil-tracing/hooks/hooks.json");
for (const name of ["UserPromptSubmit", "Stop"]) if (!tracingHooks.hooks?.[name]?.[0]?.hooks?.[0]?.command?.includes("${CLAUDE_PLUGIN_ROOT}/src/hook.mjs")) fail(`claude-code tracing: ${name} hook must run src/hook.mjs`);

if (readFileSync(join(root, "claude-code/uncoil-tracing/src/content.mjs"), "utf8") !== readFileSync(join(root, "codex/uncoil/src/content.mjs"), "utf8")) {
  fail("codex/uncoil/src/content.mjs must be a copy of claude-code/uncoil-tracing/src/content.mjs");
}
if (readFileSync(join(root, "claude-code/uncoil-tracing/src/parse.mjs"), "utf8") !== readFileSync(join(root, "spend/src/claude-session.mjs"), "utf8")) {
  fail("spend/src/claude-session.mjs must be a copy of claude-code/uncoil-tracing/src/parse.mjs");
}

const antigravity = json(".antigravity-plugin/plugin.json");
for (const key of ["name", "displayName", "description", "version", "logo", "suggestedPrompts", "author"]) {
  if (!antigravity[key]) fail(`antigravity plugin.json: missing "${key}"`);
}
if (antigravity.name !== plugin.name) fail("antigravity plugin.json: name must match the Claude plugin");
if (antigravity.version !== plugin.version) fail("antigravity plugin.json: version must match the Claude plugin");
if ((antigravity.suggestedPrompts ?? []).length > 3) fail("antigravity plugin.json: at most 3 suggestedPrompts");
const logo = join(root, antigravity.logo ?? "missing");
if (!existsSync(logo)) fail("antigravity plugin.json: logo file not found");
else if (logo.endsWith(".png")) {
  const png = readFileSync(logo);
  const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
  if (width !== height || width < 128) fail("antigravity logo: must be square and at least 128x128");
}
const antigravityMcp = json("mcp_config.json");
if ("variables" in antigravityMcp) fail("mcp_config.json: variables belong inside a server, not at the root");
for (const [name, server] of Object.entries(antigravityMcp.mcpServers ?? {})) {
  if (!server.url?.startsWith("https://")) fail(`mcp_config.json: ${name} needs an https url`);
  for (const variable of server.variables ?? []) {
    if (!JSON.stringify(server.headers ?? {}).includes(`\${${variable.name}}`)) fail(`mcp_config.json: ${name} declares ${variable.name} but never uses it`);
  }
}
if (!Object.keys(antigravityMcp.mcpServers ?? {}).length) fail("mcp_config.json: no servers");

const skillsDir = join(root, "skills");
for (const name of readdirSync(skillsDir)) {
  const file = join(skillsDir, name, "SKILL.md");
  if (!existsSync(file)) { fail(`skills/${name}: missing SKILL.md`); continue; }
  const text = readFileSync(file, "utf8");
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!match) { fail(`skills/${name}: missing frontmatter`); continue; }
  const frontmatter = match[1];
  const fieldName = frontmatter.match(/^name:\s*(.+)$/m)?.[1].trim();
  if (fieldName !== name) fail(`skills/${name}: name "${fieldName}" must match the folder`);
  if (!/^description:/m.test(frontmatter)) fail(`skills/${name}: missing description`);
  for (const link of text.matchAll(/\]\((references\/[^)#]+)\)/g)) {
    if (!existsSync(join(skillsDir, name, link[1]))) fail(`skills/${name}: broken link ${link[1]}`);
  }
}

if (errors.length) {
  console.error(errors.map((line) => `- ${line}`).join("\n"));
  process.exit(1);
}
console.log("Plugin is valid.");

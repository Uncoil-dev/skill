#!/usr/bin/env node
// Builds directory/uncoil, a copy of the plugin that fits the Claude plugin directory's
// rules for organizations that are not verified: skills and one JSON server file only,
// no tool grants beyond the defaults, and the trace server key asked for at install.
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "directory", "uncoil");
const skip = new Set(["connect-uncoil"]);

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, ".claude-plugin"), { recursive: true });

for (const name of readdirSync(join(root, "skills"))) {
  if (skip.has(name) || !statSync(join(root, "skills", name)).isDirectory()) continue;
  cpSync(join(root, "skills", name), join(out, "skills", name), { recursive: true });
  const file = join(out, "skills", name, "SKILL.md");
  const text = readFileSync(file, "utf8")
    .replace(/^allowed-tools:\n(?:  - .*\n)+/m, "")
    .replace("It is read-only and only sees the project that the API key belongs to.", "It only sees the project that the API key belongs to. Its tools read runs, and `save_ai_check_grade` saves a grade on a run.")
    .replace("The API key only reads.", "The API key reads prompts.")
    .replace("A read-only API key cannot save grades.", "A key without write access cannot save grades.");
  writeFileSync(file, text);
}

const plugin = JSON.parse(readFileSync(join(root, ".claude-plugin/plugin.json"), "utf8"));
plugin.userConfig = {
  uncoil_api_key: {
    type: "string",
    title: "Uncoil project key",
    description: "Lets Claude read failed runs from your Uncoil project. Leave empty to use the skills and docs only.",
    sensitive: true,
  },
};
plugin.icon = "./.claude-plugin/icon.png";
writeFileSync(join(out, ".claude-plugin/plugin.json"), JSON.stringify(plugin, null, 2) + "\n");
cpSync(join(root, "assets/uncoil-logo.png"), join(out, ".claude-plugin/icon.png"));

const mcp = {
  mcpServers: {
    "uncoil-docs": { type: "http", url: "https://www.uncoil.dev/api/docs/mcp" },
    "uncoil-traces": {
      type: "http",
      url: "https://www.uncoil.dev/api/mcp",
      headers: { Authorization: "Bearer ${user_config.uncoil_api_key}" },
    },
  },
};
writeFileSync(join(out, ".mcp.json"), JSON.stringify(mcp, null, 2) + "\n");
cpSync(join(root, "LICENSE"), join(out, "LICENSE"));
writeFileSync(
  join(out, "README.md"),
  "# Uncoil for Claude Code\n\nSkills that add Uncoil tracing to an AI agent, debug failed runs, cut cost and move over from another tracing tool. Registers the Uncoil docs server and the Uncoil trace server.\n\nWhat the trace server does: it lists and reads runs, steps and AI checks in your Uncoil project. One tool, `save_ai_check_grade`, saves a grade you ask for on a run in that project. It sends nothing elsewhere and sees only the project its key belongs to.\n\nInstall:\n\n```\nclaude plugin install uncoil --marketplace Uncoil-dev/skill\n```\n\nSource and full docs: https://github.com/Uncoil-dev/skill and https://www.uncoil.dev/docs/claude-plugin\n",
);

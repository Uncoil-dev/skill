# Uncoil for Claude Code

Skills that add Uncoil tracing to an AI agent, debug failed runs, cut cost and move over from another tracing tool. Registers the Uncoil docs server and the Uncoil trace server.

What the trace server does: it lists and reads runs, steps and AI checks in your Uncoil project. One tool, `save_ai_check_grade`, saves a grade you ask for on a run in that project. It sends nothing elsewhere and sees only the project its key belongs to.

Install:

```
claude plugin install uncoil --marketplace Uncoil-dev/skill
```

Source and full docs: https://github.com/Uncoil-dev/skill and https://www.uncoil.dev/docs/claude-plugin

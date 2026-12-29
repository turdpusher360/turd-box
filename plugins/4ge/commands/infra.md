---
description: "Docker container health monitoring. Use: /infra or /infra check to see container health, /infra heal <container> to restart a container"
argument-hint: "'check', 'heal <container>', or empty for health check"
paths: ["plugins/4ge/**", "lib/os/**"]
---

Before producing any output, read `${CLAUDE_PLUGIN_ROOT}/skills/wizard-engine/references/output-format.md` for formatting rules.

**Output components:** 8 (Status Table)

Run the infra capability check. If a specific action is requested, route accordingly:

- No args or "check": `os.invoke('infra', 'check')`
- "heal <container>": `os.invoke('infra', 'heal', { container: '<name>' })`

Present results as a table:

| Container | Stack | Status | Docker State | Health |
|-----------|-------|--------|-------------|--------|

Highlight any non-healthy containers. The Next steps section below names the heal command for each one.

If `_runs/os/boot-status.json` does not exist, report: "Agentic OS not booted. Requires `lib/os/` modules and the `os-boot.cjs` SessionStart hook. Run `/blueprint setup` to install, or check that the OS hook is wired in settings.json."

## Next steps

After the table or the heal result, end with plain `Next:` lines. Put one runnable command on each line. Use only the lines that fit the result. Never end with a sign-off picker, and never run a heal the operator did not type.

- A container is degraded or down: write `Next: /4ge:infra heal <name>` for each one. Heal restarts it with `docker compose restart`. Put a stack's database and cache lines before its MCP and API lines: heal refuses a container whose dependency is not healthy.
- A heal returned "dependency <name> ... heal it first": write `Next: /4ge:infra heal <dependency>`.
- After a heal, or a container shows recovering: write `Next: /4ge:infra check`. It shows whether the container is healthy again.
- Every container is healthy: write `Next: /4ge:ps`. It shows the agent processes and any zombie candidates.
- The OS is not booted: write `Next: /4ge:blueprint setup`.
- Docker is not reachable: write no `Next:` line. No 4ge command starts the Docker daemon, so say that Docker must be started first.

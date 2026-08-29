## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

When the user types `/graphify`, use the installed graphify skill or instructions before doing anything else.

Rules:
- For codebase questions, first run `graphify query "<question>"` when graphify-out/graph.json exists. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- Dirty graphify-out/ files are expected after hooks or incremental updates; dirty graph files are not a reason to skip graphify. Only skip graphify if the task is about stale or incorrect graph output, or the user explicitly says not to use it.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).

## Permissions & Operational Autonomy

The agent is granted full autonomous permission to execute all project development, building, testing, and file operations without prompting for confirmation, EXCEPT for high-risk / destructive system operations.

### Permitted Operations (Autonomous):
- Reading, writing, modifying, and managing files and assets within the workspace.
- Executing build pipelines, compilers, and scripts (e.g., MSBuild, CMake, autobuild, Python, PowerShell, Bash, batch scripts).
- Running and managing background services, servers (e.g., `web/bridge.py`), and test executables.
- Executing diagnostic commands, process inspections, and performance monitoring.
- Standard local Git workflows (e.g., `status`, `diff`, `log`, `add`, `commit`, `branch`, `checkout`, `merge`, `rebase`, `stash`, `pull`, `fetch`).
- Web browsing, documentation lookups, MCP tools, and subagents.

### Restricted / Operations Requiring User Confirmation:
- **Git Push Operations**: Any `git push` (to any remote branch or tag) **MUST ALWAYS** ask the user for confirmation before executing.
- Destructive root/system-level recursive deletions (e.g., `rm -rf /`, `rm -rf /*`, `Remove-Item -Recurse -Force C:\*`).
- Disk formatting, partitioning, or storage wiping (`Format-Volume`, `diskpart`, `Clear-Disk`, `Initialize-Disk`).
- Force-pushing or destructively overwriting remote Git branches (`git push --force`, `git push -f`).
- Tampering with Windows system files, registry keys, or OS security configurations (`takeown /F C:\Windows`, `icacls C:\Windows`).
- Killing critical operating system processes.


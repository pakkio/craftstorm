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


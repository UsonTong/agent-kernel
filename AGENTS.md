# agent-kernel

Use Node.js 22.13 or newer within the Node.js 22 release line. Install dependencies with `pnpm install --ignore-scripts`.

Run `pnpm run typecheck && pnpm run build && pnpm test` before committing changes.

Keep task state, execution records, and verdict writes behind `TaskStateMachine` so lease validation and event writes share a transaction. Tests use real SQLite databases in temporary directories inside the worktree and remove them after use.

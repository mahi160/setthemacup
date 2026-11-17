# Worktree sessions with workmux

`dev` remains the front door. Without worktree flags, it keeps the usual editor, dev, and git windows, plus any `--window` commands. Inside tmux it switches clients; outside tmux it attaches.

## Create, reopen, and remove

```bash
dev --worktree feature/search
dev --dir "$HOME/projects/my app" --worktree feature/search
dev --worktree feature/search --name search
workmux open feature-search
dev --remove-worktree feature/search
```

Worktree commands run from the resolved directory. Repeating `dev --worktree` reopens the existing worktree instead of creating another one. `--name` changes only the tmux target name, not the worktree handle used by `open` and `remove`.

Removal delegates to `workmux remove --keep-branch HANDLE`. Branch slashes become dashes (`feature/search` → `feature-search`). It never forces removal or deletes the branch. If workmux refuses removal, resolve the reported condition and retry; there is no destructive fallback.

The CLI tools step installs `raine/workmux/workmux`; the Dotfiles step links the global config at `~/.config/workmux/config.yaml`. The config must be linked before using the layout.

## Layout and commands

Workmux uses sessions and keeps worktrees under `~/.worktrees/{project}`. Sessions have an editor window (`v .`, initially focused), a dev window (agent `a -c` on the left, server in the top-right 20% column, UI tests below), and a git window (`lazygit`). Existing tmux status styling is unchanged.

`dev --run-server` and `dev --run-tests` are internal pane helpers. They operate only in the current directory and cannot be combined with other options. The server starts only when `package.json` defines a nonempty `dev` script. Tests run only when `test:ui` is defined; otherwise the helper returns and leaves the pane's shell idle. Both use the lockfile's package manager (Bun, pnpm, or npm; pnpm when there is no lockfile) with an explicit `run`, never a bare `pnpm dev` that could recursively launch sessions.

Normal `dev --cmd "bun run start"` still overrides server detection, even if `test:ui` exists. Worktree mode rejects `--cmd` and `--window` rather than ignoring them. Use project-local workmux window/pane overrides for those customizations.

## Project opt-ins

The global config does not copy secrets or install dependencies. In a project's workmux config, opt into `files.copy` for specific files such as `.env` only when that project needs them. Keep secret files out of Git and review what will be copied.

Configure a project-local `post_create` dependency-install hook with the project's package manager (for example, `pnpm install`, `npm install`, or `bun install`) when desired. Each worktree needs its own `node_modules`; do not share or symlink it between worktrees. No install hooks run globally by default. Review project hooks before creating a worktree because they execute commands.

## Efficient daily workflow

1. Start from the branch you want to build on. New branches default to the current branch; use `workmux add feature/search --base main` when you need an explicit base.
2. Give each independent task its own worktree and agent. Use `dev --worktree feature/search` to create or return to it; use `C-a S` to switch sessions.
3. Keep dependencies and dev-server ports separate. Configure the project before the first worktree; two servers cannot both bind the same port. Worktrees do not isolate databases or external services.
4. Review and commit in the git window. For a PR workflow, keep merging on GitHub, then clean up locally with `dev --remove-worktree feature/search`; your local branch is retained. Review ignored files such as `.env` before removal, since Git's dirty check does not protect them.
5. Use `workmux list` to find handles and `workmux close feature-search` to close only its tmux session. `workmux open feature-search` rebuilds the layout without deleting files. These commands should run from the same repository.

For a pnpm project, an optional `.workmux.yaml` can contain:

```yaml
post_create:
  - pnpm install
files:
  copy:
    - .env
```

Keep `.env` ignored and supply a distinct server port per worktree. Project config overrides the global defaults; do not run untrusted project hooks.

## Existing worktrees

The parent path remains `~/.worktrees/{project}`, but older hand-created slash-branch worktrees may have different handles from workmux's current names. Existing tmux sessions also used a different naming scheme. Do not assume `dev --remove-worktree` will identify a legacy worktree correctly: inspect the existing worktree and workmux handle before opening or removing it. There is no automatic migration, secret copying, or forced cleanup.

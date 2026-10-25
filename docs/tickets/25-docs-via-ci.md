# Docs page built and deployed by GitHub Actions

- **Status:** ready-for-agent
- **Owner:** agent
- **Parent:** [19-config-json-and-simplify.md](19-config-json-and-simplify.md)
- **Blocked by:** none (can start immediately)

A workflow runs the docs generator on push to main and deploys the result to GitHub Pages (Pages source: Actions). `docs/index.html` is removed from git and ignored. No more "run `pnpm run docs` after editing".

## Acceptance
- [ ] Push to main publishes the page
- [ ] `docs/index.html` untracked and gitignored
- [ ] Workflow uses the repo's Node/pnpm versions

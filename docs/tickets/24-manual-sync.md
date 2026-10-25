# setup --sync is manual and adds + drops

- **Status:** ready-for-agent
- **Owner:** agent
- **Parent:** [19-config-json-and-simplify.md](19-config-json-and-simplify.md)
- **Blocked by:** none (can start immediately)

Remove the `com.setthemacup.sync` LaunchAgent and the baseline state file. `setup --sync` compares the lists with what is installed now: installed-but-unlisted is appended (category `Inbox`, upstream description), listed-but-not-installed is dropped. `sync-ignore.json` still applies. `-n` previews. Never commits.

## Acceptance
- [ ] No sync LaunchAgent is created; an existing one is unloaded and removed
- [ ] No state file read or written
- [ ] Add and drop behaviour unit-tested
- [ ] `-n` changes no files

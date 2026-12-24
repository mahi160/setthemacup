# Rehearse on a blank VM

- **Status:** open
- **Owner:** human
- **Size:** M
- **Parent:** [27-server-blueprint.md](27-server-blueprint.md)
- **Blocked by:** [42](42-restore.md), [43](43-monitoring.md), [44](44-docs.md)

## Do
On a new Arch VM with a second virtual disk: push the branch, run the one-liner, reboot, run it again. Then copy one real backup over and test restore.

## Done when
- [ ] All chosen services answer after a reboot, with no manual fix.
- [ ] The second run changes nothing.
- [ ] Restored apps keep logins and libraries.
- [ ] Each failure is filed as a new ticket.

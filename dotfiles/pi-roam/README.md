# Pi Roam config

Two stow packages, both into `$HOME`:

| Package | Under `.config/pi/` | Linked |
| --- | --- | --- |
| `pi-roam` | `server/default/keybindings.json`: keys for the default Pi, reloaded on save | file by file, so what Pi Roam writes into `~/.config/pi` stays out of the repo |
| `pi-roam-plugins` | `plugins/<name>/`: plugins every Pi on the machine loads | one link per plugin folder: Pi Roam skips file links and a linked `plugins/` |

After a new plugin or plugin edit, run `pi-roam apply`. Link with `setup`. The repo is public: no secrets, names or
hosts.

# Portable preferences and Pi runtime metadata

Pi 1.10.0 stores the device ID, changelog versions and onboarding state in its global settings file. Its settings manager generates and saves an absent device ID on first use. Changelog and onboarding setters write to the same global storage. The synthetic portable-settings test verifies identity persistence and unchanged preferences across two starts without using a real device identifier or starting providers.

This repository currently stows the entire Pi directory. The tracked settings file and the live settings file therefore share storage. Removing an existing device ID here would alter the running user's identity, and Pi would later write another ID back into the tracked file. Deleting runtime keys once is not a durable separation.

## Scope decision

Keep the existing local identity and state intact. Redundant legacy database/history ignore entries were removed; the broader ignore rules remain. Package pins and preferences were not changed for this investigation (the separately approved Context7 cleanup removes only its duplicate package).

Durable separation requires a separately approved installer migration: make live Pi settings a private regular file, keep portable defaults separately, and merge only managed preferences while preserving local runtime fields and user changes. Installation, repeat installation and recovery need coverage before changing the stow boundary. That migration is intentionally not implemented as part of the small runtime-metadata ticket.

No identifiers or real settings contents are included in this report. This documents a confirmed upstream storage limitation, not a claim that portable/runtime separation is complete.

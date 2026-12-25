# Built by `pnpm run test:arch`; the context is a tar of the non-ignored files in the repo.
# `fresh` + the repo, for running bootstrap.sh: nothing it installs is there yet
FROM archlinux:latest AS fresh
RUN pacman -Syu --noconfirm --needed sudo && pacman -Scc --noconfirm
RUN useradd -m tester && echo 'tester ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/tester && chmod 440 /etc/sudoers.d/tester

# A commit of the local files, so bootstrap uses them instead of cloning (the pull fails, which it allows)
FROM fresh AS repo
RUN pacman -S --noconfirm --needed git
COPY --chown=tester:tester . /home/tester/.setup
USER tester
WORKDIR /home/tester/.setup
RUN git init -q && git add -A && git -c user.name=tester -c user.email=tester@localhost commit -q -m test

FROM fresh AS bootstrap
COPY --from=repo --chown=tester:tester /home/tester/.setup /home/tester/.setup
USER tester
WORKDIR /home/tester/.setup

# Default target: typecheck, tests and the installer dry run
FROM fresh
# perl provides shasum, which bin/tmux-git calls; restic and rclone are for test/offsite.sh
RUN pacman -Syu --noconfirm --needed nodejs npm git stow onefetch perl tmux restic rclone && pacman -Scc --noconfirm
ENV PATH="$PATH:/usr/bin/core_perl"
# What .zshenv sets on a real install; bin/ scripts find the repo through it
ENV SETTHEMACUP=/home/tester/.setup

COPY installer/package.json /tmp/package.json
RUN npm install -g --allow-scripts=pnpm "$(node -p 'require("/tmp/package.json").packageManager')" && rm /tmp/package.json
# The installer spawns pnpm from Node; a placeholder left by a blocked install script fails here
RUN node -e 'require("child_process").execFileSync("pnpm", ["-v"])'

# The tests read repo stats, so the copy needs a commit
COPY --from=repo --chown=tester:tester /home/tester/.setup /home/tester/.setup
USER tester
WORKDIR /home/tester/.setup/installer
RUN pnpm install --frozen-lockfile

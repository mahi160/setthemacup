# Built by `pnpm run test:arch`; the context is a tar of the non-ignored files in the repo.
FROM archlinux:latest

# perl provides shasum, which bin/tmux-git calls
RUN pacman -Syu --noconfirm --needed nodejs npm git sudo stow onefetch perl tmux && pacman -Scc --noconfirm
ENV PATH="$PATH:/usr/bin/core_perl"
# What .zshenv sets on a real install; bin/ scripts find the repo through it
ENV SETTHEMACUP=/home/tester/.setup

RUN useradd -m tester && echo 'tester ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/tester && chmod 440 /etc/sudoers.d/tester

COPY installer/package.json /tmp/package.json
RUN npm install -g "$(node -p 'require("/tmp/package.json").packageManager')" && rm /tmp/package.json

COPY --chown=tester:tester . /home/tester/.setup
USER tester
WORKDIR /home/tester/.setup
# The tests read repo stats, so the copy needs a commit
RUN git init -q && git add -A && git -c user.name=tester -c user.email=tester@localhost commit -q -m test
WORKDIR /home/tester/.setup/installer
RUN pnpm install --frozen-lockfile

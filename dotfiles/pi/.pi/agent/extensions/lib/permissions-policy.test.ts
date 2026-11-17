import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { accessDecision, extractWriteTargets, findAlwaysAsk, findSecureTarget, isInsideTemp, isWritable, realPath, resolvePath } from "./permissions-policy.ts";

const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-permissions-")));
after(() => rmSync(cwd, { recursive: true, force: true }));
writeFileSync(join(cwd, ".env"), "");
writeFileSync(join(cwd, ".npmrc"), "");
// Points outside the project (and outside the temp dirs) without writing anything there.
symlinkSync(homedir(), join(cwd, "link"));

const home = realpathSync(homedir());

test("02: auto mode skips the prompt for non-secure writes only", () => {
	for (const op of ["write", "edit"]) {
		assert.equal(accessDecision({ op, secure: true, approved: false, auto: true, hasUI: true }), "ask");
		assert.equal(accessDecision({ op, secure: false, approved: false, auto: true, hasUI: true }), "allow");
	}
	assert.equal(accessDecision({ op: "write", secure: true, approved: false, auto: true, hasUI: false }), "block");
	assert.equal(accessDecision({ op: "write", secure: true, approved: false, auto: false, hasUI: false }), "block");
	assert.equal(accessDecision({ op: "write", secure: true, approved: true, auto: false, hasUI: true }), "allow");
	assert.equal(accessDecision({ op: "bash", secure: false, approved: false, auto: true, hasUI: true }), "ask");
});

test("03: bare secure filenames in bash are checked against the cwd", () => {
	assert.equal(findSecureTarget("cat .env", cwd), join(cwd, ".env"));
	assert.equal(findSecureTarget("grep X .npmrc", cwd), join(cwd, ".npmrc"));
	assert.equal(findSecureTarget("cat id_rsa", cwd), join(cwd, "id_rsa"));
	assert.equal(findSecureTarget("cat ~/.ssh/config", cwd), realPath(join(home, ".ssh/config")));
	for (const command of ["ls", "git status", "pnpm test", "ls -la .", "echo hi > out.txt 2>&1"]) {
		assert.equal(findSecureTarget(command, cwd), undefined, command);
	}
});

test("04: rm is recognised by basename and after a leading backslash", () => {
	// Targets in $HOME: the test cwd itself is inside a temp dir.
	for (const command of ["/bin/rm ~/pi-x", "\\rm ~/pi-x", "command rm ~/pi-x", "rm ~/pi-x", "/usr/bin/git push"]) {
		assert.ok(findAlwaysAsk(command, cwd), command);
	}
	assert.equal(findAlwaysAsk("rm -rf /tmp/pi-x /tmp/pi-y", cwd), undefined);
	assert.equal(findAlwaysAsk(`/bin/rm ${join(tmpdir(), "pi-x")}`, cwd), undefined);
	assert.equal(findAlwaysAsk("ls", cwd), undefined);
});

test("05: glued and spaced redirects are write targets; quoted > and fd dups are not", () => {
	const zshrc = join(home, ".zshrc");
	assert.deepEqual(extractWriteTargets("echo x>~/.zshrc", cwd), [realPath(zshrc)]);
	assert.deepEqual(extractWriteTargets("echo x>>~/.zshrc", cwd), [realPath(zshrc)]);
	assert.deepEqual(extractWriteTargets("echo x >~/.zshrc", cwd), [realPath(zshrc)]);
	assert.deepEqual(extractWriteTargets("echo x > ~/.zshrc", cwd), [realPath(zshrc)]);
	assert.deepEqual(extractWriteTargets("echo x 2>~/err.log", cwd), [join(home, "err.log")]);
	assert.deepEqual(extractWriteTargets(`echo "a>b"`, cwd), []);
	assert.deepEqual(extractWriteTargets(`git commit -m 'x > y'`, cwd), []);
	assert.deepEqual(extractWriteTargets(`echo "a;b" > ~/x`, cwd), [join(home, "x")]);
	assert.deepEqual(extractWriteTargets("ls 2>&1 | cat", cwd), []);
	assert.deepEqual(extractWriteTargets("make &>~/build.log", cwd), [join(home, "build.log")]);
	// An apostrophe in a heredoc body must not hide a later redirect.
	assert.ok(extractWriteTargets("cat <<EOF\ndon't\nEOF\necho x > ~/y", cwd).includes(join(home, "y")));
	assert.deepEqual(extractWriteTargets(`echo x > "${home}/y" # it's`, cwd), [join(home, "y")]);
	assert.deepEqual(extractWriteTargets("/bin/mv a ~/b", cwd), [join(cwd, "a"), join(home, "b")]);
	const devNull = extractWriteTargets("ls >/dev/null 2>&1", cwd);
	assert.equal(devNull.length, 1);
	assert.ok(devNull.every((p) => isWritable(p, cwd)));
});

test("06: a new path resolves through its nearest existing ancestor", () => {
	assert.equal(resolvePath("link/new.txt", cwd), join(home, "new.txt"));
	assert.equal(isWritable(resolvePath("link/new.txt", cwd), cwd), false);
	assert.equal(isWritable(resolvePath("fresh/sub/new.txt", cwd), cwd), true);
	assert.equal(isInsideTemp(resolvePath("/tmp/pi-missing/dir/f", cwd)), true);
	mkdirSync(join(cwd, "real/deep"), { recursive: true });
	// A dangling relative link inside a symlinked dir resolves from the link's real dir.
	symlinkSync(join(cwd, "real/deep"), join(cwd, "sub"));
	symlinkSync("../../../evil", join(cwd, "real/deep/dang"));
	assert.equal(resolvePath("sub/dang/new.txt", cwd), join(cwd, "../evil/new.txt"));
	assert.equal(resolvePath("real/new.txt", cwd), join(cwd, "real/new.txt"));
});

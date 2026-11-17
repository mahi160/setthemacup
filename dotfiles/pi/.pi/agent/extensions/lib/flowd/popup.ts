import { createInterface, type Key } from "node:readline";
import type { FlowdCommandResult, FlowdSnapshot } from "./commands.ts";
import { runConfiguredFlowdCommand } from "./loader.ts";

export type CommandRunner = (args: readonly string[]) => Promise<FlowdCommandResult>;

export async function runPopup(
  run: CommandRunner = runConfiguredFlowdCommand,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Promise<void> {
  const terminal = input === process.stdin && process.stdin.isTTY === true && output === process.stdout && process.stdout.isTTY === true;
  const width = terminal ? Math.max(20, Math.min(120, process.stdout.columns - 1)) : 120;
  const pageSize = terminal ? Math.max(1, Math.min(18, process.stdout.rows - 4)) : 18;
  const reader = createInterface({ input, output, terminal });
  const lines = reader[Symbol.asyncIterator]();
  let closed = false;
  const close = () => { closed = true; reader.close(); };
  const onKeypress = (_text: string, key: Key) => {
    if (key.meta && key.name === "j" && !key.ctrl && !key.shift) close();
  };
  reader.on("SIGINT", close);
  input.on("keypress", onKeypress);
  const say = (text: string) => output.write(text + "\n");
  const ask = async (prompt: string) => {
    if (closed) return "";
    output.write(prompt + " ");
    const next = await lines.next();
    if (next.done) closed = true;
    return next.done ? "" : next.value.trim();
  };
  const show = async (text: string) => {
    const rows = text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").split("\n").flatMap((line) => line.match(new RegExp(`.{1,${width}}`, "gu")) ?? [""]);
    for (let i = 0; i < rows.length && !closed; i += pageSize) {
      say(rows.slice(i, i + pageSize).join("\n"));
      if (i + pageSize < rows.length && await ask("Enter: more · b: back") === "b") break;
    }
  };
  const choose = async <T>(title: string, items: readonly T[], label: (item: T) => string): Promise<T | undefined> => {
    if (!items.length) { say("None available."); return undefined; }
    let page = 0;
    while (!closed) {
      say(title);
      items.slice(page * 10, page * 10 + 10).forEach((item, index) =>
        say(`${index + 1}. ${label(item).replace(/[\x00-\x1f\x7f]/g, " ").slice(0, width - 4)}`));
      const answer = await ask(`Select 1-${Math.min(10, items.length - page * 10)} · n/p: page ${page + 1}/${Math.ceil(items.length / 10)} · Enter: cancel`);
      if (!answer) return undefined;
      if (answer === "n" && (page + 1) * 10 < items.length) page++;
      else if (answer === "p" && page > 0) page--;
      else if (/^[1-9]$|^10$/.test(answer)) {
        const item = items[page * 10 + Number(answer) - 1];
        if (item !== undefined && Number(answer) <= 10) return item;
      }
    }
    return undefined;
  };
  const execute = async (args: string[]) => { const result = await run(args); await show(result.text); return result; };
  const diagnostics = async (snapshot: FlowdSnapshot) => {
    const { journal, planning } = snapshot;
    await show([
      `Tracking since ${journal.startedAt ?? "not initialized"} · ${journal.sources} sources · ${journal.pending.length} pending · ${journal.failures.length} failures`,
      ...snapshot.warnings,
      ...planning.pending.map((id) => `Pending task operation: ${id}`),
      ...journal.pending.map((item) => `Pending journal: ${item.id}`),
      ...journal.failures.map((item) => `Journal failure: ${item.code}${item.reason ? ` (${item.reason})` : ""} · ${item.id.slice(0, 12)} · attempts ${item.attempts}`),
      ...snapshot.taskContext.filter((item) => item.omitted || item.excerpted).map((item) => `AI task context: ${item.omitted} omitted, ${item.excerpted} excerpted`),
    ].join("\n"));
  };
  try {
    while (!closed) {
      const result = await run(["status"]);
      if (!result.snapshot) {
        await show(result.text);
        say("Set flowd.privateJournalVaultDir in ~/.config/setthemacup/config.json and run setup --only flowd, or configure ~/.config/pi-flowd/config.json (PI_FLOWD_CONFIG may override it).");
        if (await ask("r: retry configuration · Enter: quit") === "r") continue;
        break;
      }
      const snapshot = result.snapshot;
      const projectLabel = (id: string) => snapshot.projects.find((item) => item.id === id)?.label ?? "Unknown project";
      const taskLabel = (id: string) => snapshot.planning.tasks.find((item) => item.id === id)?.text ?? "Target missing";
      await diagnostics(snapshot);
      say("pi-flowd · 1 Today · 2 Resume · 3 Inbox · 4 What now? · s Sync/retry · Alt-j/q Close");
      const section = await ask("> ");
      if (!section || section === "q") break;
      if (section === "s") { await execute(["sync"]); continue; }
      if (section === "4") { await execute(["now"]); continue; }
      if (section === "2") {
        const project = await choose("Resume project", snapshot.projects, (item) => `${item.label} · observed ${item.observedAt ?? "never"}`);
        if (project) await execute(["resume", project.id]);
      } else if (section === "3") {
        const items = [
          ...snapshot.planning.proposals.filter((item) => item.outcome === null).map((item) => ({ ...item, kind: "proposal", accept: "accept" })),
          ...snapshot.planning.completions.filter((item) => item.outcome === null).map((item) => ({ ...item, kind: "completion", accept: "confirm" })),
        ];
        const item = await choose("Inbox (suggestions are not commitments)", items, (item) => `${projectLabel(item.projectId)} · ${item.kind}: ${item.text}`);
        if (item) {
          await show(item.body);
          const action = await ask(`a: ${item.accept} · d: dismiss · Enter: cancel`);
          if (action === "a" || action === "d") await execute([item.kind, action === "a" ? item.accept : "dismiss", item.id]);
        }
      } else if (section === "1") {
        await show(`Today ${snapshot.planning.date} · chosen focus ${snapshot.planning.focus.length}/3\n` +
          (snapshot.planning.focus.map((item, index) => `${index + 1}. ${projectLabel(item.projectId)} · ${taskLabel(item.taskId)}${snapshot.planning.tasks.find((task) => task.id === item.taskId)?.checked ? " (completed)" : ""}`).join("\n") || "No focus selected; no automatic rollover."));
        const action = await ask("t: unfinished backlog · r: remove focus · c: capture · Enter: back");
        if (action === "t") {
          const task = await choose("Unfinished backlog", snapshot.planning.tasks.filter((item) => !item.checked), (item) => `${projectLabel(item.projectId)} · ${item.text}${item.deadline ? ` · deadline ${item.deadline}` : ""}`);
          if (task) {
            await show(task.body);
            const decision = await ask("f: choose focus (max 3) · d: mark completed · Enter: cancel");
            if (decision === "f") await execute(["focus", "add", task.id]);
            if (decision === "d") await execute(["task", "done", task.id]);
          }
        } else if (action === "r") {
          const focus = await choose("Remove chosen focus", snapshot.planning.focus, (item) => `${projectLabel(item.projectId)} · ${taskLabel(item.taskId)}`);
          if (focus && await ask("r: confirm removal · Enter: cancel") === "r") await execute(["focus", "remove", focus.id]);
        } else if (action === "c") {
          const project = await choose("Choose project explicitly", snapshot.projects, (item) => item.label);
          if (!project) continue;
          const text = await ask("Task text (Enter: cancel):");
          if (!text) continue;
          const deadline = await ask("Deadline YYYY-MM-DD (Enter: none, b: cancel):");
          if (closed || deadline === "b") continue;
          if (await ask("a: add commitment · Enter: cancel") === "a") {
            await execute(["task", "add", "--project", project.id, ...(deadline ? ["--deadline", deadline] : []), "--", text]);
          }
        }
      }
    }
  } finally { input.removeListener("keypress", onKeypress); reader.close(); }
}

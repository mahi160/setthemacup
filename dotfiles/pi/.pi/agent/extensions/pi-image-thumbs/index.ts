import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { resizeImage, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getCapabilities, Image, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { findImagePaths } from "./paths.ts";

const MAX_ROWS = 8;
const MAX_COLS = 40;
const GAP = 2;
const MIN_CAPTION = 16;
const CLIPBOARD = /^pi-clipboard-[0-9a-f-]+\./;

// Thumbnails above the editor for the image paths in the draft (pasted, dropped or @-picked).
export default function (pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    // null: still loading, or unreadable
    const thumbs = new Map<string, Image | null>();
    let text = "";
    let paths: string[] = [];

    ctx.ui.setWidget("pi-image-thumbs", (tui, theme) => {
      const load = async (path: string) => {
        thumbs.set(path, null);
        try {
          const type = extname(path).slice(1).toLowerCase().replace("jpg", "jpeg");
          // twice the drawn size at most, so a retina screenshot isn't sent whole to the terminal
          const small = await resizeImage(await readFile(path), `image/${type}`, { maxWidth: 800, maxHeight: 400 });
          if (!small || !thumbs.has(path)) return;
          const style = { fallbackColor: (s: string) => theme.fg("muted", s) };
          thumbs.set(path, new Image(small.data, small.mimeType, style, { maxWidthCells: MAX_COLS, maxHeightCells: MAX_ROWS }));
          tui.requestRender();
        } catch {
          // unreadable files show nothing
        }
      };

      return {
        invalidate() {
          for (const image of thumbs.values()) image?.invalidate();
        },
        render(width: number): string[] {
          const protocol = getCapabilities().images;
          if (!protocol) return [];
          const current = ctx.ui.getEditorText();
          if (current !== text) {
            text = current;
            paths = findImagePaths(text, ctx.cwd);
            for (const path of thumbs.keys()) if (!paths.includes(path)) thumbs.delete(path);
          }

          let pasted = 0;
          const ready: { image: Image; caption: string }[] = [];
          for (const path of paths) {
            const name = basename(path);
            const caption = CLIPBOARD.test(name) ? `clipboard ${++pasted}` : name;
            const image = thumbs.get(path);
            if (image === undefined) void load(path);
            else if (image) ready.push({ image, caption });
          }
          if (!ready.length) return [];

          // only pi-tmux-images' placeholder cells are text that can sit side by side
          const inRow = protocol === "kitty" && Boolean(process.env.TMUX);
          const columns: { lines: string[]; width: number }[] = [];
          let used = 0;
          for (const { image, caption } of inRow ? ready : ready.slice(0, 1)) {
            const lines = image.render(width);
            const label = theme.fg("muted", truncateToWidth(caption, Math.min(width, MAX_COLS)));
            if (!inRow) return [...lines, label, ...more(ready.length - 1)];
            const cols = visibleWidth(lines[0]);
            const column = Math.min(width, Math.max(cols, Math.min(visibleWidth(caption), MIN_CAPTION)));
            if (columns.length && used + GAP + column > width) break;
            used += (columns.length ? GAP : 0) + column;
            columns.push({ lines: [...lines, truncateToWidth(label, column)], width: column });
          }

          const height = Math.max(...columns.map((c) => c.lines.length));
          const rows = Array.from({ length: height }, (_, row) =>
            columns
              .map(({ lines, width: column }) => {
                const line = lines[row] ?? "";
                return line + " ".repeat(Math.max(0, column - visibleWidth(line)));
              })
              .join(" ".repeat(GAP)),
          );
          return [...rows, ...more(ready.length - columns.length)];

          function more(count: number): string[] {
            return count > 0 ? [theme.fg("muted", `+${count} more`)] : [];
          }
        },
      };
    });
  });
}

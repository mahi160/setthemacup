import assert from "node:assert/strict";
import { test } from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { fitFooterLine } from "./layout.ts";

const stats = ["↑12k ↓3k", "R8k", "CH80%", "$0.042", "24%/200k"];
const details = ["high", "\x1b[32m5h 14%\x1b[0m", "\x1b[31m7d 99%\x1b[0m"];

test("stats, model, thinking, and quotas share one footer line", () => {
	const line = fitFooterLine(stats, "\uec82 Opus 5.5", details, 120);
	assert.ok(line.includes("↑12k ↓3k"));
	assert.ok(line.includes("24%/200k"));
	assert.ok(line.includes("Opus 5.5"));
	assert.ok(line.includes("high"));
	assert.ok(line.includes("5h 14%"));
	assert.ok(line.includes("7d 99%"));
	assert.equal(line.includes("\n"), false);
	assert.equal(visibleWidth(line), 120);
});

test("narrow footers stay on one line without clipping quota percentages", () => {
	for (let width = 0; width <= 120; width++) {
		const line = fitFooterLine(stats, "\uec82 Opus 5.5", details, width);
		const plain = stripTerminalSequences(line);
		assert.ok(visibleWidth(line) <= width, `overflow at width ${width}`);
		assert.equal(line.includes("\n"), false);
		if (plain.includes("5h")) assert.ok(plain.includes("5h 14%"));
		if (plain.includes("7d")) assert.ok(plain.includes("7d 99%"));
	}
	assert.ok(fitFooterLine(stats, "\uec82 Opus 5.5", details, 60).includes("24%/200k"));
});

test("single-line width handling includes ANSI, CJK, combining marks, and Nerd Font glyphs", () => {
	for (let width = 0; width <= 100; width++) {
		const line = fitFooterLine(stats, "\x1b[90m\uec81 模型 e\u0301 long fallback model\x1b[0m", details, width);
		assert.ok(visibleWidth(line) <= width, `overflow at width ${width}`);
		assert.equal(line.includes("\n"), false);
	}
});

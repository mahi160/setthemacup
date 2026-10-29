import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export function fitFooterLine(stats: string[], identity: string, details: string[], width: number): string {
	if (width <= 0) return "";
	const tail = [...details];
	const separator = " · ";
	while (tail.length && visibleWidth(tail.join(separator)) + visibleWidth(separator) >= width) tail.pop();
	const suffix = tail.length ? separator + tail.join(separator) : "";
	const right = truncateToWidth(identity, width - visibleWidth(suffix), "…") + suffix;
	const available = width - visibleWidth(right) - 2;
	let left = "";
	// Keep context usage (the final stat) before less important token/cache details.
	for (const stat of [...stats].reverse()) {
		const candidate = left ? stat + separator + left : stat;
		if (visibleWidth(candidate) <= available) left = candidate;
	}
	return left ? left + " ".repeat(width - visibleWidth(left) - visibleWidth(right)) + right : right;
}

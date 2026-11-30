/**
 * Call-site tripwire for the sealed frozen value source (PR3c of
 * slice-sealed-frozen-values.md). It lives here, not in the engine package,
 * because it reads the engine's source and the engine has no Node types (the
 * phone shares it). The behavior tests are in
 * packages/engine/src/frozen-sealed-threading.test.ts.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Every non-test call of a function that values the book hands the source on,
// or is named here with why it need not. The list of call sites is read from
// the source, so a new caller that forgets the source fails here. This is a
// tripwire, not proof: the tests above are the behavior.
describe("every call site of a path that values the book", () => {
	const SRC = fileURLToPath(
		new URL("../../packages/engine/src", import.meta.url),
	);
	const files = (dir: string): string[] =>
		readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
			d.isDirectory()
				? files(join(dir, d.name))
				: d.name.endsWith(".ts") &&
						!d.name.endsWith(".test.ts") &&
						d.name !== "movement-test-world.ts" &&
						d.name !== "frozen-test-world.ts"
					? [join(dir, d.name)]
					: [],
		);
	const SINKS = [
		"storeBookSource",
		"deviceMovementState",
		"movementState",
		"deviceMonthView",
		"deviceBudgetReads",
		"budgetDeviceFigures",
		"monthViewReader",
		"deviceFigures",
		"readDeviceFigures",
	];
	/** The text of each call of `name` in `text`: its arguments, up to the matching paren. */
	const calls = (text: string, name: string): string[] => {
		const out: string[] = [];
		const re = new RegExp(`(?<![\\w.]function )\\b${name}\\(`, "g");
		for (let m = re.exec(text); m; m = re.exec(text)) {
			const before = text.slice(Math.max(0, m.index - 20), m.index);
			if (/function\s+$/.test(before)) continue;
			let depth = 1;
			let i = m.index + m[0].length;
			for (; i < text.length && depth > 0; i++) {
				if (text[i] === "(") depth++;
				if (text[i] === ")") depth--;
			}
			out.push(text.slice(m.index + m[0].length, i - 1));
		}
		return out;
	};
	/** Files whose calls need not carry the source, and why that is safe. */
	const EXEMPT: Record<string, string> = {
		"account-conformance.ts": "reads netWorth only, a Wealth figure",
		"transfer-conformance.ts": "reads netWorth only, a Wealth figure",
		"category-conformance.ts": "reads spent only, not a budget figure",
	};

	it("hands a source on at each one", () => {
		const missing: string[] = [];
		for (const file of files(SRC)) {
			const text = readFileSync(file, "utf8");
			const rel = file.slice(SRC.length + 1);
			for (const name of SINKS)
				for (const args of calls(text, name))
					if (!/\bsealed\b/.test(args) && EXEMPT[rel] === undefined)
						missing.push(
							`${rel}: ${name}(${args.replace(/\s+/g, " ").trim()})`,
						);
		}
		expect(missing).toEqual([]);
	});

	it("keeps the files that read the store's book to the three that thread the source", () => {
		const callers = files(SRC)
			.filter(
				(f) => calls(readFileSync(f, "utf8"), "storeBookSource").length > 0,
			)
			.map((f) => f.slice(SRC.length + 1))
			.sort();
		expect(callers).toEqual([
			"budget-figures.ts",
			"frozen-uploads.ts",
			"movement-snapshot.ts",
		]);
	});
});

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
// tripwire only, not proof: the behavior is tested in
// packages/engine/src/frozen-sealed-threading.test.ts.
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
						d.name !== "frozen-test-world.ts" &&
						d.name !== "book-close-test-world.ts"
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
	/**
	 * Calls that need not carry the source, keyed by file and function. Each
	 * says why that is safe under AGENTS.md section 6.8: the call cannot reach
	 * a budget figure, so no sealed value could change its answer.
	 */
	const EXEMPT: Record<string, string> = {
		"account-conformance.ts:readDeviceFigures":
			"reads only netWorth, a Wealth figure that never loads the budget book",
		"transfer-conformance.ts:readDeviceFigures":
			"reads only netWorth, a Wealth figure that never loads the budget book",
		"category-conformance.ts:readDeviceFigures":
			"reads only spent, a figure that never loads the budget book",
	};

	it("hands a source on at each one", () => {
		const missing: string[] = [];
		for (const file of files(SRC)) {
			const text = readFileSync(file, "utf8");
			const rel = file.slice(SRC.length + 1);
			for (const name of SINKS)
				for (const args of calls(text, name))
					if (
						!/\bsealed\b/.test(args) &&
						EXEMPT[`${rel}:${name}`] === undefined
					)
						missing.push(
							`${rel}: ${name}(${args.replace(/\s+/g, " ").trim()})`,
						);
		}
		expect(missing).toEqual([]);
	});

	it("keeps the files that read the store's book to the four that thread the source", () => {
		const callers = files(SRC)
			.filter(
				(f) => calls(readFileSync(f, "utf8"), "storeBookSource").length > 0,
			)
			.map((f) => f.slice(SRC.length + 1))
			.sort();
		// book-close.ts pins the sealed source once per close pass (pinSealed) and hands it to storeBookSource.
		expect(callers).toEqual([
			"book-close.ts",
			"budget-figures.ts",
			"frozen-uploads.ts",
			"movement-snapshot.ts",
		]);
	});
});

// A protected account's month closes ride in the sealed set (`monthCloses` of
// SealedFrozenSource), so every path above that hands `sealed` on already
// hands the closes on, and none may read the store's `monthCloses` table
// beside it. A new reader of the table is a path that would see (or miss)
// closes the protected account does not hold there. The behavior is tested in
// packages/engine/src/device/sealed-closes-gate.test.ts and
// packages/engine/src/close-sealed.test.ts.
describe("every reader of the store's monthCloses table", () => {
	const SRC = fileURLToPath(
		new URL("../../packages/engine/src", import.meta.url),
	);
	const files = (dir: string): string[] =>
		readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
			d.isDirectory()
				? files(join(dir, d.name))
				: d.name.endsWith(".ts") && !d.name.endsWith(".test.ts")
					? [join(dir, d.name)]
					: [],
		);
	// A read: `list`, `get` or `rowsIn(..., "monthCloses")` on the table.
	const READ = /(?:\.(?:list|get)\(|rowsIn\([^)]*,\s*)"monthCloses"/;

	it("are the figures path and the gate's unprotected fallback, and nothing else", () => {
		const readers = files(SRC)
			.filter((f) => READ.test(readFileSync(f, "utf8")))
			.map((f) => f.slice(SRC.length + 1))
			.sort();
		// budget-book.ts closeRowsOf: the closes' rules for every load, reached
		//   only through storeBookSource, which takes the sealed set's closes
		//   instead whenever `monthCloses` is present (budget-source.ts).
		// device/movement-gate.ts: the unprotected fallback, used only when the
		//   sealed set carries no `monthCloses`.
		expect(readers).toEqual(["budget-book.ts", "device/movement-gate.ts"]);
	});

	it("the table's close rows are reached only through storeBookSource, which prefers the sealed set", () => {
		const callers = files(SRC)
			.filter((f) => /\bcloseRowsOf\(/.test(readFileSync(f, "utf8")))
			.map((f) => f.slice(SRC.length + 1))
			.sort();
		// budget-book.ts defines it; budget-source.ts is the one caller.
		expect(callers).toEqual(["budget-book.ts", "budget-source.ts"]);
	});

	it("the engine pins only the source the host's close decision made, never options.sealed itself", () => {
		const text = readFileSync(join(SRC, "device/engine.ts"), "utf8");
		// withCloseSource(options.sealed, ...) is the one place the raw option is read.
		const raw = text.match(/options\.sealed\b/g) ?? [];
		expect(raw).toHaveLength(1);
		expect(text).toMatch(
			/withCloseSource\(\s*options\.sealed,\s*options\.closeSource \?\? "table"/,
		);
		expect(text).not.toMatch(/pinSealed\(options\.sealed\)/);
	});
});

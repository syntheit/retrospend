/**
 * A minimal valid input for a zod schema, read from the schema itself, so a
 * test can call every tRPC procedure and v1 route with an input that passes
 * validation without a hand-written table per route. Required fields only;
 * a field that has a default or is optional is left out. `hints` names real
 * ids of a seeded account by field name (`expenseId`, `categoryId`, ...), so
 * a route that looks a row up finds one.
 *
 * The result is checked against the schema it came from: `null` means this
 * file could not satisfy it (an unusual refinement), never a wrong input.
 */
import { randomUUID } from "node:crypto";
import type { z } from "zod";

interface Check {
	_zod: { def: Record<string, unknown> };
}
interface Def {
	type: string;
	checks?: Check[];
	[key: string]: unknown;
}
const defOf = (schema: unknown): Def =>
	(schema as { _zod: { def: Def } })._zod.def;
const accepts = (schema: unknown, value: unknown) =>
	(schema as z.ZodType).safeParse(value).success;

const OMIT = Symbol("omit");
type Sample = unknown | typeof OMIT;

export type Hints = Readonly<Record<string, unknown>>;

const NUMBERS: Record<string, number[]> = {
	month: [202611],
	fromMonth: [202611],
	toMonth: [202611],
	startMonth: [202611],
	year: [2026],
};
const GENERIC_NUMBERS = [
	1, 100, 10_000, 202_611, 2026, 0, 5, 12, 30, 365, 1000, 2, 10, 50, 99,
];
const GENERIC_STRINGS = [
	"Sample",
	"2026-11-10",
	"2026-11-10T15:00:00.000Z",
	"202611",
	"ARS",
	"#aabbcc",
	"blue",
	"a",
	"1",
	"https://example.com/x",
	"x@example.com",
	"split.review:abc123",
];
const STRINGS: Record<string, string[]> = {
	currency: ["ARS"],
	homeCurrency: ["ARS"],
	date: ["2026-11-10T15:00:00.000Z", "2026-11-10"],
	timeZone: ["America/Argentina/Buenos_Aires"],
	rateType: ["blue"],
	// 32 bytes as base64url, in the one form that encodes back to itself.
	tag: ["A".repeat(43)],
	knows: ["A".repeat(1419)],
};

function stringFormat(def: Def): string | null {
	for (const check of def.checks ?? []) {
		const c = check._zod.def;
		if (c.check === "string_format" && typeof c.format === "string")
			return c.format;
	}
	return null;
}

function pickString(schema: unknown, key: string, hints: Hints): string | null {
	// A hint may be several values, for a field that takes only one form of an id.
	for (const hinted of [hints[key]].flat())
		if (typeof hinted === "string" && accepts(schema, hinted)) return hinted;
	const format = stringFormat(defOf(schema));
	if (format === "uuid" || format === "guid") return randomUUID();
	for (const candidate of [
		...(STRINGS[key] ?? []),
		randomUUID(),
		`c${randomUUID().replaceAll("-", "").slice(0, 24)}`,
		...GENERIC_STRINGS,
	])
		if (accepts(schema, candidate)) return candidate;
	for (let n = 1; n <= 64; n++) {
		const padded = "a".repeat(n);
		if (accepts(schema, padded)) return padded;
	}
	return null;
}

function pickNumber(schema: unknown, key: string, hints: Hints): number | null {
	const hinted = hints[key];
	if (typeof hinted === "number" && accepts(schema, hinted)) return hinted;
	for (const candidate of [...(NUMBERS[key] ?? []), ...GENERIC_NUMBERS])
		if (accepts(schema, candidate)) return candidate;
	for (const check of defOf(schema).checks ?? []) {
		const c = check._zod.def;
		if (c.check === "greater_than" && typeof c.value === "number")
			for (const candidate of [c.value, c.value + 1])
				if (accepts(schema, candidate)) return candidate;
	}
	return null;
}

function sample(
	schema: unknown,
	key: string,
	hints: Hints,
	depth: number,
	full: boolean,
): Sample | null {
	if (depth > 8 || !(schema as { _zod?: unknown } | undefined)?._zod)
		return null;
	const def = defOf(schema);
	const inner = (s: unknown, k = key) => sample(s, k, hints, depth + 1, full);
	switch (def.type) {
		case "optional":
		case "default":
		case "prefault":
			return full ? inner(def.innerType) : OMIT;
		case "nullable":
		case "nonoptional":
		case "readonly":
		case "catch":
			return inner(def.innerType);
		case "pipe":
			return inner(def.in);
		case "lazy":
			return inner((def.getter as () => unknown)());
		case "string":
			return pickString(schema, key, hints);
		case "number":
			return pickNumber(schema, key, hints);
		case "boolean":
			return false;
		case "bigint":
			return 1n;
		case "date":
			return new Date("2026-11-10T15:00:00Z");
		case "null":
			return null;
		case "undefined":
			return OMIT;
		case "enum": {
			const values = Object.values(def.entries as Record<string, unknown>);
			return values.find((v) => accepts(schema, v)) ?? null;
		}
		case "literal": {
			const values = def.values as unknown[];
			return values[0];
		}
		case "array": {
			const one = inner(def.element);
			if (one !== null && one !== OMIT && accepts(schema, [one])) return [one];
			return accepts(schema, []) ? [] : null;
		}
		case "tuple":
			return (def.items as unknown[]).map((item) => inner(item));
		case "record":
			return {};
		case "union": {
			for (const option of def.options as unknown[]) {
				const value = inner(option);
				if (value !== null && value !== OMIT && accepts(option, value))
					return value;
			}
			return null;
		}
		case "intersection": {
			const left = inner(def.left);
			const right = inner(def.right);
			return typeof left === "object" && typeof right === "object"
				? { ...left, ...right }
				: null;
		}
		case "object": {
			const shape = def.shape as Record<string, unknown>;
			const build = (include: (name: string) => boolean) => {
				const out: Record<string, unknown> = {};
				for (const [name, field] of Object.entries(shape)) {
					const fieldDef = defOf(field);
					const wrapped =
						fieldDef.type === "optional" || fieldDef.type === "default";
					const value =
						wrapped && include(name)
							? inner(fieldDef.innerType, name)
							: inner(field, name);
					if (value === OMIT) continue;
					if (value === null && !accepts(field, null)) return null;
					out[name] = value;
				}
				return out;
			};
			// Required fields first; a refinement that wants more (one of these
			// fields, a pair) is met by adding optional fields until it passes.
			const minimal = build(() => full);
			if (minimal && accepts(schema, minimal)) return minimal;
			const names = Object.keys(shape);
			const all = build(() => true);
			if (all && accepts(schema, all)) return all;
			for (const name of names) {
				const one = build((n) => n === name);
				if (one && accepts(schema, one)) return one;
			}
			return minimal;
		}
		case "any":
		case "unknown":
			return null;
		default:
			return inner(def.innerType ?? def.in);
	}
}

/**
 * `{ ok: true, input }` with an input the schema accepts (`undefined` when it
 * takes none), or `{ ok: false }` when none could be built. With `full`, the
 * optional fields are filled in too, for a route a flag turns on.
 */
export function sampleInput(
	schema: unknown,
	hints: Hints = {},
	full = false,
): { ok: true; input: unknown } | { ok: false } {
	if (!schema) return { ok: true, input: undefined };
	if (!(schema as { _zod?: unknown })._zod) return { ok: false };
	const value = sample(schema, "", hints, 0, full);
	const input = value === OMIT ? undefined : value;
	return accepts(schema, input) ? { ok: true, input } : { ok: false };
}

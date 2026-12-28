/**
 * The ids a sealed row names outside its foreign keys (api-contract,
 * protection/row-ids.ts), held to the inventory and to the schemas the readers
 * parse with. What must be listed is
 * read from those, never from the list: a new JSON column fails until somebody
 * says what ids it holds, and so does a new text key inside one.
 */
import {
	monthCloseRecalcSchema,
	storedCheckpointSchema,
} from "@retrospend/api-contract/budget";
import {
	RECORD_MODELS,
	recordSpec,
	SEALED_COLUMNS_MODELS,
	SEALED_MODELS,
} from "@retrospend/api-contract/protection-inventory";
import {
	idsIn,
	idsOfRow,
	OPAQUE,
	ROW_IDS,
} from "@retrospend/api-contract/protection-row-ids";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
	leftProjectsSchema,
	monthCloseSummarySchema,
} from "~/lib/schemas/envelope";
import {
	draftMoveSchema,
	expectedInSchema,
	planLineSchema,
	pretendRowSchema,
} from "~/lib/schemas/envelope-plan";
import { storedDefaultsSchema } from "../accounts/defaults";
import { payoffUndoSchema } from "../envelope/debt.service";
import { beforeSchemas } from "../envelope/envelope-change";
import { limitUndoSchema } from "../envelope/limits.service";
import { recordSchema } from "../envelope/rule-store";
import { styleUndoSchema } from "../envelope/style.service";
import { PageSettingsSchema } from "../user-settings";

/** What each JSON column's reader parses it with. */
const READ_WITH: Record<string, readonly z.ZodType[]> = {
	"User.defaultAccounts": [storedDefaultsSchema],
	"BudgetBook.styleUndo": [styleUndoSchema],
	"BudgetBook.leftProjects": [leftProjectsSchema],
	"Envelope.limitUndo": [limitUndoSchema],
	"EnvelopeChange.before": Object.values(beforeSchemas),
	"MonthClose.summary": [monthCloseSummarySchema],
	"MonthClose.checkpoint": [storedCheckpointSchema],
	"MonthClose.recalc": [monthCloseRecalcSchema],
	"BudgetDraft.lines": [z.array(planLineSchema)],
	"BudgetDraft.moves": [z.array(draftMoveSchema)],
	"BudgetDraft.expectedIn": [z.array(expectedInSchema)],
	"BudgetDraft.pretend": [z.array(pretendRowSchema)],
	"IncomeRuleRun.record": [recordSchema],
	"PayoffPlan.customOrder": [z.array(z.string())],
	"PayoffPlan.undo": [payoffUndoSchema],
	"UserPageSetting.settings": [PageSettingsSchema],
};

const columns = RECORD_MODELS.flatMap((model) => {
	const { key, columns, refs } = recordSpec(model);
	return Object.entries(columns).map(([column, type]) => ({
		name: `${model}.${column}`,
		type,
		ref: Object.hasOwn(refs, column),
		key: key.length === 1 && key[0] === column && column === "id",
	}));
});
const jsonColumns = columns.filter((c) => c.type.startsWith("Json"));

type Node = {
	type?: string | string[];
	enum?: unknown[];
	const?: unknown;
	format?: string;
	anyOf?: Node[];
	oneOf?: Node[];
	allOf?: Node[];
	properties?: Record<string, Node>;
	additionalProperties?: Node | boolean;
	items?: Node;
};

const join = (path: string, name: string) =>
	name === "[]" || path === "" ? `${path}${name}` : `${path}.${name}`;

/** Every place a schema takes free text: an id, or something that must be said to be none. */
function textPaths(node: Node, path = ""): string[] {
	const branches = [
		...(node.anyOf ?? []),
		...(node.oneOf ?? []),
		...(node.allOf ?? []),
	];
	if (branches.length > 0) return branches.flatMap((b) => textPaths(b, path));
	if (node.enum || node.const !== undefined || node.format) return [];
	if (node.type === "object") {
		const extra = node.additionalProperties;
		return [
			...Object.entries(node.properties ?? {}).flatMap(([name, child]) =>
				textPaths(child, join(path, name)),
			),
			...(typeof extra === "object"
				? [join(path, "{}"), ...textPaths(extra, join(path, "*"))]
				: []),
		];
	}
	if (node.type === "array")
		return textPaths(node.items ?? {}, join(path, "[]"));
	// No type at all is anything, so also text.
	const types = [node.type ?? "string"].flat();
	return types.includes("string") ? [path] : [];
}

const pathsOf = (schemas: readonly z.ZodType[]) => [
	...new Set(
		schemas.flatMap((schema) =>
			textPaths(z.toJSONSchema(schema, { unrepresentable: "any" }) as Node),
		),
	),
];

describe("the ids a sealed row names", () => {
	it("every JSON column of the inventory says what ids it holds, and is read with a known schema", () => {
		expect(jsonColumns.length).toBeGreaterThan(12);
		expect(
			jsonColumns.map((c) => c.name).filter((n) => !Object.hasOwn(ROW_IDS, n)),
		).toEqual([]);
		expect(Object.keys(READ_WITH).sort()).toEqual(
			jsonColumns.map((c) => c.name).sort(),
		);
	});

	it("every text a reader takes from one is listed as an id or as none", () => {
		const open = Object.entries(READ_WITH).flatMap(([column, schemas]) =>
			pathsOf(schemas)
				.filter(
					(path) =>
						!Object.hasOwn(ROW_IDS[column]?.paths ?? {}, path) &&
						!Object.hasOwn(OPAQUE, `${column} ${path}`),
				)
				.map((path) => `${column} ${path}`),
		);
		expect(open).toEqual([]);
	});

	it("lists no path a reader does not have", () => {
		const gone = Object.entries(READ_WITH).flatMap(([column, schemas]) => {
			const known = new Set(pathsOf(schemas));
			return Object.keys(ROW_IDS[column]?.paths ?? {})
				.filter((path) => !known.has(path))
				.map((path) => `${column} ${path}`);
		});
		expect(gone).toEqual([]);
	});

	it("every other column that is named like an id has a foreign key, or is listed", () => {
		const loose = columns.filter(
			(c) =>
				!c.ref &&
				!c.key &&
				!c.type.startsWith("Json") &&
				(/Ids?$/.test(c.name) || c.type === "String[]"),
		);
		expect(loose.length).toBeGreaterThan(8);
		expect(
			loose
				.map((c) => c.name)
				.filter((n) => !Object.hasOwn(ROW_IDS, n) && !Object.hasOwn(OPAQUE, n)),
		).toEqual([]);
	});

	it("names only columns and tables the inventory has, with who reads them", () => {
		const known = new Set(columns.map((c) => c.name));
		const models = new Set<string>([
			...SEALED_MODELS,
			...SEALED_COLUMNS_MODELS,
		]);
		for (const [column, { paths, reader }] of Object.entries(ROW_IDS)) {
			expect(known.has(column), column).toBe(true);
			expect(Object.keys(paths).length, column).toBeGreaterThan(0);
			expect(reader.length, column).toBeGreaterThan(20);
			for (const target of Object.values(paths).flat())
				expect(models.has(target), `${column} ${target}`).toBe(true);
		}
		for (const name of Object.keys(OPAQUE))
			expect(known.has(name.split(" ")[0] as string), name).toBe(true);
	});

	it("leaves history out of what refuses a switch, and only history names a membership", () => {
		const history = Object.entries(ROW_IDS).filter(([, v]) => v.history);
		expect(history.map(([column]) => column).sort()).toEqual([
			"EnvelopeChange.before",
			"MonthClose.checkpoint",
			"MonthClose.recalc",
			"MonthClose.summary",
		]);
		const memberships = Object.entries(ROW_IDS).filter(([, v]) =>
			Object.values(v.paths).flat().includes("ProjectParticipant"),
		);
		expect(memberships.every(([, v]) => v.history)).toBe(true);
		const named = (model: "EnvelopeChange" | "MonthClose", row: object) =>
			idsOfRow(model, row as never).map((n) => n.id);
		expect(
			named("EnvelopeChange", {
				envelopeId: "e1",
				before: { sources: ["e2"] },
			}),
		).toEqual(["e1"]);
		expect(named("MonthClose", { summary: { links: { c1: "e1" } } })).toEqual(
			[],
		);
	});

	it("says which only show, sort or prefill, and those still refuse a switch", () => {
		const loose = Object.entries(ROW_IDS).filter(([, v]) => v.preference);
		expect(loose.map(([column]) => column).sort()).toEqual([
			"BudgetBook.legacyHiddenIds",
			"PayoffPlan.customOrder",
			"User.defaultAccounts",
			"UserPageSetting.settings",
		]);
		expect(
			idsOfRow("PayoffPlan", { customOrder: ["a1"], undo: null } as never),
		).toMatchObject([{ id: "a1", isNoUse: true }]);
		const [used] = idsIn("IncomeRule.matchValue", "c1");
		expect(used).not.toHaveProperty("isNoUse");
	});

	it("says which are copies for the app's own undo, and those still refuse a switch", () => {
		// By the readers: each is only read when that one step is taken back.
		const copies = Object.entries(ROW_IDS).filter(([, v]) => v.undoCopy);
		expect(copies.map(([column]) => column).sort()).toEqual([
			"BudgetBook.styleUndo",
			"Envelope.limitUndo",
			"EnvelopeChange.envelopeId",
			"PayoffPlan.undo",
		]);
		expect(
			idsOfRow("Envelope", { limitUndo: { movementId: "m1" } } as never),
		).toMatchObject([{ id: "m1", isNoUse: true }]);
	});

	it("reads keys, values, lists and nested ones, and nothing from another shape", () => {
		const ids = (column: string, value: unknown) =>
			idsIn(column, value).map((n) => `${n.targets.join("|")}:${n.id}`);
		expect(
			ids("MonthClose.summary", {
				envelopes: [
					{ id: "e1", sweepToId: null },
					{ id: "e2", sweepToId: "e3" },
				],
				links: { c1: "e4" },
			}).sort(),
		).toEqual([
			"Category:c1",
			"Envelope:e1",
			"Envelope:e2",
			"Envelope:e3",
			"Envelope:e4",
		]);
		expect(ids("EnvelopeChange.before", { routes: ["p1"] })).toEqual([
			"ProjectParticipant:p1",
		]);
		expect(
			ids("EnvelopeChange.before", { routes: [{ id: "p2", from: "e1" }] }),
		).toEqual(["ProjectParticipant:p2", "Envelope:e1"]);
		expect(ids("BudgetBook.legacyHiddenIds", ["x1", "x2"])).toEqual([
			"Expense:x1",
			"Expense:x2",
		]);
		for (const value of [
			null,
			5,
			"text",
			[],
			{},
			{ routes: "p1", links: [[]] },
		])
			expect(ids("EnvelopeChange.before", value)).toEqual([]);
	});
});

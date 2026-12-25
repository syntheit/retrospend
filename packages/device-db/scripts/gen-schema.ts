/**
 * Writes src/model-schema.json from prisma/schema.prisma: the tables a device
 * holds, with what the memory client needs and Prisma's own runtime model
 * leaves out (native types, unique keys, foreign keys, enum order). Run it
 * after a schema change (`pnpm exec tsx packages/device-db/scripts/gen-schema.ts`);
 * schema.test.ts fails while the file is out of date.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Field, ForeignKey, Model, Relation } from "../src/model";
import type { OnDelete } from "../src/on-delete";

const ROOT = resolve(import.meta.dirname, "../../..");
export const SCHEMA_FILE = join(ROOT, "prisma/schema.prisma");
export const MODEL_FILE = resolve(
	import.meta.dirname,
	"../src/model-schema.json",
);

/**
 * The tables a device holds: every sealed one, the shared rows a person can
 * see, the rates, and the helper tables a personal write uses. A model that is
 * not here has no delegate, so a service that reads it fails loudly.
 */
export const HELD_MODELS = [
	"User",
	"Category",
	"RecurringTemplate",
	"AccountLeg",
	"AssetAccount",
	"AssetSnapshot",
	"AssetHistory",
	"AssetRateType",
	"Expense",
	"Transfer",
	"BudgetBook",
	"BudgetMember",
	"BookPeriod",
	"EnvelopeGroup",
	"Envelope",
	"EnvelopeCategory",
	"BudgetMovement",
	"MonthClose",
	"BudgetRowValue",
	"BudgetDirty",
	"BudgetDraft",
	"IncomeRule",
	"IncomeRuleRun",
	"PayoffPlan",
	"WealthTransfer",
	"EnvelopeChange",
	"Budget",
	"AnalyticsCategoryPreference",
	"UserPageSetting",
	"ExchangeRateFavorite",
	"NeedsYouSnooze",
	// Public rates.
	"ExchangeRate",
	"ExchangeRateHistory",
	// Shared rows the person can see.
	"ShadowProfile",
	"GuestSession",
	"SharedTransaction",
	"SplitParticipant",
	"Settlement",
	"Payment",
	"FixRequest",
	"Project",
	"ProjectParticipant",
	"BillingPeriod",
	"PaymentMethod",
	// What a write leaves for its undo. Local to the device, never sealed.
	"IdempotencyKey",
	// Always empty on a device (imports are locked): the needs-you list asks.
	"ImportJob",
] as const;

/** Foreign keys the database has and the Prisma schema does not name. */
const UNNAMED_KEYS: Readonly<Record<string, ForeignKey[]>> = {
	Expense: [
		{
			fields: ["budgetEnvelopeId"],
			to: "Envelope",
			refs: ["id"],
			onDelete: "SetNull",
		},
	],
};

const list = (s: string) =>
	s
		.split(",")
		.map((x) => x.trim().replace(/\(.*$/, ""))
		.filter(Boolean);
const bracketed = (text: string, name: string) => {
	const m = text.match(new RegExp(`${name}\\s*\\[(.*?)\\]`));
	return m ? list(m[1] as string) : null;
};

function defaultOf(raw: string, type: string): Field["default"] {
	if (raw === "now()") return { fn: "now" };
	const made = raw.match(/^(cuid|uuid|autoincrement)\(/)?.[1];
	if (made) return { fn: made as "cuid" | "uuid" | "autoincrement" };
	if (raw === "[]") return { value: [] };
	if (/^".*"$/.test(raw)) {
		const text = JSON.parse(raw) as string;
		return { value: type === "Json" ? JSON.parse(text) : text };
	}
	if (raw === "true" || raw === "false") return { value: raw === "true" };
	if (/^-?[\d.]+$/.test(raw)) return { value: Number(raw) };
	if (/^\w+$/.test(raw)) return { value: raw };
	throw new Error(`Unknown default ${raw}`);
}

const DEFAULT =
	/@default\(((?:[^()"]|"(?:\\.|[^"])*"|\((?:[^()"]|"(?:\\.|[^"])*")*\))*)\)/;

/** Every enum's values, in the order Postgres sorts them. */
function enumsOf(text: string): Map<string, string[]> {
	return new Map(
		[...text.matchAll(/^enum (\w+) \{\n([\s\S]*?)^\}/gm)].map((m) => [
			m[1] as string,
			(m[2] as string)
				.split("\n")
				.map((l) => l.replace(/\/\/.*$/, "").trim())
				.filter((l) => /^\w+$/.test(l)),
		]),
	);
}

function fieldOf(
	type: string,
	mod: string | undefined,
	attrs: string,
	enums: Map<string, string[]>,
): Field {
	const def = attrs.match(DEFAULT)?.[1];
	const decimal = attrs.match(/@db\.Decimal\((\d+), ?(\d+)\)/);
	const max = attrs.match(/@db\.VarChar\((\d+)\)/)?.[1];
	const values = enums.get(type);
	return {
		type: values ? "Enum" : type,
		...(values ? { values } : {}),
		...(mod === "[]" ? { list: true } : {}),
		...(mod === "?" ? { optional: true } : {}),
		...(def !== undefined ? { default: defaultOf(def, type) } : {}),
		...(/@updatedAt/.test(attrs) ? { updatedAt: true } : {}),
		...(decimal
			? { precision: Number(decimal[1]), scale: Number(decimal[2]) }
			: {}),
		...(/@db\.Date\b/.test(attrs) ? { date: true } : {}),
		...(max ? { max: Number(max) } : {}),
	};
}

type Named = Relation & { name: string | null; onDelete: OnDelete | null };

function relationOf(type: string, mod: string | undefined, attrs: string) {
	const rel = attrs.match(/@relation\((.*)\)/)?.[1] ?? "";
	return {
		to: type,
		many: mod === "[]",
		optional: mod === "?",
		name: rel.match(/(?:^|name: )"(\w+)"/)?.[1] ?? null,
		owns: false,
		mine: bracketed(rel, "fields:") ?? [],
		theirs: bracketed(rel, "references:") ?? [],
		onDelete: (rel.match(/onDelete: (\w+)/)?.[1] ?? null) as OnDelete | null,
	} satisfies Named;
}

/** The held models of a schema.prisma text. */
export function modelSchemaOf(text: string): Record<string, Model> {
	const enums = enumsOf(text);
	const held = new Set<string>(HELD_MODELS);
	const all = new Set(
		[...text.matchAll(/^model (\w+)/gm)].map((m) => m[1] as string),
	);
	const out: Record<string, Model & { relations: Record<string, Named> }> = {};
	for (const m of text.matchAll(/^model (\w+) \{\n([\s\S]*?)^\}/gm)) {
		const name = m[1] as string;
		if (!held.has(name)) continue;
		const model = {
			name,
			table: name,
			id: [] as string[],
			fields: {} as Record<string, Field>,
			relations: {} as Record<string, Named>,
			uniques: [] as Model["uniques"],
			keys: [...(UNNAMED_KEYS[name] ?? [])],
		};
		out[name] = model;
		for (const raw of (m[2] as string).split("\n")) {
			const line = raw.replace(/\/\/.*$/, "").trim();
			const block = line.match(/^@@(\w+)\((.*)\)$/);
			if (block) {
				const [, kind, args = ""] = block;
				if (kind === "map") model.table = JSON.parse(args) as string;
				if (kind !== "id" && kind !== "unique") continue;
				const fields = bracketed(`x${args}`, "x") ?? [];
				if (kind === "id") model.id = fields;
				model.uniques.push({
					name: args.match(/name: "(\w+)"/)?.[1] ?? fields.join("_"),
					fields,
				});
				continue;
			}
			const f = line.match(/^(\w+)\s+(\w+)(?:\("\w+"\))?(\[\]|\?)?\s*(.*)$/);
			if (!f) continue;
			const [, field = "", type = "", mod, attrs = ""] = f;
			if (all.has(type)) {
				if (held.has(type))
					model.relations[field] = relationOf(type, mod, attrs);
				continue;
			}
			// A column no device reads or writes (a transaction id).
			if (type === "Unsupported") continue;
			model.fields[field] = fieldOf(type, mod, attrs, enums);
			if (/@id\b/.test(attrs)) model.id = [field];
			if (/@(id|unique)\b/.test(attrs))
				model.uniques.push({ name: field, fields: [field] });
		}
	}
	return Object.fromEntries(
		Object.entries(out).map(([name, model]) => [name, linked(model, out)]),
	);
}

/** Each relation read from its foreign key, whichever side holds it. */
function linked(
	model: Model & { relations: Record<string, Named> },
	all: Record<string, Model & { relations: Record<string, Named> }>,
): Model {
	const keys = [...model.keys];
	const relations = Object.fromEntries(
		Object.entries(model.relations).map(([field, r]): [string, Relation] => {
			const { name, onDelete, ...rest } = r;
			if (r.mine.length > 0) {
				keys.push({
					fields: r.mine,
					to: r.to,
					refs: r.theirs,
					onDelete: onDelete ?? (r.optional ? "SetNull" : "Restrict"),
				});
				return [field, { ...rest, owns: true }];
			}
			const back = Object.values(all[r.to]?.relations ?? {}).filter(
				(x) => x.to === model.name && x.mine.length > 0 && x.name === name,
			);
			if (back.length !== 1 || !back[0])
				throw new Error(`${model.name}.${field} has ${back.length} sides`);
			return [field, { ...rest, mine: back[0].theirs, theirs: back[0].mine }];
		}),
	);
	return { ...model, relations, keys };
}

export const modelSchemaText = (): string =>
	`${JSON.stringify(modelSchemaOf(readFileSync(SCHEMA_FILE, "utf8")))}\n`;

if (process.argv[1] === import.meta.filename)
	writeFileSync(MODEL_FILE, modelSchemaText());

/**
 * P09: the inventory (packages/api-contract/src/protection/inventory.ts and
 * inventory-plain.ts) names every table and column of prisma/schema.prisma.
 * The list of what must be named is read from the schema, never from the
 * inventory, so a new table or column fails here until someone decides whether
 * protection seals it, keeps it or drops it.
 */
import {
	SEALED_COLUMNS,
	SEALED_COLUMNS_MODELS,
	SEALED_MODELS,
	SEALED_TABLES,
	type SealedColumns,
	type SealedTable,
} from "@retrospend/api-contract/protection-inventory";
import {
	DROPPED_TABLES,
	KEPT_TABLES,
} from "@retrospend/api-contract/protection-inventory-plain";
import {
	nullColumnsOf,
	readColumnsOf,
	SHARED_ROW_MODELS,
	sharedRowSpec,
} from "@retrospend/api-contract/protection-shared-rows";
import { describe, expect, it } from "vitest";
import { readSchema, type SchemaModel } from "~/test/prisma-schema";

const schema = readSchema();
const models = new Set(schema.map((m) => m.name));
const sealed: Readonly<Record<string, SealedTable>> = SEALED_TABLES;
const partial: Readonly<Record<string, SealedColumns>> = SEALED_COLUMNS;

const SCALARS = new Set([
	"String",
	"Int",
	"BigInt",
	"Boolean",
	"Float",
	"Decimal",
	"DateTime",
	"Json",
	"Bytes",
	"Unsupported",
]);

/** The stored columns of a model: everything but its relations. */
const columnsOf = (model: SchemaModel) =>
	model.fields.filter((f) => !models.has(f.type));

/** A column's type as the inventory writes it. */
function typeOf(field: SchemaModel["fields"][number]): string {
	const decimal = /@db\.Decimal\((\d+), (\d+)\)/.exec(field.attributes);
	const base = decimal
		? `Decimal(${decimal[1]},${decimal[2]})`
		: field.type === "DateTime" && /@db\.Date\b/.test(field.attributes)
			? "Date"
			: SCALARS.has(field.type)
				? field.type
				: "String";
	return `${base}${field.list ? "[]" : ""}${field.optional ? "?" : ""}`;
}

/** Every table and column of `tables` the inventory does not name, as text. */
function unlisted(tables: readonly SchemaModel[]): string[] {
	return tables.flatMap((model) => {
		const whole = sealed[model.name];
		const plain = KEPT_TABLES[model.name] ?? DROPPED_TABLES[model.name];
		if (!whole && !plain) return [`${model.name}: not listed`];
		const listed = new Set([
			...Object.keys(whole?.columns ?? {}),
			...Object.keys(whole?.rebuilt ?? {}),
			...(plain?.columns ?? []),
		]);
		return columnsOf(model)
			.filter((c) => !listed.has(c.name))
			.map((c) => `${model.name}.${c.name}: not listed`);
	});
}

describe("P09: the protection inventory", () => {
	it("P09: names every table and column of the schema", () => {
		expect(schema.length).toBeGreaterThan(60);
		expect(unlisted(schema)).toEqual([]);
	});

	it("P09: a new table, and a new column of a sealed, kept or dropped table, are found", () => {
		const extra = (name: string): SchemaModel => {
			const model = schema.find((m) => m.name === name) as SchemaModel;
			return {
				...model,
				fields: [
					...model.fields,
					{
						name: "added",
						type: "String",
						list: false,
						optional: false,
						attributes: "",
					},
				],
			};
		};
		expect(
			unlisted([
				{ name: "Added", table: "added", fields: [], idFields: [] },
				extra("Expense"),
				extra("User"),
				extra("ImportJob"),
			]),
		).toEqual([
			"Added: not listed",
			"Expense.added: not listed",
			"User.added: not listed",
			"ImportJob.added: not listed",
		]);
	});

	it("puts each table in exactly one list, and names nothing the schema lost", () => {
		const names = [
			...Object.keys(sealed),
			...Object.keys(KEPT_TABLES),
			...Object.keys(DROPPED_TABLES),
		];
		expect([...names].sort()).toEqual([...models].sort());
		for (const model of schema) {
			const listed = [
				...Object.keys(sealed[model.name]?.columns ?? {}),
				...Object.keys(sealed[model.name]?.rebuilt ?? {}),
				...(KEPT_TABLES[model.name]?.columns ?? []),
				...(DROPPED_TABLES[model.name]?.columns ?? []),
			];
			expect(listed.sort(), model.name).toEqual(
				columnsOf(model)
					.map((c) => c.name)
					.sort(),
			);
		}
	});

	it("has the table name, key, column types and references of the schema", () => {
		for (const name of [...SEALED_MODELS, ...SEALED_COLUMNS_MODELS]) {
			const model = schema.find((m) => m.name === name) as SchemaModel;
			const spec = sealed[name] ?? (partial[name] as SealedColumns);
			expect(spec.table, name).toBe(model.table);
			expect(spec.key, name).toEqual(model.idFields);
			for (const [column, type] of Object.entries(spec.columns)) {
				const field = model.fields.find((f) => f.name === column);
				expect(field && typeOf(field), `${name}.${column}`).toBe(type);
			}
			// Every relation of a sealed column. A foreign key the schema has no
			// relation for is found by the database in src/test/migrations/protection-restore.pg.test.ts.
			for (const field of model.fields) {
				const from = /fields: \[(\w+)/.exec(field.attributes)?.[1];
				if (from && Object.hasOwn(spec.columns, from))
					expect(spec.refs[from], `${name}.${from}`).toBe(field.type);
			}
		}
	});

	it("only takes columns out of a table that stays, and names a cleared value for each", () => {
		for (const [name, spec] of Object.entries(partial)) {
			expect(Object.hasOwn(KEPT_TABLES, name), name).toBe(true);
			expect(Object.keys(spec.cleared).sort(), name).toEqual(
				Object.keys(spec.columns)
					.filter((c) => c !== "id")
					.sort(),
			);
		}
	});

	it("gives every exception a reason in words, with no em dash", () => {
		const reasons = [
			...Object.values(KEPT_TABLES).map((t) => t.why),
			...Object.values(DROPPED_TABLES).map((t) => t.why),
			...Object.values(partial).map((t) => t.why),
			...Object.values(sealed).flatMap((t) => [
				...Object.values(t.rebuilt ?? {}),
				...(t.plainRows ? [t.plainRows.why] : []),
			]),
		];
		for (const why of reasons) {
			expect(why.length).toBeGreaterThan(12);
			expect(why).not.toContain("\u2014");
		}
	});

	it("the shared rows place every column of their tables once: sent, own or null", () => {
		for (const name of SHARED_ROW_MODELS) {
			const model = schema.find((m) => m.name === name) as SchemaModel;
			expect(Object.hasOwn(KEPT_TABLES, name), name).toBe(true);
			expect(
				[...readColumnsOf(name), ...nullColumnsOf(name)].sort(),
				name,
			).toEqual(
				columnsOf(model)
					.map((c) => c.name)
					.sort(),
			);
			const spec = sharedRowSpec(name);
			for (const [column, type] of Object.entries({
				...spec.columns,
				...spec.own,
			})) {
				const field = model.fields.find((f) => f.name === column);
				expect(field && typeOf(field), `${name}.${column}`).toBe(type);
			}
			// A phone stores no missing value: a required column that some row comes
			// without has a fill, and a nullable one needs none.
			const withheld = [...nullColumnsOf(name), ...Object.keys(spec.own ?? {})];
			const links = Object.keys(partial[name]?.cleared ?? {});
			expect(Object.keys(spec.fill ?? {}).sort(), `${name} fill`).toEqual(
				columnsOf(model)
					.filter((c) => withheld.includes(c.name) && !links.includes(c.name))
					.filter((c) => !c.optional)
					.map((c) => c.name)
					.sort(),
			);
		}
	});
});

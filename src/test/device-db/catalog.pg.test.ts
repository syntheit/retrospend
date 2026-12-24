/**
 * device-db holds copies of what Postgres does on its own: triggers, checks,
 * unique and foreign keys, defaults. Each is read here from the live catalog
 * (some are made by dynamic SQL, so no migration text names them) and must be
 * ported or excused with a reason. A migration that adds or changes one fails
 * here until the phone's side is decided.
 */
import { createHash } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import {
	CHECKS,
	PARTIAL_UNIQUES,
} from "../../../packages/device-db/src/constraints";
import { MODELS } from "../../../packages/device-db/src/model";
import {
	NOT_PORTED,
	PORTED,
	STAMPED,
} from "../../../packages/device-db/src/triggers";
import { adminDb } from "../pg-harness";

const tables = Object.values(MODELS).map((m) => m.table);
const modelOfTable = new Map(Object.values(MODELS).map((m) => [m.table, m]));

/** Checks that hold only on the server, with why a phone does not have them. */
const NOT_CHECKED: Readonly<Record<string, string>> = {
	user_protected_columns_check:
		"Keeps the sealed columns empty on the server's row while protection is on; the phone's row holds them",
};

/** Defaults only the database has, on tables a phone never inserts into. */
const DATABASE_ONLY_DEFAULTS: ReadonlySet<string> = new Set([
	"guest_session.magicLinkId",
	"guest_session.projectId",
]);

/**
 * Foreign keys a transaction may ask Postgres to check at its end instead of
 * after each statement. Only turning protection off asks (SET CONSTRAINTS, the
 * restore of rows that name each other), and that runs on the server. Every
 * other write sees them checked at once, which is what a phone does.
 */
const CHECKED_LATER_ONLY_BY_THE_RESTORE = [
	"account_leg_accountId_fkey",
	"account_leg_expenseId_fkey",
	"account_leg_transferId_fkey",
	"budget_book_defaultEnvelopeId_id_fkey",
	"budget_movement_revertsId_bookId_fkey",
	"envelope_group_mainEnvelopeId_fkey",
	"envelope_leftoverSweepToId_bookId_fkey",
	"expense_budgetEnvelopeId_fkey",
	"expense_parentId_fkey",
];

interface Trigger {
	table: string;
	name: string;
	fn: string;
	definition: string;
}
let triggers: Trigger[];
let bodies: Map<string, string>;

beforeAll(async () => {
	triggers = await adminDb.$queryRaw<Trigger[]>`
		SELECT c.relname AS "table", g.tgname AS name, p.proname AS fn,
			pg_get_triggerdef(g.oid) AS definition
		FROM pg_trigger g
		JOIN pg_class c ON c.oid = g.tgrelid
		JOIN pg_proc p ON p.oid = g.tgfoid
		WHERE NOT g.tgisinternal AND c.relnamespace = 'public'::regnamespace
			AND c.relname = ANY(${tables})
		ORDER BY 1, 2`;
	const functions = await adminDb.$queryRaw<{ name: string; body: string }[]>`
		SELECT proname AS name, prosrc AS body FROM pg_proc
		WHERE pronamespace = 'public'::regnamespace`;
	bodies = new Map(functions.map((f) => [f.name, f.body]));
});

const md5 = (text: string) => createHash("md5").update(text).digest("hex");

/** The public functions a body calls. */
const callsOf = (body: string) =>
	[...bodies.keys()].filter((name) => new RegExp(`\\b${name}\\(`).test(body));

describe("triggers", () => {
	it("runs each one of a held table, or says why not", () => {
		const undecided = triggers.filter(
			(t) => !(t.fn in PORTED) && !(t.fn in NOT_PORTED),
		);
		expect(undecided).toEqual([]);
		expect(triggers.length).toBeGreaterThan(50);
	});

	it("ports the functions as they are now", () => {
		const live = Object.fromEntries(
			Object.keys(PORTED).map((name) => [name, md5(bodies.get(name) ?? "")]),
		);
		expect(live).toEqual(PORTED);
	});

	it("ports every function a ported one calls", () => {
		const missing = Object.keys(PORTED).flatMap((name) =>
			callsOf(bodies.get(name) ?? "")
				.filter((called) => !(called in PORTED))
				.map((called) => `${name} calls ${called}`),
		);
		expect(missing).toEqual([]);
	});

	it("excuses no trigger that is gone", () => {
		const live = new Set(triggers.map((t) => t.fn));
		expect(Object.keys(NOT_PORTED).filter((fn) => !live.has(fn))).toEqual([]);
	});

	it("moves the stamp of the same tables", () => {
		const live = triggers
			.filter((t) => t.fn === "stamp_moves")
			.map((t) => modelOfTable.get(t.table)?.name);
		expect(live.sort()).toEqual([...STAMPED].sort());
	});

	it("fires the ported ones on the events they were written for", () => {
		const events = triggers
			.filter((t) => t.fn in PORTED && t.fn !== "stamp_moves")
			.map((t) =>
				t.definition
					.replace(/^CREATE (CONSTRAINT )?TRIGGER /, "")
					.replaceAll("public.", ""),
			);
		expect(events).toMatchInlineSnapshot(`
			[
			  "account_leg_moves_balance AFTER INSERT OR DELETE OR UPDATE ON account_leg FOR EACH ROW EXECUTE FUNCTION account_leg_moves_balance()",
			  "asset_account_version_moves BEFORE UPDATE ON asset_account FOR EACH ROW EXECUTE FUNCTION asset_account_version_moves()",
			  "budget_book_keep_creator BEFORE UPDATE ON budget_book FOR EACH ROW EXECUTE FUNCTION budget_book_keep_creator()",
			  "budget_dirty_category_kind AFTER UPDATE OF kind ON category FOR EACH ROW WHEN ((old.kind IS DISTINCT FROM new.kind)) EXECUTE FUNCTION budget_dirty_category_kind()",
			  "category_version_moves BEFORE UPDATE ON category FOR EACH ROW EXECUTE FUNCTION category_version_moves()",
			  "envelope_version_moves BEFORE UPDATE ON envelope FOR EACH ROW EXECUTE FUNCTION envelope_version_moves()",
			  "budget_dirty_rate_back AFTER UPDATE OF date ON exchange_rate FOR EACH ROW WHEN ((new.date < old.date)) EXECUTE FUNCTION budget_dirty_rate_back()",
			  "budget_dirty_rate_insert AFTER INSERT ON exchange_rate REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION budget_dirty_rate_rows()",
			  "budget_dirty_expense_delete AFTER DELETE ON expense REFERENCING OLD TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION budget_dirty_expense_rows()",
			  "budget_dirty_expense_insert AFTER INSERT ON expense REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION budget_dirty_expense_rows()",
			  "budget_dirty_expense_update AFTER UPDATE ON expense REFERENCING OLD TABLE AS old_rows NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION budget_dirty_expense_update()",
			  "budget_dirty_payment AFTER UPDATE ON payment FOR EACH ROW EXECUTE FUNCTION budget_dirty_payment()",
			  "budget_dirty_payment_delete BEFORE DELETE ON payment FOR EACH ROW EXECUTE FUNCTION budget_dirty_payment()",
			  "budget_dirty_routing AFTER INSERT OR DELETE OR UPDATE OF "budgetRouting", "budgetEnvelopeId" ON project_participant FOR EACH ROW EXECUTE FUNCTION budget_dirty_routing()",
			  "budget_dirty_settlement AFTER INSERT OR DELETE OR UPDATE ON settlement FOR EACH ROW EXECUTE FUNCTION budget_dirty_settlement()",
			  "budget_dirty_shared_tx_delete BEFORE DELETE ON shared_transaction FOR EACH ROW EXECUTE FUNCTION budget_dirty_shared_tx()",
			  "budget_dirty_shared_tx_update AFTER UPDATE ON shared_transaction FOR EACH ROW EXECUTE FUNCTION budget_dirty_shared_tx()",
			  "budget_dirty_share AFTER INSERT OR DELETE OR UPDATE ON split_participant FOR EACH ROW EXECUTE FUNCTION budget_dirty_share()",
			  "budget_dirty_wealth AFTER INSERT OR DELETE OR UPDATE ON wealth_transfer FOR EACH ROW EXECUTE FUNCTION budget_dirty_wealth()",
			]
		`);
	});
});

interface Constraint {
	table: string;
	name: string;
	definition: string;
}
const constraints = (kind: string) =>
	adminDb.$queryRaw<Constraint[]>`
		SELECT c.relname AS "table", k.conname AS name,
			pg_get_constraintdef(k.oid) AS definition
		FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
		WHERE c.relnamespace = 'public'::regnamespace AND k.contype::text = ${kind}
			AND c.relname = ANY(${tables})
		ORDER BY 1, 2`;

const byName = <T extends { name: string }>(list: T[]) =>
	list.sort((a, b) => (a.name < b.name ? -1 : 1));

describe("constraints", () => {
	it("checks what Postgres checks", async () => {
		const live = (await constraints("c")).filter(
			(c) => !(c.name in NOT_CHECKED),
		);
		const ours = CHECKS.map((c) => ({
			table: MODELS[c.model]?.table,
			name: c.name,
			definition: c.definition,
		}));
		expect(byName(ours as Constraint[])).toEqual(byName(live));
	});

	it("keeps the unique keys Postgres keeps", async () => {
		const live = await adminDb.$queryRaw<
			{
				table: string;
				name: string;
				columns: string[];
				partial: string | null;
			}[]
		>`
			SELECT t.relname AS "table", i.relname AS name,
				ARRAY(SELECT a.attname::text FROM unnest(x.indkey) WITH ORDINALITY k(n, o)
					JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.n
					ORDER BY k.o) AS columns,
				CASE WHEN x.indpred IS NOT NULL OR x.indexprs IS NOT NULL
					THEN pg_get_indexdef(i.oid) END AS partial
			FROM pg_index x
			JOIN pg_class i ON i.oid = x.indexrelid
			JOIN pg_class t ON t.oid = x.indrelid
			WHERE x.indisunique AND t.relnamespace = 'public'::regnamespace
				AND t.relname = ANY(${tables})`;
		expect(
			live.flatMap((u) => u.partial ?? `${u.table} ${u.columns.join()}`).sort(),
		).toEqual(
			[
				...PARTIAL_UNIQUES.map((u) => u.definition),
				...Object.values(MODELS).flatMap((m) =>
					m.uniques.map((u) => `${m.table} ${u.fields.join()}`),
				),
			].sort(),
		);
	});

	it("does what each foreign key does on a delete", async () => {
		const ACTIONS: Record<string, string> = {
			CASCADE: "Cascade",
			"SET NULL": "SetNull",
			RESTRICT: "Restrict",
		};
		const words = (list = "") =>
			list.split(",").map((w) => w.trim().replaceAll('"', ""));
		const live = (await constraints("f")).flatMap((k) => {
			const [, fields, to = "", refs, rest = ""] =
				/^FOREIGN KEY \((.*?)\) REFERENCES "?(\w+)"?\((.*?)\)(.*)$/.exec(
					k.definition,
				) ?? [];
			const target = modelOfTable.get(to);
			if (!target) return [];
			const action = /ON DELETE (CASCADE|SET NULL|RESTRICT)/.exec(rest)?.[1];
			return `${k.table} ${words(fields)} ${target.name} ${words(refs)} ${ACTIONS[action ?? ""] ?? "NoAction"}`;
		});
		const ours = Object.values(MODELS).flatMap((m) =>
			m.keys.map(
				(k) =>
					`${m.table} ${k.fields.join()} ${k.to} ${k.refs.join()} ${k.onDelete}`,
			),
		);
		expect(ours.sort()).toEqual(live.sort());
	});
});

describe("deferrable foreign keys", () => {
	it("are the ones the restore needs, and start out checked at once", async () => {
		const deferrable = (await constraints("f")).filter((k) =>
			k.definition.includes("DEFERRABLE"),
		);
		expect(deferrable.map((k) => k.name).sort()).toEqual(
			CHECKED_LATER_ONLY_BY_THE_RESTORE,
		);
		expect(
			deferrable.filter((k) => k.definition.includes("INITIALLY DEFERRED")),
		).toEqual([]);
	});
});

describe("columns", () => {
	it("holds every column with its nullability and its database default", async () => {
		const live = await adminDb.$queryRaw<
			{
				table: string;
				column: string;
				type: string;
				required: boolean;
				generated: string;
				made: string | null;
			}[]
		>`
			SELECT c.relname AS "table", a.attname AS "column",
				format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS required,
				a.attgenerated::text AS generated, pg_get_expr(d.adbin, d.adrelid) AS made
			FROM pg_attribute a
			JOIN pg_class c ON c.oid = a.attrelid
			LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
			WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
				AND a.attnum > 0 AND NOT a.attisdropped AND c.relname = ANY(${tables})`;
		const wrong = live.flatMap((l) => {
			const field = modelOfTable.get(l.table)?.fields[l.column];
			const at = `${l.table}.${l.column}`;
			if (!field) return [`${at} is not held`];
			const problems: string[] = [];
			if (l.generated) problems.push(`${at} is generated: ${l.made}`);
			if (l.required === !!field.optional)
				problems.push(`${at} nullability differs`);
			// A value only the database makes would be missing on a phone.
			if (
				l.made &&
				!field.default &&
				!field.updatedAt &&
				!DATABASE_ONLY_DEFAULTS.has(at)
			)
				problems.push(`${at} defaults to ${l.made} in the database only`);
			return problems;
		});
		expect(wrong).toEqual([]);
		expect(live).toHaveLength(
			Object.values(MODELS).reduce(
				(n, m) => n + Object.keys(m.fields).length,
				0,
			),
		);
	});
});

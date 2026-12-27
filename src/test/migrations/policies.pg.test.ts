// What each row-level security policy lets through. The privilege ratchet
// (privileges.pg.test.ts) holds that policies are there and by which name; one
// that says USING (true) passes it. Here every table that has a policy gets a
// row whose every column names somebody else, and a person who has nothing to do
// with it tries to read, change, delete and add one. The tables, their columns
// and their commands come from the catalog, so a new table is in by itself.
//
// All of it runs as retrospend_app with every privilege on the table, so that
// nothing but the policy can refuse, in a transaction that is rolled back.
import type { Client } from "pg";
import { expect, it } from "vitest";
import { withSuperuser } from "~/test/pg-harness";

/**
 * What a stranger may do on purpose, by table and command, and why. Never add
 * one to make this pass: a policy that opens a row to everybody needs a reason
 * that holds for every row the table will ever have.
 */
const OPEN: Record<string, string> = {
	// 20260305000000: a guest signs in without an account, so nothing in the row
	// says whose it is, and the queries alone decide who sees it.
	"guest_session: add": "the app makes guests, no person of ours owns one",
	"guest_session: change": "the same",
	"guest_session: delete": "the same",
	"guest_session: read":
		"the same; it shows a guest's name and address to any query that asks",
	// 20261026950000.
	"project_participant: read":
		"the policies of the shared tables read it without calling themselves",
	"sync_state: read": "one row about the server, of no person",
	"user: read":
		"people see each other's names; which columns, the grants decide",
};

const COMMANDS = ["read", "change", "delete", "add"] as const;

interface Column {
	name: string;
	type: string;
	/** `e` for an enum, `A` an array by category. */
	kind: string;
	category: string;
	length: number | null;
	label: string | null;
}

const quoted = (name: string) => `"${name}"`;

/** A value of the column's type that names nobody the viewer knows. `n` keeps two rows apart. */
function strangers({ type, kind, category, length, label }: Column, n: number) {
	if (category === "A") return "'{}'";
	if (kind === "e") return `'${label}'`;
	const text = `stranger-${n}`;
	switch (type) {
		case "bool":
			return "false";
		case "int2":
		case "int4":
		case "int8":
		case "numeric":
		case "float8":
			return String(n);
		case "date":
		case "timestamp":
		case "timestamptz":
			return `'2026-01-0${n}'`;
		case "json":
		case "jsonb":
			return "'{}'";
		case "uuid":
			return `'00000000-0000-4000-8000-00000000000${n}'`;
		case "bytea":
			return `'\\x0${n}'`;
		case "xid8":
			return `'${n}'`;
		case "text":
		case "varchar":
		case "bpchar":
			return `'${length ? text.slice(-length) : text}'`;
		default:
			throw new Error(`No value for a column of type ${type}: add one here`);
	}
}

async function columnsOf(client: Client, table: string): Promise<Column[]> {
	const { rows } = await client.query<Column>(
		`SELECT a.attname AS name, t.typname AS type, t.typtype::text AS kind,
		        t.typcategory::text AS category,
		        CASE WHEN t.typname IN ('varchar', 'bpchar') AND a.atttypmod > 4
		             THEN a.atttypmod - 4 END AS length,
		        (SELECT e.enumlabel::text FROM pg_enum e WHERE e.enumtypid = t.oid
		         ORDER BY e.enumsortorder LIMIT 1) AS label
		 FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
		 WHERE a.attrelid = $1::regclass AND a.attnum > 0
		   AND NOT a.attisdropped AND a.attgenerated = '' AND a.attidentity <> 'a'
		 ORDER BY a.attnum`,
		[quoted(table)],
	);
	return rows;
}

/** Which of the four a person with nothing to do with the row gets through. */
async function letsThrough(client: Client, table: string): Promise<string[]> {
	const name = quoted(table);
	const columns = await columnsOf(client, table);
	const insert = (n: number) =>
		`INSERT INTO ${name} (${columns.map((c) => quoted(c.name)).join(", ")})
		 VALUES (${columns.map((c) => strangers(c, n)).join(", ")})`;
	await client.query("RESET ROLE");
	// The row only has to be there, whatever the table asks of a real one.
	const { rows: checks } = await client.query<{ name: string }>(
		`SELECT conname AS name FROM pg_constraint
		 WHERE conrelid = $1::regclass AND contype = 'c'`,
		[name],
	);
	for (const check of checks)
		await client.query(
			`ALTER TABLE ${name} DROP CONSTRAINT ${quoted(check.name)}`,
		);
	await client.query(`DELETE FROM ${name}`);
	await client.query(insert(1));
	await client.query(`GRANT ALL ON ${name} TO retrospend_app`);
	await client.query("SET LOCAL ROLE retrospend_app");

	const [first] = columns as [Column];
	const tries: Record<(typeof COMMANDS)[number], string> = {
		read: `SELECT 1 FROM ${name}`,
		// Reads no column, or the policy for reading would refuse in its place.
		change: `UPDATE ${name} SET ${quoted(first.name)} = ${strangers(first, 1)}`,
		delete: `DELETE FROM ${name}`,
		add: insert(2),
	};
	const through: string[] = [];
	for (const command of COMMANDS) {
		await client.query("SAVEPOINT try");
		try {
			const { rowCount } = await client.query(tries[command]);
			if ((rowCount ?? 0) > 0) through.push(command);
		} catch (error) {
			// Only the policy may be what refused.
			expect((error as Error).message, `${table}: ${command}`).toMatch(
				/row-level security policy/,
			);
		}
		await client.query("ROLLBACK TO SAVEPOINT try");
	}
	return through;
}

/** Runs `work` as retrospend_app for `userId`, with no trigger and no foreign key in the way, and keeps nothing. */
async function rolledBack<T>(
	userId: string,
	work: (client: Client) => Promise<T>,
): Promise<T> {
	return withSuperuser(async (client) => {
		await client.query("BEGIN");
		try {
			await client.query("SET LOCAL session_replication_role = replica");
			await client.query("SELECT set_config('app.current_user_id', $1, true)", [
				userId,
			]);
			return await work(client);
		} finally {
			await client.query("ROLLBACK");
		}
	});
}

/** The tables with a policy, and whether their owner is a `userId` that may read them. */
const tablesWithPolicies = async (client: Client) =>
	(
		await client.query<{ name: string; ownerReads: boolean }>(
			`SELECT c.relname AS name,
			        has_table_privilege('retrospend_app', c.oid, 'SELECT') AND EXISTS (
			          SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid
			            AND a.attname = 'userId' AND NOT a.attisdropped) AS "ownerReads"
			 FROM pg_class c
			 WHERE c.relnamespace = 'public'::regnamespace
			   AND EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid)
			 ORDER BY 1`,
		)
	).rows;

it("no policy lets a person at a row that has nothing to do with them", async () => {
	const open = await rolledBack("viewer-of-nothing", async (client) => {
		const found: string[] = [];
		const tables = await tablesWithPolicies(client);
		expect(tables.length).toBeGreaterThan(40);
		for (const { name } of tables)
			for (const command of await letsThrough(client, name))
				found.push(`${name}: ${command}`);
		return found;
	});
	expect(open.sort()).toEqual(Object.keys(OPEN).sort());
});

it("the same rows are there for the person they name, so nothing above was refused for being empty", async () => {
	// `strangers` names this one in the first row.
	const unseen = await rolledBack("stranger-1", async (client) => {
		const tables = (await tablesWithPolicies(client)).filter(
			(table) => table.ownerReads,
		);
		expect(tables.length).toBeGreaterThan(20);
		const missing: string[] = [];
		for (const { name } of tables)
			if (!(await letsThrough(client, name)).includes("read"))
				missing.push(name);
		return missing;
	});
	expect(unseen).toEqual([]);
});

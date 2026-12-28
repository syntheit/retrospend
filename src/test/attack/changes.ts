/**
 * What one call changed, over every table of the database, and the way back.
 * A test seeds its people, calls `keepBase`, and from then on every call runs
 * against exactly the same rows: `changesSince` answers each row that is new or
 * gone (an edit is both), whatever table it is in, and puts the tables back.
 * No list of tables is kept anywhere: they are read from the catalog.
 *
 * It finds the tables a call touched by the transaction id every row carries
 * (`xmin`), so a sweep of all of them takes milliseconds, and only those are
 * compared and copied back. It needs the superuser, to put rows back without
 * the triggers (the foreign keys' and the guards' alike).
 */
import { setImmediate } from "node:timers/promises";
import { Client } from "pg";
import { superUrl } from "~/test/pg-harness";

export interface RowChange {
	table: string;
	/** `new`: a row that was not there like this; `gone`: one that no longer is. */
	is: "new" | "gone";
	row: Record<string, unknown>;
	/** The row as text, to search it whole. */
	text: string;
}

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** Settings, rates and keys of the server: no account's, and a request needs them. */
const SERVERS_OWN = new Set([
	'"public"."app_settings"',
	'"public"."system_status"',
	'"public"."sync_state"',
	'"public"."exchange_rate"',
	'"public"."exchange_rate_history"',
	'"keystore"."instance_text_key"',
]);

export class Base {
	private constructor(
		private readonly client: Client,
		/** `schema.table`, each quoted, of every table but the migrations'. */
		readonly tables: readonly string[],
	) {}

	private counts = new Map<string, number>();
	private mark = "0";

	static async open(): Promise<Base> {
		const client = new Client({ connectionString: superUrl() });
		await client.connect();
		const { rows } = await client.query<{ schema: string; name: string }>(`
			SELECT n.nspname AS "schema", c.relname AS "name"
			FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE c.relkind = 'r' AND n.nspname IN ('public', 'keystore')
			  AND c.relname <> '_prisma_migrations'
			ORDER BY 1, 2`);
		return new Base(
			client,
			rows.map((r) => `${quoted(r.schema)}.${quoted(r.name)}`),
		);
	}

	private copyOf(table: string): string {
		return `"attack_base".${quoted(table.replaceAll('"', ""))}`;
	}

	/**
	 * Takes out what the files before this one left in the worker's database.
	 * The walk reads and copies whole tables hundreds of times, so another
	 * file's ten thousand rows cost it minutes. The server's own rows stay. The
	 * planner's samples of the others go too: neither TRUNCATE nor a later ANALYZE
	 * of an empty table takes them out.
	 */
	async startEmpty(): Promise<void> {
		const emptied = this.tables.filter((t) => !SERVERS_OWN.has(t));
		await this.unchecked(() =>
			this.client.query(`TRUNCATE ${emptied.join(", ")}`),
		);
		await this.client.query(
			`DELETE FROM pg_statistic WHERE starelid = ANY($1::regclass[])`,
			[emptied],
		);
	}

	/** Every row of every table, as JSON text. */
	async rows(): Promise<{ table: string; text: string }[]> {
		const all: { table: string; text: string }[] = [];
		for (const table of this.tables) {
			const { rows } = await this.client.query<{ text: string }>(
				`SELECT to_jsonb(t)::text AS "text" FROM ${table} t`,
			);
			for (const { text } of rows) all.push({ table, text });
		}
		return all;
	}

	/** Writes rows again under other text (`rename`), with no trigger or key check on the way. */
	async rewrite(
		rename: (table: string, text: string) => string,
	): Promise<void> {
		await this.unchecked(async () => {
			for (const table of this.tables) {
				const { rows } = await this.client.query<{ text: string }>(
					`SELECT to_jsonb(t)::text AS "text" FROM ${table} t`,
				);
				const moved = rows
					.map((r) => ({ from: r.text, to: rename(table, r.text) }))
					.filter((r) => r.from !== r.to);
				if (moved.length === 0) continue;
				await this.client.query(
					`DELETE FROM ${table} t WHERE to_jsonb(t)::text = ANY($1::text[])`,
					[moved.map((r) => r.from)],
				);
				await this.client.query(
					`INSERT INTO ${table} SELECT r.* FROM unnest($1::text[]) AS j,
					 jsonb_populate_record(NULL::${table}, j::jsonb) AS r`,
					[moved.map((r) => r.to)],
				);
			}
		});
	}

	private async unchecked(run: () => Promise<unknown>): Promise<void> {
		await this.client.query("BEGIN");
		await this.client.query("SET LOCAL session_replication_role = 'replica'");
		try {
			await run();
			await this.client.query("COMMIT");
		} catch (error) {
			await this.client.query("ROLLBACK");
			throw error;
		}
	}

	/** Takes the rows there are now as the base every later call starts from. */
	async keepBase(): Promise<void> {
		await this.settled();
		await this.client.query(`DROP SCHEMA IF EXISTS "attack_base" CASCADE`);
		await this.client.query(`CREATE SCHEMA "attack_base"`);
		for (const table of this.tables) {
			await this.client.query(
				`CREATE TABLE ${this.copyOf(table)} AS SELECT * FROM ${table}`,
			);
			const { rows } = await this.client.query<{ n: number }>(
				`SELECT count(*)::int AS n FROM ${table}`,
			);
			this.counts.set(table, rows[0]?.n ?? 0);
		}
		await this.nextMark();
	}

	/** Rows written from here on carry this transaction id or a later one. */
	private async nextMark(): Promise<void> {
		const { rows } = await this.client.query<{ mark: string }>(
			`SELECT (pg_current_xact_id()::text::numeric % 4294967296)::text AS mark`,
		);
		this.mark = rows[0]?.mark ?? "0";
	}

	/** Waits for what a call left running (a log line written after the answer). */
	private async settled(): Promise<void> {
		for (let quiet = 0; quiet < 3; ) {
			for (let i = 0; i < 5; i++) await setImmediate();
			const { rows } = await this.client.query<{ n: number }>(`
				SELECT count(*)::int AS n FROM pg_stat_activity
				WHERE datname = current_database() AND pid <> pg_backend_pid()
				  AND backend_type = 'client backend' AND state <> 'idle'`);
			quiet = rows[0]?.n === 0 ? quiet + 1 : 0;
		}
	}

	private async touched(): Promise<string[]> {
		const { rows } = await this.client.query<{
			table: string;
			old: number;
			all: number;
		}>({
			name: "attack-sweep",
			text: this.tables
				.map(
					(t) =>
						`SELECT '${t}' AS "table", (count(*) FILTER (WHERE xmin::text::numeric < $1::numeric))::int AS "old", count(*)::int AS "all" FROM ${t}`,
				)
				.join(" UNION ALL "),
			values: [this.mark],
		});
		return rows
			.filter((r) => {
				const before = this.counts.get(r.table);
				return r.old !== before || r.all !== before;
			})
			.map((r) => r.table);
	}

	/** Every row the calls since the base changed; then the base is back. */
	async changesSince(): Promise<RowChange[]> {
		await this.settled();
		const touched = await this.touched();
		if (touched.length === 0) return [];
		const changes: RowChange[] = [];
		for (const table of touched) {
			const both = (from: string, other: string, is: RowChange["is"]) =>
				`(SELECT '${is}' AS "is", to_jsonb(a)::text AS "text" FROM ${from} a
				  EXCEPT SELECT '${is}', to_jsonb(b)::text FROM ${other} b)`;
			const { rows } = await this.client.query<{
				is: RowChange["is"];
				text: string;
			}>(
				`${both(table, this.copyOf(table), "new")} UNION ALL ${both(this.copyOf(table), table, "gone")}`,
			);
			for (const { is, text } of rows)
				changes.push({ table, is, text, row: JSON.parse(text) });
		}
		await this.unchecked(async () => {
			for (const table of touched) {
				await this.client.query(`DELETE FROM ${table}`);
				await this.client.query(
					`INSERT INTO ${table} SELECT * FROM ${this.copyOf(table)}`,
				);
			}
		});
		await this.nextMark();
		return changes;
	}

	async close(): Promise<void> {
		await this.client.query(`DROP SCHEMA IF EXISTS "attack_base" CASCADE`);
		await this.client.end();
	}
}

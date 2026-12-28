/**
 * Two requests that really overlap. A constraint trigger that fires at COMMIT
 * waits for an advisory lock the test holds, so the first request stands still
 * with every row written, every lock taken and nothing committed, whatever it
 * does and wherever its code is; then the second one comes. Nothing in the app
 * knows of it, and no time is guessed: what waits is read from Postgres.
 */
import { setTimeout as pause } from "node:timers/promises";
import { Client } from "pg";
import { superUrl } from "~/test/pg-harness";

/** Where a request is held: every table people write for each other, and the log line that ends a switch. */
const HELD_AT = [
	"event_log",
	"guest_session",
	"payment",
	"project",
	"project_participant",
	"protection_restore_row",
	"settlement",
	"shadow_profile",
	"shared_transaction",
	"split_participant",
	"user",
	"vault_record",
];

const withClient = async <T>(run: (client: Client) => Promise<T>) => {
	const client = new Client({ connectionString: superUrl() });
	await client.connect();
	try {
		return await run(client);
	} finally {
		await client.end();
	}
};

const drop = (client: Client) =>
	client.query(`DROP FUNCTION IF EXISTS attack_gate() CASCADE`);

/** Puts the gates in this worker's database; `closeGates` takes them out. */
export const openGates = () =>
	withClient(async (client) => {
		await drop(client);
		// The user a transaction runs as is the app's own setting; '' when it has none.
		await client.query(`
			CREATE FUNCTION attack_gate() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				IF TG_TABLE_NAME = 'user' AND TG_OP = 'UPDATE' THEN
					IF NEW."protectionState" <> OLD."protectionState" THEN
						PERFORM set_config('attack.switch', 'on', true);
					END IF;
				END IF;
				-- A turn-off checks its deferred constraints halfway, which would hold
				-- it there; the log line is the last thing a switch writes.
				IF current_setting('attack.switch', true) = 'on' AND TG_TABLE_NAME <> 'event_log' THEN
					RETURN NULL;
				END IF;
				PERFORM pg_advisory_xact_lock_shared(
					hashtext('attack:' || coalesce(current_setting('app.current_user_id', true), '')));
				RETURN NULL;
			END $$`);
		for (const table of HELD_AT)
			await client.query(`
				CREATE CONSTRAINT TRIGGER attack_gate
				AFTER INSERT OR UPDATE OR DELETE ON "${table}"
				DEFERRABLE INITIALLY DEFERRED
				FOR EACH ROW EXECUTE FUNCTION attack_gate()`);
	});
export const closeGates = () => withClient(drop);

/**
 * How many requests wait for a lock right now. The client's transaction is
 * open, and Postgres would answer from what it read first in it: since when a
 * request waits, and who is connected at all. Asked again and again, so it
 * leaves the requests a moment to get on.
 */
async function waiting(client: Client, and = ""): Promise<number> {
	await pause(5);
	await client.query("SELECT pg_stat_clear_snapshot()");
	const { rows } = await client.query<{ n: number }>(`
		SELECT count(*)::int AS n FROM pg_stat_activity
		WHERE datname = current_database() AND wait_event_type = 'Lock' ${and}`);
	return rows[0]?.n ?? 0;
}

/** How a request got on: over, or waiting for a lock as the `n`th of this database. */
async function overOrWaiting(
	client: Client,
	run: Promise<unknown>,
	n: number,
): Promise<"over" | "waits"> {
	let over = false;
	const ended = () => {
		over = true;
	};
	run.then(ended, ended);
	const deadline = Date.now() + 15_000;
	while (!over) {
		const now = await waiting(client);
		if (now >= n) return "waits";
		if (Date.now() > deadline)
			throw new Error(`neither over nor waiting: ${now} of ${n} wait`);
	}
	return "over";
}

/**
 * Runs `first` up to its commit, then `second` until it is done or waits for
 * what `first` holds, then lets both go on. `firstAs` is the user whose
 * transaction `first` runs, '' for a write of the server's own.
 */
export async function overlap<A, B>(
	firstAs: string,
	first: () => Promise<A>,
	second: () => Promise<B>,
): Promise<{ first: A; second: B; waited: boolean }> {
	return withClient(async (client) => {
		await client.query("BEGIN");
		await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
			`attack:${firstAs}`,
		]);
		const a = first();
		if ((await overOrWaiting(client, a, 1)) === "over") {
			const answer = await a;
			throw new Error(
				`the first request never got to its commit: ${answer instanceof Response ? `${answer.status} ${await answer.text()}` : JSON.stringify(answer)}`,
			);
		}
		const b = second();
		const how = await overOrWaiting(client, b, 2);
		await client.query("COMMIT");
		const [x, y] = await Promise.all([a, b]);
		return { first: x, second: y, waited: how === "waits" };
	});
}

const DEADLOCK_MS = 100;
/**
 * Postgres looks for a deadlock once, a second into a wait, and ends whoever
 * looks. Shorter for the connections opened from here on, so that a test can
 * outwait it; `null` puts it back.
 */
export const lookForDeadlocksAfter = (ms: typeof DEADLOCK_MS | null) =>
	withClient((client) =>
		client.query(
			`DO $$ BEGIN EXECUTE format('ALTER DATABASE %I ${
				ms ? `SET deadlock_timeout = ''${ms}ms''` : "RESET deadlock_timeout"
			}', current_database()); END $$`,
		),
	);

/** Waits until every waiting request has had its look for a deadlock: whoever asks for a lock next is the one that finds it. */
async function looked(client: Client): Promise<void> {
	const fresh = `AND clock_timestamp() - query_start < interval '${2 * DEADLOCK_MS} ms'`;
	while ((await waiting(client, fresh)) > 0);
}

/**
 * Runs `first` until it stands before the first row it writes in `table`, that
 * row locked and all it locked before still held, then `second` until it is
 * over or waits, then lets `first` go on. Null when `first` writes no row there.
 */
export async function halfway<A, B>(
	table: string,
	firstAs: string,
	first: () => Promise<A>,
	second: () => Promise<B>,
): Promise<{ first: A; second: B } | null> {
	return withClient(async (client) => {
		// Named to run before every other trigger of the row.
		await client.query(`
			CREATE FUNCTION attack_halfway() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				IF coalesce(current_setting('app.current_user_id', true), '') = TG_ARGV[0] THEN
					PERFORM pg_advisory_xact_lock_shared(hashtext('attack halfway'));
				END IF;
				IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
				RETURN NEW;
			END $$;
			CREATE TRIGGER aaa_attack_halfway BEFORE INSERT OR UPDATE OR DELETE ON "${table}"
			FOR EACH ROW EXECUTE FUNCTION attack_halfway('${firstAs}')`);
		try {
			await client.query("BEGIN");
			await client.query(
				`SELECT pg_advisory_xact_lock(hashtext('attack halfway'))`,
			);
			const a = first();
			if ((await overOrWaiting(client, a, 1)) === "over") {
				await a;
				return null;
			}
			const b = second();
			if ((await overOrWaiting(client, b, 2)) === "waits") await looked(client);
			await client.query("COMMIT");
			const [x, y] = await Promise.all([a, b]);
			return { first: x, second: y };
		} finally {
			await client.query("ROLLBACK");
			await client.query("DROP FUNCTION attack_halfway() CASCADE");
		}
	});
}

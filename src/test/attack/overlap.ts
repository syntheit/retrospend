/**
 * Two requests that really overlap. A constraint trigger that fires at COMMIT
 * waits for an advisory lock the test holds, so the first request stands still
 * with every row written, every lock taken and nothing committed, whatever it
 * does and wherever its code is; then the second one comes. Nothing in the app
 * knows of it, and no time is guessed: what waits is read from Postgres.
 */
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
		const { rows } = await client.query<{ n: number }>(`
			SELECT count(*)::int AS n FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock'`);
		if ((rows[0]?.n ?? 0) >= n) return "waits";
		if (Date.now() > deadline)
			throw new Error(`neither over nor waiting: ${rows[0]?.n} of ${n} wait`);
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

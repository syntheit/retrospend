/**
 * Somebody else's write on shared costs, or another phone of her own, and the
 * commit that turns protection off, at the same moment: each in turn stands at
 * its own commit, everything written, while the other comes. Whichever goes
 * first, every row of hers is back, what the other one did is there too, and
 * she can turn protection on again.
 */

import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	newPhone,
	openVault,
	type Phone,
	stage,
	stagePage,
	turnOff,
	turnOn,
	upload,
} from "~/server/api/v1/protection/__tests__/switch-phone";
import { cleanUpKeys } from "~/server/services/protection/switch-test-support";
import { holdLock } from "~/test/locks";
import { adminDb, superUrl } from "~/test/pg-harness";
import { endsWithProtectionOff } from "~/test/protected-accounts";
import { Base } from "./changes";
import { closeGates, openGates, overlap } from "./overlap";
import {
	canSwitchAgain,
	DEEDS,
	expectNothingLost,
	expectNothingPlain,
	readyToTurnOn,
	rowsNow,
	type Scene,
	scene,
	stateOf,
} from "./scene";

endsWithProtectionOff();
vi.setConfig({ testTimeout: 60_000 });

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));
vi.mock("~/env", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/env")>();
	return {
		...actual,
		env: new Proxy(actual.env, {
			get: (target, key) =>
				key === "ADVANCED_PROTECTION_ENABLED" ? true : Reflect.get(target, key),
		}),
	};
});

let base: Base;
beforeAll(async () => {
	base = await Base.open();
	await openGates();
});
afterAll(async () => {
	await closeGates();
	await base.close();
	await cleanUpKeys();
});

/** Ana protected, with her rows sent back: one request away from turning off. */
async function readyToTurnOff() {
	const s = await scene();
	const { phone, before, rows, sealed } = await readyToTurnOn(s);
	expect((await turnOn(phone, sealed)).status).toBe(200);
	await stage(phone, rows);
	return { s, phone, before, rows };
}

const refusal = async (res: Response) => {
	const { code, reason } = (await res.json()) as Record<string, string>;
	return { status: res.status, code, reason };
};
const CHANGED = {
	status: 409,
	code: "protection_rows_changed",
	reason: "stale",
};
const waitingRows = (userId: string) =>
	adminDb.protectionRestoreRow.count({ where: { userId } });

describe.each(Object.entries(DEEDS))("turning off, and %s", (_what, deed) => {
	/** She is off, or was told that something changed, and then is. */
	async function afterwards(
		{ s, phone, before, rows }: Awaited<ReturnType<typeof readyToTurnOff>>,
		answers: { off: Response; other: Response | null },
	) {
		if (answers.other)
			expect([200, 201], await answers.other.clone().text()).toContain(
				answers.other.status,
			);
		if (answers.off.status !== 200) {
			expect(await refusal(answers.off)).toEqual(CHANGED);
			expect((await turnOff(phone, rows)).status).toBe(200);
		}
		expect(await stateOf(s.ana)).toBe("OFF");
		await deed.done(s);
		await expectNothingLost(before, await rowsNow(phone));
		await canSwitchAgain(s.ana);
		await expectNothingPlain(base, s);
	}

	it("that is written and not committed when hers comes", async () => {
		const ready = await readyToTurnOff();
		const race = await overlap(
			deed.as(ready.s),
			() => deed.run(ready.s),
			() => turnOff(ready.phone, ready.rows),
		);
		await afterwards(ready, { off: race.second, other: race.first });
	});

	it("that comes when hers is written and not committed", async () => {
		const ready = await readyToTurnOff();
		const race = await overlap(
			ready.s.ana,
			() => turnOff(ready.phone, ready.rows),
			() => deed.run(ready.s),
		);
		expect(race.first.status).toBe(200);
		await afterwards(ready, { off: race.first, other: race.second });
	});
});

/** Runs `work` on a connection that no rule of the app's holds: any code there may ever be. */
const superuser = async (work: (client: Client) => Promise<unknown>) => {
	const client = new Client({ connectionString: superUrl() });
	await client.connect();
	try {
		await work(client);
	} finally {
		await client.end();
	}
};

describe("rows of hers that some other code deletes and writes anew", () => {
	const TABLES = [
		"shared_transaction",
		"split_participant",
		"project_participant",
	] as const;

	it.each(TABLES)(
		"while she turns off, under their old ids: every link is on them (%s)",
		async (table) => {
			const { s, phone, before, rows } = await readyToTurnOff();
			const was = await adminDb.sharedTransaction.findUniqueOrThrow({
				where: { id: s.filed },
				include: { splitParticipants: true },
			});
			const off = await holdLock(
				async (tx) => {
					// Every row of the table, and what goes with an expense, as it stands.
					if (table === "shared_transaction") {
						await tx.sharedTransaction.delete({ where: { id: was.id } });
						const { splitParticipants, ...expense } = was;
						await tx.sharedTransaction.create({ data: expense });
						await tx.splitParticipant.createMany({ data: splitParticipants });
						return;
					}
					await tx.$executeRawUnsafe(
						`CREATE TEMP TABLE anew ON COMMIT DROP AS SELECT * FROM "${table}"`,
					);
					await tx.$executeRawUnsafe(`DELETE FROM "${table}"`);
					await tx.$executeRawUnsafe(
						`INSERT INTO "${table}" SELECT * FROM anew`,
					);
				},
				async () => {},
				() => turnOff(phone, rows),
			);
			expect(off.status, await off.clone().text()).toBe(200);
			await expectNothingLost(before, await rowsNow(phone));
		},
	);

	it("whenever she turns off: she is told that something changed, and nothing is deleted", async () => {
		const { s, phone, before, rows } = await readyToTurnOff();
		const held = await adminDb.vaultRecord.count({ where: { userId: s.ana } });
		// A share that never keeps the category it is given.
		await superuser((client) =>
			client.query(`
				CREATE FUNCTION attack_forgets() RETURNS trigger LANGUAGE plpgsql AS $$
				BEGIN NEW."categoryId" := NULL; NEW."categorySource" := NULL; RETURN NEW; END $$;
				CREATE TRIGGER attack_forgets BEFORE UPDATE ON "split_participant"
				FOR EACH ROW EXECUTE FUNCTION attack_forgets()`),
		);
		try {
			expect(await refusal(await turnOff(phone, rows))).toEqual(CHANGED);
		} finally {
			await superuser((client) =>
				client.query(`DROP FUNCTION attack_forgets() CASCADE`),
			);
		}
		expect(await stateOf(s.ana)).toBe("ON");
		expect(await adminDb.vaultRecord.count({ where: { userId: s.ana } })).toBe(
			held,
		);
		expect(await waitingRows(s.ana)).toBe(rows.length);
		expect((await turnOff(phone, rows)).status).toBe(200);
		await expectNothingLost(before, await rowsNow(phone));
	});
});

describe("another phone of hers", () => {
	/**
	 * A second phone that knows the vault, and an edit it made: lunch cost more.
	 * Its session is too young to be renewed: a renewal waits for the turn-off,
	 * which ends that session, and the request would not get past the sign-in.
	 */
	async function secondPhone(s: Scene, first: Phone, rows: WireRecord[]) {
		const phone: Phone = {
			...(await newPhone(s.ana)),
			head: { ...first.head },
			versions: new Map(first.versions),
		};
		await adminDb.session.updateMany({
			where: { userId: s.ana },
			data: { expiresAt: new Date(Date.now() + 60 * 86_400_000) },
		});
		const lunch = rows.find((r) => r.table === "Expense") as WireRecord;
		const edited = { ...lunch, row: { ...lunch.row, amount: "99" } };
		return { phone, edited };
	}
	const vaultSize = (userId: string) =>
		adminDb.vaultRecord.count({ where: { userId } });

	it("that uploads while she turns off keeps protection on, and the edit is among the rows of the next turn-off", async () => {
		const { s, phone, rows } = await readyToTurnOff();
		const other = await secondPhone(s, phone, rows);
		const held = await vaultSize(s.ana);
		const race = await overlap(
			s.ana,
			() => upload(other.phone, [other.edited]),
			() => turnOff(phone, rows),
		);
		expect(await refusal(race.second)).toEqual(CHANGED);
		expect(await stateOf(s.ana)).toBe("ON");
		expect(await vaultSize(s.ana)).toBe(held);

		const now = await openVault(other.phone);
		expect(now).toContainEqual(other.edited);
		await stage(other.phone, now);
		expect((await turnOff(other.phone, now)).status).toBe(200);
		expect(await rowsNow(other.phone)).toContainEqual(other.edited);
	});

	it("that uploads once she is off is refused, and leaves nothing in a vault", async () => {
		const { s, phone, rows } = await readyToTurnOff();
		const other = await secondPhone(s, phone, rows);
		const race = await overlap(
			s.ana,
			() => turnOff(phone, rows),
			() =>
				upload(other.phone, [other.edited]).then(
					() => "stored",
					(error: Error) => error.message,
				),
		);
		expect(race.first.status).toBe(200);
		expect(race.waited).toBe(true);
		expect(race.second).toContain("The vault records changed");
		expect(await vaultSize(s.ana)).toBe(0);
	});

	it("that uploads while she turns on has her seal again", async () => {
		const s = await scene();
		const ready = await readyToTurnOn(s);
		const other = await secondPhone(s, ready.phone, ready.rows);
		const race = await overlap(
			s.ana,
			() => upload(other.phone, [other.edited]),
			() => turnOn(ready.phone, ready.sealed),
		);
		expect(await refusal(race.second)).toEqual(CHANGED);
		expect(await stateOf(s.ana)).toBe("OFF");
		expect(await rowsNow(ready.phone)).toEqual(ready.before);
	});

	it("that sends rows back while she turns off is seen: nothing is written from rows nobody checked", async () => {
		const { s, phone, rows } = await readyToTurnOff();
		const other = await secondPhone(s, phone, rows);
		const race = await overlap(
			s.ana,
			() => stagePage(other.phone, [other.edited]),
			() => turnOff(phone, rows),
		);
		expect(race.first.status).toBe(200);
		expect(await refusal(race.second)).toEqual(CHANGED);
		expect(await stateOf(s.ana)).toBe("ON");
		expect(await adminDb.expense.count({ where: { userId: s.ana } })).toBe(0);
		await stage(phone, rows);
		expect((await turnOff(phone, rows)).status).toBe(200);
	});

	it("that sends rows back once she is off is refused, and no plain copy waits", async () => {
		const { s, phone, rows } = await readyToTurnOff();
		const other = await secondPhone(s, phone, rows);
		const race = await overlap(
			s.ana,
			() => turnOff(phone, rows),
			() => stagePage(other.phone, [other.edited]),
		);
		expect(race.first.status).toBe(200);
		expect(race.waited).toBe(true);
		expect(await refusal(race.second)).toMatchObject({
			status: 409,
			reason: "wrong_state",
		});
		expect(await waitingRows(s.ana)).toBe(0);
	});
});

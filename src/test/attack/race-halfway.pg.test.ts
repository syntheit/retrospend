/**
 * Somebody else's write on shared costs that is halfway when Ana turns
 * protection on or off: it stands before a row it writes, with every lock it
 * took so far, and still has to ask for more. He gets his write through, every
 * time, and she her switch, or word that something changed.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	stage,
	turnOff,
	turnOn,
} from "~/server/api/v1/protection/__tests__/switch-phone";
import { cleanUpKeys } from "~/server/services/protection/switch-test-support";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import { endsWithProtectionOff } from "~/test/protected-accounts";
import { Base } from "./changes";
import { COPIES, mergeAway } from "./copies";
import { halfway, lookForDeadlocksAfter } from "./overlap";
import {
	type Deed,
	DEEDS,
	expectNothingPlain,
	readyToTurnOn,
	type Scene,
	scene,
	sealAgain,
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
	await lookForDeadlocksAfter(100);
	base = await Base.open();
});
afterAll(async () => {
	await base.close();
	await lookForDeadlocksAfter(null);
	await cleanUpKeys();
});

interface Write {
	as: (s: Scene) => string;
	/** What came before it, and the write itself. */
	ready: (
		s: Scene,
	) => Promise<() => Promise<{ status: number; text: string } | null>>;
}
const said = async (res: Response | null) =>
	res && { status: res.status, text: await res.text() };

type Copy = (typeof COPIES)[string];
const DELETION = DEEDS["the deletion of his account"] as Deed;
/** All that is left between them is what he once wrote about her cost, and his friend on another. */
async function onlyHisFriend(s: Scene): Promise<void> {
	const friend = await fixtureDb.shadowProfile.create({
		data: { createdById: s.beto, name: "Caro" },
	});
	await adminDb.splitParticipant.updateMany({
		where: { transactionId: s.hers, participantId: s.beto },
		data: { participantType: "shadow", participantId: friend.id },
	});
	await adminDb.sharedTransaction.deleteMany({
		where: { id: { in: [s.dinner, s.inProject, s.filed] } },
	});
	await adminDb.project.delete({ where: { id: s.project } });
}

const WRITES: Record<string, Write> = {
	...Object.fromEntries(
		Object.entries(DEEDS).map(([what, deed]) => [
			what,
			{
				as: deed.as,
				ready: async (s: Scene) => async () => said(await deed.run(s)),
			},
		]),
	),
	...Object.fromEntries(
		Object.entries(COPIES).map(([what, made]) => [
			what,
			{
				as: (s: Scene) => s.beto,
				ready: async (s: Scene) => (await made(s)).write,
			},
		]),
	),
	// It holds the history he wrote, which names her category, when it comes to
	// his friend's share and asks for her budget.
	"the deletion of his account, with a friend of his on a cost she paid": {
		as: DELETION.as,
		ready: async (s) => {
			await onlyHisFriend(s);
			return async () => said(await DELETION.run(s));
		},
	},
	// It holds what the server kept, and no category: there is none to hold.
	"the undo of a delete, when her category is gone since": {
		as: (s) => s.beto,
		ready: async (s) => {
			const { write } = await (COPIES["the undo of a delete"] as Copy)(s);
			await mergeAway(s);
			// An id that nobody has stays in what he wrote himself (audit-ids.ts).
			await adminDb.auditLogEntry.deleteMany({ where: { actorId: s.beto } });
			return write;
		},
	},
};

/** People of their own, and nobody told to come back later for the requests of the last ones. */
async function another(): Promise<Scene> {
	await adminDb.apiRateLimit.deleteMany();
	return scene();
}

/** Where a write is stopped: at the first row it writes in each of these. */
const STOPS = [
	"shared_transaction",
	"split_participant",
	"project_participant",
	"settlement",
	"audit_log_entry",
] as const;
const CHANGED = { code: "protection_rows_changed" };

describe.each(Object.entries(WRITES))("%s, halfway", (_what, write) => {
	it("when she turns on: both are done", async () => {
		const stoppedAt: string[] = [];
		for (const table of STOPS) {
			const s = await another();
			const run = await write.ready(s);
			const { phone, sealed } = await readyToTurnOn(s);
			const race = await halfway(table, write.as(s), run, () =>
				turnOn(phone, sealed),
			);
			if (!race) continue;
			stoppedAt.push(table);
			if (race.first)
				expect([200, 201], `${table}: ${race.first.text}`).toContain(
					race.first.status,
				);
			if (race.second.status !== 200) {
				expect(await race.second.json(), table).toMatchObject(CHANGED);
				await sealAgain(phone);
			}
			expect(await stateOf(s.ana)).toBe("ON");
			await expectNothingPlain(base, s);
		}
		expect(stoppedAt).not.toEqual([]);
	});

	it("when she turns off: both are done", async () => {
		const stoppedAt: string[] = [];
		for (const table of STOPS) {
			const s = await another();
			const run = await write.ready(s);
			const { phone, rows, sealed } = await readyToTurnOn(s);
			expect((await turnOn(phone, sealed)).status).toBe(200);
			await stage(phone, rows);
			const race = await halfway(table, write.as(s), run, () =>
				turnOff(phone, rows),
			);
			if (!race) continue;
			stoppedAt.push(table);
			if (race.first)
				expect([200, 201], `${table}: ${race.first.text}`).toContain(
					race.first.status,
				);
			if (race.second.status !== 200) {
				expect(await race.second.json(), table).toMatchObject(CHANGED);
				expect((await turnOff(phone, rows)).status).toBe(200);
			}
			expect(await stateOf(s.ana)).toBe("OFF");
		}
		expect(stoppedAt).not.toEqual([]);
	});
});

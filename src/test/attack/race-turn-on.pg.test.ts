/**
 * Somebody else's write on shared costs, and the commit that turns protection
 * on, at the same moment: each in turn stands at its own commit, everything
 * written, while the other comes. Whichever goes first, the account ends
 * protected with no plain row of hers, the other person's write is there, and
 * turning off gives back every row.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { turnOn } from "~/server/api/v1/protection/__tests__/switch-phone";
import {
	addKeys,
	cleanUpKeys,
} from "~/server/services/protection/switch-test-support";
import { adminDb, createTestUser, fixtureDb } from "~/test/pg-harness";
import { endsWithProtectionOff } from "~/test/protected-accounts";
import { Base } from "./changes";
import { closeGates, openGates, overlap } from "./overlap";
import {
	canSwitchAgain,
	DEEDS,
	expectNothingLost,
	expectNothingPlain,
	readyToTurnOn,
	type Scene,
	scene,
	sealAgain,
	turnOffWhole,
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

describe.each(Object.entries(DEEDS))("turning on, and %s", (_what, deed) => {
	/** The race is over: she is protected, or was told to seal again and does. */
	async function afterwards(
		s: Awaited<ReturnType<typeof scene>>,
		ready: Awaited<ReturnType<typeof readyToTurnOn>>,
		answers: { on: Response; other: Response | null },
	) {
		if (answers.other)
			expect([200, 201], await answers.other.clone().text()).toContain(
				answers.other.status,
			);
		let { rows } = ready;
		if (answers.on.status !== 200) {
			expect(await answers.on.json()).toMatchObject({
				code: "protection_rows_changed",
			});
			rows = await sealAgain(ready.phone);
		}
		await deed.done(s);
		await expectNothingPlain(base, s);
		await expectNothingLost(
			ready.before,
			await turnOffWhole(ready.phone, rows),
		);
		await canSwitchAgain(s.ana);
	}

	it("that is written and not committed when hers comes", async () => {
		const s = await scene();
		const ready = await readyToTurnOn(s);
		const race = await overlap(
			deed.as(s),
			() => deed.run(s),
			() => turnOn(ready.phone, ready.sealed),
		);
		await afterwards(s, ready, { on: race.second, other: race.first });
	});

	it("that comes when hers is written and not committed", async () => {
		const s = await scene();
		const ready = await readyToTurnOn(s);
		const race = await overlap(
			s.ana,
			() => turnOn(ready.phone, ready.sealed),
			() => deed.run(s),
		);
		expect(race.first.status).toBe(200);
		await afterwards(s, ready, { on: race.first, other: race.second });
	});
});

describe("two people who turn it on at once, both named by one entry of the history", () => {
	/** Caro was on the dinner as well, and an old entry says how each filed it. */
	async function two() {
		const s = await scene();
		const { user: caro } = await createTestUser();
		await addKeys(caro.id);
		const category = await fixtureDb.category.create({
			data: { userId: caro.id, name: "Outings", color: "teal" },
		});
		const share = (participantId: string, categoryId: string | undefined) => ({
			participantType: "user",
			participantId,
			shareAmount: "20",
			categoryId,
			categorySource: "USER",
		});
		const entry = await adminDb.auditLogEntry.create({
			data: {
				actorType: "user",
				actorId: s.beto,
				action: "DELETED",
				targetType: "SHARED_TRANSACTION",
				targetId: s.dinner,
				changes: {
					amount: "40",
					splitParticipants: [
						share(s.ana, s.personal[0]),
						share(caro.id, category.id),
					],
				},
			},
		});
		const hers: Scene = { ...s, ana: caro.id, personal: [category.id] };
		return { ana: s, caro: hers, entry: entry.id };
	}

	it.each([
		["Ana", "ana", "caro"],
		["Caro", "caro", "ana"],
	] as const)(
		"%s first: no id of either comes back",
		async (_who, one, other) => {
			const { entry, ...people } = await two();
			const [first, second] = [people[one], people[other]];
			const a = await readyToTurnOn(first);
			const b = await readyToTurnOn(second);
			const race = await overlap(
				first.ana,
				() => turnOn(a.phone, a.sealed),
				() => turnOn(b.phone, b.sealed),
			);
			expect(race.waited).toBe(true);
			expect([race.first.status, race.second.status]).toEqual([200, 200]);
			await expectNothingPlain(base, first);
			await expectNothingPlain(base, second);
			const left = await adminDb.auditLogEntry.findUniqueOrThrow({
				where: { id: entry },
				select: { changes: true },
			});
			const plain = (participantId: string) => ({
				participantType: "user",
				participantId,
				shareAmount: "20",
			});
			expect(left.changes).toEqual({
				amount: "40",
				splitParticipants: [plain(people.ana.ana), plain(people.caro.ana)],
			});
		},
	);
});

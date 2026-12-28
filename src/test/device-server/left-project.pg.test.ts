/**
 * Somebody with protection on is taken off a project before a phone of theirs
 * has closed the month that ended. The server holds neither their budget nor
 * where the project counted; the sealed book does, for all their phones, so
 * December closes as it does for an account the server can read
 * (project-routes.pg.test.ts). The book and
 * its figures: envelope/__tests__/bariloche.ts. The real store, drive and
 * handlers.
 *
 * January 2: December closes with Viaje 130,000 and Comida 100,000. A share of
 * 20,000 on January 1 is Comida's, since they are off the project by then.
 */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createUserScopedDb } from "~/server/db";
import {
	bariloche,
	cost,
	type World,
} from "~/server/services/envelope/__tests__/bariloche";
import { removeParticipant } from "~/server/services/project/members.service";
import {
	addKeys,
	cleanUpKeys,
} from "~/server/services/protection/switch-test-support";
import { startDrive } from "../../../packages/device-account/src/drive";
import { bundle } from "../../../packages/device-server/build";
import { loadHere } from "../../../packages/device-server/test/phone";
import { memoryStore } from "../../../packages/device-sync/src";
import { adminDb } from "../pg-harness";
import { endsWithProtectionOff } from "../protected-accounts";
import { signedIn } from "./due-person";
import { stamps } from "./phone-kit";
import { phonesOf } from "./phones";

endsWithProtectionOff();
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
vi.setConfig({ testTimeout: 240_000, hookTimeout: 240_000 });
afterEach(() => vi.useRealTimers());
afterAll(cleanUpKeys);

const device = loadHere(await bundle());
const JANUARY = new Date("2027-01-02T15:00:00Z");

const takeOff = (w: World) =>
	removeParticipant(createUserScopedDb(w.sam), { userId: w.sam }, "ORGANIZER", {
		projectId: w.project,
		participantType: "user",
		participantId: w.userId,
	});

/** The book of the header, and phones of its person that are kept current as the app does. `handlers`: over the bundle's own. */
async function people(handlers: Partial<typeof device.handlers> = {}) {
	const w = await bariloche();
	await addKeys(w.userId);
	const headers = await signedIn(w.userId);
	const phones = phonesOf({
		userId: w.userId,
		headers,
		zone: "UTC",
		bundle: { ...device, handlers: { ...device.handlers, ...handlers } },
	});
	async function open() {
		const phone = await phones.phone();
		const drive = await startDrive({
			store: phone.store,
			host: { timeZone: () => "UTC", now: () => Date.now(), warn: () => {} },
			notes: memoryStore(),
			serverNow: () => Date.now(),
			stamps,
			changed: () => {},
			startOver: async () => false,
			isGone: () => false,
			after: async () => {},
		});
		return { ...phone, drive };
	}
	/** January 2, with the cost of the day before, and Sam takes them off. */
	async function removal(category: string | null) {
		vi.setSystemTime(JANUARY);
		Object.assign(headers, await signedIn(w.userId));
		await cost({ ...w, category }, w.project, 20_000, "2027-01-01");
		await takeOff(w);
	}
	return { ...phones, w, open, removal };
}
type Opened = Awaited<ReturnType<Awaited<ReturnType<typeof people>>["open"]>>;

/** Viaje, Comida and To assign of a month, in pesos. */
async function shown(w: World, { api }: Opened, month: number) {
	const dto = await api.budget.month({ month });
	const all = dto?.groups.flatMap((g) => g.envelopes) ?? [];
	const left = (id: string) =>
		(all.find((e) => e.id === id)?.left.minor ?? Number.NaN) / 100;
	return [
		left(w.viaje),
		left(w.comida),
		(dto?.toAssign.amount.minor ?? Number.NaN) / 100,
	];
}
/** The closes a phone has, as the vault gave them. */
const closesOn = async ({ disk }: Opened) =>
	(await disk.cache.entries("record:"))
		.map(([, value]) => JSON.parse(value).p)
		.filter((p) => p?.table === "MonthClose" && p.row)
		.map((p) => p.row)
		.sort((a, b) => a.month - b.month);
const closed = async (phone: Opened) =>
	(await closesOn(phone)).map((c) => c.month);

const DECEMBER = [130_000, 100_000, 600_000];
const AFTER = [130_000, 80_000, 600_000];

/** Viaje 130,000 and Comida 100,000 in the close itself, which no phone made twice. */
async function expectClosedRight(w: World, phone: Opened) {
	const december = (await closesOn(phone)).at(-1);
	expect(december).toMatchObject({
		month: 202612,
		revision: 1,
		recalc: null,
		summary: { projects: { [w.project]: w.viaje } },
	});
	const left = december.summary.envelopes.map(
		(e: { id: string; left: number }) => [e.id, e.left / 100],
	);
	expect(Object.fromEntries(left)).toMatchObject({
		[w.viaje]: 130_000,
		[w.comida]: 100_000,
	});
}

it("December closes with it on every phone, whichever syncs first, and January counts by category", async () => {
	const { w, turnOn, open, removal } = await people();
	await turnOn();
	const [one, two] = [await open(), await open()];
	await one.drive.kick();
	await two.drive.kick();

	await removal(null);
	await one.drive.kick();
	// At once: a later round would make a wrong one again and hide it.
	await expectClosedRight(w, one);
	await two.drive.kick();
	await one.drive.kick();
	for (const phone of [one, two]) {
		expect(await shown(w, phone, 202612)).toEqual(DECEMBER);
		expect(await shown(w, phone, 202701)).toEqual(AFTER);
		expect(phone.drive.status()).toMatchObject({ sync: "ok", issues: 0 });
		await expectClosedRight(w, phone);
		await phone.drive.close();
	}
	expect(
		await adminDb.budgetBook.count({ where: { createdById: w.userId } }),
	).toBe(0);
});

it("what the server kept before they turned protection on goes along, and the phone closes December with it", async () => {
	const { w, turnOn, open, removal } = await people();
	await removal(w.category);
	await turnOn();
	const phone = await open();
	await phone.drive.kick();
	expect(await shown(w, phone, 202612)).toEqual(DECEMBER);
	expect(await shown(w, phone, 202701)).toEqual(AFTER);
	await phone.drive.close();
});

const route = (w: World, phone: Opened, envelopeId: string) =>
	phone.api.budget.setProjectRouting({
		projectId: w.project,
		routing: "ENVELOPE",
		envelopeId,
	});
describe("the last setting counts, whichever phone closes December", () => {
	/**
	 * On December 20 the second phone counts it in Otros. December: Viaje keeps
	 * its 180,000 and Otros is 50,000 short, which January's To assign pays.
	 */
	const OTROS = [180_000, 100_000, 600_000];
	const OTROS_AFTER = [180_000, 80_000, 550_000];
	async function moved() {
		const all = await people();
		await all.turnOn();
		const [one, two] = [await all.open(), await all.open()];
		await one.drive.kick();
		await two.drive.kick();
		await route(all.w, two, all.w.otros);
		// Sent, and nothing else done on it: the note goes with the change.
		await two.sync();
		await all.removal(null);
		return { ...all, one, two };
	}

	it("one that was not open since the setting changed", async () => {
		const { w, one, two } = await moved();
		await one.drive.kick();
		await two.drive.kick();
		for (const phone of [one, two]) {
			expect(await shown(w, phone, 202612)).toEqual(OTROS);
			expect(await shown(w, phone, 202701)).toEqual(OTROS_AFTER);
			await phone.drive.close();
		}
	});

	it("one that signed in after the removal", async () => {
		const { w, one, open } = await moved();
		const fresh = await open();
		await fresh.drive.kick();
		await one.drive.kick();
		for (const phone of [fresh, one]) {
			expect(await shown(w, phone, 202612)).toEqual(OTROS);
			expect(await shown(w, phone, 202701)).toEqual(OTROS_AFTER);
			await phone.drive.close();
		}
	});
});

it("somebody taken off and put back between two syncs keeps it for December only", async () => {
	const { w, turnOn, open, removal } = await people();
	await turnOn();
	const phone = await open();
	await phone.drive.kick();
	await removal(null);
	await adminDb.projectParticipant.create({
		data: {
			projectId: w.project,
			participantType: "user",
			participantId: w.userId,
		},
	});
	await phone.drive.kick();
	expect(await shown(w, phone, 202612)).toEqual(DECEMBER);
	expect(await shown(w, phone, 202701)).toEqual(AFTER);
	await phone.drive.close();
});

it("December stays open when the closing is refused, and closes with it the next time", async () => {
	let refusals = 0;
	const { w, turnOn, open, removal } = await people({
		run: async (db, call) => {
			if (call.route.join(".") !== "budget.verdict" || refusals === 0)
				return device.handlers.run(db, call);
			refusals--;
			return { ok: false, error: { code: "internal", status: 500 } };
		},
	});
	await turnOn();
	const phone = await open();
	await phone.drive.kick();
	await removal(null);
	refusals = 1;
	await phone.drive.kick();
	expect(refusals).toBe(0);
	expect(await closed(phone)).toEqual([202609, 202610, 202611]);
	vi.setSystemTime(new Date("2027-01-03T15:00:00Z"));
	await phone.drive.kick();
	expect(await closed(phone)).toEqual([202609, 202610, 202611, 202612]);
	expect(await shown(w, phone, 202612)).toEqual(DECEMBER);
	await phone.drive.close();
});

it("a change of the budget that closes December first keeps it too", async () => {
	const { w, turnOn, open, removal } = await people();
	await turnOn();
	const phone = await open();
	await phone.drive.kick();
	await removal(null);
	// Synced, and the due work has not run yet.
	await phone.sync();
	await phone.api.budget.setTarget({
		id: randomUUID(),
		envelopeId: w.comida,
		kind: "MONTHLY",
		target: { kind: "MONTHLY", amount: "300" },
	});
	expect(await closed(phone)).toHaveLength(3);
	await phone.sync();
	expect(await closed(phone)).toHaveLength(4);
	expect(await shown(w, phone, 202612)).toEqual(DECEMBER);
	await phone.drive.close();
});

it("a budget an older app sealed, without the column, is read, noted and closed the same way", async () => {
	const { w, turnOn, open, removal, sealedBefore, goingBack } = await people();
	await turnOn();
	await sealedBefore("leftProjects");
	const phone = await open();
	// The server takes only whole rows back (staging.ts).
	for (const rows of await goingBack(phone.disk))
		expect(rows.find((r) => r.table === "BudgetBook")?.row).toHaveProperty(
			"leftProjects",
			null,
		);
	await phone.drive.kick();
	expect(phone.drive.status()).toMatchObject({ sync: "ok", issues: 0 });
	await removal(null);
	await phone.drive.kick();
	expect(await shown(w, phone, 202612)).toEqual(DECEMBER);
	expect(await shown(w, phone, 202701)).toEqual(AFTER);
	await phone.drive.close();
});

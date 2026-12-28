/**
 * Somebody with protection on is taken off a project before a phone of theirs
 * has closed the month that ended. The server holds neither their budget nor
 * where the project counted, so the phone keeps it: December closes as it does
 * for an account the server can read (project-routes.pg.test.ts). The book and
 * its figures: envelope/__tests__/bariloche.ts. The real store, drive and
 * handlers.
 *
 * January 2: December closes with Viaje 130,000 and Comida 100,000. A share of
 * 20,000 on January 1 is Comida's, since they are off the project by then.
 */
import { afterAll, afterEach, expect, it, vi } from "vitest";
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

/** The book of the header, and phones of its person that are kept current as the app does. */
async function people() {
	const w = await bariloche();
	await addKeys(w.userId);
	const headers = await signedIn(w.userId);
	const phones = phonesOf({
		userId: w.userId,
		headers,
		zone: "UTC",
		bundle: device,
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
	return { w, turnOn: phones.turnOn, open, removal };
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
const DECEMBER = [130_000, 100_000, 600_000];
const AFTER = [130_000, 80_000, 600_000];

it("December closes with it on every phone, whichever syncs first, and January counts by category", async () => {
	const { w, turnOn, open, removal } = await people();
	await turnOn();
	const [one, two] = [await open(), await open()];
	await one.drive.kick();
	await two.drive.kick();

	await removal(null);
	await one.drive.kick();
	await two.drive.kick();
	await one.drive.kick();
	for (const phone of [one, two]) {
		expect(await shown(w, phone, 202612)).toEqual(DECEMBER);
		expect(await shown(w, phone, 202701)).toEqual(AFTER);
		expect(phone.drive.status()).toMatchObject({ sync: "ok", issues: 0 });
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

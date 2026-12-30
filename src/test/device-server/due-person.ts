/**
 * A person with a budget and recurring items, plain or protected on
 * November 10, 2026 (the ledger in due-work.pg.test.ts), and their phones.
 * A test file that uses it mocks next/headers and ~/env itself.
 */
import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { asMobile } from "~/server/api/v1/core/__tests__/harness";
import { ipFor } from "~/server/api/v1/vault/__tests__/vault-route-support";
import {
	seedUser,
	setupInput,
} from "~/server/services/envelope/__tests__/pg-fixture";
import { setupEnvelopeBook } from "~/server/services/envelope/setup.mutation";
import { forUser } from "~/server/services/preview";
import {
	addKeys,
	secretOf,
} from "~/server/services/protection/switch-test-support";
import { startDrive } from "../../../packages/device-account/src/drive";
import { stagedMarkOf } from "../../../packages/device-account/src/durable-part";
import { turnOn } from "../../../packages/device-account/src/switch";
import { turnOff } from "../../../packages/device-account/src/turn-off";
import { bundle } from "../../../packages/device-server/build";
import { protectedClient } from "../../../packages/device-server/src";
import { loadHere } from "../../../packages/device-server/test/phone";
import { confirmedIn, memoryStore } from "../../../packages/device-sync/src";
import { adminDb, fixtureDb } from "../pg-harness";
import {
	accountKeys,
	hostFor,
	type Net,
	openPhone,
	remote,
	stamps,
	timed,
} from "./phone-kit";

const ZONE = "America/Argentina/Buenos_Aires";
export const HOUR = 3_600_000;
export const NOV_10 = Date.parse("2026-11-10T15:00:00.000Z");
export const DEC_2 = Date.parse("2026-12-02T15:00:00.000Z");
/** 00:00 on that day in Buenos Aires. */
const day = (iso: string) => new Date(`${iso}T03:00:00.000Z`);

const device = loadHere(await bundle());

/** One row per pair, rewritten in place, as the rate sync keeps it. */
export async function rate(value: string) {
	await adminDb.exchangeRate.deleteMany({ where: { currency: "ARS" } });
	for (const [type, rate] of [
		["blue", value],
		["official", "1000"],
	] as const)
		await adminDb.exchangeRate.create({
			data: {
				date: new Date("2026-11-01T00:00:00Z"),
				currency: "ARS",
				type,
				rate,
			},
		});
}

export async function person() {
	const s = await seedUser();
	const userId = s.user.id;
	await adminDb.user.update({
		where: { id: userId },
		data: {
			homeCurrency: "ARS",
			defaultCurrency: "ARS",
			timeZone: ZONE,
			defaultRateTypes: { ARS: "blue" },
		},
	});
	await forUser(userId).apply(setupEnvelopeBook, {
		...setupInput(s),
		style: "LIMITS",
		currency: "ARS",
		timeZone: ZONE,
	});
	const book = await adminDb.budgetBook.findFirstOrThrow({
		where: { createdById: userId },
		include: { envelopes: true },
	});
	await adminDb.bookPeriod.updateMany({
		where: { bookId: book.id },
		data: { rateType: "blue" },
	});
	const envelope = (name: string) =>
		book.envelopes.find((e) => e.name === name)?.id as string;
	const template = (
		name: string,
		data: { amount: number; currency: string; due: string } & Record<
			string,
			unknown
		>,
	) => {
		const { due, ...rest } = data;
		return fixtureDb.recurringTemplate.create({
			data: {
				userId,
				name,
				frequency: "MONTHLY",
				nextDueDate: day(due),
				anchorDay: Number(due.slice(-2)),
				autoPay: true,
				amountMode: "FIXED",
				direction: "OUT",
				...rest,
			} as never,
		});
	};
	await template("Rent", {
		amount: 250_000,
		currency: "ARS",
		due: "2026-11-28",
		categoryId: s.rent,
	});
	await template("Salary", {
		amount: 1000,
		currency: "USD",
		due: "2026-11-30",
		direction: "IN",
	});
	await template("Gym", {
		amount: 9000,
		currency: "ARS",
		due: "2026-11-30",
		amountMode: "ASK",
	});
	await fixtureDb.expense.create({
		data: {
			userId,
			title: "Lunch",
			amount: 10,
			currency: "USD",
			date: new Date(NOV_10),
			categoryId: s.dining,
			amountInUSD: 10,
			exchangeRate: 1,
			pricingSource: "MANUAL",
			direction: "OUT",
			entryKind: "STANDARD",
		},
	});
	await fixtureDb.incomeRule.create({
		data: {
			id: randomUUID(),
			bookId: book.id,
			sortOrder: 1,
			name: "Tithe",
			matchKind: "ANY",
			action: "PERCENT",
			value: 10,
			envelopeId: envelope("Dining"),
		},
	});
	return { userId, dining: envelope("Dining"), rent: envelope("Rent") };
}

let ip = 150;
/** Headers of a new session of this person, from an address of its own. */
export const signedIn = async (userId: string) => ({
	...(await asMobile(userId)),
	...ipFor(++ip),
});

/** Protected on November 10, with a way to get phones of it. */
export async function protectedPerson() {
	const who = await person();
	await addKeys(who.userId);
	const headers = await signedIn(who.userId);
	const net: Net = { sent: [] };
	const api = remote(() => headers, net);
	const input = {
		userId: who.userId,
		api,
		keys: accountKeys(),
		bundle: device,
	};
	expect(
		await turnOn({
			api,
			timed: { short: timed, long: timed },
			host: await hostFor(input),
			authKey: secretOf(who.userId),
			unsent: async () => 0,
			phoneZone: () => ZONE,
			holdsForeignKeys: () => false,
			actions: memoryStore(),
			marker: { get: async () => null, set: async () => {} },
			newKey: () => randomUUID(),
			onProgress: () => {},
			signal: new AbortController().signal,
		}),
	).toEqual({ ok: true });

	/** A phone that pulled the account; `ahead` is how far its clock runs before the server's, and `setClock` moves it. `namesTime`: whether the server's answers give it the time. */
	async function phone(ahead = 0, { namesTime = true } = {}) {
		const clock = { ahead };
		const opened = await openPhone({
			...input,
			now: () => Date.now() + clock.ahead,
		});
		let heard: number | null = null;
		net.hear = [
			...(net.hear ?? []),
			(server) => {
				heard = server;
			},
		];
		const { store, host, warned } = opened;
		const drive = await startDrive({
			store,
			host,
			notes: memoryStore(),
			serverNow: () => (namesTime ? heard : null),
			stamps,
			changed: () => {},
			startOver: async () =>
				store.period.startOver((await api.protection.state()).receipts),
			isGone: () => false,
			after: async () => {},
		});
		expect((await store.sync()).status).toBe("ok");
		const read = async <T>(route: string, given: unknown = {}): Promise<T> => {
			const outcome = await store.read({
				route: route.split("."),
				input: given,
			});
			if (!outcome.ok) throw new Error(`${route}: ${outcome.error.code}`);
			return outcome.value as T;
		};
		const setClock = (next: number) => {
			clock.ahead = next;
		};
		return { ...opened, warned, drive, read, setClock };
	}
	return { ...who, net, api, input, phone };
}
export type Phone = Awaited<
	ReturnType<Awaited<ReturnType<typeof protectedPerson>>["phone"]>
>;
export type World = Awaited<ReturnType<typeof protectedPerson>>;

/** The app's client on a protected phone; nothing it does starts a sync. */
export const clientOf = (w: World, phone: Phone) =>
	protectedClient(w.api, phone.store, { ...stamps, now: () => new Date() });

/** Phone A turns it off, as its app does. */
export async function turnItOff(w: World, a: Phone) {
	expect((await a.store.sync()).status).toBe("ok");
	expect(
		await turnOff({
			api: clientOf(w, a),
			timed: { short: timed, long: timed },
			host: a.host as never,
			authKey: secretOf(w.userId),
			unsent: async () => 0,
			marker: { get: async () => null, set: async () => {} },
			newKey: () => randomUUID(),
			onProgress: () => {},
			signal: new AbortController().signal,
			store: a.store,
			scope: w.userId,
			staged: stagedMarkOf(a.actions),
			isAppCurrent: async () => true,
			confirmed: () => confirmedIn(a.host, a.cache),
		}),
	).toEqual({ ok: true });
}

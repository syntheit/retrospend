/**
 * What the files on turning protection on and off share: an account with a
 * row in every sealed table, a phone of it, and the same account protected.
 * The flow is the app's (apps/mobile/src/protection/switch.ts) over the real
 * routes, real sealing and the server's own code in the built bundle.
 */

import JSZip from "jszip";
import { afterAll, beforeAll, expect } from "vitest";
import { asMobile } from "~/server/api/v1/core/__tests__/harness";
import {
	givePicture,
	noisyPicture,
} from "~/server/api/v1/protection/__tests__/switch-copies";
import { ipFor } from "~/server/api/v1/vault/__tests__/vault-route-support";
import { createUserScopedDb } from "~/server/db";
import { seedUser } from "~/server/services/envelope/__tests__/pg-fixture";
import { exportAccountZip } from "~/server/services/export/account-zip";
import {
	addKeys,
	cleanUpKeys,
	fullAccount,
	secretOf,
} from "~/server/services/protection/switch-test-support";
import {
	type Marker,
	stagedMarkOf,
} from "../../../packages/device-account/src/durable-part";
import {
	type OnParts,
	settleOn,
	turnOn,
} from "../../../packages/device-account/src/switch";
import type {
	Progress,
	TurnResult,
} from "../../../packages/device-account/src/turn";
import {
	dropLeftStaged,
	type OffParts,
	settleOff,
	turnOff,
} from "../../../packages/device-account/src/turn-off";
import { bundle } from "../../../packages/device-server/build";
import { protectedClient } from "../../../packages/device-server/src";
import type * as Bundle from "../../../packages/device-server/src/bundle";
import { loadHere } from "../../../packages/device-server/test/phone";
import { confirmedIn, memoryStore } from "../../../packages/device-sync/src";
import { type LedgerProfile, P13_PROFILES } from "../device-ledger";
import {
	dropParityRates,
	type RateSeed,
	seedParityRates,
} from "../parity/rates";
import { adminDb, openTransactionsEnded } from "../pg-harness";
import { endsWithProtectionOff } from "../protected-accounts";
import {
	accountKeys,
	freeRequests,
	hostFor,
	type Net,
	openPhone,
	remote,
	stamps,
	timed,
} from "./phone-kit";

/** The one fullAccount seeds with. */
export const PROFILE = P13_PROFILES[
	"ARS home, alias zone, official default"
] as LedgerProfile;

export let device: typeof Bundle;
let rates: RateSeed;
/** What every file of the switch sets up and takes down again. */
export function switchSuite(): void {
	endsWithProtectionOff();
	beforeAll(async () => {
		device = loadHere(await bundle());
		rates = await seedParityRates(30);
	}, 120_000);
	afterAll(async () => {
		await dropParityRates(rates);
		await cleanUpKeys();
	});
}

export const stateOf = async (userId: string) =>
	(
		await adminDb.user.findUniqueOrThrow({
			where: { id: userId },
			select: { protectionState: true },
		})
	).protectionState;

export const zoneOf = async (userId: string) =>
	(
		await adminDb.user.findUniqueOrThrow({
			where: { id: userId },
			select: { timeZone: true },
		})
	).timeZone;

let worlds = 100;
/** A session of a phone signed in to this account, at an address of its own. */
export const sessionOf = async (userId: string) =>
	({ ...(await asMobile(userId)), ...ipFor(++worlds) }) as Record<
		string,
		string
	>;

/** An account and one phone of it, signed in. */
export async function world({
	bare,
	before = async () => undefined,
	...options
}: {
	/** What the account did before it is turned on. */
	before?: (
		userId: string,
		ledger: Awaited<ReturnType<typeof fullAccount>>["ledger"] | undefined,
	) => Promise<unknown>;
	recovery?: boolean;
	/** Somebody who never made a budget and has nothing yet. */
	bare?: boolean;
} = {}) {
	const full = bare ? null : await fullAccount();
	const userId = full?.ledger.userId ?? (await seedUser()).user.id;
	// The one record type that is no row (SEALED_FILES), which fullAccount leaves out.
	if (full)
		await givePicture(
			userId,
			full.ledger.accountIds[2] as string,
			await noisyPicture(),
		);
	await before(userId, full?.ledger);
	await addKeys(userId, options);
	const session = { headers: await sessionOf(userId) };
	const net: Net = { sent: [] };
	const api = remote(() => session.headers, net);
	const keys = accountKeys();
	const input = { userId, api, keys, bundle: device };
	let marker: Marker | null = null;
	const actions = memoryStore();
	const steps: Progress[] = [];
	const parts = async (over: Partial<OnParts> = {}) =>
		({
			api,
			timed: { short: timed, long: timed },
			host: await hostFor(input),
			authKey: secretOf(userId),
			unsent: async () => 0,
			marker: {
				get: async () => marker,
				set: async (next) => {
					marker = next;
				},
			},
			newKey: () => crypto.randomUUID(),
			phoneZone: () => "Asia/Tokyo",
			holdsForeignKeys: () => false,
			actions,
			onProgress: (p) => void steps.push(p),
			signal: new AbortController().signal,
			...over,
		}) satisfies OnParts;
	return {
		bobId: full?.ledger.bobId,
		ledger: full?.ledger,
		userId,
		/** The person signed in again. */
		async signInAgain() {
			session.headers = await sessionOf(userId);
		},
		net,
		input,
		steps,
		parts,
		actions,
		marker: () => marker,
		on: async (over?: Partial<OnParts>): Promise<TurnResult> =>
			turnOn(await parts(over)),
		/** Without the keys when `locked`, as after another phone made new ones. */
		settleOn: async ({ locked = false } = {}) => {
			const mine = await parts();
			const host = locked ? { ...mine.host, keys: () => null } : mine.host;
			return settleOn({ ...mine, host });
		},
	};
}

/** Everything the server would export, so a refused turn-on can be shown to have changed nothing. */
export async function rowsOnServer(w: Awaited<ReturnType<typeof world>>) {
	const rows: unknown[] = [];
	let cursor: string | undefined;
	do {
		const page = await w.input.api.protection.exportRows({
			cursor,
			limit: 1000,
		});
		rows.push(...page.rows);
		cursor = page.nextCursor ?? undefined;
	} while (cursor);
	return rows;
}

/** Protected, with a phone that pulled it. */
export async function on(options?: Parameters<typeof world>[0]) {
	const w = await world(options);
	// The first look makes the person's default income categories, closes and
	// freezes: a turn-on cut off after it leaves what the next one seals.
	w.net.before = (request) => {
		if (request.url.includes("/vault/writes"))
			throw new TypeError("Network request failed");
	};
	expect(await w.on()).toMatchObject({ reason: "offline" });
	w.net.before = undefined;
	const rows = await rowsOnServer(w);
	const before = {
		rows,
		// With the person's own client, as the routes read it: only that opens sealed text.
		export: await exportAccountZip(
			createUserScopedDb(w.userId),
			w.userId,
			PROFILE.timeZone ?? undefined,
		),
	};
	expect(await w.on()).toEqual({ ok: true });
	// Two turn-ons ask more than the server takes in a minute, and where its
	// minute ends is chance: what a test asks from here on is its own. A turn-off
	// that was refused leaves a doubt when the next sync gets no answer.
	await freeRequests();
	w.net.retriesBusy = true;
	// The feed gives a write once every older transaction has ended.
	await openTransactionsEnded();
	const phone = await openPhone(w.input);
	expect((await phone.store.sync()).status).toBe("ok");
	const offParts = async (
		over: Partial<OffParts>,
		from: typeof phone,
	): Promise<OffParts> => ({
		// As the app calls it: through the client of a protected account.
		...(await w.parts({
			api: protectedClient(w.input.api, from.store, {
				...stamps,
				now: () => new Date(),
			}),
		})),
		store: from.store,
		scope: w.userId,
		staged: stagedMarkOf(from.actions),
		isAppCurrent: async () => true,
		...over,
	});
	const off = async (over: Partial<OffParts> = {}, from = phone) =>
		turnOff({
			...(await offParts(over, from)),
			confirmed: () => confirmedIn(from.host, from.cache),
		});
	return {
		...w,
		before,
		phone,
		off,
		settle: async (from = phone) => settleOff(await offParts({}, from)),
		clean: async (from = phone) => dropLeftStaged(await offParts({}, from)),
	};
}

export const staged = (userId: string) =>
	adminDb.protectionRestoreRow.count({ where: { userId } });
export const textOf = async (zip: Buffer | string) => {
	const files = await JSZip.loadAsync(zip, {
		base64: typeof zip === "string",
		checkCRC32: true,
	});
	return Object.fromEntries(
		await Promise.all(
			Object.values(files.files)
				.filter((f) => !f.dir)
				.map(
					async (f): Promise<[string, string]> => [
						f.name,
						await f.async("string"),
					],
				),
		),
	);
};

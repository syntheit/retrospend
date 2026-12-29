// Opens a protected account's store on this phone. lifecycle.ts reads this
// file only once an account is protected (or being turned on), so any other
// account loads none of the packages behind it.
import type { RetrospendClient } from "@retrospend/api-client";
import { toBase64Url } from "@retrospend/crypto/base64url";
import {
	type AccountHost,
	accountHost,
	countSendable,
	countToSend,
	type Drive,
	dropAllButRefused,
	dropLeftStaged as dropLeft,
	durablePart,
	type HostNotes,
	markerOf,
	notesPart,
	notesPrefix,
	type OffParts,
	openSendOn,
	previewWithout,
	resultOf,
	type SendOn,
	type Settled,
	type SwitchParts,
	serverClock,
	settleOff,
	settleOn,
	stagedMarkOf,
	startDrive,
	type Timed,
	turnOff,
	turnOffWithout,
	turnOn,
	type WithoutParts,
} from "@retrospend/device-account";
import type { TurnResult } from "@retrospend/device-account/turn";
import {
	type Accepted,
	type Action,
	type CacheStore,
	confirmedIn,
	type DurableStore,
	holdsRecords,
	openProtectedStore,
	type PeriodEnd,
	type ProtectedStore,
	remainingIn,
} from "@retrospend/device-sync";
import { countUnsent, countWaiting } from "@retrospend/device-sync/action-log";
import * as Crypto from "expo-crypto";
import { getCalendars } from "expo-localization";
import { createAccountApi } from "@/auth/account-api";
import { withTimeout } from "@/auth/sign-in-secret";
import { getPrimitives } from "@/crypto/native";
import { newClientId } from "@/data/ids";
import { accountScope } from "@/data/scope";
import { AccountGone, type AccountStore, ValueDamaged } from "@/data/store";
import { appBuild } from "@/lib/appVersion";
import { compareVersions } from "@/lib/server-info";
import { apns } from "@/push/apns";
import { isSignedIn } from "@/push/phoneControl";
import { makeTranslator } from "@/push/texts";
import { cachePart, clearCachePart } from "./cache-part";
import { dropKept, fillKept, keptIn } from "./kept-answers";
import { idOf, keySlot } from "./key-holder";
import { deviceServer } from "./local-store";
import { madeSetOf } from "./made-keys";
import { clearPlainCopies } from "./plain-copies";
import { raiseReminders } from "./reminders";
import { protectionState } from "./state";
import { uploadNameOf } from "./upload-name";

export interface OpenedAccount {
	baseUrl: string;
	userId: string;
	api: RetrospendClient;
	/** The one store this is opened with, for its whole life: after a sign-out it answers nothing any more (AccountGone). */
	store: AccountStore;
}

export interface OpenStore {
	host: AccountHost;
	cache: CacheStore;
	actions: DurableStore;
	store: ProtectedStore;
	drive: Drive;
	/** Every row was pulled at least once, so figures can be shown. */
	ready(): Promise<boolean>;
	/** Resolves once nothing runs any more. */
	close(): Promise<void>;
}

/** What a budget's default envelope is called when its own name is lost. */
const defaultName = () => makeTranslator()("envelope.envelopes.everythingElse");
const warn = (what: string, detail?: string) =>
	console.warn(`RetrospendProtected: ${what}`, detail ?? "");
const COMMIT_MS = 150_000;
const long: Timed = (run) => withTimeout(run, COMMIT_MS);
/** A call that moves many rows on a slow connection. */
const TRANSFER_MS = 60_000;
const timed: Timed = (run) => withTimeout(run, TRANSFER_MS);

/** The account's actions, and its marker, in the durable store. A value on a damaged page is gone (the store reported it) and does not keep the others from opening. */
export function actionsOf({
	baseUrl,
	userId,
	store,
}: Omit<OpenedAccount, "api">): DurableStore {
	const part = durablePart(store.durable, accountScope(baseUrl, userId));
	return {
		...part,
		get: (key) =>
			part.get(key).catch((error) => {
				if (error instanceof ValueDamaged) return null;
				throw error;
			}),
	};
}

const rowsOf = ({
	baseUrl,
	userId,
	store,
}: Omit<OpenedAccount, "api">): CacheStore =>
	cachePart(store.cache, accountScope(baseUrl, userId));

async function hostOf(
	{ baseUrl, userId, api }: OpenedAccount,
	notes: HostNotes | null,
	now: () => number,
	/** Whether the keys held now may be used. */
	mayUse: () => boolean = () => true,
): Promise<AccountHost> {
	const slot = idOf({ baseUrl, userId });
	return accountHost(
		{
			userId,
			api,
			timed,
			primitives: await getPrimitives(),
			keys: () => (mayUse() ? keySlot.current(slot) : null),
			bundle: deviceServer(),
			now,
			defaultName,
			warn,
		},
		notes,
	);
}

const stamps = {
	key: newClientId,
	seed: async () => toBase64Url(await Crypto.getRandomBytesAsync(32)),
};

export async function openAccount(
	account: OpenedAccount,
	changed: () => void,
): Promise<OpenStore> {
	const { api, baseUrl, userId } = account;
	const scope = accountScope(baseUrl, userId);
	await clearPlainCopies(scope);
	const actions = actionsOf(account);
	const cache = rowsOf(account);
	const notes = notesPart(account.store.cache, scope);
	const host = await hostOf(account, notes, Date.now);
	const name = uploadNameOf(scope);
	const store = await openProtectedStore({ ...host, cache, actions, name });
	const drive = await startDrive({
		store,
		host,
		notes,
		serverNow: () => serverClock.last(baseUrl)?.server ?? null,
		stamps,
		changed,
		startOver: async () =>
			store.period.startOver((await api.protection.state()).receipts),
		isGone: (error) => error instanceof AccountGone,
		async after() {
			// Each by itself: one the server refuses does not hold up the other.
			const kept = keptIn(account.store.cache, scope);
			const [filled, raised] = await Promise.allSettled([
				fillKept(api, kept),
				raiseReminders(
					{
						...account,
						isCurrent: () => isSignedIn({ baseUrl, meId: userId }),
					},
					store,
				),
			]);
			for (const done of [filled, raised])
				if (done.status === "rejected") throw done.reason;
		},
	});
	return {
		host,
		cache,
		actions,
		store,
		drive,
		async ready() {
			const outcome = await store.read({
				route: ["entry", "defaultRateTypes"],
				input: undefined,
			});
			return outcome.ok || outcome.error.code !== "not_ready";
		},
		async close() {
			await drive.close();
			host.forgetKeys();
		},
	};
}

/** The action that takes a kept choice out again. */
export const undoOf = async (token: string): Promise<Action> => ({
	key: stamps.key(),
	route: ["sync", "undo"],
	input: { token },
	at: new Date().toISOString(),
	seed: await stamps.seed(),
});

/** Protection was turned off: the actions, the marks, the rows and the kept answers go, and the server reminds again. A change the server refused stays until the person decides. */
export async function forgetAccount(account: OpenedAccount): Promise<void> {
	await dropAllButRefused(actionsOf(account));
	const { cache } = account.store;
	const scope = accountScope(account.baseUrl, account.userId);
	await clearCachePart(cache, scope);
	const notes = await cache.keys(notesPrefix(scope));
	await cache.commit(notes.map((key): [string, null] => [key, null]));
	await dropKept(keptIn(cache, scope));
	await apns.schedule([]).catch(() => undefined);
}

// ── Turning on and off ────────────────────────────────────────────────────

type Asked = Pick<SwitchParts, "authKey" | "unsent" | "onProgress" | "signal">;

const partsOf = (
	{ api }: OpenedAccount,
	host: AccountHost,
	actions: DurableStore,
	asked: Asked,
): SwitchParts => ({
	...asked,
	api,
	host,
	timed: { short: timed, long },
	marker: markerOf(actions),
	newKey: newClientId,
});

export async function switchOn(account: OpenedAccount, asked: Asked) {
	const { baseUrl } = account;
	const made = await madeSetOf(account, account.store);
	const holdsForeignKeys = () => keySlot.holdsOthers(idOf(account), made);
	// Both sides answer for the server's day, whatever this phone's clock says.
	const now = () => {
		const last = serverClock.last(baseUrl);
		return Date.now() + (last ? last.server - last.phone : 0);
	};
	const host = await hostOf(account, null, now, () => !holdsForeignKeys());
	try {
		return await turnOn({
			...partsOf(account, host, actionsOf(account), asked),
			phoneZone: () => getCalendars()[0]?.timeZone ?? "UTC",
			holdsForeignKeys,
			actions: actionsOf(account),
		});
	} finally {
		host.forgetKeys();
	}
}

/** Settles a turn-on that was left without an answer (switch.ts, `settleOn`), with the keys if this phone still has them. */
export async function settleLostOn(account: OpenedAccount): Promise<Settled> {
	await keySlot.load(idOf(account));
	const made = await madeSetOf(account, account.store);
	const isOwn = () => !keySlot.holdsOthers(idOf(account), made);
	const host = await hostOf(account, null, Date.now, isOwn);
	const actions = actionsOf(account);
	try {
		return await settleOn({
			api: account.api,
			timed: { short: timed, long },
			host,
			marker: markerOf(actions),
		});
	} finally {
		host.forgetKeys();
	}
}

const offPartsOf = (
	account: OpenedAccount,
	{ host, actions, store }: OpenStore,
	asked: Asked,
): OffParts => ({
	scope: accountScope(account.baseUrl, account.userId),
	staged: stagedMarkOf(actions),
	async isAppCurrent() {
		const { version } = await timed((o) =>
			account.api.platform.serverInfo(undefined, o),
		);
		return compareVersions(appBuild().version, version) >= 0;
	},
	...partsOf(account, host, actions, {
		...asked,
		unsent: async () => (await asked.unsent()) + (await countUnsent(actions)),
	}),
	store,
});

export const switchOff = (
	account: OpenedAccount,
	open: OpenStore,
	asked: Asked,
) =>
	turnOff({
		...offPartsOf(account, open, asked),
		confirmed: () => confirmedIn(open.host, open.cache),
	});

/** Asks for nothing and shows no progress. */
const quietly = (): Asked => ({
	authKey: null,
	unsent: async () => 0,
	onProgress: () => undefined,
	signal: new AbortController().signal,
});

const withoutPartsOf = (
	account: OpenedAccount,
	open: OpenStore,
	asked: Asked,
): WithoutParts => ({
	...offPartsOf(account, open, asked),
	remaining: () => remainingIn(open.host, open.cache),
	defaultName: defaultName(),
});

/** What turning off without the lost records changes; it only looks. */
export const previewOffWithout = (account: OpenedAccount, open: OpenStore) =>
	previewWithout(withoutPartsOf(account, open, quietly()));

/**
 * Turns it off without them, as the person saw it (`seen`). A change this phone
 * could not upload any more, under a head nobody can read, goes to the server
 * after that as an ordinary call, before the phone's copy goes.
 */
export async function switchOffWithout(
	account: OpenedAccount,
	open: OpenStore,
	asked: Asked,
	seen: string,
): Promise<TurnResult> {
	const parts = withoutPartsOf(account, open, asked);
	const result = await turnOffWithout(parts, seen);
	if (!result.ok || (await unsentOf(account)) === 0) return result;
	return sendList(account, open, asked, { without: true });
}

/** Every row this phone can open, as it is, for a copy nothing can keep from being made. */
export const readableRows = async ({ host, cache }: OpenStore) =>
	JSON.stringify((await remainingIn(host, cache)).rows);

/**
 * How a turn-off that was sent and never answered ended (turn-off.ts). What waits
 * in the outbox since is no reason to stay: it outlives this store, and goes
 * wherever the account is then.
 */
export const settleLostOff = (account: OpenedAccount, open: OpenStore) =>
	settleOff(offPartsOf(account, open, quietly()));

/** What a turn-off that was cut short left on the server in the clear. Asks nothing when there is none. */
export function dropLeftStaged(account: OpenedAccount): Promise<void> {
	const actions = actionsOf(account);
	return dropLeft({
		api: account.api,
		timed: { short: timed, long },
		newKey: newClientId,
		marker: markerOf(actions),
		staged: stagedMarkOf(actions),
	});
}

export { resultOf };

// ── Protection ended while this phone holds no keys ─────────────────────────

const receiptsOf = async ({ api }: OpenedAccount) =>
	(await timed((o) => api.protection.state(undefined, o))).receipts;

/** Opens the store for its period, which needs no keys. It pulls and sends nothing. */
async function withPeriod<T>(
	account: OpenedAccount,
	work: (open: Pick<OpenStore, "store">) => Promise<T>,
): Promise<T> {
	const host = await hostOf(account, null, Date.now);
	const parts = { cache: rowsOf(account), actions: actionsOf(account) };
	const store = await openProtectedStore({ ...host, ...parts });
	return work({ store });
}

/** Whether this phone has anything of the vault: rows, or records it cannot open. */
export const holdsRows = (account: OpenedAccount): Promise<boolean> =>
	holdsRecords(rowsOf(account));

/** Whether the server says OFF and proves that this phone's period ended on purpose. */
export const isProvenOff = async (account: OpenedAccount): Promise<boolean> =>
	protectionState.saidOff(accountScope(account.baseUrl, account.userId)) &&
	withPeriod(account, async ({ store }) => {
		const receipts = await receiptsOf(account);
		return store.period.fits(receipts);
	});

/** What only this phone has goes out, as in `sendList`, which asks for the proof itself. */
export const sendWithoutKeys = (account: OpenedAccount): Promise<TurnResult> =>
	withPeriod(account, (open) => sendList(account, open, quietly()));

/** What the server's receipts say of this phone's period (device-sync, period.ts). Rejects without an answer. */
export async function readEnd(
	account: OpenedAccount,
	{ store }: Pick<OpenStore, "store">,
): Promise<PeriodEnd | null> {
	const receipts = await receiptsOf(account);
	return store.period.read(receipts);
}

// ── Protection was turned off on another phone ──────────────────────────────

/** The person's own changes that only this phone has. */
export const unsentOf = (account: OpenedAccount): Promise<number> =>
	countToSend(actionsOf(account));

/** Of those, the writes that wait to be sent: what ending protection would drop. */
export const waitingOf = (account: OpenedAccount): Promise<number> =>
	countWaiting(actionsOf(account));

/** Of those, what sending them puts on the server. */
export const sendableOf = (account: OpenedAccount): Promise<number> =>
	countSendable(actionsOf(account));

/** The list of changes as the server is told of them, through `api`. */
export const listOf = (
	account: OpenedAccount,
	api: RetrospendClient,
	asked: Partial<Pick<SwitchParts, "onProgress" | "signal">> = {},
): Promise<SendOn> =>
	openSendOn({
		api,
		timed,
		actions: actionsOf(account),
		now: Date.now,
		newName: newClientId,
		onProgress: (done, total) =>
			asked.onProgress?.({ step: "sending", done, total }),
		...(asked.signal && { signal: asked.signal }),
	});

/**
 * Sends them, now that the person confirmed it. The server is asked once more
 * first; it saying ON again, then or to any of the calls, ends this with the
 * account protected and the rest unsent. `how`: what the person said yes to on
 * this phone.
 */
export async function sendList(
	account: OpenedAccount,
	{ store }: Pick<OpenStore, "store">,
	asked: Pick<SwitchParts, "onProgress" | "signal">,
	how?: Accepted,
): Promise<TurnResult> {
	const { baseUrl, userId } = account;
	const scope = accountScope(baseUrl, userId);
	const api = createAccountApi({
		baseUrl,
		meId: () => userId,
		protection: async () => "protected",
		confirmedOff: true,
	});
	try {
		await api.platform.me(undefined, { signal: asked.signal });
		if (!protectionState.saidOff(scope))
			return { ok: false, reason: "changed" };
		const proof = async () => {
			const { receipts } = await api.protection.state();
			return (await store.period.fits(receipts, how)) ? receipts : null;
		};
		const lost = { ok: false, reason: "server_incomplete" } as const;
		// Before anything is sent, since it may build on rows the server lost, and
		// again before this phone's copy goes.
		const receipts = await proof();
		if (!receipts) return lost;
		await store.period.settleKnown(receipts);
		await (await listOf(account, api, asked)).sendAll();
		if (!(await proof())) return lost;
	} catch (error) {
		if (protectionState.saidOff(scope)) return resultOf(error);
	}
	return protectionState.saidOff(scope)
		? { ok: true }
		: { ok: false, reason: "changed" };
}

/**
 * Protection was turned off without some records and on again since. The person
 * said yes to that: this phone drops the rows of the period that ended and goes
 * on in the new vault, with its unsent changes.
 */
export async function goOnAnew(
	account: OpenedAccount,
	{ store }: Pick<OpenStore, "store">,
): Promise<TurnResult> {
	try {
		const receipts = await receiptsOf(account);
		return (await store.period.startOver(receipts, { without: true }))
			? { ok: true }
			: { ok: false, reason: "changed" };
	} catch (error) {
		return resultOf(error);
	}
}

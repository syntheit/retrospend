import type { Me } from "@retrospend/api-contract";
import type { ReadCache } from "@/data/cache";
import type { Outbox } from "@/data/outbox";
import { accountScope } from "@/data/scope";
import {
	forgetPlainStore,
	screenChoices,
	wipeStore,
} from "@/data/sqlite-store";
import { type KeyValueStore, StoreNotReady } from "@/data/store";
import { keySlot } from "@/protection/key-holder";
import { serial } from "@/protection/serial";
import { forgetServerPush } from "@/push/control";
import type { AuthApi } from "./auth-api";
import { clearAll } from "./clearAll";
import { endNote, type LeavingNote, pendingNote, writeNote } from "./leaving";
import { ME_CACHE } from "./restore";
import type { TokenStore } from "./token-store";

// What a sign-out takes off the phone. The button and the next start run the
// same steps over the same note, so whatever the first cannot do the second does.

export interface SignOutDeps {
	store: KeyValueStore;
	/** What the phone keeps for a server, connected now or not. */
	serverOf(server: string): {
		tokens: TokenStore;
		profileCache: ReadCache;
		authApi: AuthApi;
	};
	/** The account's queue and reads: the ones in use, so a write under way does not land after the clear. */
	localOf(server: string, meId: string): { cache: ReadCache; outbox: Outbox };
}

const MARK = "discarded:";
const QUEUE = ["outbox:", "acked:"];

/** The rows in the queue's lists that start with `whose`, and the marks over rows that could not be deleted. */
async function queueRows(store: KeyValueStore, whose = "") {
	const all = await store.keys("");
	const marks = new Set(
		all.filter((key) => QUEUE.some((list) => key.startsWith(MARK + list))),
	);
	const rows = all.filter(
		(key) =>
			QUEUE.some((list) => key.startsWith(list + whose)) &&
			!marks.has(MARK + key),
	);
	return { rows, marks };
}

/** Whether the queue holds rows of some account on this server. */
export const holdsRowsOf = async (store: KeyValueStore, server: string) =>
	(await queueRows(store, `${server}|`)).rows.length > 0;

/**
 * Drops the rows that hold content; the unsent ones only when the person agreed.
 * Both files go only when the store cannot be opened, or cannot say whose rows
 * it holds, and the person agreed to lose everyone's. False when rows stay for
 * good.
 */
async function dropRows(
	deps: SignOutDeps,
	{ server, meId, discard }: LeavingNote,
	report: (work: readonly unknown[]) => Promise<boolean>,
): Promise<boolean> {
	const { store } = deps;
	const { profileCache } = deps.serverOf(server);
	try {
		await store.keys("");
	} catch (error) {
		if (discard !== "everyone" || !(error instanceof StoreNotReady))
			throw error;
		await wipeStore();
		return true;
	}
	const id =
		meId ??
		(await profileCache.read<Me>(ME_CACHE.name, ME_CACHE.schema))?.data.id;
	if (!id && (await holdsRowsOf(store, server))) {
		if (discard !== "everyone") return false;
		await wipeStore();
		return true;
	}
	const local = id ? deps.localOf(server, id) : null;
	// The profile last: it says whose rows these are if this has to run again.
	const cleared = await report([
		forgetServerPush(store, server, id ?? null),
		local?.outbox.clear(discard ? "drop" : "keep"),
		local?.cache.clear(),
		// The searches, the last settle method and the People tab.
		screenChoices.clear(),
		// The file an earlier build kept may still hold this account's data.
		forgetPlainStore(),
	]);
	if (cleared) await report([profileCache.clear()]);
	const { rows, marks } = await queueRows(store);
	// A row on a damaged page goes only with its file, whoever's it was.
	if (marks.size > 0 && rows.length === 0) await wipeStore();
	else if (id)
		return !QUEUE.some((list) =>
			[...marks].some((mark) =>
				mark.startsWith(`${MARK + list + accountScope(server, id)}:`),
			),
		);
	return true;
}

/**
 * Runs every step of a sign-out, whatever fails, and takes the note back when
 * all of them are done. Rejects while one is not: the next start runs them
 * again. False when only rows that cannot be deleted stay. `left`: the screens
 * leave the account.
 */
async function finish(
	deps: SignOutDeps,
	note: LeavingNote,
	left: () => void = () => {},
): Promise<boolean> {
	let failed = false;
	const report = async (work: readonly unknown[]) => {
		const fine = await clearAll(work);
		failed ||= !fine;
		return fine;
	};
	const { tokens, authApi } = deps.serverOf(note.server);
	await report([tokens.clear(), authApi.clearLocal()]);
	left();
	// Every key goes, even one whose set the server lost: the person asked.
	await report([keySlot.wipe(null)]);
	let gone = true;
	let notReady: StoreNotReady | null = null;
	const rows = dropRows(deps, note, report).then(
		(all) => {
			gone = all;
		},
		(error) => {
			if (error instanceof StoreNotReady) notReady = error;
			throw error;
		},
	);
	await report([rows]);
	if (failed) {
		// A wipe took the note with it.
		await clearAll([writeNote(deps.store, note)]);
		throw notReady ?? new Error("The sign-out did not finish");
	}
	if (!(await report([endNote(deps.store, note)])))
		throw new Error("The sign-out is still noted");
	return gone;
}

const inTurn = serial();

/** Finishes what an earlier sign-out left. Nobody signs in, and no session opens, before it resolves. */
export const finishPending = (deps: SignOutDeps): Promise<void> =>
	inTurn(async () => {
		for (
			let note = await pendingNote(deps.store);
			note;
			note = await pendingNote(deps.store)
		)
			await finish(deps, note);
	});

/** The sign-out itself. False when something of the account is still on the phone. */
export const leave = (
	deps: SignOutDeps,
	note: LeavingNote,
	left: () => void,
): Promise<boolean> =>
	// What failed is in the error log already.
	inTurn(() => finish(deps, note, left).catch(() => false));

// A protected account's open store on this phone, and who may use it when. It
// opens while somebody needs it, the account is protected and its keys are
// here; it closes when any of that ends, before a sign-out ends the account's
// files, and while a switch runs, which has it alone. lifecycle.ts says who
// needs it.
import type { RetrospendClient } from "@retrospend/api-client";
import { durablePart, markerOf } from "@retrospend/device-account/durable-part";
import type { Ended } from "@retrospend/device-account/end-period";
import type { ProtectedStore } from "@retrospend/device-sync/types";
import type { Outbox } from "@/data/outbox";
import { accountScope } from "@/data/scope";
import type { AccountStore } from "@/data/store";
import { transportFor } from "@/data/transport";
import { flushEntries } from "@/features/entry/queue";
import { invalidateReads } from "@/features/read/readLedger";
import { idOf, keySlot } from "./key-holder";
import { localStore } from "./local-store";
import { noteSetup } from "./made-keys";
import type * as OpenAccount from "./open-account";
import { clearPlainCopies, copiesAreIn, forgetCleared } from "./plain-copies";
import { serial } from "./serial";
import { protectionState } from "./state";

export interface Account {
	baseUrl: string;
	userId: string;
	api: RetrospendClient;
	outbox: Outbox;
	/** The signed-in account's own store: its actions, its rows and its queue. */
	store: AccountStore;
}

/** Read only once there is a store to open: an account without protection loads none of it. */
export const heavy = (): typeof OpenAccount => require("./open-account");

/**
 * How long the app waits behind the splash for the first round, which posts and
 * closes what is due: with nothing pulled yet, and with rows to show. After
 * that it opens on what it has.
 */
const FIRST_PULL_MS = 20_000;
const FIRST_ROUND_MS = 5000;
/** How long a sign-out waits for the step in flight. After that the store ends under it, which it takes as the end. */
const LET_GO_MS = 3000;

interface Session {
	account: Account;
	scope: string;
	open: OpenAccount.OpenStore;
	/** A turn-off was sent and never answered: the rows may be the server's again, so nothing here changes them. */
	confirming: boolean;
}

export const scopeOf = (a: Pick<Account, "baseUrl" | "userId">): string =>
	accountScope(a.baseUrl, a.userId);
export const markerFor = (a: Account) =>
	markerOf(durablePart(a.store.durable, scopeOf(a)));
/** Waits for `work`, `ms` at most. No timer is left behind: one of these outlived a test's environment. */
async function atMost(work: Promise<unknown>, ms: number): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise((done) => {
		timer = setTimeout(done, ms);
	});
	await Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** Refused as while no store is open, so what waits in the outbox stays there. */
const readOnly = (store: ProtectedStore): ProtectedStore => ({
	...store,
	write: async () => ({
		ok: false,
		error: { code: "protected_account", status: 409 },
	}),
});

/** What waits in the outbox goes wherever the account is now: into its own store, or to the server. */
export async function drain({ outbox, api }: Account): Promise<void> {
	await flushEntries(outbox, api, transportFor(api)).catch(() => undefined);
}

/**
 * What is left to do on the phone once protection is on; also at the next
 * start, when the app stopped right after it.
 */
export async function followOn(account: Account): Promise<void> {
	// Its keys are not unfinished any more.
	await noteSetup(account, null, account.store);
	await clearPlainCopies(scopeOf(account));
	await markerFor(account).set(null);
}
/** And once it is off: the server has the rows again and no vault, so this phone's copy goes. */
export async function followOff(account: Account, ended: Ended): Promise<void> {
	// Protection was on, also when it went on without an answer and off again
	// before this phone looked.
	await noteSetup(account, null, account.store);
	await heavy().forgetAccount(account, ended);
	await forgetCleared(scopeOf(account));
	invalidateReads();
}

/** `changed`: the open store's status, or what a screen shows of it, may have changed. */
export function createAccountSession(changed: (account: Account) => void) {
	const inTurn = serial();
	const listeners = new Set<() => void>();
	const tell = () => {
		for (const listener of [...listeners]) listener();
	};

	let session: Session | null = null;
	/** Whoever needs the store open: the app on screen, a background task. */
	const holders = new Map<object, Account>();
	/** The account is leaving this phone: its store closes before the account's does. */
	let leaving = false;
	/** A switch is under way: the store is its alone. */
	let switching: AbortController | null = null;
	/** Whose store closes and opens again behind what the person sees, once for each reason. */
	const behind: string[] = [];
	/** Accounts whose store could not be opened, until something changes. */
	const broken = new Set<string>();

	/** The app stays on the screen while that account's store is away (`isOpening`), until the answer is called. */
	function stayOn(scope: string): () => void {
		behind.push(scope);
		return () => {
			behind.splice(behind.indexOf(scope), 1);
			tell();
		};
	}

	const holder = () => [...holders.values()].at(-1);

	/** Whether the account's store can be open now: protected, with keys on this phone. */
	function canOpen(account: Account): boolean {
		const keys = keySlot.status(idOf(account));
		return (
			switching === null &&
			!leaving &&
			protectionState.peek(scopeOf(account)) === "protected" &&
			(keys === "ready" || keys === "keySetChanged")
		);
	}

	async function closeNow(): Promise<void> {
		const closing = session;
		if (!closing) return;
		session = null;
		localStore.close();
		invalidateReads();
		tell();
		await closing.open.close();
	}

	/** Hands the open store to the app. */
	function handOver({ scope }: Session, store: ProtectedStore): void {
		localStore.open(scope, store);
		invalidateReads();
		broken.delete(scope);
		tell();
	}

	/** Rows a turn-off left on the server go as soon as it can be asked. */
	const clean = (account: Account) =>
		void heavy()
			.dropLeftStaged(account)
			.catch((error: Error) =>
				console.warn("Staged rows were not dropped", error?.name),
			);

	async function openNow(account: Account): Promise<void> {
		const opened = await heavy().openAccount(account, () => {
			tell();
			changed(account);
		});
		const mine = { account, scope: scopeOf(account), open: opened };
		session = { ...mine, confirming: false };
		const marker = await markerFor(account).get();
		if (marker?.flow === "off" && marker.sent) {
			session.confirming = true;
			handOver(session, readOnly(opened.store));
			void confirmOff();
			return;
		}
		clean(account);
		const limit = (await opened.ready()) ? FIRST_ROUND_MS : FIRST_PULL_MS;
		await atMost(opened.drive.kick(), limit);
		// The keys may have gone, or the account, while this opened.
		if (!session || !canOpen(account)) return closeNow();
		handOver(session, opened.drive.forClient);
		void drain(account);
	}

	/**
	 * Asks how a turn-off without an answer ended, and follows it. Nothing
	 * changes while nobody can say. The person may be anywhere in the app
	 * meanwhile, and stays there.
	 */
	async function confirmOff(): Promise<void> {
		let done = () => {};
		await inTurn(async () => {
			if (!session?.confirming || switching) return false;
			const { account, scope, open } = session;
			const end = await heavy().settleLostOff(account, open);
			if (end === null) return false;
			done = stayOn(scope);
			await closeNow();
			// Only now, with the head raised, may this phone take writes again.
			if (end === "on") await markerFor(account).set(null);
			else if (end.ok) {
				await protectionState.turnedOff(scope);
				await followOff(account, end.ended);
				void drain(account);
			}
			return true;
		})
			.then((isSettled) => (isSettled ? settle() : undefined))
			.finally(() => done());
	}

	/** Makes what is open match what should be. */
	const settle = (): Promise<void> =>
		inTurn(async () => {
			const wanted = holder();
			if (session && (!wanted || session.scope !== scopeOf(wanted)))
				await closeNow();
			if (session && !canOpen(session.account)) await closeNow();
			if (session || !wanted || !canOpen(wanted)) return;
			try {
				await openNow(wanted);
			} catch (e) {
				const error = e as Error | null;
				console.warn("The protected store did not open", error?.name);
				broken.add(scopeOf(wanted));
				await closeNow();
				tell();
			}
		});

	return {
		tell,
		settle,
		closeNow,
		/** The app came to the front, or the network returned. */
		wake(): void {
			if (session?.confirming) void confirmOff();
			else if (session) {
				clean(session.account);
				void session.open.drive.wake();
			} else void settle();
		},
		/** The app left the front. */
		rest: (): void => session?.open.drive.rest(),
		confirmOff,
		current: () => session,
		holder,
		isSwitching: () => switching !== null,
		subscribe(listener: () => void) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},

		/** Keeps the account's store open until the answer is called. */
		hold(account: Account): () => Promise<void> {
			const me = {};
			const scope = scopeOf(account);
			leaving = false;
			holders.set(me, account);
			tell();
			copiesAreIn(scope, account.store);
			// Found protected before its store was named: a phone without the keys
			// opens nothing, and its plain copies must go all the same.
			if (protectionState.peek(scope) === "protected")
				void clearPlainCopies(scope);
			broken.delete(scope);
			return () => {
				holders.delete(me);
				return settle();
			};
		},

		/** Runs `work` while no switch does: each waits for the other. */
		quietly: <T>(work: () => Promise<T>): Promise<T> => inTurn(work),

		/** The person left: a switch stops, unless it is at its one last step. */
		stopSwitch: () => switching?.abort(),

		/**
		 * Runs a switch with the store for it alone. Its result does not wait for
		 * the store to open again, and the app is not taken off the screen for
		 * that (`isOpening`): the person is reading how it ended.
		 */
		async alone<T>(
			account: Account,
			stop: AbortController,
			work: () => Promise<T>,
		): Promise<T> {
			switching = stop;
			const done = stayOn(scopeOf(account));
			try {
				return await inTurn(work);
			} finally {
				switching = null;
				void settle().finally(done);
			}
		},

		/**
		 * Before the account's own store ends (a sign-out): what runs is stopped,
		 * and the step in flight gets a moment. The answer opens it again, for a
		 * sign-out that did not happen.
		 */
		async letGo(): Promise<() => void> {
			leaving = true;
			switching?.abort();
			await atMost(settle(), LET_GO_MS);
			return () => {
				leaving = false;
				void settle();
			};
		},

		canOpen,
		/** Whether the account's store should be open and is not yet: nothing is shown until it is. */
		isOpening(account: Pick<Account, "baseUrl" | "userId">): boolean {
			const scope = scopeOf(account);
			return (
				!switching &&
				!behind.includes(scope) &&
				!broken.has(scope) &&
				localStore.of(scope) === null
			);
		},
	};
}
export type AccountSession = ReturnType<typeof createAccountSession>;

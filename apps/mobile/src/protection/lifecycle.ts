// The one owner of a protected account's open store on this phone: it opens it
// when the account is protected and its keys are here, hands it to the API
// client (local-store.ts), keeps it current, and closes it when either ends (a
// sign-out, another account, a session the server ended, wiped keys). It also
// runs turning protection on and off. The screens reach it through
// lifecycle-context.ts.
//
// An account without protection loads only this file: everything behind it is
// in open-account.ts, which is read when there is a store to open.
import type { RetrospendClient } from "@retrospend/api-client";
import { durablePart, markerOf } from "@retrospend/device-account/durable-part";
import type { Outcome, ProtectedStore } from "@retrospend/device-sync/types";
import type { Outbox } from "@/data/outbox";
import { accountScope } from "@/data/scope";
import type { AccountStore } from "@/data/store";
import { transportFor } from "@/data/transport";
import { flushEntries } from "@/features/entry/queue";
import { invalidateReads } from "@/features/read/readLedger";
import { exportFile } from "@/features/settings/security/exportFiles";
import { idOf, keySlot } from "./key-holder";
import type { ProtectionLifecycle, TurnResult } from "./lifecycle-context";
import { localStore } from "./local-store";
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

const heavy = (): typeof OpenAccount => require("./open-account");

/**
 * How long the app waits behind the splash for the first round, which posts and
 * closes what is due: with nothing pulled yet, and with rows to show. After
 * that it opens on what it has.
 */
const FIRST_PULL_MS = 20_000;
const FIRST_ROUND_MS = 5000;
/** How often an app on screen looks whether another phone wrote. */
const LOOK_EVERY_MS = 60_000;
/** How long a sign-out waits for the step in flight. After that the store ends under it, which it takes as the end. */
const LET_GO_MS = 3000;

interface Session {
	account: Account;
	scope: string;
	open: OpenAccount.OpenStore;
	/** A turn-off was sent and never answered: the rows may be the server's again, so nothing here changes them. */
	confirming: boolean;
}

/** Refused as while no store is open, so what waits in the outbox stays there. */
const readOnly = (store: ProtectedStore): ProtectedStore => ({
	...store,
	write: async () => ({
		ok: false,
		error: { code: "protected_account", status: 409 },
	}),
});

const failed = (detail: string): TurnResult => ({
	ok: false,
	reason: "failed",
	detail,
});

export function createLifecycle() {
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
	/** Accounts whose store could not be opened, until something changes. */
	const broken = new Set<string>();

	/** What only this phone has, of an account the server says is not protected any more. */
	let elsewhere: { scope: string; unsent: number } | null = null;
	/** Refused changes of an account that is ordinary again (`sendOn`). */
	let left: { scope: string; issues: number } | null = null;

	const scopeOf = (a: Account) => accountScope(a.baseUrl, a.userId);
	const marked = (a: Account) =>
		markerOf(durablePart(a.store.durable, scopeOf(a)));

	const holder = () => [...holders.values()].at(-1);

	/** Counts again what waits for the person; tells when it changed. */
	async function count(): Promise<void> {
		const account = holder();
		const scope = account && scopeOf(account);
		const before = JSON.stringify([elsewhere, left]);
		const off = scope && protectionState.saidOff(scope);
		const unsent = off
			? (await heavy().unsentOf(account)) + (await account.outbox.all()).length
			: 0;
		const refused =
			scope && protectionState.peek(scope) === "unprotected"
				? (await durablePart(account.store.durable, scope).keys("issue:"))
						.length
				: 0;
		elsewhere = off ? { scope, unsent } : null;
		left = scope && refused > 0 ? { scope, issues: refused } : null;
		if (JSON.stringify([elsewhere, left]) !== before) tell();
	}
	const recount = () =>
		void count().catch((error: Error) =>
			console.warn("Unsent changes were not counted", error?.name),
		);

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

	async function openNow(account: Account): Promise<void> {
		const scope = scopeOf(account);
		const opened = await heavy().openAccount(account, () => {
			tell();
			if (protectionState.saidOff(scope)) recount();
		});
		session = { account, scope, open: opened, confirming: false };
		const { drive } = opened;
		const marker = await marked(account).get();
		if (marker?.flow === "off" && marker.sent) {
			session.confirming = true;
			localStore.open(scope, readOnly(opened.store));
			invalidateReads();
			broken.delete(scope);
			tell();
			void confirmOff();
			return;
		}
		if (marker?.flow === "off") void heavy().dropLeftStaged(account);
		const limit = (await opened.ready()) ? FIRST_ROUND_MS : FIRST_PULL_MS;
		await Promise.race([
			drive.kick(),
			new Promise((done) => setTimeout(done, limit)),
		]);
		// The keys may have gone, or the account, while this opened.
		if (!canOpen(account)) return closeNow();
		localStore.open(scope, drive.forClient);
		invalidateReads();
		broken.delete(scope);
		tell();
		void drain(account);
	}

	/** What this phone wrote before protection came on goes through its own store, never out. */
	async function drain({ outbox, api }: Account): Promise<void> {
		await flushEntries(outbox, api, transportFor(api)).catch(() => undefined);
	}

	/** Asks how a turn-off without an answer ended, and follows it. Nothing changes while nobody can say. */
	async function confirmOff(): Promise<void> {
		const settled = await inTurn(async () => {
			if (!session?.confirming || switching) return false;
			const { account, scope, open } = session;
			const end = await heavy().settleLostOff(account, open);
			if (end === null) return false;
			await closeNow();
			// Only now, with the head raised, may this phone take writes again.
			if (end === "on") await marked(account).set(null);
			else {
				await protectionState.turnedOff(scope);
				await finish(account);
				void drain(account);
			}
			return true;
		});
		if (settled) await settle();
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
			} catch (error) {
				console.warn(
					"The protected store did not open",
					(error as Error | null)?.name,
				);
				broken.add(scopeOf(wanted));
				await closeNow();
				tell();
			}
		});

	/** Keeps the account's store open until the answer is called. */
	function hold(account: Account): () => Promise<void> {
		const me = {};
		holders.set(me, account);
		const scope = scopeOf(account);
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
	}

	/**
	 * Follows the signed-in account while the app runs. `on` names the outside
	 * reasons to sync: the app comes to the front, the network returns.
	 */
	function attach(
		account: Account,
		on: (again: () => void) => () => void,
	): () => void {
		leaving = false;
		const release = hold(account);
		const offState = protectionState.subscribe(() => {
			recount();
			void settle();
		});
		const offKeys = keySlot.subscribe(() => void settle());
		const again = () => {
			if (session?.confirming) void confirmOff();
			else if (session) void session.open.drive.kick();
			else void settle();
		};
		const off = on(again);
		const look = setInterval(() => void lookAtFeed(), LOOK_EVERY_MS);
		recount();
		void settle();
		return () => {
			clearInterval(look);
			off();
			offKeys();
			offState();
			// The person left: a switch stops, unless it is at its one last step.
			switching?.abort();
			void release();
		};
	}

	/**
	 * Before the account's own store ends (a sign-out): what runs is stopped, and
	 * the step in flight gets a moment. The answer opens it again, for a sign-out
	 * that did not happen.
	 */
	async function letGo(): Promise<() => void> {
		leaving = true;
		switching?.abort();
		await Promise.race([
			settle(),
			new Promise((done) => setTimeout(done, LET_GO_MS)),
		]);
		return () => {
			leaving = false;
			void settle();
		};
	}

	/** Another phone's write shows in the feed as `vault.changed`; someone's shared cost as its own event. */
	let seen: { scope: string; cursor: string | undefined } | null = null;
	async function lookAtFeed(): Promise<void> {
		if (session?.confirming) return confirmOff();
		if (!session) return;
		const { account, scope, open } = session;
		const from = seen?.scope === scope ? seen.cursor : undefined;
		try {
			const page = await account.api.events.list({
				...(from && { after: from }),
				limit: 100,
			});
			seen = { scope, cursor: page.cursor || from };
			if (page.items.length > 0) void open.drive.kick();
		} catch {
			// The next look, or the drive's own retry, finds it.
		}
	}

	/**
	 * One round for a background task, with the store left open until `work` is
	 * done. False: the account is not protected, its keys are not here, or the
	 * file is in use by the app in another JS context.
	 */
	async function inBackground(
		account: Account,
		work: () => Promise<void>,
	): Promise<boolean> {
		await protectionState.load(scopeOf(account));
		await keySlot.load(idOf(account));
		if (!canOpen(account)) return false;
		const release = hold(account);
		try {
			await settle();
			if (session?.scope !== scopeOf(account) || session.confirming)
				return false;
			await session.open.drive.kick();
			await work();
			return true;
		} finally {
			await release();
		}
	}

	// ── Turning on and off ──────────────────────────────────────────────────

	/** Runs a switch alone: no store is open for the app and no round runs. */
	async function alone(
		asked: AbortSignal,
		work: (
			account: Account,
			run: { authKey: string | null; signal: AbortSignal },
		) => Promise<TurnResult>,
	): Promise<TurnResult> {
		const account = holder();
		if (!account) return failed("signed_out");
		if (switching) return failed("busy");
		const stop = new AbortController();
		const onStop = () => stop.abort();
		if (asked.aborted) onStop();
		asked.addEventListener("abort", onStop);
		switching = stop;
		// Taken now, while the password was just typed, and held by this run alone.
		const authKey = keySlot.takeProof(idOf(account));
		try {
			return await inTurn(() =>
				work(account, { authKey, signal: stop.signal }),
			);
		} finally {
			asked.removeEventListener("abort", onStop);
			switching = null;
			await settle();
		}
	}

	const turnOn: ProtectionLifecycle["turnOn"] = (onProgress, signal) =>
		alone(signal, async (account, run) => {
			const result = await heavy().switchOn(account, {
				...run,
				unsent: async () => (await account.outbox.all()).length,
				onProgress,
			});
			if (result.ok) {
				await protectionState.learn(scopeOf(account), { protection: "ON" });
				await finish(account);
			}
			return result;
		});

	const turnOff: ProtectionLifecycle["turnOff"] = (onProgress, signal) =>
		alone(signal, async (account, run) => {
			// Closed for the app: a write made now waits in the outbox, and goes to
			// the server once it has the rows again.
			await closeNow();
			const { openAccount, switchOff } = heavy();
			const open = await openAccount(account, tell);
			let result: TurnResult;
			try {
				result = await switchOff(account, open, {
					...run,
					unsent: async () => (await account.outbox.all()).length,
					onProgress,
				});
			} finally {
				await open.close();
			}
			if (result.ok) {
				await protectionState.turnedOff(scopeOf(account));
				await finish(account);
				void drain(account);
			}
			return result;
		});

	const sendOn: Required<ProtectionLifecycle>["sendOn"] = (
		onProgress,
		signal,
	) =>
		alone(signal, async (account, run) => {
			const scope = scopeOf(account);
			// The server's word alone releases nothing: the person says so here.
			if (run.authKey === null) return { ok: false, reason: "password" };
			if (!protectionState.saidOff(scope))
				return { ok: false, reason: "changed" };
			// Closed for the app: a write made now waits in the outbox, and goes to
			// the server after these.
			await closeNow();
			const { openAccount, sendList } = heavy();
			const open = await openAccount(account, tell);
			let result: TurnResult;
			try {
				result = await sendList(account, open, {
					onProgress,
					signal: run.signal,
				});
			} finally {
				await open.close();
			}
			if (result.ok) {
				// A run that stops from here on is finished at the next start.
				await marked(account).set({ flow: "off" });
				await protectionState.turnedOff(scope);
				await finish(account);
				void drain(account);
			}
			await count();
			return result;
		});

	/** The refused changes of an account that is ordinary again; its own client sends them. */
	async function leftOvers() {
		const account = holder();
		return account && left?.scope === scopeOf(account)
			? heavy().listOf(account, account.api)
			: null;
	}

	/**
	 * What is left to do on the phone once a commit went through; also at the
	 * next start, when the app stopped right after it.
	 */
	async function finish(account: Account): Promise<void> {
		const scope = scopeOf(account);
		if (protectionState.peek(scope) === "protected") {
			await clearPlainCopies(scope);
			await marked(account).set(null);
		} else {
			// The server has the rows again and no vault: this phone's copy goes.
			await heavy().forgetAccount(account);
			await forgetCleared(scope);
			invalidateReads();
		}
	}

	/** The flow that was under way when the app stopped, unless it went through. */
	async function resumable(): Promise<null | "on" | "off"> {
		const account = holder();
		if (!account || switching) return null;
		// Another phone turned it off: `sendOn` ends that, not a switch.
		if (protectionState.saidOff(scopeOf(account))) return null;
		const marker = await marked(account).get();
		// Sent, and nobody knows how it ended: `status` says so until someone does.
		if (marker?.flow === "off" && marker.sent && session?.confirming)
			return null;
		const flow = marker?.flow ?? null;
		const now = protectionState.peek(scopeOf(account));
		if (flow === null || flow !== (now === "protected" ? "on" : "off"))
			return flow;
		await finish(account);
		return null;
	}

	const answered = (outcome: Outcome): TurnResult =>
		outcome.ok ? { ok: true } : failed(outcome.error.code);
	const theStore = (): ProtectedStore | null => session?.open.store ?? null;

	const lifecycle: Required<ProtectionLifecycle> = {
		turnOn,
		turnOff,
		resumable,
		turnedOffElsewhere() {
			const account = holder();
			return account && elsewhere?.scope === scopeOf(account)
				? { unsent: elsewhere.unsent }
				: null;
		},
		sendOn,
		async exportData() {
			const outcome = await theStore()?.read({
				route: ["phone", "export"],
				input: undefined,
			});
			if (!outcome?.ok) throw new Error("The export was not made");
			const { filename, base64 } = outcome.value as {
				filename: string;
				base64: string;
			};
			const file = exportFile(filename);
			file.create({ overwrite: true });
			file.write(base64, { encoding: "base64" });
			return { uri: file.uri };
		},
		status: () =>
			(session && {
				...session.open.drive.status(),
				...(session.confirming && { sync: "confirming" as const }),
			}) ?? {
				sync: "locked",
				issues: left?.issues ?? 0,
				lastSyncedAt: null,
				clock: "ok",
			},
		issues: async () =>
			(await theStore()?.issues()) ?? (await leftOvers())?.issues() ?? [],
		async retry(id) {
			const list = theStore() ?? (await leftOvers());
			if (!list || session?.confirming) return failed("locked");
			try {
				return answered(await list.retry(id));
			} catch (error) {
				return heavy().resultOf(error);
			} finally {
				await session?.open.drive.recount();
				await count();
			}
		},
		async discard(id) {
			if (session?.confirming) throw new Error("locked");
			await (theStore() ?? (await leftOvers()))?.discard(id);
			await session?.open.drive.recount();
			await count();
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};

	return {
		lifecycle,
		attach,
		letGo,
		inBackground,
		/** Whether the account's store should be open and is not yet: nothing is shown until it is. */
		isOpening: (account: Pick<Account, "baseUrl" | "userId">): boolean => {
			const scope = accountScope(account.baseUrl, account.userId);
			return !switching && !broken.has(scope) && localStore.of(scope) === null;
		},
		subscribe: lifecycle.subscribe,
	};
}

export const protectedAccount = createLifecycle();

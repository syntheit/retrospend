// The one owner of a protected account on this phone: it says who needs its
// store open (account-session.ts opens it), keeps it current while the app
// runs, and runs turning protection on and off (switching.ts). The API client
// gets the open store through local-store.ts, the screens all of this through
// lifecycle-context.ts.
//
// An account without protection loads nothing of what is behind it: that is in
// open-account.ts, which is read when there is a store to open.
import type { PreviewResult } from "@retrospend/api-contract";
import type { Outcome, ProtectedStore } from "@retrospend/device-sync/types";
import {
	exportFile,
	removeFile,
} from "@/features/settings/security/exportFiles";
import {
	type Account,
	type AccountSession,
	createAccountSession,
	heavy,
	scopeOf,
} from "./account-session";
import { createElsewhere, type Elsewhere, isShutOut } from "./elsewhere";
import { idOf, keySlot } from "./key-holder";
import type { ProtectionLifecycle, TurnResult } from "./lifecycle-context";
import { protectionState } from "./state";
import { createSwitching, failed } from "./switching";

export type { Account } from "./account-session";

/** How often an app on screen looks whether another phone wrote. */
const LOOK_EVERY_MS = 60_000;

/**
 * A readable copy, made on the phone by the server's own code. `records`: the
 * rows as they are, which are shared alone when that code can't take them.
 */
async function exportFrom(store: ProtectedStore | null, records?: string) {
	const outcome = await store?.read({
		route: ["phone", "export"],
		input: records === undefined ? undefined : { records },
	});
	if (!outcome?.ok && records === undefined)
		throw new Error("The export was not made");
	const { filename, base64 } = (outcome?.ok ? outcome.value : {}) as {
		filename?: string;
		base64?: string;
	};
	const file = exportFile(filename ?? "records.json");
	try {
		file.create({ overwrite: true });
		if (base64) await file.write(base64, { encoding: "base64" });
		else await file.write(records ?? "");
	} catch (error) {
		// Nobody is given its address, and what was written is readable.
		removeFile(file);
		throw error;
	}
	return { uri: file.uri };
}

/** `undo`: the token of a kept choice. */
function answered(outcome: Outcome): TurnResult & { undo?: string } {
	if (!outcome.ok) return failed(outcome.error.code);
	const { undo } = (outcome.value ?? {}) as { undo?: string };
	return { ok: true, ...(undo !== undefined && { undo }) };
}

/** Another phone's write shows in the feed as `vault.changed`; someone's shared cost as its own event. */
function createFeedLook({ current, confirmOff }: AccountSession) {
	let seen: { scope: string; cursor: string | undefined } | null = null;
	return async (): Promise<void> => {
		const session = current();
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
	};
}

type Decisions = Pick<
	ProtectionLifecycle,
	| "exportData"
	| "status"
	| "issues"
	| "retry"
	| "previewKeep"
	| "undoKeep"
	| "discard"
> &
	Required<Pick<ProtectionLifecycle, "isPartial">>;

/** What the screens read and decide: the open store's, or what is left of one that is gone. */
function createIssues(
	session: AccountSession,
	elsewhere: Elsewhere,
): Decisions {
	const { current } = session;
	const theStore = (): ProtectedStore | null => current()?.open.store ?? null;
	const recount = async () => {
		await current()?.open.drive.recount();
		await elsewhere.count();
	};
	return {
		async exportData(how) {
			const open = how?.records ? current()?.open : undefined;
			return exportFrom(theStore(), open && (await heavy().readableRows(open)));
		},
		isPartial: async () => (await theStore()?.isPartial()) ?? false,
		status() {
			const open = current();
			if (!open)
				return {
					sync: "locked",
					issues: elsewhere.refusals(),
					lastSyncedAt: null,
				};
			const status = open.open.drive.status();
			return open.confirming ? { ...status, sync: "confirming" } : status;
		},
		issues: async () =>
			(await theStore()?.issues()) ?? (await elsewhere.list())?.issues() ?? [],
		async retry(id, kind) {
			const list = theStore() ?? (await elsewhere.list());
			if (!list || current()?.confirming) return failed("locked");
			try {
				return answered(await list.retry(id, kind));
			} catch (error) {
				return heavy().resultOf(error);
			} finally {
				await recount();
			}
		},
		async previewKeep(id) {
			const list = theStore() ?? (await elsewhere.list());
			const outcome = await list?.preview(id);
			if (!outcome?.ok) {
				// `not_found` is said of a choice that is gone, and of something a
				// listed one needs.
				const code = outcome?.error.code;
				const isGone =
					code === "not_found" &&
					!(await list?.issues())?.some(
						(i) => i.id === id && i.kind === "set_aside",
					);
				return { ok: false, detail: isGone ? "not_listed" : code };
			}
			return { ok: true, diff: outcome.value as PreviewResult };
		},
		async undoKeep(token) {
			const open = current();
			if (open?.confirming) return failed("locked");
			try {
				if (open) {
					const action = await heavy().undoOf(token);
					return answered(await open.open.store.write(action));
				}
				const left = await elsewhere.listForUndo();
				return left ? answered(await left.undoKeep(token)) : failed("locked");
			} catch (error) {
				return heavy().resultOf(error);
			} finally {
				await recount();
			}
		},
		async discard(id, kind, seen) {
			if (current()?.confirming) throw new Error("locked");
			const list = theStore() ?? (await elsewhere.list());
			try {
				return (await list?.discard(id, kind, seen)) ?? "not_listed";
			} finally {
				await recount();
			}
		},
	};
}

export function createLifecycle() {
	const session: AccountSession = createAccountSession((account) => {
		if (protectionState.saidOff(scopeOf(account)) || isShutOut(session))
			elsewhere.recount();
	});
	const elsewhere: Elsewhere = createElsewhere(session);
	const look = createFeedLook(session);
	const lifecycle: Required<ProtectionLifecycle> = {
		...createSwitching(session, elsewhere),
		...createIssues(session, elsewhere),
		turnedOffElsewhere: elsewhere.turnedOff,
		subscribe: session.subscribe,
	};

	/**
	 * Follows the signed-in account while the app runs. `on` names the outside
	 * reasons to sync (the app comes to the front, the network returns) and to
	 * rest (it leaves the front).
	 */
	function attach(
		account: Account,
		on: (again: () => void, rest: () => void) => () => void,
	): () => void {
		const release = session.hold(account);
		const ends = [
			protectionState.subscribe(() => {
				elsewhere.recount();
				void session.settle();
			}),
			keySlot.subscribe(() => void session.settle()),
			on(session.wake, session.rest),
		];
		const timer = setInterval(() => void look(), LOOK_EVERY_MS);
		elsewhere.recount();
		void session.settle();
		return () => {
			clearInterval(timer);
			for (const end of ends) end();
			session.stopSwitch();
			void release();
		};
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
		if (!session.canOpen(account)) return false;
		const release = session.hold(account);
		try {
			await session.settle();
			const open = session.current();
			if (open?.scope !== scopeOf(account) || open.confirming) return false;
			await open.open.drive.kick();
			await work();
			return true;
		} finally {
			await release();
		}
	}

	return {
		lifecycle,
		attach,
		inBackground,
		letGo: session.letGo,
		isOpening: session.isOpening,
		subscribe: session.subscribe,
	};
}

export const protectedAccount = createLifecycle();

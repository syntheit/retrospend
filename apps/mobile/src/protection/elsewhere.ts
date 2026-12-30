// What only this phone has of an account the server says is not protected any
// more, and what is left of it once the person confirmed that: the changes the
// server refused, which wait for them.
import { durablePart } from "@retrospend/device-account/durable-part";
import type { PeriodEnd } from "@retrospend/device-sync/types";
import {
	type Account,
	type AccountSession,
	heavy,
	scopeOf,
} from "./account-session";
import { offerToEnd } from "./endProtection";
import type { WayOut } from "./lifecycle-context";
import { protectionState } from "./state";

/** The feed has the vault of another period, which this phone does not follow by itself. */
export const isShutOut = ({ current }: Pick<AccountSession, "current">) =>
	current()?.open.drive.status().sync === "locked";

export function createElsewhere(
	session: Pick<AccountSession, "holder" | "tell" | "current">,
) {
	const { holder, tell } = session;
	let waiting: { scope: string; unsent: number; way: WayOut } | null = null;
	/** What the receipts came to, for as long as the server says the same of the account. */
	let read: { of: string; end: PeriodEnd | null } | null = null;
	/** Refused changes of an account that is ordinary again. */
	let refused: { scope: string; issues: number } | null = null;

	const unsentOf = async (account: Account) =>
		(await heavy().unsentOf(account)) + (await account.outbox.all()).length;
	const refusedOf = async ({ store }: Account, scope: string) => {
		const part = durablePart(store.durable, scope);
		const keys = await Promise.all([part.keys("issue:"), part.keys("aside:")]);
		return keys.flat().length;
	};

	/** What the receipts leave this phone to do; null when nothing ended. */
	async function wayOut(
		account: Account,
		scope: string,
		isOff: boolean,
	): Promise<WayOut | null> {
		const of = `${scope} ${isOff}`;
		if (read?.of !== of) {
			const open = session.current()?.open;
			if (!open) throw new Error("No store is open");
			read = { of, end: await heavy().readEnd(account, open) };
		}
		const { end } = read;
		if (end === "incomplete") return isOff ? "accept" : "again";
		if (end === "lacking") return isOff ? "lacking" : "lackingAgain";
		if (!isOff) return null;
		return end === "whole" || (await offerToEnd(account)) ? "confirm" : "leave";
	}

	/** Counts again; tells when it changed. */
	async function count(): Promise<void> {
		const account = holder();
		const scope = account ? scopeOf(account) : "";
		const before = JSON.stringify([waiting, refused]);
		const isOff = account !== undefined && protectionState.saidOff(scope);
		const isOut = account !== undefined && !isOff && isShutOut(session);
		if (!isOff && !isOut) read = null;
		const way =
			account && (isOff || isOut)
				? await wayOut(account, scope, isOff).catch(() =>
						// Not told: the run asks for the proof itself.
						isOff ? ("confirm" as const) : null,
					)
				: null;
		const unsent = account && way ? await unsentOf(account) : 0;
		const issues =
			account && protectionState.peek(scope) === "unprotected"
				? await refusedOf(account, scope)
				: 0;
		waiting = way ? { scope, unsent, way } : null;
		refused = issues > 0 ? { scope, issues } : null;
		if (JSON.stringify([waiting, refused]) !== before) tell();
	}
	const isMine = (of: { scope: string } | null) => {
		const account = holder();
		return account !== undefined && of?.scope === scopeOf(account);
	};

	return {
		count,
		recount: () =>
			void count().catch((error: Error) =>
				console.warn("Unsent changes were not counted", error?.name),
			),
		turnedOff: () =>
			waiting && isMine(waiting)
				? { unsent: waiting.unsent, way: waiting.way }
				: null,
		refusals: () => (refused && isMine(refused) ? refused.issues : 0),
		/** What is left; the account's ordinary client sends it. Null with nothing left, which loads nothing. */
		async list() {
			const account = holder();
			return account && isMine(refused) ? heavy().listLeft(account) : null;
		},
		/** The same for the Undo of a Keep, after which nothing may be left. Null for an account that is not known to be ordinary. */
		async listForUndo() {
			const account = holder();
			return account && protectionState.peek(scopeOf(account)) === "unprotected"
				? heavy().listLeft(account)
				: null;
		},
	};
}
export type Elsewhere = ReturnType<typeof createElsewhere>;

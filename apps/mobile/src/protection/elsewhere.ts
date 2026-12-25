// What only this phone has of an account the server says is not protected any
// more, and what is left of it once the person confirmed that: the changes the
// server refused, which wait for them.
import { durablePart } from "@retrospend/device-account/durable-part";
import {
	type Account,
	type AccountSession,
	heavy,
	scopeOf,
} from "./account-session";
import { protectionState } from "./state";

export function createElsewhere({
	holder,
	tell,
}: Pick<AccountSession, "holder" | "tell">) {
	let waiting: { scope: string; unsent: number } | null = null;
	/** Refused changes of an account that is ordinary again. */
	let refused: { scope: string; issues: number } | null = null;

	const unsentOf = async (account: Account) =>
		(await heavy().unsentOf(account)) + (await account.outbox.all()).length;
	const refusedOf = async ({ store }: Account, scope: string) => {
		const part = durablePart(store.durable, scope);
		const keys = await Promise.all([part.keys("issue:"), part.keys("aside:")]);
		return keys.flat().length;
	};

	/** Counts again; tells when it changed. */
	async function count(): Promise<void> {
		const account = holder();
		const scope = account ? scopeOf(account) : "";
		const before = JSON.stringify([waiting, refused]);
		const isOff = account !== undefined && protectionState.saidOff(scope);
		const unsent = isOff ? await unsentOf(account) : 0;
		const issues =
			account && protectionState.peek(scope) === "unprotected"
				? await refusedOf(account, scope)
				: 0;
		waiting = isOff ? { scope, unsent } : null;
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
			waiting && isMine(waiting) ? { unsent: waiting.unsent } : null,
		refusals: () => (refused && isMine(refused) ? refused.issues : 0),
		/** The refused changes; the account's ordinary client sends them. */
		async list() {
			const account = holder();
			return account && isMine(refused)
				? heavy().listOf(account, account.api)
				: null;
		},
	};
}
export type Elsewhere = ReturnType<typeof createElsewhere>;

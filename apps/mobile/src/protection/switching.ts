// Turning protection on and off as the app does it: the flows of
// packages/device-account with the store for them alone, and what this phone
// does once one is known to have happened.

import { callOn, clientOver } from "@retrospend/api-client";
import type { EndResult } from "@retrospend/device-account/end-period";
import type { StopWord } from "@retrospend/device-account/turn";
import {
	type Account,
	type AccountSession,
	drain,
	followOff,
	followOn,
	heavy,
	markerFor,
	scopeOf,
} from "./account-session";
import type { Elsewhere } from "./elsewhere";
import { endProtectionHere } from "./endProtection";
import { idOf, keySlot } from "./key-holder";
import type { ProtectionLifecycle, TurnResult } from "./lifecycle-context";
import type { OpenStore } from "./open-account";
import { protectionState } from "./state";

type Flows = Required<
	Pick<
		ProtectionLifecycle,
		| "turnOn"
		| "turnOff"
		| "previewWithout"
		| "turnOffWithout"
		| "sendOn"
		| "resumable"
		| "unsettled"
		| "settle"
	>
>;
type Run = { authKey: string | null; signal: AbortSignal };

export const failed = (detail: string): TurnResult => ({
	ok: false,
	reason: "failed",
	detail,
});

export function createSwitching(
	session: AccountSession,
	elsewhere: Pick<Elsewhere, "count" | "recount">,
): Flows {
	/** The account with a client that ends with it: a run may outlast a sign-out by a step, and that step is not the next person's. */
	const boundTo = (account: Account): Account => ({
		...account,
		api: clientOver(async (path, input, options) => {
			const now = session.holder();
			if (!now || scopeOf(now) !== scopeOf(account))
				throw new Error("The account of this run is not signed in any more");
			return callOn(account.api)(path, input, options);
		}),
	});

	async function alone(
		asked: AbortSignal,
		work: (account: Account, run: Run) => Promise<TurnResult>,
	): Promise<TurnResult> {
		const account = session.holder();
		if (!account) return failed("signed_out" satisfies StopWord);
		if (session.isSwitching()) return failed("busy" satisfies StopWord);
		const stop = new AbortController();
		const onStop = () => stop.abort();
		if (asked.aborted) onStop();
		asked.addEventListener("abort", onStop);
		// Taken now, while the password was just typed, and held by this run alone.
		const authKey = keySlot.takeProof(idOf(account));
		try {
			return await session.alone(account, stop, () =>
				work(boundTo(account), { authKey, signal: stop.signal }),
			);
		} finally {
			asked.removeEventListener("abort", onStop);
		}
	}

	/**
	 * Runs `work` over a store of its own. Closed for the app: a write made now
	 * waits in the outbox, and goes to the server once it has the rows again.
	 */
	async function overStore<T>(
		account: Account,
		work: (open: OpenStore) => Promise<T>,
	): Promise<T> {
		await session.closeNow();
		const open = await heavy().openAccount(account, session.tell);
		try {
			return await work(open);
		} finally {
			await open.close();
		}
	}
	/** The account is an ordinary one from here on, once its period ended. */
	async function becomeOrdinary(
		account: Account,
		end: EndResult,
	): Promise<TurnResult> {
		if (!end.ok) return end;
		await protectionState.turnedOff(scopeOf(account));
		await followOff(account, end.ended);
		void drain(account);
		return { ok: true };
	}
	const waitingIn =
		({ outbox }: Account) =>
		async () =>
			(await outbox.all()).length;

	/** The direction of a commit that was sent and that this phone does not know to have happened. */
	async function unsettledOf(account: Account) {
		const marker = await markerFor(account).get();
		const isOn = protectionState.peek(scopeOf(account)) === "protected";
		const isThere = marker?.flow === (isOn ? "on" : "off");
		return marker?.sent && !isThere ? marker.flow : null;
	}
	function signedIn(): Account {
		const account = session.holder();
		if (!account) throw new Error("Nobody is signed in");
		return account;
	}

	return {
		turnOn: (onProgress, signal) =>
			alone(signal, async (account, run) => {
				const unsent = waitingIn(account);
				const asked = { ...run, unsent, onProgress };
				const result = await heavy().switchOn(account, asked);
				if (result.ok) {
					await protectionState.learn(scopeOf(account), { protection: "ON" });
					await followOn(account);
				}
				return result;
			}),

		turnOff: (onProgress, signal) =>
			alone(signal, async (account, run) => {
				const unsent = waitingIn(account);
				const end = await overStore(account, (open) =>
					heavy().switchOff(account, open, { ...run, unsent, onProgress }),
				);
				return becomeOrdinary(account, end);
			}),

		async previewWithout() {
			// The store opens again behind a run that just ended.
			await session.settle();
			const open = session.current();
			if (!open || session.isSwitching())
				return { ok: false, reason: "failed", detail: "locked" };
			return heavy().previewOffWithout(open.account, open.open);
		},

		turnOffWithout: (seen, onProgress, signal) =>
			alone(signal, async (account, run) => {
				const unsent = waitingIn(account);
				const asked = { ...run, unsent, onProgress };
				const end = await overStore(account, (open) =>
					heavy().switchOffWithout(account, open, asked, seen),
				);
				return becomeOrdinary(account, end);
			}),

		sendOn: (onProgress, signal, how) =>
			alone(signal, async (account, run) => {
				// The server's word alone releases nothing: the person says so here.
				if (run.authKey === null) return { ok: false, reason: "password" };
				if (!protectionState.saidOff(scopeOf(account))) {
					if (!how?.without) return { ok: false, reason: "changed" };
					const result = await overStore(account, (open) =>
						heavy().goOnAnew(account, open),
					);
					elsewhere.recount();
					return result;
				}
				// Nothing may come in while it is looked at.
				await session.closeNow();
				// A phone that signed in anew holds nothing a receipt could be read with.
				const ended = await endProtectionHere(account, run.authKey);
				const end: EndResult = ended
					? { ok: true, ended }
					: await overStore(account, (open) =>
							heavy().sendList(
								account,
								open,
								{ onProgress, signal: run.signal },
								how,
							),
						);
				// A run that stops from here on is finished at the next start.
				if (end.ok) await markerFor(account).set({ flow: "off" });
				const result = await becomeOrdinary(account, end);
				await elsewhere.count();
				return result;
			}),

		/** The flow that was under way when the app stopped, unless it went through. */
		async resumable() {
			const account = session.holder();
			if (!account || session.isSwitching()) return null;
			const scope = scopeOf(account);
			// Another phone turned it off: `sendOn` ends that, not a switch.
			if (protectionState.saidOff(scope)) return null;
			const marker = await markerFor(account).get();
			// Sent, and nobody knows how it ended: `status` says so until someone does.
			if (marker?.sent && session.current()?.confirming) return null;
			const flow = marker?.flow ?? null;
			const isOn = protectionState.peek(scope) === "protected";
			if (flow === null || flow !== (isOn ? "on" : "off")) return flow;
			const ended = heavy().endedBefore(marker);
			await (ended ? followOff(account, ended) : followOn(account));
			return null;
		},

		async unsettled() {
			return unsettledOf(signedIn());
		},

		async settle() {
			const account = signedIn();
			const flow = await unsettledOf(account);
			if (flow === null) return "settled";
			if (flow === "on")
				return session.quietly(() => heavy().settleLostOn(boundTo(account)));
			await session.confirmOff();
			return (await unsettledOf(account)) === null ? "settled" : "password";
		},
	};
}

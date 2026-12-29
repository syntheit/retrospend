// The one owner of the end of a protection period on this phone: every way that
// drops its rows of one comes through here, and nothing goes before what the
// other side lacks is set aside.
//
// OFF, turned off elsewhere (`endPeriod`):
//
//   step                                              stopped right after it
//   1  read the receipts; `whole` goes on at 4        nothing happened
//   2  read the server's rows, in the clear by now    nothing happened
//   3  set aside what they lack, and note that it     done again, listed once
//      was done for these receipts
//   4  settle what is there already, send what waits  goes on from the outbox
//   5  read the receipts again: the same ones, still  3 is not done again
//      OFF, and 3 is noted for them
//   6  the rows go (`Ended`)                          the next start does it
//
// A phone in no period can read none, so there it is the person's password that
// says so (`endedByWord`), and the steps are the same.
//
// ON again (`goOnInNewVault`): nobody can read the rows there, so this phone's
// wait for the first pull of the new vault, which sets aside what that lacks
// (device-sync, period.ts `leave`).
//
// By this phone's own turn-off the server has all it had (turn-off.ts).
import type { RetrospendClient } from "@retrospend/api-client";
import type {
	Accepted,
	ProtectedStore,
	Receipt,
} from "@retrospend/device-sync";
import type { Marker } from "./durable-part";
import type { Timed } from "./host";
import type { SendOn } from "./send-on";
import { exported, resultOf } from "./switch";
import type { Refused, TurnResult } from "./turn";

declare const mayGo: unique symbol;
/** This phone's rows of the period that ended may go. Only this file makes one, and whoever drops them asks for it. */
export interface Ended {
	readonly [mayGo]: true;
}
const ENDED = {} as Ended;
export type EndResult = { ok: true; ended: Ended } | Refused;
const ended: EndResult = { ok: true, ended: ENDED };

export interface EndParts {
	/** A client for the account as an ordinary one, by the person's word. */
	api: RetrospendClient;
	timed: Timed;
	store: Pick<ProtectedStore, "period">;
	/** Whether the server says OFF, by its latest answer. */
	isOff(): boolean;
	/** The changes that wait, opened anew: what step 3 sets aside is held with its own. */
	list(): Promise<Pick<SendOn, "sendAll">>;
	/** What the person said yes to on this phone. */
	how?: Accepted;
	/** The rows the server has are the ones this phone just handed back, so they lack nothing. */
	isOwn?: boolean;
}

const receiptsIn = async ({
	api,
	timed,
}: Pick<EndParts, "api" | "timed">): Promise<readonly Receipt[]> =>
	(await timed((o) => api.protection.state(undefined, o))).receipts;

/**
 * Protection is off: sets aside what the server's rows lack, sends what waits,
 * and says whether this phone's copy may go. The server is asked once more
 * first; it saying ON again, then or to any of the calls, ends this with the
 * account protected and the rest unsent. Called again, it goes on where it
 * stopped.
 */
export async function endPeriod(parts: EndParts): Promise<EndResult> {
	const { api, timed, how, isOwn } = parts;
	const { period } = parts.store;
	const isSafe = (receipts: readonly Receipt[]) =>
		isOwn ? period.fits(receipts, how) : period.mayGo(receipts, how);
	const changed = { ok: false, reason: "changed" } as const;
	const lost = { ok: false, reason: "server_incomplete" } as const;
	try {
		await timed((o) => api.platform.me(undefined, o));
		if (!parts.isOff()) return changed;
		const receipts = await receiptsIn(parts);
		if (!(await isSafe(receipts))) {
			// The word alone is no proof that anything ended.
			if (!(await period.fits(receipts, how))) return lost;
			await period.keepBeside(await exported(parts), receipts, how);
		}
		await period.settleKnown(receipts);
		await (await parts.list()).sendAll();
		if (!(await isSafe(await receiptsIn(parts)))) return lost;
	} catch (error) {
		if (parts.isOff()) return resultOf(error);
	}
	return parts.isOff() ? ended : changed;
}

/**
 * Protection is on, in a later period than this phone's: goes on in that vault,
 * with its unsent changes. False without the proof that this one ended, or that
 * it ended with all this phone had where the person did not say yes to less.
 */
export const goOnInNewVault = async (
	parts: Pick<EndParts, "api" | "timed" | "store">,
	how?: Accepted,
): Promise<boolean> =>
	parts.store.period.startOver(await receiptsIn(parts), how);

/** This phone turned it off (turn-off.ts, `turnOff` and `settleOff`): that is only said once the server has all this phone had, and nothing waits. */
export const endedByTurnOff = (result: TurnResult): EndResult =>
	result.ok ? ended : result;

/**
 * This phone turned it off without the lost records. `handedBack`: the server
 * answered the commit of this very run, so what went is what the person was
 * shown, and all that is left are changes that wait (`waiting`). Otherwise the
 * period may have been ended by somebody else, and it is as with any other.
 */
export async function endedWithout(
	result: TurnResult,
	{ handedBack, waiting }: { handedBack: boolean; waiting: number },
	parts: EndParts,
): Promise<EndResult> {
	if (!result.ok) return result;
	if (handedBack && waiting === 0) return ended;
	return endPeriod({ ...parts, isOwn: handedBack });
}

/**
 * The person ends protection with their password on a phone that is in no period:
 * it signed in anew, or went on in a new vault that was turned off before its
 * first pull. No receipt can be read there. What it holds all the same is set
 * aside first, as at any other end. `holdsRows`: whether it has anything of a
 * vault; when not, there is nothing to ask the server for.
 */
export async function endedByWord(
	parts: Omit<EndParts, "how" | "isOwn">,
	{ holdsRows }: { holdsRows: boolean },
): Promise<EndResult> {
	const how: Accepted = { word: true };
	if (!(await parts.store.period.fits([], how)))
		return { ok: false, reason: "server_incomplete" };
	return holdsRows ? endPeriod({ ...parts, how }) : ended;
}

/** An earlier start of the app came this far, and stopped before all of it was dropped. */
export const endedBefore = (marker: Marker | null): Ended | null =>
	marker?.flow === "off" ? ENDED : null;

// The protection period: from one turning on to the next turning off. Its
// secret is made with the vault and carried by every head, so a vault of
// another period is never taken for a newer state of this one: neither the one
// that was made when protection was turned on again, nor an old one served once
// more. Only a receipt under the secret (crypto receipt.ts) says that the period
// ended on purpose, and only one that knows of every upload this phone knows says
// that nothing of it was lost.
import {
	fromBase64Url,
	type KnownUploads,
	openKnownUploads,
	PERIOD_BYTES,
	type Primitives,
	periodLabel,
	type ReceiptPurpose,
	receiptTag,
	sealKnownUploads,
	toBase64Url,
} from "@retrospend/crypto";
import type { Vault } from "./action-log";
import { unprovenIn } from "./checksum";
import type { Core } from "./core";
import { inReceipt, isKnownTo, together } from "./counts";
import { isInDoubt } from "./held";
import { holdingOf, holdsUnread, rowsOwn } from "./holding";
import { toCheck } from "./mend";
import { gapIn } from "./mended";
import { placeIn } from "./namers";
import { vouchedIn } from "./proven";
import type { Payload } from "./records";
import type { LookedAt } from "./restore";
import { copyOf, NO_SEALING } from "./sealing";
import { openStored } from "./stored-keys";
import type { Accepted, DurableStore, Host, PeriodEnd, Receipt } from "./types";
import type { Confirmed } from "./upload";

export const newPeriod = (p: Pick<Primitives, "randomBytes">): string =>
	toBase64Url(p.randomBytes(PERIOD_BYTES));

/** What every record of this period but the head is labeled with. */
export function labelOf(p: Primitives, period: string): string {
	const secret = fromBase64Url(period);
	if (!secret) throw new Error("No secret of a period");
	return periodLabel(p, secret);
}

export const periodIn = (head: Payload | null | undefined) =>
	typeof head?.period === "string" ? head.period : undefined;

/** Whether a head is of another period than the vault this phone is in. */
export const isOtherPeriod = (
	vault: Vault | null,
	head: Payload | null | undefined,
): boolean => {
	const theirs = periodIn(head);
	if (vault?.period !== undefined) return theirs !== vault.period;
	return theirs !== undefined && (vault?.left ?? []).includes(theirs);
};

/**
 * The commit of a turn-on was answered: from here on this phone is in the
 * period, and not only from the first head on, which the server may hold back.
 * For a host that has no store of the account open.
 */
export async function beginPeriod(
	host: Pick<Host, "keys">,
	actions: DurableStore,
	{ head, period }: { head: Confirmed["head"]; period: string },
): Promise<void> {
	const userId = host.keys()?.userId;
	const { id, version } = head;
	const store = openStored(actions);
	const { left } = (await store.read<Vault>("vault")) ?? {};
	const vault: Vault = { head: id, mark: version, highest: version, period };
	await store.put("vault", undefined, {
		...vault,
		...(userId && { userId }),
		...(left && { left }),
	});
}

export function createPeriod(core: Core) {
	const { host, p, log, held, rows, idOfHead } = core;

	function known(): { secret: string; head: number } | null {
		const vault = log.vault();
		return vault?.period && vault.highest > 0
			? { secret: vault.period, head: vault.highest }
			: null;
	}

	/** A receipt of the period this phone is in: what the phone that left it said, and the uploads it knew. */
	function open({
		head,
		tag,
		knows,
	}: Receipt): { isWhole: boolean; theirs: KnownUploads } | null {
		const { period, userId } = log.vault() ?? {};
		const secret = period && fromBase64Url(period);
		if (!secret || !userId) return null;
		try {
			const tagOf = (purpose: ReceiptPurpose) =>
				receiptTag(p, secret, userId, { head, knows }, purpose);
			const isWhole = tag === tagOf("turned-off");
			if (!isWhole && tag !== tagOf("turned-off-incomplete")) return null;
			const theirs = openKnownUploads(p, secret, userId, knows);
			return theirs && { isWhole, theirs };
		} catch {
			// Not a receipt: whoever wrote it.
			return null;
		}
	}
	/** Whether `knows` speaks for every row that is this phone's own. */
	const isAccountedFor = () =>
		["nothing", "whole", "cut_off"].includes(holdingOf(held));
	/** The uploads this phone knows of. The cache is written before the durable store: either may know more. */
	const knownUploads = () => together(log.vault()?.knows, held.feed().knows);
	/** Whether the period ended, and every receipt of that lacks an upload this phone knows of. */
	function lacks(receipts: readonly Receipt[]): boolean {
		const mine = knownUploads();
		const ends = receipts.flatMap((receipt) => open(receipt) ?? []);
		return (
			ends.length > 0 && !ends.some(({ theirs }) => isKnownTo(mine, theirs))
		);
	}
	function read(receipts: readonly Receipt[]): PeriodEnd | null {
		const mine = knownUploads();
		const said = receipts.map((receipt) => {
			const opened = open(receipt);
			if (!opened) return null;
			const { isWhole, theirs } = opened;
			if (!isWhole) return "incomplete";
			return isKnownTo(mine, theirs) ? "whole" : "lacking";
		});
		if (said.includes("whole"))
			return isAccountedFor() ? "whole" : "incomplete";
		// That records were lost says more than that some may be.
		if (said.includes("incomplete")) return "incomplete";
		return said.includes("lacking") ? "lacking" : null;
	}
	/**
	 * Whether the person's own word ends it: only of a phone in no period, which
	 * can read no receipt. With keys here not while it holds a record that it
	 * could not read, which may still be read: that can't be set aside.
	 */
	const isByWord = (how?: Accepted): boolean =>
		how?.word === true &&
		!log.vault()?.period &&
		(!host.keys() || !holdsUnread(held));
	/** Names the end these receipts speak of; null when none of them is of this period. By the person's word it is of whichever the server lists. */
	function endOf(receipts: readonly Receipt[], how?: Accepted): string | null {
		const isWord = isByWord(how);
		const tags = receipts
			.flatMap((receipt) => (isWord || open(receipt) ? [receipt.tag] : []))
			.sort();
		return (isWord ? ["word", ...tags] : tags).join() || null;
	}

	/** Whether they are proof enough that the period ended: the one place that says which are. */
	function isEnded(receipts: readonly Receipt[], how?: Accepted): boolean {
		const said = read(receipts);
		return (
			said === "whole" || (said !== null && !!how?.without) || isByWord(how)
		);
	}
	/** Whether all that the server may lack is set aside, or nothing is: the one place that says when this phone's copy may go. */
	function mayGo(receipts: readonly Receipt[], how?: Accepted): boolean {
		if (!isEnded(receipts, how)) return false;
		if (read(receipts) === "whole") return true;
		return log.vault()?.beside === endOf(receipts, how);
	}
	/**
	 * The records are of a vault this phone has left: what of them is its own
	 * waits for the first pull of this one, by the ids it has under the account key
	 * of now. `receipts`: what the server lists, when any of them can be of the
	 * period those rows are from. The new vault says nothing of why an account
	 * waited, so one in doubt takes its question along.
	 */
	const keepWaiting = (vault: string, receipts: readonly Receipt[]) =>
		held.bind(
			vault,
			new Map(
				[...rowsOwn(held, lacks(receipts))].map(([name, one]) => {
					const asked = isInDoubt(one) && { check: true };
					const kept = { ...one.p, ...asked } as Payload;
					const own = copyOf(p, one) ?? NO_SEALING;
					return [core.idOf(...placeIn(name)), { p: kept, own }];
				}),
			),
		);
	/** Made under the period's secret, over the uploads this phone knows. */
	function receiptOf(
		secret: Uint8Array,
		userId: string,
		head: number,
		purpose?: ReceiptPurpose,
	): Receipt {
		const { knows: known = {} } = held.feed();
		const told = inReceipt(known, core.head()?.p);
		const knows = sealKnownUploads(p, secret, userId, told);
		const tag = receiptTag(p, secret, userId, { head, knows }, purpose);
		return { head, knows, tag };
	}

	/**
	 * Settles what an upload without an answer sent, when the phone that ended the
	 * period knew of it: its rows were in the vault, and what became of them since
	 * is what that phone gave back. A number is given out once, so the receipt says
	 * which upload it is, also from before this phone took another name.
	 */
	async function settleKnown(receipts: readonly Receipt[]): Promise<void> {
		const theirs = together(...receipts.map((r) => open(r)?.theirs));
		const settles = [...log.batches.values()]
			.filter(({ as }) => as && theirs[as.writer] === as.count)
			.sort((a, b) => a.base - b.base)
			.flatMap((batch) => batch.settles.filter(({ outcome }) => outcome));
		if (settles.length === 0) return;
		const id = core.newName();
		await core.settle({
			id,
			base: 0,
			local: true,
			wrote: {},
			settles,
			undo: [],
		});
	}

	const owed = () =>
		[...held.records].flatMap(([id, { p }]) =>
			gapIn(p) || unprovenIn(p) !== undefined ? [id] : [],
		);

	/** Whether the held rows are all there is to this head, and nothing is left to send or decide. */
	function isInStep(version: number): boolean {
		const head = core.head();
		if (!head?.p || head.s !== version || log.vault()?.isOther) return false;
		const isOpen = [...held.records.values()].some(
			(r) => r.bad || r.fix || toCheck(r),
		);
		const isWaiting =
			log.pending().length + log.batches.size + log.asides().length > 0;
		if (isOpen || isWaiting || owed().length > 0) return false;
		return vouchedIn(core.proof()) !== null;
	}

	return {
		known,
		read,
		lacks,
		isEnded,
		mayGo,
		endOf,
		keepWaiting,
		/** All of it is stored. Only what was looked at says so. */
		async setBeside({ end }: LookedAt): Promise<void> {
			// A phone whose entry of the vault is gone still has the rows. Without a
			// head's id the next sync makes the entry anew.
			const vault = log.vault() ?? { head: "", mark: 0, highest: 0 };
			await log.setVault({ ...vault, beside: end });
		},
		settleKnown,
		owed,
		receiptFor(given?: number): Receipt | null {
			const { period, userId } = log.vault() ?? {};
			const secret = period && fromBase64Url(period);
			const head = given ?? core.head()?.s;
			if (!secret || !userId || !head || !isInStep(head)) return null;
			return receiptOf(secret, userId, head);
		},
		receiptWithout(): Receipt | null {
			const {
				period,
				userId = core.keys().userId,
				isOther,
			} = log.vault() ?? {};
			const head = core.head()?.s;
			const secret = fromBase64Url(period ?? newPeriod(p));
			if (!head || !secret || isOther) return null;
			return receiptOf(secret, userId, head, "turned-off-incomplete");
		},
		/**
		 * Leaves the period for whatever vault the server has. The actions stay
		 * pending. `said`: what these receipts came to. After anything but `whole` this
		 * phone may have rows that nobody handed back: they wait for the first pull
		 * of the new vault (held.ts, `bind`).
		 */
		async leave(said: PeriodEnd, receipts: readonly Receipt[]): Promise<void> {
			const { period, left = [] } = log.vault() ?? {};
			const id = idOfHead();
			if (said === "whole") await held.bind(id, new Map());
			else await keepWaiting(id, receipts);
			rows.forget();
			for (const batch of [...log.batches.values()]) await log.forget(batch.id);
			await log.setVault({
				head: id,
				mark: 0,
				highest: 0,
				left: period ? [...left, period] : left,
			});
		},
	};
}

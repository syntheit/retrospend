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
	type ReceiptPurpose,
	receiptTag,
	sealKnownUploads,
	toBase64Url,
} from "@retrospend/crypto";
import type { Vault } from "./action-log";
import type { Core } from "./core";
import { isKnownTo, together, uploadsIn } from "./counts";
import { toCheck } from "./mend";
import { gapIn } from "./mended";
import type { Payload } from "./records";
import { openStored } from "./stored-keys";
import type { Accepted, DurableStore, Host, Receipt } from "./types";
import type { Confirmed } from "./upload";

export const newPeriod = (p: Pick<Primitives, "randomBytes">): string =>
	toBase64Url(p.randomBytes(PERIOD_BYTES));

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
	const { p, log, held, rows, checksum, idOfHead } = core;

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
	function read(receipts: readonly Receipt[]): "whole" | "incomplete" | null {
		// The cache is written before the durable store: either may know more.
		const mine = together(log.vault()?.knows, held.feed().knows);
		const said = receipts.map((receipt) => {
			const opened = open(receipt);
			if (!opened) return null;
			const { isWhole, theirs } = opened;
			return isWhole && isKnownTo(mine, theirs) ? "whole" : "incomplete";
		});
		if (said.includes("whole"))
			return held.feed().unsure ? "incomplete" : "whole";
		return said.includes("incomplete") ? "incomplete" : null;
	}
	/** Whether they are proof enough that the period ended: the one place that says which are. */
	function isEnded(receipts: readonly Receipt[], how?: Accepted): boolean {
		const said = read(receipts);
		return said === "whole" || (said === "incomplete" && !!how?.without);
	}
	/** Made under the period's secret, over the uploads this phone knows. */
	function receiptOf(
		secret: Uint8Array,
		userId: string,
		head: number,
		purpose?: ReceiptPurpose,
	): Receipt {
		const { knows: known = {} } = held.feed();
		const knows = sealKnownUploads(p, secret, userId, known);
		const tag = receiptTag(p, secret, userId, { head, knows }, purpose);
		return { head, knows, tag };
	}

	/**
	 * Settles what an upload without an answer sent, when the phone that ended the
	 * period knew of it: its rows were in the vault, and what became of them since
	 * is what that phone gave back. Of several uploads tried under one number one
	 * was stored, so only what they all sent counts.
	 */
	async function settleKnown(receipts: readonly Receipt[]): Promise<void> {
		const { writer = "", head = "" } = log.vault() ?? {};
		const theirs = together(...receipts.map((r) => open(r)?.theirs));
		const stored = [...log.batches.values()].filter(({ wrote }) => {
			const count = uploadsIn(wrote[head]?.payload)[writer];
			return count !== undefined && count <= (theirs[writer] ?? 0);
		});
		const [first, ...rest] = stored.map(({ settles }) =>
			settles.filter(({ outcome }) => outcome),
		);
		const settles = (first ?? []).filter(({ key }) =>
			rest.every((other) => other.some((s) => s.key === key)),
		);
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
		[...held.records].flatMap(([id, { p }]) => (gapIn(p) ? [id] : []));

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
		return checksum.fits(head.p, held.records);
	}

	return {
		known,
		read,
		isEnded,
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
		/** Leaves the period for whatever vault the server has. The actions stay pending. */
		async leave(): Promise<void> {
			const { period, left = [] } = log.vault() ?? {};
			const id = idOfHead();
			await held.bind(id);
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

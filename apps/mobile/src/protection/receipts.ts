// The proof of a turn-off on this phone (packages/device-account, receipts.ts).
// Its three sources are not in this branch yet: the period's secret and the
// highest confirmed head (device-sync), the receipts (GET /me/protection) and
// the tag (packages/crypto). Until they are, nothing can be proven and no head
// raised, so a phone keeps everything it has, and one whose turn-off was never
// answered stays readable and takes no writes.
import type { Receipts } from "@retrospend/device-account";

export const receiptsHere: Receipts = {
	make: async () => null,
	found: async () => false,
};

export async function raiseHead(): Promise<void> {
	throw new Error("The head cannot be raised yet");
}

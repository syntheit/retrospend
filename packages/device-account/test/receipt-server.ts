/**
 * Stands in for the server's side of the receipts and for the tag, until both
 * are in this branch's base (the tag function comes from packages/crypto, the
 * receipts with GET /me/protection). It keeps what a commit carried, as the
 * server will: only when the commit happened, whether or not its answer
 * arrived.
 */
import { createHmac } from "node:crypto";
import type { Receipt } from "../src/receipts";

export const standInTag = async (
	secret: Uint8Array,
	userId: string,
	head: number,
) =>
	createHmac("sha256", secret)
		.update(JSON.stringify([userId, "turned-off", head]))
		.digest("base64url");

export function receiptServer() {
	const given: Receipt[] = [];
	return {
		given,
		/** Takes the receipt off a commit's body and keeps it when the commit happened; `happened` says so when no answer came. */
		async commit<B extends object, T>(
			body: B & { receipt?: Receipt },
			send: (body: B) => Promise<T>,
			happened = async () => false,
		): Promise<T> {
			const { receipt, ...rest } = body;
			const keep = () => void (receipt && given.push(receipt));
			try {
				const answer = await send(rest as unknown as B);
				keep();
				return answer;
			} catch (error) {
				if (await happened()) keep();
				throw error;
			}
		},
	};
}

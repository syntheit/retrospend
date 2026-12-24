// The proof that a turn-off happened. The server's word that an account is not
// protected proves nothing: it may lie, or be a backup from before. Turning
// protection on makes a secret for that period, which every phone of it keeps;
// the commit that turns it off carries a tag made with it over the version of
// the vault head whose rows were given back. The server keeps the receipts and
// shows them, and only a phone of that period can tell a real one.
export interface Receipt {
	/** The head version whose rows were staged. */
	head: number;
	tag: string;
}

export interface ReceiptParts {
	userId: string;
	/** This period's secret, from the durable store; null when this phone has none. */
	secret(): Promise<Uint8Array | null>;
	/** The highest head this phone ever confirmed: the durable mark, never the head it holds now. */
	mark(): Promise<number>;
	/** Every receipt the server has for the account. No answer rejects. */
	given(): Promise<readonly Receipt[]>;
	tag(secret: Uint8Array, userId: string, head: number): Promise<string>;
}

export interface Receipts {
	/** For the commit over the rows of this head. */
	make(head: number): Promise<Receipt | null>;
	/**
	 * Whether the server shows that this period ended with everything this phone
	 * ever had confirmed: one of its receipts fits this phone's secret, for a
	 * head no older than the phone's mark. No answer rejects.
	 */
	found(): Promise<boolean>;
}

export const receiptsOf = (parts: ReceiptParts): Receipts => ({
	async make(head) {
		const secret = await parts.secret();
		return secret && { head, tag: await parts.tag(secret, parts.userId, head) };
	},
	async found() {
		const secret = await parts.secret();
		if (!secret) return false;
		const mark = await parts.mark();
		for (const { head, tag } of await parts.given())
			if (head >= mark && tag === (await parts.tag(secret, parts.userId, head)))
				return true;
		return false;
	},
});

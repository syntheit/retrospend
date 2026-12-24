/**
 * The two settings personal routes read. The secret signs undo tokens
 * (server/lib/keyed-hash.ts): on a phone the only one who could forge a token
 * is the person whose rows it restores, and a constant lets one phone undo what
 * another of the same account did.
 */
export const env = {
	NODE_ENV: "production",
	BETTER_AUTH_SECRET: "device",
} as const;

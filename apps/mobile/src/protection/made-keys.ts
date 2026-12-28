import { type MadeSet, readMadeSet } from "@retrospend/crypto/client";
import { accountScope } from "@/data/scope";
import { accountStore } from "@/data/sqlite-store";
import type { AccountStore } from "@/data/store";

// The record of the key set this phone made (@retrospend/crypto/client's
// made-set.ts says what it is for). It is in the account's own durable file:
// encrypted, kept when the server ends the session, and gone with a sign-out,
// after which the phone can't tell its set from another any more.

type Account = { baseUrl: string; userId: string };
const keyOf = ({ baseUrl, userId }: Account) =>
	`madeKeys:${accountScope(baseUrl, userId)}`;

/** Only for the flow that just made the set (auth/enable.ts). */
export async function rememberMadeSet(
	account: Account,
	made: MadeSet,
): Promise<void> {
	const store = await accountStore(
		accountScope(account.baseUrl, account.userId),
	);
	if (!store) throw new Error("The account has no store on this phone");
	await store.durable.set(keyOf(account), JSON.stringify(made));
}

/**
 * That a set is saved and protection was never on with it, for the words of the
 * Security row alone ("Not finished"). It names its set, so that another one is
 * not called so. Nothing rests on it: it may be missing.
 */
const setupOf = ({ baseUrl, userId }: Account) =>
	`setupOpen:${accountScope(baseUrl, userId)}`;
const nameOf = (made: MadeSet) =>
	JSON.stringify([made.publicKey, made.createdAt]);

export async function noteSetup(
	account: Account,
	made: MadeSet | null,
	opened?: Pick<AccountStore, "durable">,
): Promise<void> {
	const store =
		opened ??
		(await accountStore(accountScope(account.baseUrl, account.userId)));
	if (made) await store?.durable.set(setupOf(account), nameOf(made));
	else await store?.durable.delete(setupOf(account));
}

/** Whether protection was never on with this set. */
export async function isSetupOpen(
	account: Account,
	made: MadeSet,
): Promise<boolean> {
	const store = await accountStore(
		accountScope(account.baseUrl, account.userId),
	);
	return (await store?.durable.get(setupOf(account))) === nameOf(made);
}

/** The set this phone made for the account, or null. Rejects when that cannot be read. */
export async function madeSetOf(
	account: Account,
	opened?: Pick<AccountStore, "durable">,
): Promise<MadeSet | null> {
	const store =
		opened ??
		(await accountStore(accountScope(account.baseUrl, account.userId)));
	return readMadeSet((await store?.durable.get(keyOf(account))) ?? null);
}

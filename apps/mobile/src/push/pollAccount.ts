import { createAccountApi } from "@/auth/account-api";
import { createOutbox } from "@/data/outbox";
import type { AccountStore } from "@/data/store";
import { protectedAccount } from "@/protection/lifecycle";
import { protectionState } from "@/protection/state";
import { type PushEnabled, pushScope } from "./enabled";
import { createFeedState, type Poll, pollFeed } from "./feed";

/**
 * The Android poll of one account. A protected account's recurring items are
 * read from its own store, which is open for as long as that takes; with none
 * (no keys on this phone) what other people did is still announced.
 */
export async function pollAccount(
	enabled: PushEnabled,
	store: AccountStore,
	fetch?: typeof globalThis.fetch,
): Promise<Poll> {
	const { baseUrl, meId } = enabled;
	const scope = pushScope(enabled);
	const api = createAccountApi({
		baseUrl,
		meId: () => meId,
		protection: () => protectionState.load(scope),
		...(fetch && { fetch }),
	});
	const look = () =>
		pollFeed({ api, state: createFeedState(store.durable, scope), meId });
	let found: Poll | null = null;
	await protectedAccount.inBackground(
		{
			baseUrl,
			userId: meId,
			api,
			store,
			outbox: createOutbox(store.durable, scope),
		},
		async () => {
			found = await look();
		},
	);
	return found ?? look();
}

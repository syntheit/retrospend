// Reminders of recurring items on a protected account's phone. The server
// raises them for everyone else (services/push/recurring.ts) and may not read
// a protected ledger, so the phone does it from its own rows: on iOS by
// scheduling notifications ahead, on Android in the poll that already posts
// there (push/background.android.ts). Neither uses a Google service.
import type { RetrospendClient } from "@retrospend/api-client";
import type { ProtectedStore } from "@retrospend/device-sync/types";
import type { AccountStore } from "@/data/store";
import { apns } from "@/push/apns";
import { createEnabledStore, pushScope } from "@/push/enabled";
import { pushAllowed } from "@/push/feed";
import { PUSH_KINDS } from "@/push/kinds";
import type { ScheduledReminder } from "@/push/platform";
import { makeTranslator, postFor } from "@/push/texts";

export interface ReminderAccount {
	baseUrl: string;
	userId: string;
	api: RetrospendClient;
	/** The account's store, which says whether Push is on. */
	store: Pick<AccountStore, "durable">;
	/** Whether that account is the one signed in now. */
	isCurrent(): Promise<boolean>;
}

type Item = {
	id: string;
	/** The due day where the person is, yyyy-MM-dd. */
	next: string;
	paused: boolean;
	autoPay: boolean;
	amountMode: "fixed" | "ask";
	direction: "in" | "out";
};

/** iOS keeps 64 at most. */
const MOST = 50;
/** The hour a reminder of the day comes at, on the phone's clock. */
const HOUR = 9;

/**
 * The items that will wait for the person, at the morning they fall due. One
 * that posts by itself is not among them, as on the server.
 */
export function remindersOf(
	items: readonly Item[],
	now: Date,
): (Pick<ScheduledReminder, "key" | "at"> & Pick<Item, "id" | "direction">)[] {
	return items
		.filter((i) => !i.paused && !(i.autoPay && i.amountMode === "fixed"))
		.map((i) => {
			const [year = 0, month = 1, day = 1] = i.next.split("-").map(Number);
			return {
				id: i.id,
				key: `recurring:${i.id}:${i.next}`,
				at: new Date(year, month - 1, day, HOUR),
				direction: i.direction,
			};
		})
		.filter(({ at }) => at > now)
		.sort((a, b) => a.at.getTime() - b.at.getTime())
		.slice(0, MOST);
}

/** Schedules the coming reminders in place of the ones before. Nothing without Push on, or with this kind switched off. */
export async function raiseReminders(
	{ baseUrl, userId, api, store: kept, isCurrent }: ReminderAccount,
	store: Pick<ProtectedStore, "read">,
	now = new Date(),
): Promise<void> {
	if (!apns.supported) return;
	const enabled = createEnabledStore(kept.durable);
	const on = await enabled.get();
	if (!on || pushScope(on) !== pushScope({ baseUrl, meId: userId }))
		return apns.schedule([]);
	const { preferences } = await api.notifications.getPreferences();
	if (!pushAllowed(preferences, "RECURRING_DUE")) return apns.schedule([]);
	const outcome = await store.read({
		route: ["recurring", "list"],
		input: { limit: 200 },
	});
	if (!outcome.ok) return;
	// The account may have left meanwhile, and its reminders were cancelled: its
	// store then answers nothing any more, or somebody else is signed in.
	if (!(await enabled.get()) || !(await isCurrent())) return;
	const t = makeTranslator();
	const { items } = outcome.value as { items: Item[] };
	await apns.schedule(
		remindersOf(items, now).map(({ id, key, at, direction }) => {
			const type = "recurring.due" as const;
			const entity = { type: "recurring", id };
			const { title, body } = postFor(
				{ key, kind: type, direction, entity },
				t,
			);
			const { channel } = PUSH_KINDS[type];
			const payload = { v: 1, type, channel, entity, direction } as const;
			return { key, at, title, body, channel, payload };
		}),
	);
}

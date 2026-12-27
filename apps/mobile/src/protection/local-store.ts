// Where a protected account's personal routes are answered on this phone: the
// open store (packages/device-sync) and the server's code it runs
// (packages/device-server). Whoever opens the store, once the keys are there,
// hands it over here; the API client asks here and nowhere else. With none
// open a personal route is refused, never sent.
import type { PersonalStore } from "@retrospend/device-server";
import { announceEntryChange } from "@/features/entry/events";

let held: { scope: string; store: PersonalStore; stop: () => void } | null =
	null;

export const localStore = {
	/** The open store of this account (`accountScope`), or null. Never another account's. */
	of: (scope: string): PersonalStore | null =>
		held?.scope === scope ? held.store : null,

	/** Whether what is read for this account may be incomplete: no head of its vault could be read to check the rows by. */
	isPartial: async (scope: string): Promise<boolean> =>
		(await localStore.of(scope)?.isPartial()) ?? false,

	/**
	 * From now on a change in the store, a write here or a pull, makes every read
	 * stale and has the page in front read again. No loop: a read changes the
	 * store only when it has something to write once (device-account, drive.ts).
	 */
	open(scope: string, store: PersonalStore): void {
		localStore.close();
		held = { scope, store, stop: store.onChange(announceEntryChange) };
	},

	close(): void {
		held?.stop();
		held = null;
	},
};

/**
 * The server's handlers and the database they run on. Metro puts the file in
 * the app, and it is read only when this is called: an account without
 * protection never pays for it.
 */
export const deviceServer =
	(): typeof import("@retrospend/device-server/bundle") =>
		require("@retrospend/device-server/bundle");

/**
 * Reads back what the server took from this phone: after a write to it the
 * phone syncs and lays the links that waited for the rows. The write itself
 * does not wait for that; the next personal call does, for a moment.
 */
import { createLinkNotes, type LinkNotes, type LinkParts } from "./link-notes";
import type { PersonalStore } from "./types";

/** What one store has to be told again; a client is made for every call, its store is not. */
interface Behind {
	/** The server took a write this phone has not read back. */
	since: number;
	running: Promise<void> | null;
	/** The catch-up that follows a write of this phone, until it ends either way. */
	owed: Promise<void> | null;
	inFlight: Set<string>;
}
const behindOf = new WeakMap<PersonalStore, Behind>();

/** How long a personal call waits to show the write before it. Past that it answers from what is here, and `onChange` tells the screen later. */
export const WAIT_MS = 3000;

function within(ms: number, work: Promise<void>): Promise<void> {
	return new Promise((done) => {
		const timer = setTimeout(done, ms);
		void work.finally(() => {
			clearTimeout(timer);
			done();
		});
	});
}

/** One round: what the server says of unheard writes, a sync that starts after that, then the links. */
async function round(store: PersonalStore, links: LinkNotes, behind: Behind) {
	const { since } = behind;
	// With no answer here the sync will have none either, and says so.
	await links.ask().catch(() => undefined);
	const known = await links.takenNow();
	const synced = await store.sync().catch(() => null);
	if (!synced) return;
	// The rows a link is about come with every sync that got anywhere; only a
	// whole one can say that a row is gone.
	const isWhole = synced.status === "ok";
	const waits = await links.lay(isWhole ? known : undefined);
	await links.prune();
	if (isWhole && !waits && behind.since === since) behind.since = 0;
}

export function createCatchUp(
	store: PersonalStore,
	parts: Omit<LinkParts, "inFlight" | "notes">,
) {
	const known = behindOf.get(store);
	const behind: Behind = known ?? {
		since: 0,
		running: null,
		owed: null,
		inFlight: new Set(),
	};
	const links = createLinkNotes({
		...parts,
		notes: store.notes,
		inFlight: behind.inFlight,
	});
	/** Tried again at the next call until it works. Never rejects. */
	const catchUp = (): Promise<void> => {
		behind.running ??= round(store, links, behind)
			.catch(() => undefined)
			.finally(() => {
				behind.running = null;
			});
		return behind.running;
	};
	if (!known) {
		behindOf.set(store, behind);
		// The app may have died between a server's answer and its link.
		void links
			.waiting()
			.then((waiting) => {
				if (!waiting) return undefined;
				behind.since++;
				return catchUp();
			})
			.catch(() => undefined);
	}

	return {
		links,
		/** The server may have taken a write: the phone is behind until it has asked. */
		note: () => void behind.since++,
		/** The server took a write. Answers at once; the rest follows. */
		follow(): void {
			behind.since++;
			const owed = (async () => {
				// An edited row is here already: its link needs no sync.
				await links.lay().catch(() => undefined);
				// One already running may have read before the write.
				await behind.running;
				await catchUp();
			})().finally(() => {
				if (behind.owed === owed) behind.owed = null;
			});
			behind.owed = owed;
		},
		/** Before a personal call: the phone's own last write to the server is here, or was given a moment. */
		async settled(): Promise<void> {
			if (behind.owed) await within(WAIT_MS, behind.owed);
			else if (behind.since > 0) void catchUp();
		},
	};
}
export type CatchUp = ReturnType<typeof createCatchUp>;

// The work the server does by itself for an account it can read, done on the
// phone for a protected one: recurring items post on their due date, finished
// months close, a new month is funded, and foreign values are frozen at the
// first look. All of it is the server's own code behind its own routes, stored
// as `job` actions, so two phones that do the same work end with it done once.
import type {
	Action,
	Outcome,
	ProtectedStore,
} from "@retrospend/device-sync/types";
import { runCatchUp } from "@retrospend/domain/recurring-post/plan";

export interface Stamps {
	key(): string;
	/** 32 random bytes, base64url. */
	seed(): Promise<string>;
}

type Item = {
	id: string;
	dueAt: string;
	autoPay: boolean;
	paused: boolean;
	amountMode: "fixed" | "ask";
};
type Page = { items: Item[]; nextCursor: string | null };

export async function jobAction(
	job: NonNullable<Action["job"]>,
	route: readonly string[],
	input: unknown,
	at: number,
	stamps: Stamps,
): Promise<Action> {
	return {
		job,
		route,
		input,
		at: new Date(at).toISOString(),
		key: stamps.key(),
		seed: await stamps.seed(),
	};
}

async function templates(store: Pick<ProtectedStore, "read">) {
	const all: Item[] = [];
	let cursor: string | null = null;
	do {
		const outcome: Outcome = await store.read({
			route: ["recurring", "list"],
			input: { limit: 200, ...(cursor && { cursor }) },
		});
		if (!outcome.ok) return all;
		const page = outcome.value as Page;
		all.push(...page.items);
		cursor = page.nextCursor;
	} while (cursor);
	return all;
}

/** Every missed period of each template that posts by itself, each dated its own due date. */
async function postDue(
	store: Pick<ProtectedStore, "read" | "write">,
	now: number,
	stamps: Stamps,
): Promise<void> {
	for (const item of await templates(store)) {
		if (!item.autoPay || item.paused || item.amountMode !== "fixed") continue;
		await runCatchUp<Outcome>(
			{
				// Being protected is why the phone does this.
				isProtected: async () => false,
				async post({ dueAt }) {
					const input = {
						id: item.id,
						dueAt: dueAt.toISOString(),
						auto: true,
					};
					const outcome = await store.write(
						await jobAction(
							"post",
							["recurring", "confirm"],
							input,
							now,
							stamps,
						),
					);
					const next =
						outcome.ok &&
						(outcome.value as { confirmed: { nextDueAt: string | null } })
							.confirmed.nextDueAt;
					return next
						? { posted: true, nextDueDate: new Date(next) }
						: { posted: false, outcome };
				},
			},
			new Date(item.dueAt),
			new Date(now),
		);
	}
}

/** Reading the verdict closes and funds months and freezes what it values, on the server as here. */
const CLOSING_READ = ["budget", "verdict"];

/** `now`: a time to trust (server-clock.ts). */
export async function doDueWork(
	store: Pick<ProtectedStore, "read" | "write">,
	now: number,
	stamps: Stamps,
): Promise<void> {
	await postDue(store, now, stamps);
	await store.write(await jobAction("close", CLOSING_READ, {}, now, stamps));
}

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
import type { RouteSetting } from "@retrospend/domain/envelope/closed-projects";
import { runCatchUp } from "@retrospend/domain/recurring-post/plan";
import { dayKey } from "@retrospend/domain/time-zone";
import type { HostNotes } from "./durable-part";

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

const postsItself = (item: Item) =>
	item.autoPay && !item.paused && item.amountMode === "fixed";

/** Every missed period of each template that posts by itself, each dated its own due date. Answers when the next one is due; now, when one had more periods than a pass takes. */
async function postDue(
	store: Pick<ProtectedStore, "read" | "write">,
	now: number,
	stamps: Stamps,
): Promise<number> {
	let next = Number.POSITIVE_INFINITY;
	const later = (due: Date) => {
		if (due.getTime() > now) next = Math.min(next, due.getTime());
	};
	for (const item of (await templates(store)).filter(postsItself)) {
		later(new Date(item.dueAt));
		const run = await runCatchUp<Outcome>(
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
					const due =
						outcome.ok &&
						(outcome.value as { confirmed: { nextDueAt: string | null } })
							.confirmed.nextDueAt;
					if (!due) return { posted: false, outcome };
					later(new Date(due));
					return { posted: true, nextDueDate: new Date(due) };
				},
			},
			new Date(item.dueAt),
			new Date(now),
		);
		if (run.stopped === "cap") next = now;
	}
	return next;
}

/**
 * Whether anything that closes a month, funds one or freezes a value may run.
 * What it stores is the last word on that month on every phone, so not while a
 * record cannot be read: the month would be closed without what it says. Once
 * the person gave it up, months go on without it.
 */
export const mayClose = async (
	store: Pick<ProtectedStore, "isUnread">,
): Promise<boolean> => !(await store.isUnread());

/** Where the person's projects counted at the last due work. */
const PROJECTS = "projects";

/**
 * Of a project the person was on at the last look and is not on now, the
 * finished months keep where it counted, before they close. The server does
 * this for an account it can read when somebody is taken off (keepClosesOf);
 * here only the last look knows the setting. It is forgotten once that is stored.
 */
async function keepGoneProjects(
	store: Pick<ProtectedStore, "read" | "write">,
	notes: HostNotes,
	now: number,
	stamps: Stamps,
): Promise<void> {
	const seen = await store.read({ route: ["phone", "projects"], input: {} });
	if (!seen.ok) return;
	const { projects } = seen.value as { projects: RouteSetting[] };
	const isOn = new Set(projects.map((p) => p.projectId));
	const before = JSON.parse((await notes.get(PROJECTS)) ?? "[]");
	const gone = (before as RouteSetting[]).filter((p) => !isOn.has(p.projectId));
	if (gone.length > 0) {
		const route = ["phone", "keepProjects"];
		const input = { projects: gone };
		const kept = await store.write(
			await jobAction("close", route, input, now, stamps),
		);
		if (!kept.ok) return;
	}
	await notes.set(PROJECTS, JSON.stringify(projects));
}

/** Reading the verdict closes and funds months and freezes what it values, on the server as here. */
const CLOSING_READ = ["budget", "verdict"];

/**
 * `now`: the server's time (drive.ts), and only right after a pull: an item is
 * booked at its due day's rate, which a phone that was closed does not have
 * yet. Answers when the next item is due.
 */
export async function doDueWork(
	store: Pick<ProtectedStore, "read" | "write" | "isUnread">,
	notes: HostNotes,
	now: number,
	stamps: Stamps,
): Promise<number> {
	const next = await postDue(store, now, stamps);
	if (await mayClose(store)) {
		await keepGoneProjects(store, notes, now, stamps);
		await store.write(await jobAction("close", CLOSING_READ, {}, now, stamps));
	}
	return next;
}

const monthOf = (at: number, zone: string) =>
	Number(dayKey(new Date(at), zone).slice(0, 7).replace("-", ""));
const YEAR = 100;

/**
 * Freezes the foreign values of what the person just wrote, at the rates the
 * phone shows them in, so they never move once seen. It runs as of the last
 * pull: a month that ended since is closed by the due work after the next one.
 * `now`, the phone's clock, only says how far to look.
 */
export async function freezeShown(
	store: Pick<ProtectedStore, "write" | "isUnread">,
	{ asOf, now, zone }: { asOf: number; now: number; zone: string },
	stamps: Stamps,
): Promise<void> {
	if (!(await mayClose(store))) return;
	const [from, to] = [monthOf(asOf, zone), monthOf(now, zone)];
	const month = to > from && to - from <= YEAR ? to : from;
	await store.write(
		await jobAction("close", CLOSING_READ, { month }, asOf, stamps),
	);
}

/** Whether the calendar month of the last pull is still the one the phone's clock says. */
export const isSameMonth = (a: number, b: number, zone: string): boolean =>
	monthOf(a, zone) === monthOf(b, zone);

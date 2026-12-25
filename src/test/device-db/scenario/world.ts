/** What every part of the parity scenario shares. */
import { addMonths } from "@retrospend/domain/envelope/calendar";
import type { Call } from "../run-route";

// biome-ignore lint/suspicious/noExplicitAny: answers of every shape
type Any = any;

export interface World {
	home: string;
	/** Day the clock stands on. */
	today: string;
	call: Call;
	/** The preview twin, then the write. */
	both(route: string, input: unknown): Promise<Any>;
	/** The preview of taking a write back, then taking it back. */
	undo(group: string, write: Any): Promise<Any>;
	/** A client-made id, the same on both sides. */
	id(n: number): string;
	/** The budget month the clock is in, YYYYMM: a book whose month starts late is still in the one before. */
	month: number;
	/** The month before it: closed. */
	lastMonth: number;
	accounts: Any[];
	/** Open accounts by name: the seed makes them in one instant, so the list's order is by random id. */
	open: Any[];
	categoryIds: string[];
	envelopeIds: string[];
	groupIds: string[];
	bobId: string;
	hiddenProjectId: string;
	/** A person without an account whom this person shares costs with. */
	guestId: string;
	/** Two stored rates to pin. */
	rateIds: string[];
}

const capital = (s: string) => (s[0] as string).toUpperCase() + s.slice(1);

export async function worldOf(
	call: Call,
	refusal: () => string,
	given: Pick<
		World,
		"home" | "today" | "bobId" | "hiddenProjectId" | "guestId" | "rateIds"
	> & {
		envelopeIds: string[];
	},
): Promise<World> {
	const { accounts } = await call("accounts.list");
	const { items } = await call("categories.list", {});
	const month = await call("budget.month", {});
	const block = given.home === "KWD" ? "81" : "80";
	return {
		...given,
		call,
		both: async (route, input) => {
			const [group, name] = route.split(".") as [string, string];
			await call(`${group}.preview${capital(name)}`, input);
			return call(route, input);
		},
		undo: async (group, write) => {
			if (!write?.undo)
				throw new Error(`A ${group} write gave no undo: ${refusal()}`);
			await call(`${group}.previewUndo`, { token: write.undo });
			return call(`${group}.undo`, { token: write.undo });
		},
		// A prefix of its own: the vectors of packages/engine count from 00000000 in the same database.
		id: (n) => `5ce9a210-0000-4000-${block}00-${String(n).padStart(12, "0")}`,
		month: month.month.key,
		lastMonth: addMonths(month.month.key, -1),
		accounts,
		open: accounts
			.filter((a: Any) => !a.closedAt)
			.sort((a: Any, b: Any) => (a.name < b.name ? -1 : 1)),
		categoryIds: items
			.filter((c: Any) => c.kind === "expense")
			.map((c: Any) => c.id),
		groupIds: month.groups.map((g: Any) => g.id),
	};
}

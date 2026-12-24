/**
 * The calls the parity test makes on both sides, in one order: reads over the
 * seeded ledger, then every personal write with its preview and its undo.
 */
import type { Call } from "../run-route";
import { accounts } from "./accounts";
import { budget } from "./budget";
import { categories, settings } from "./categories";
import { expenses, moves, recurring } from "./entries";
import { nextMonth } from "./next-month";
import { plans, rules, setup } from "./plans";
import { reads } from "./reads";
import { worldOf } from "./world";

export interface Given {
	home: string;
	today: string;
	bobId: string;
	hiddenProjectId: string;
	/** A person without an account whom this person shares costs with. */
	guestId: string;
	envelopeIds: string[];
	rateIds: string[];
}

/** Where the scenario keeps every row of a side, to compare them there. */
export const POINTS = [
	/** Its mark is there: no read has revised the month yet. */
	"after a write into a closed month",
	/** Every budget row the scenario made: `dropBook` deletes them. */
	"before the budget goes",
	"at the end",
] as const;
export type Point = (typeof POINTS)[number];

/** What the scenario does beside the routes, each side its own way. */
export interface Hooks {
	keepRows(point: Point): Promise<void>;
	/** The clock stands still between calls; this puts it at another instant. */
	moveClock(to: Date): void;
	/** Deletes the person's budget book and the old budgets a new one would come from, as no route does. */
	dropBook(): Promise<unknown>;
}

export async function scenario(
	call: Call,
	/** What the last calls were refused with, for an error message. */
	refusal: () => string,
	given: Given & Hooks,
): Promise<void> {
	const world = await worldOf(call, refusal, given);
	await reads(world);
	await accounts(world);
	await expenses(world);
	await moves(world);
	await recurring(world);
	await categories(world);
	await settings(world);
	await budget(world);
	await plans(world);
	await rules(world);
	await nextMonth(world, given);
	await setup(world, given);
	await given.keepRows("at the end");
}

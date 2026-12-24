/**
 * The calls the parity test makes on both sides, in one order: reads over the
 * seeded ledger, then every personal write with its preview and its undo.
 */
import type { Call } from "../run-route";
import { accounts } from "./accounts";
import { budget } from "./budget";
import { categories, settings } from "./categories";
import { expenses, moves, recurring } from "./entries";
import { plans, rules, setup } from "./plans";
import { reads } from "./reads";
import { worldOf } from "./world";

export interface Given {
	home: string;
	today: string;
	bobId: string;
	hiddenProjectId: string;
	envelopeIds: string[];
	rateIds: string[];
	/** Deletes the person's budget book and the old budgets a new one would come from, as no route does. */
	dropBook(): Promise<unknown>;
}

export async function scenario(
	call: Call,
	/** What the last calls were refused with, for an error message. */
	refusal: () => string,
	given: Given,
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
	await setup(world, given.dropBook);
}

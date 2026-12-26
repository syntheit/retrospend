import type { RetrospendClient } from "@retrospend/api-client";
import { mount, wait, words, world } from "../../../test/harness";
import { PreviewChanges } from "../read/PreviewChanges";
import { ChangesBlock } from "./ChangesBlock";
import type { PreviewDto } from "./preview";

// A budget figure with nothing on both sides: a budget with a rate missing, or,
// from an older server, no budget at all. Only the first is worth a word.

const blank = (id: string) => ({ id, before: null, after: null });
const diff = {
	changes: [],
	unchanged: [],
	unavailable: [
		blank("budget.notPlannedYet"),
		blank("budget.heldForOthers"),
		blank("netWorth"),
	],
} as unknown as PreviewDto;

/** What the budget route says: its verdict, null without a budget, or no answer. */
function budgetSays(verdict: () => Promise<unknown>) {
	world.api = { budget: { verdict } } as unknown as RetrospendClient;
}

describe.each([
	[
		"the composer",
		() => <ChangesBlock idle="" state={{ status: "ready", diff }} />,
	],
	["a recurring write", () => <PreviewChanges preview={diff} status="ready" />],
])("%s", (_, block) => {
	it("says that a budget with a rate missing could not be checked", async () => {
		budgetSays(async () => ({ style: "EVERY_DOLLAR", poolName: "TO_ASSIGN" }));
		const tree = await mount(block());
		await wait(20);
		expect(words(tree)).toContain(
			"Couldn't check To assign, held for others, net worth.",
		);
	});

	it.each([
		["there is no budget", async () => null],
		[
			"nobody can tell",
			async () => {
				throw new Error("offline");
			},
		],
	])("says nothing of the budget when %s", async (_, verdict) => {
		budgetSays(verdict);
		const tree = await mount(block());
		await wait(20);
		expect(words(tree)).toContain("Couldn't check net worth.");
	});
});

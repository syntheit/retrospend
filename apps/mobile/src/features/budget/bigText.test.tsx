import { PixelRatio, StyleSheet } from "react-native";
import {
	mount,
	type TestNode,
	type Tree,
	words,
	world,
} from "../../../test/harness";
import { EnvelopeRow } from "./EnvelopeRow";
import { PlanSummary } from "./PlanSummary";
import type { BudgetEnvelope, BudgetMonth } from "./source";

// At a big text size the budget's rows cut their words: the "Over by" pill and
// the amount held for others took the room of the sentence beside them. The
// pill goes under the sentence there, and the amount under its words wherever
// both do not fit.
const mockRow: { end?: unknown } = {};
jest.mock("@/ui/List", () => ({
	...jest.requireActual("@/ui/List"),
	ListGroup: ({ children }: { children: unknown }) => children,
	// The end stands beside the row's text; what is asked is what is in the text.
	ListRow: (props: { end?: unknown; sub?: unknown; children?: unknown }) => {
		mockRow.end = props.end;
		return props.children ?? props.sub;
	},
}));
jest.mock("@/ui/SwipeRow", () => ({
	SwipeRow: ({ children }: { children: unknown }) => children,
}));
jest.mock("@/ui/RowMenu", () => ({
	RowMenu: ({ children }: { children: unknown }) => children,
}));
jest.mock("@/ui/Glyph", () => ({ Glyph: () => null }));
jest.mock("@/ui/Avatar", () => ({ AvatarStack: () => null }));
jest.mock("expo-router", () => ({ router: { navigate: () => undefined } }));

const ars = (minor: number) => ({ minor, currency: "ARS" });
const cafe = {
	id: "e-cafe",
	name: "Cafe",
	icon: null,
	color: null,
	kind: "SPENDING",
	assigned: ars(7_000_000),
	spent: ars(12_010_000),
	left: ars(-5_010_000),
	spentBasis: 17_157,
	status: "OVERSPENT",
	target: { kind: "MONTHLY", amount: ars(7_000_000), need: ars(0) },
} as unknown as BudgetEnvelope;

const own = (node: TestNode) =>
	node.children.filter((c) => typeof c === "string").join("");
const textOf = (tree: Tree, part: string) => {
	const found = tree.root.findAll(
		(n) => typeof n.type === "string" && own(n).includes(part),
	)[0];
	if (!found) throw new Error(`not on screen: ${part} in ${words(tree)}`);
	return found;
};

describe("an envelope that went over", () => {
	const row = async (scale: number) => {
		jest.spyOn(PixelRatio, "getFontScale").mockReturnValue(scale);
		return mount(
			<EnvelopeRow
				envelope={cafe}
				kind="open"
				onOpen={() => undefined}
				style="LIMITS"
				wide={false}
			/>,
		);
	};
	afterEach(() => jest.restoreAllMocks());

	it("has its pill beside a sentence of one line", async () => {
		const tree = await row(1);
		expect(mockRow.end).toBeDefined();
		expect(words(tree)).not.toContain("Over by");
		expect(textOf(tree, "a month").props.numberOfLines).toBe(1);
	});

	it("has it under the whole sentence at a big text size", async () => {
		const tree = await row(2);
		expect(mockRow.end).toBeUndefined();
		expect(words(tree)).toMatch(/a month.*Over by/);
		expect(textOf(tree, "a month").props.numberOfLines).toBeUndefined();
	});
});

it("puts the amount held for others under its words where both do not fit", async () => {
	world.api = undefined;
	const tree = await mount(
		<PlanSummary
			data={
				{
					book: { currency: "ARS", style: "LIMITS" },
					toAssign: { poolName: "NOT_PLANNED_YET", amount: ars(0) },
					verdict: { lead: { kind: "LEFT" }, notice: null },
					owed: { people: 3, held: ars(127_524_900) },
				} as unknown as BudgetMonth
			}
			onOpenOwed={() => undefined}
			onUsePlan={null}
		/>,
	);
	const styleOf = (node: TestNode | null) =>
		StyleSheet.flatten(node?.props.style as never) as Record<string, unknown>;
	const parents = (node: TestNode) => {
		const up: TestNode[] = [];
		let at = (node as unknown as { parent: TestNode | null }).parent;
		for (; at; at = (at as unknown as { parent: TestNode | null }).parent)
			up.push(at);
		return up;
	};
	const title = textOf(tree, "Held for others");
	const amount = textOf(tree, "1,275,249");
	const both = parents(amount).find((n) => parents(title).includes(n));
	expect(both).toBeDefined();
	expect(styleOf(both ?? null)).toMatchObject({
		flexDirection: "row",
		flexWrap: "wrap",
	});
	// Whole on its own line: as wide as the row at most, at its end.
	expect(styleOf(amount)).toMatchObject({
		marginLeft: "auto",
		maxWidth: "100%",
	});
});

import { Text } from "react-native";
import { EnvelopeRow } from "./EnvelopeRow";
import type { Tree } from "./harness";
import { LimitForm } from "./LimitForm";
import type { BudgetEnvelope, BudgetMonth } from "./source";

// A Limits envelope whose limit is for this month only has no target: the
// server says it has a limit, and its row and the limit form read it as one.
const renderer = require("react-test-renderer");
const { act, create } = renderer;

jest.mock("@/auth/session", () => require("./harness").sessionMock);
jest.mock("@/data/ids", () => require("./harness").idsMock);
jest.mock("@/ui/Toast", () => require("./harness").toastMock);
jest.mock("@/lib/intl", () => ({ useFormatLocale: () => "en-US" }));
jest.mock("use-intl", () => require("./harness").intlMock);
jest.mock("@/ui/Button", () => require("./harness").buttonMock);
jest.mock("@/ui/Segmented", () => require("./harness").segmentedMock);
jest.mock("@/ui/fontScale", () => ({ useFontScale: () => 1 }));
jest.mock("@/ui/SwipeRow", () => ({
	SwipeRow: ({ children }: { children: unknown }) => children,
}));
jest.mock("@/ui/RowMenu", () => ({
	RowMenu: ({ children }: { children: unknown }) => children,
}));

const ars = (minor: number) => ({ minor, currency: "ARS" });

function envelope(
	assigned: number,
	spent: number,
	extra: Record<string, unknown> = {},
) {
	return {
		id: "e-groceries",
		name: "Groceries",
		icon: null,
		color: null,
		status: "NO_TARGET",
		hasLimit: true,
		assigned: ars(assigned),
		spent: ars(spent),
		spentBasis: 2500,
		left: ars(assigned - spent),
		target: null,
		leftThisWeek: null,
		...extra,
	} as unknown as BudgetEnvelope;
}

/** Every word on screen, in order. */
function words(element: React.ReactElement): string {
	let tree: Tree | undefined;
	act(() => {
		tree = create(element);
	});
	const text = (tree as Tree).root
		.findAll((n) => n.type === Text)
		.map((n) => [n.props.children].flat().join(""))
		.join(" | ");
	act(() => {
		tree?.unmount();
	});
	return text.replace(/\s/g, " ");
}

const row = (e: BudgetEnvelope, kind: "open" | "closed" = "open") =>
	words(
		<EnvelopeRow
			envelope={e}
			kind={kind}
			onOpen={() => {}}
			style="LIMITS"
			wide={false}
		/>,
	);

describe("a month-only limit on the phone", () => {
	it("says it is for this month and shows its Left", () => {
		const text = row(envelope(8_000_000, 3_000_000));
		expect(text).toContain("Only this month");
		expect(text).toContain("50,000");
		expect(text).not.toContain("No limit");
	});

	it("says how far over it is", () => {
		const text = row(envelope(8_000_000, 9_000_000, { status: "OVERSPENT" }));
		expect(text).toContain("Only this month");
		expect(text).toMatch(/Over by \D*10,000/);
	});

	it.each([
		["the server says so, whatever money it holds", false],
		["an older server says nothing", undefined],
	])("says No limit when %s", (_, hasLimit) => {
		const text = row(envelope(1_000_000, 3_000_000, { hasLimit }));
		expect(text).toContain("No limit");
		expect(text).not.toContain("Only this month");
	});

	it("does not say whose month it was once the month is closed", () => {
		const text = row(envelope(8_000_000, 3_000_000), "closed");
		expect(text).not.toMatch(/No limit|Only this month/);
		expect(row(envelope(0, 0, { hasLimit: false }), "closed")).toContain(
			"No limit",
		);
	});

	it.each([
		["over a standing one", { kind: "MONTHLY", amount: ars(5_000_000) }],
		["with no standing one", null],
	])("names this month's limit in the form, %s", (_, target) => {
		const text = words(
			<LimitForm
				data={
					{
						book: { currency: "ARS", style: "LIMITS" },
						month: { key: 202612, state: "OPEN" },
						toAssign: { poolName: "NOT_PLANNED_YET" },
						groups: [],
					} as unknown as BudgetMonth
				}
				envelope={envelope(8_000_000, 3_000_000, { target })}
				month={202612}
				onClose={() => {}}
				onDone={() => {}}
			/>,
		);
		expect(text).toContain("80,000");
		expect(text).not.toMatch(/50,000|No limit/);
	});
});

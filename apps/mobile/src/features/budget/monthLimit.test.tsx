import { Text } from "react-native";
import { EnvelopeOverview } from "./EnvelopeOverview";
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

const row = (
	e: BudgetEnvelope,
	kind: "open" | "closed" = "open",
	wide = false,
) =>
	words(
		<EnvelopeRow
			envelope={e}
			kind={kind}
			onOpen={() => {}}
			style="LIMITS"
			wide={wide}
		/>,
	);

const month = {
	book: { currency: "ARS", style: "LIMITS" },
	month: { key: 202612, state: "OPEN" },
	toAssign: { poolName: "NOT_PLANNED_YET" },
	groups: [],
} as unknown as BudgetMonth;

const sheet = (e: BudgetEnvelope, kind: "open" | "closed" = "open") =>
	words(
		<EnvelopeOverview
			data={month}
			envelope={e}
			kind={kind}
			onMode={() => {}}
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

	it("shows what was spent and no Limit or Left without a limit, on the wide row and in the sheet", () => {
		// 10,000 moved in, 30,000 spent: Left is -20,000.
		const none = envelope(1_000_000, 3_000_000, { hasLimit: false });
		expect(row(none)).not.toMatch(/20,000|30,000/);
		const wide = row(none, "open", true);
		expect(wide).toContain("30,000");
		expect(wide).not.toMatch(/[12]0,000/);
		expect(sheet(none)).toContain("30,000");
		expect(sheet(none)).not.toMatch(/[12]0,000|Left/);
		// With a limit both are there.
		const limited = envelope(8_000_000, 3_000_000);
		expect(row(limited, "open", true)).toMatch(/80,000.*30,000.*50,000/);
		expect(sheet(limited)).toMatch(/80,000.*30,000.*Left.*50,000/);
	});

	it("still says how far over it is when an older server says so", () => {
		const e = envelope(0, 3_000_000, {
			hasLimit: undefined,
			status: "OVERSPENT",
		});
		expect(row(e)).toMatch(/Over by \D*30,000/);
		expect(sheet(e)).toContain("Left");
	});

	it("still shows a closed month's Limit and Left when an older server says nothing", () => {
		const e = envelope(8_000_000, 3_000_000, { hasLimit: undefined });
		expect(row(e, "closed", true)).toMatch(/80,000.*30,000.*50,000/);
		expect(row(e, "closed")).toContain("50,000");
		expect(sheet(e, "closed")).toMatch(/80,000.*Left.*50,000/);
		// One that says there was none is believed.
		const none = envelope(8_000_000, 3_000_000, { hasLimit: false });
		expect(row(none, "closed")).not.toContain("50,000");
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
				data={month}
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

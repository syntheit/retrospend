import {
	DELETED_GUEST_NAME,
	DELETED_USER_NAME,
	shortPersonName,
} from "@retrospend/domain/person-name";
import { ActivityRow } from "./ActivityRow";
import type { ActivityItem } from "./source";

// The names on a finished row: "Lucía paid" for a person, and a deleted
// person's stand-in whole, never "Deleted paid".
const renderer = require("react-test-renderer");
const { act, create } = renderer;

jest.mock("@/theme", () => ({
	useTheme: () => require("@retrospend/tokens/theme").light,
}));
jest.mock("@/ui/fontScale", () => ({ useFontScale: () => 1 }));
jest.mock("@/features/read/faces", () => ({ useFaces: () => () => [] }));
jest.mock("@/features/read/useMoneyText", () => ({
	useMoneyText: () => (m: { minor: number; currency: string }) =>
		`${m.currency} ${m.minor}`,
}));
jest.mock("@/lib/rateFormat", () => ({ useRateFormat: () => ({}) }));
jest.mock("@/lib/rateTypes", () => ({ useRateTypeName: () => String }));
jest.mock("@/ui/Avatar", () => ({ AvatarStack: () => null }));
jest.mock("@/ui/Glyph", () => ({ Glyph: () => null }));
jest.mock("@/ui/List", () => ({
	CategoryTile: () => null,
	ListRow: function ListRow() {
		return null;
	},
}));
jest.mock("@/ui/Money", () => ({ MoneyAmount: () => null }));
jest.mock("@/ui/StatusText", () => ({ StatusText: () => null }));
jest.mock("@/ui/SwipeRow", () => ({ SwipeRow: () => null }));
jest.mock("@/ui/RowMenu", () => ({
	RowMenu: ({ children }: { children: unknown }) => children,
}));
jest.mock("use-intl", () => ({
	useTranslations: () => (key: string, values?: { name?: string }) => {
		const words: Record<string, string> = {
			"row.paid": "{name} paid",
			"row.paymentSent": "Paid {name}",
			"row.paymentReceived": "{name} paid you",
		};
		return (words[key] ?? key).replace("{name}", values?.name ?? "");
	},
}));

/** What a screen reader hears first to last: the title, and who paid. */
function spoken(item: Partial<ActivityItem>): string[] {
	const { ListRow } = require("@/ui/List");
	let tree:
		| { root: { findByType(t: unknown): { props: Record<string, string> } } }
		| undefined;
	act(() => {
		tree = create(
			<ActivityRow
				item={
					{
						id: "x",
						title: "Dinner",
						category: null,
						amount: { minor: 3000, currency: "USD" },
						...item,
					} as ActivityItem
				}
			/>,
		);
	});
	const label = tree?.root.findByType(ListRow).props.accessibilityLabel ?? "";
	return label.split(", ");
}

describe("names on a finished row", () => {
	it.each([
		["Lucía Fernández", "Lucía"],
		[DELETED_GUEST_NAME, DELETED_GUEST_NAME],
		[DELETED_USER_NAME, DELETED_USER_NAME],
	])("%s reads %s", (name, short) => {
		const dinner = spoken({
			kind: "expense",
			payerId: "guest:g",
			people: [
				{ id: "guest:g", name, imageUrl: null, isSelf: false },
				{ id: "user:me", name: "Mia Paz", imageUrl: null, isSelf: true },
			],
		});
		expect(dinner).toContain(`${short} paid`);
		// The server sends a payment's other side short already, by the same rule.
		const counterparty = shortPersonName(name);
		const paid = (direction: "sent" | "received") =>
			spoken({ kind: "payment", payment: { direction, counterparty } })[0];
		expect(paid("sent")).toBe(`Paid ${short}`);
		expect(paid("received")).toBe(`${short} paid you`);
	});
});

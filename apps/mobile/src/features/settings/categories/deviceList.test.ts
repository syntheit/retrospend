import { categoryTone } from "@retrospend/domain/category-tone";
import type { CategoryRow } from "@retrospend/engine";
import { categoriesWithDevice } from "./deviceList";
import type { Category } from "./source";

// The listed rows under the device's view: its fields win, the server's count
// and version stay, a create not sent yet is added, a row only the list holds
// stays, and the order is by name.
const listed = (id: string, name: string, over: Partial<Category> = {}) =>
	({
		id,
		name,
		color: "pink",
		icon: null,
		kind: "expense",
		tone: 9,
		excludeByDefault: false,
		expenseCount: 3,
		version: 4,
		...over,
	}) as Category;
const device = (id: string, name: string, over: Partial<CategoryRow> = {}) =>
	({
		id,
		name,
		color: "pink",
		icon: null,
		kind: "EXPENSE",
		excludeByDefault: false,
		version: 99,
		...over,
	}) as CategoryRow;

describe("categoriesWithDevice", () => {
	it("adds a create not sent yet, with no expenses and the device's version", () => {
		const out = categoriesWithDevice(
			[listed("a", "Food")],
			[device("a", "Food"), device("n", "Gifts", { version: 0 })],
		);
		expect(out.map((c) => c.name)).toEqual(["Food", "Gifts"]);
		expect(out[1]).toMatchObject({
			id: "n",
			expenseCount: 0,
			version: 0,
			kind: "expense",
			tone: categoryTone("pink"),
		});
	});

	it("shows a rename, an icon and the count switch from the device, keeping the server's count and version", () => {
		const [row] = categoriesWithDevice(
			[listed("a", "Gifts")],
			[
				device("a", "Presents", {
					icon: "Gift",
					color: "teal",
					excludeByDefault: true,
					version: 99,
				}),
			],
		);
		expect(row).toMatchObject({
			name: "Presents",
			icon: "Gift",
			color: "teal",
			excludeByDefault: true,
			expenseCount: 3,
			// The version a write is checked against is the server's, never the placeholder.
			version: 4,
		});
		expect(row?.tone).toBe(categoryTone("teal"));
	});

	it("keeps a listed row the device does not hold, keeps the listed name when the device has none, and sorts by name", () => {
		const out = categoriesWithDevice(
			[listed("a", "Zoo"), listed("b", "Bills"), listed("c", "Food")],
			[device("c", ""), device("n", "Art")],
		);
		expect(out.map((c) => c.name)).toEqual(["Art", "Bills", "Food", "Zoo"]);
	});

	it("reads an income category as income", () => {
		const [row] = categoriesWithDevice(
			[],
			[device("i", "Pay", { kind: "INCOME" })],
		);
		expect(row?.kind).toBe("income");
	});

	it("is the listed rows when the device holds nothing", () => {
		const rows = [listed("a", "Food")];
		expect(categoriesWithDevice(rows, [])).toEqual(rows);
	});
});

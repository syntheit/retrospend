import {
	type Category,
	changesOf,
	draftOf,
	draftValid,
	seenOf,
} from "./source";

const food: Category = {
	id: "c1",
	name: "Food",
	color: "emerald",
	icon: null,
	kind: "expense",
	tone: 1,
	excludeByDefault: false,
	expenseCount: 3,
	version: 0,
};

describe("category draft", () => {
	it("starts from the category, or a teal blank for a new one", () => {
		expect(draftOf(food)).toEqual({
			name: "Food",
			color: "emerald",
			icon: null,
			excludeByDefault: false,
		});
		expect(draftOf(null).color).toBe("teal");
	});

	it("needs a name of 1 to 64 characters", () => {
		expect(draftValid({ ...draftOf(null), name: "  " })).toBe(false);
		expect(draftValid({ ...draftOf(null), name: "Rent" })).toBe(true);
		expect(draftValid({ ...draftOf(null), name: "x".repeat(65) })).toBe(false);
		expect(draftValid({ ...draftOf(null), name: " Rent " })).toBe(true);
	});

	it("sends only what changed", () => {
		expect(changesOf(draftOf(food), food)).toEqual({});
		expect(
			changesOf(
				{ ...draftOf(food), name: " Groceries ", icon: "ShoppingBasket" },
				food,
			),
		).toEqual({ name: " Groceries ", icon: "ShoppingBasket" });
	});

	it("keeps the name as typed and sends a rename only when the text differs", () => {
		expect(changesOf({ ...draftOf(food), name: "Food " }, food)).toEqual({
			name: "Food ",
		});
		expect(changesOf({ ...draftOf(food), name: "food" }, food)).toEqual({
			name: "food",
		});
	});

	it("reads the version and name the list showed, and none from an old copy", () => {
		expect(seenOf({ ...food, version: 4 })).toEqual({
			version: 4,
			name: "Food",
		});
		expect(seenOf({ ...food, version: undefined } as never)).toBeNull();
	});
});

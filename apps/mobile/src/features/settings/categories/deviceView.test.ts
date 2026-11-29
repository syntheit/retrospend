import { categoryTone } from "@retrospend/domain/category-tone";
import type { CategoryRow } from "@retrospend/engine";
import type { AckedEntry, OutboxEntry } from "@/data/outbox";
import { categoriesWithDevice, type DeviceView } from "./deviceView";
import type { Category } from "./source";

// The listed rows under the device's view. The device's fields show only where
// the phone holds a write for the row (to send, parked, or acked and not
// pulled) and the store stands on the version the list shows; the version is
// the highest the server is known to have said; a row the list lacks shows
// only for a create the phone holds. Versions by hand: list 4, a toggle acked
// at 5, another device's change at 5.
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
const entry = (
	targetId: string,
	kind: "create" | "update",
	over: Partial<OutboxEntry> = {},
) =>
	({
		clientId: `e-${targetId}-${kind}`,
		entity: "categories",
		kind,
		targetId,
		state: "pending",
		...over,
	}) as OutboxEntry;
const acked = (targetId: string, kind: "create" | "update", version: string) =>
	({
		...entry(targetId, kind),
		ack: { version, pull: 1 },
	}) as unknown as AckedEntry;
const view = (over: Partial<DeviceView> = {}): DeviceView => ({
	overlay: [],
	stored: new Map(),
	open: [],
	acked: [],
	...over,
});

describe("categoriesWithDevice", () => {
	it("shows a pending local rename, icon and count switch on the same base, keeping the server's count and version", () => {
		const [row] = categoriesWithDevice(
			[listed("a", "Gifts")],
			view({
				overlay: [
					device("a", "Presents", {
						icon: "Gift",
						color: "teal",
						excludeByDefault: true,
					}),
				],
				stored: new Map([["a", 4]]),
				open: [entry("a", "update")],
			}),
		);
		expect(row).toMatchObject({
			name: "Presents",
			icon: "Gift",
			color: "teal",
			excludeByDefault: true,
			expenseCount: 3,
			version: 4,
		});
		expect(row?.tone).toBe(categoryTone("teal"));
	});

	it("a parked entry counts as held, and so does one acked and not pulled", () => {
		for (const held of [
			{ open: [entry("a", "update", { state: "conflict" })] },
			{ acked: [acked("a", "update", "5")] },
		]) {
			const [row] = categoriesWithDevice(
				[listed("a", "Gifts")],
				view({
					overlay: [device("a", "Presents")],
					stored: new Map([["a", 4]]),
					...held,
				}),
			);
			expect(row?.name).toBe("Presents");
		}
	});

	it("shows the list's values when another device renamed and toggled it (list 5, the store still 4)", () => {
		const [row] = categoriesWithDevice(
			[listed("a", "Gifts", { version: 5, excludeByDefault: true })],
			view({
				overlay: [device("a", "Presents", { excludeByDefault: false })],
				stored: new Map([["a", 4]]),
				open: [entry("a", "update")],
			}),
		);
		expect(row).toMatchObject({
			name: "Gifts",
			excludeByDefault: true,
			version: 5,
		});
	});

	it("shows the device's switch when the store is newer than the kept list (a pull landed v4, the list is v3), at the store's version", () => {
		const [row] = categoriesWithDevice(
			[listed("a", "Gifts", { version: 3, color: "pink" })],
			view({
				// The web changed the color at v4; the phone's switch rests on that row.
				overlay: [device("a", "Gifts", { color: "teal", excludeByDefault: true })],
				stored: new Map([["a", 4]]),
				open: [entry("a", "update")],
			}),
		);
		expect(row).toMatchObject({
			color: "teal",
			excludeByDefault: true,
			version: 4,
		});
	});

	it("a list with no version is never laid under by the device, whatever the store says", () => {
		const [row] = categoriesWithDevice(
			[listed("a", "Gifts", { version: undefined as never })],
			view({
				overlay: [device("a", "Presents", { excludeByDefault: true })],
				stored: new Map([["a", 4]]),
				open: [entry("a", "update")],
			}),
		);
		expect(row).toMatchObject({ name: "Gifts", excludeByDefault: false });
	});

	it("shows the list's row when the phone holds no write for it, whatever the store says", () => {
		const [row] = categoriesWithDevice(
			[listed("a", "Gifts")],
			view({
				overlay: [device("a", "Presents")],
				stored: new Map([["a", 4]]),
			}),
		);
		expect(row?.name).toBe("Gifts");
	});

	it("never rests on a version older than an ack or the store: the highest the server said", () => {
		const base = { overlay: [], stored: new Map([["a", 4]]) };
		expect(
			categoriesWithDevice(
				[listed("a", "Gifts")],
				view({ ...base, acked: [acked("a", "update", "5")] }),
			)[0]?.version,
		).toBe(5);
		expect(
			categoriesWithDevice(
				[listed("a", "Gifts")],
				view({ ...base, stored: new Map([["a", 6]]) }),
			)[0]?.version,
		).toBe(6);
		// An ack that named no version, or the device's placeholder, moves nothing.
		expect(
			categoriesWithDevice(
				[listed("a", "Gifts")],
				view({
					overlay: [device("a", "Gifts", { version: 99 })],
					stored: new Map([["a", 4]]),
					acked: [{ ...acked("a", "update", "x") }],
					open: [entry("a", "update")],
				}),
			)[0]?.version,
		).toBe(4);
	});

	it("adds a create to send or parked, with no expenses", () => {
		for (const state of ["pending", "conflict"] as const) {
			const out = categoriesWithDevice(
				[listed("a", "Food")],
				view({
					overlay: [device("a", "Food"), device("n", "Gifts", { version: 0 })],
					stored: new Map([["a", 4]]),
					open: [entry("n", "create", { state })],
				}),
			);
			expect(out.map((c) => c.name)).toEqual(["Food", "Gifts"]);
			expect(out[1]).toMatchObject({
				id: "n",
				expenseCount: 0,
				version: 0,
				kind: "expense",
			});
		}
	});

	it("shows a create acked and not pulled yet, with the ack's version", () => {
		const out = categoriesWithDevice(
			[],
			view({
				overlay: [device("n", "Gifts", { version: 0 })],
				acked: [acked("n", "create", "0")],
			}),
		);
		expect(out).toMatchObject([{ id: "n", name: "Gifts", version: 0 }]);
	});

	it("never brings back a row the web deleted: the stale store holds it and the phone holds no create", () => {
		const out = categoriesWithDevice(
			[listed("a", "Food")],
			view({
				overlay: [device("a", "Food"), device("gone", "Old")],
				stored: new Map([
					["a", 4],
					["gone", 2],
				]),
				// Even a finished edit of it does not make it a create.
				acked: [acked("gone", "update", "3")],
			}),
		);
		expect(out.map((c) => c.id)).toEqual(["a"]);
	});

	it("shows nothing for a create the device cannot read the name of", () => {
		const out = categoriesWithDevice(
			[],
			view({
				overlay: [device("n", "")],
				open: [entry("n", "create")],
			}),
		);
		expect(out).toEqual([]);
	});

	it("keeps the listed name when the device has none, and sorts by name", () => {
		const out = categoriesWithDevice(
			[listed("a", "Zoo"), listed("b", "Bills"), listed("c", "Food")],
			view({
				overlay: [device("c", ""), device("n", "Art")],
				stored: new Map([["c", 4]]),
				open: [entry("c", "update"), entry("n", "create")],
			}),
		);
		expect(out.map((c) => c.name)).toEqual(["Art", "Bills", "Food", "Zoo"]);
	});

	it("reads an income category as income", () => {
		const [row] = categoriesWithDevice(
			[],
			view({
				overlay: [device("i", "Pay", { kind: "INCOME" })],
				open: [entry("i", "create")],
			}),
		);
		expect(row?.kind).toBe("income");
	});
});

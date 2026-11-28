import { flushEntries, saveEntry } from "@/features/entry/queue";
import { apiTransport, forgetUndoTokens } from "@/features/entry/send";
import { forgetSent } from "@/features/entry/sentRetain";
import {
	categoryKit,
	GIFTS,
	listedCategory,
	network,
} from "../../../../test/categoryKit";
import {
	disabled,
	lastToast,
	mount,
	press,
	pressAsync,
	type,
	wait,
	words,
	world,
} from "../../../../test/harness";
import { CategorySheet } from "./CategorySheet";
import type { Category } from "./source";

// The category sheet with real presses, under the two switches (the dev flag
// and the server's categoryWrites): both on, Save is booked on the device and
// queued (an edit with the version and name the list showed), offline it waits
// on the phone and Undo takes it back; either off, every write is the API v1
// call it always was. The name is stored as typed and taken by the domain's
// rule: "food" is free beside "Food", "Food " is not.
const mockWrites = jest.fn();
jest.mock("@/data/deviceWrites", () => ({
	deviceWrites: () => mockWrites(),
	deviceFlagOn: () => mockWrites() !== null,
}));
jest.mock("@/ui/Sheet", () => require("../../../../test/native").sheetMock);
jest.mock("@/ui/Button", () => require("../../../../test/native").buttonMock);
jest.mock("@/ui/SwitchRow", () => {
	const { Pressable } = require("react-native");
	return {
		SwitchRow: ({ label, value, onChange }: Record<string, unknown>) => (
			<Pressable
				accessibilityLabel={label as string}
				onPress={() => (onChange as CallableFunction)(!value)}
			/>
		),
	};
});
jest.mock("@/ui/TextField", () => {
	const { Pressable } = require("react-native");
	return {
		FieldLabel: () => null,
		TextField: ({ label, onChangeText }: Record<string, unknown>) => (
			<Pressable
				accessibilityLabel={label as string}
				onChangeText={onChangeText}
			/>
		),
	};
});

const food = listedCategory({ id: "c-food", name: "Food" }) as Category;
const gifts = listedCategory() as Category;

beforeEach(() => {
	mockWrites.mockReset().mockReturnValue(null);
	forgetUndoTokens();
	forgetSent();
});

async function open(category: Category | null, all: Category[] = [food]) {
	const onDone = jest.fn();
	const onClose = jest.fn();
	const tree = await mount(
		<CategorySheet
			all={all}
			category={category}
			onClose={onClose}
			onDone={onDone}
			visible
		/>,
	);
	await wait(50);
	return { tree, onDone, onClose };
}

type Tree = Awaited<ReturnType<typeof open>>["tree"];
const save = (tree: Tree) => pressAsync(tree, "Save");

describe("Add category", () => {
	it("both switches on: booked on the device and sent once under its own id, name as typed", async () => {
		const { categories, writes } = categoryKit(mockWrites);
		const { tree, onClose, onDone } = await open(null);
		type(tree, "Name", " Birthdays ");
		press(tree, "Icon Gift");
		await save(tree);
		const [op] = writes.book.mock.calls[0] as unknown as [
			{ kind: string; body: Record<string, unknown> },
		];
		expect(op.kind).toBe("categoryCreate");
		expect(op.body).toMatchObject({
			name: " Birthdays ",
			color: "teal",
			icon: "Gift",
			excludeByDefault: false,
		});
		expect(categories.create).toHaveBeenCalledTimes(1);
		const [sent, init] = categories.create.mock.calls[0] as unknown as [
			Record<string, unknown>,
			{ context: { idempotencyKey: string } },
		];
		// The category's id is the entry's client id and the idempotency key.
		expect(sent).toMatchObject({ id: op.body.id, name: " Birthdays " });
		expect(init.context.idempotencyKey).toBe(op.body.id);
		expect(onClose).toHaveBeenCalled();
		expect(onDone).toHaveBeenCalled();
		expect(lastToast().message).toBe(" Birthdays  saved");
		expect(lastToast().undo).toBeDefined();
	});

	it("offline: Save waits in the outbox and says so; Undo works once the phone is online, through the server's token", async () => {
		const { categories, outbox } = categoryKit(mockWrites);
		categories.create.mockRejectedValue(network());
		const { tree } = await open(null);
		type(tree, "Name", "Gifts");
		await save(tree);
		const [entry] = await outbox.all();
		expect(entry).toMatchObject({
			entity: "categories",
			kind: "create",
			// Sent once and not answered: it goes again when the phone is online.
			state: "failed",
			payload: { name: "Gifts" },
		});
		expect(lastToast().message).toBe(
			"Saved Gifts on this phone. It syncs when you're online.",
		);
		const { undo } = lastToast();
		// Offline, the send may be on the server: it is never deleted on a guess.
		await undo?.onUndo();
		expect(lastToast().message).toBe("Couldn't undo. Try again from Activity.");
		expect((await outbox.all()).length).toBe(1);
		categories.create.mockResolvedValue({ undo: "tok-late", version: 0 });
		await undo?.onUndo();
		expect(categories.undo).toHaveBeenCalledWith(
			expect.objectContaining({ token: "tok-late" }),
			expect.anything(),
		);
		expect(lastToast().message).toBe("Undone");
	});

	it.each([
		["the dev flag off", { dev: false, server: true }],
		["the server's flag off", { dev: true, server: false }],
	])(
		"%s: today's API v1 create, nothing booked or queued",
		async (_n, flags) => {
			const { categories, writes, outbox } = categoryKit(mockWrites, flags);
			const { tree, onClose } = await open(null);
			type(tree, "Name", "Gifts");
			await save(tree);
			expect(writes.book).not.toHaveBeenCalled();
			expect(categories.create).toHaveBeenCalledTimes(1);
			const [sent, init] = categories.create.mock.calls[0] as unknown as [
				Record<string, unknown>,
				{ context: { idempotencyKey: string } },
			];
			expect(sent).toEqual({
				name: "Gifts",
				color: "teal",
				excludeByDefault: false,
			});
			expect(init.context.idempotencyKey).toBeDefined();
			expect(await outbox.all()).toEqual([]);
			expect(lastToast()).toEqual({ message: "Gifts saved" });
			expect(onClose).toHaveBeenCalled();
		},
	);

	it("asks the server afresh on each opening: the cache never decides over its answer", async () => {
		const { categories, platform } = categoryKit(mockWrites, { server: true });
		const first = await open(null);
		type(first.tree, "Name", "Gifts");
		await save(first.tree);
		expect(categories.create.mock.calls[0]?.[0]).toHaveProperty("id");
		// The server now says no; the cache still holds yes.
		platform.serverInfo.mockResolvedValue({
			features: { categoryWrites: false },
		});
		const second = await open(null);
		type(second.tree, "Name", "Trips");
		await save(second.tree);
		expect(categories.create.mock.calls[1]?.[0]).not.toHaveProperty("id");
	});
});

describe("offline: a new category and an expense filed in it", () => {
	it("the expense queues behind the category, and one flush sends the category first", async () => {
		const { categories, writes, outbox } = categoryKit(mockWrites);
		categories.create.mockRejectedValue(network());
		// The device names the category's unsent entries, as the engine does.
		const unsent = async (id: unknown) =>
			(await outbox.all())
				.filter((e) => e.entity === "categories" && e.targetId === id)
				.map((e) => e.clientId);
		writes.chainOnCategory.mockImplementation(unsent);
		writes.book.mockImplementation(async (op: unknown) => {
			const { categoryId } = (op as { body: { categoryId?: string } }).body;
			return {
				bookedAt: 1,
				changes: [],
				changed: [],
				base: null,
				chainOn: categoryId ? await unsent(categoryId) : [],
			} as never;
		});
		const { tree } = await open(null);
		type(tree, "Name", "Gifts");
		await save(tree);
		const [made] = await outbox.all();
		const id = made?.targetId as string;
		const expenses = {
			create: jest.fn(async (..._a: unknown[]) => ({
				undo: "tok-expense",
				version: 0,
			})),
		};
		const api = Object.assign(world.api as object, { expenses });
		await saveEntry({
			outbox,
			api: api as never,
			transport: apiTransport(api as never),
			waitMs: 0,
			write: {
				entity: "expenses",
				label: "Gift",
				body: {
					id: "9d0a0f4e-3f1b-4d3b-8e3e-5b3b9a4b7a77",
					title: "Gift",
					amount: "20",
					currency: "USD",
					date: "2026-11-10",
					categoryId: id,
				},
			},
		});
		const entries = await outbox.all();
		expect(entries.map((e) => e.entity)).toEqual(["categories", "expenses"]);
		expect(entries[1]?.chainOn).toEqual([made?.clientId]);
		categories.create.mockResolvedValue({ undo: "tok", version: 0 });
		await flushEntries(outbox, api as never, apiTransport(api as never));
		expect(categories.create.mock.invocationCallOrder.at(-1)).toBeLessThan(
			expenses.create.mock.invocationCallOrder[0] as number,
		);
		expect(await outbox.all()).toEqual([]);
	});
});

describe("Edit category", () => {
	it("a rename is based on the version and name the list showed, and sends the name as typed", async () => {
		const { categories, writes } = categoryKit(mockWrites, {
			deviceVersion: 99,
		});
		const { tree } = await open(gifts);
		type(tree, "Name", "Presents ");
		await save(tree);
		const [op] = writes.book.mock.calls[0] as unknown as [
			{ kind: string; body: Record<string, unknown> },
		];
		expect(op).toEqual({
			kind: "categoryUpdate",
			body: { id: GIFTS, name: "Presents " },
		});
		// The list's version (4), never the device's own (99).
		expect(categories.update).toHaveBeenCalledWith(
			{ id: GIFTS, name: "Presents ", expectedVersion: 4 },
			expect.anything(),
		);
		const sent = categories.update.mock.calls[0]?.[0] as Record<
			string,
			unknown
		>;
		expect(sent).not.toHaveProperty("title");
		expect(lastToast().message).toBe("Presents  saved");
	});

	it("an icon edit names the icon alone: no name, so no rename of another device's work", async () => {
		const { categories } = categoryKit(mockWrites);
		const { tree } = await open(gifts);
		press(tree, "Icon Gift");
		await save(tree);
		expect(categories.update).toHaveBeenCalledWith(
			{ id: GIFTS, icon: "Gift", expectedVersion: 4 },
			expect.anything(),
		);
	});

	it("the count switch names excludeByDefault alone", async () => {
		const { categories } = categoryKit(mockWrites);
		const { tree } = await open(gifts);
		press(tree, "Leave out of totals by default");
		await save(tree);
		expect(categories.update).toHaveBeenCalledWith(
			{ id: GIFTS, excludeByDefault: true, expectedVersion: 4 },
			expect.anything(),
		);
	});

	it("a list with no version (an old copy) books the device's own version, never a guess of the sheet's", async () => {
		const { categories } = categoryKit(mockWrites, { deviceVersion: 6 });
		const old = { ...gifts, version: undefined } as unknown as Category;
		const { tree } = await open(old);
		press(tree, "Icon Gift");
		await save(tree);
		expect(categories.update).toHaveBeenCalledWith(
			{ id: GIFTS, icon: "Gift", expectedVersion: 6 },
			expect.anything(),
		);
	});

	it("offline: queued with the version, and the name kept for Sync issues only", async () => {
		const { categories, outbox } = categoryKit(mockWrites);
		categories.update.mockRejectedValue(network());
		const { tree } = await open(gifts);
		press(tree, "Icon Gift");
		await save(tree);
		const [entry] = await outbox.all();
		expect(entry).toMatchObject({
			entity: "categories",
			kind: "update",
			targetId: GIFTS,
			baseVersion: "4",
			payload: { id: GIFTS, icon: "Gift", title: "Gifts" },
		});
		expect(JSON.stringify(entry?.device)).not.toContain("Gifts");
	});

	it.each([
		["the dev flag off", { dev: false, server: true }],
		["the server's flag off", { dev: true, server: false }],
	])(
		"%s: today's API v1 update, only what changed, no version",
		async (_n, flags) => {
			const { categories, writes, outbox } = categoryKit(mockWrites, flags);
			const { tree } = await open(gifts);
			type(tree, "Name", "Presents");
			press(tree, "Icon Gift");
			await save(tree);
			expect(writes.book).not.toHaveBeenCalled();
			expect(categories.update).toHaveBeenCalledWith(
				{ id: GIFTS, name: "Presents", icon: "Gift" },
				expect.anything(),
			);
			expect(await outbox.all()).toEqual([]);
			expect(lastToast()).toEqual({ message: "Presents saved" });
		},
	);

	it("a send in flight now: the sheet stays open with its draft and says so, and Save works once the send ends", async () => {
		const { categories, outbox } = categoryKit(mockWrites);
		categories.update.mockRejectedValue(network());
		const { tree, onClose, onDone } = await open(gifts);
		await outbox.enqueue({
			clientId: "earlier",
			entity: "categories",
			kind: "update",
			targetId: GIFTS,
			baseVersion: "4",
			payload: { id: GIFTS, color: "red" },
		});
		await outbox.markSending("earlier");
		press(tree, "Icon Gift");
		await save(tree);
		expect(words(tree)).toContain(
			"Gifts is still sending. Try again in a moment.",
		);
		expect(onClose).not.toHaveBeenCalled();
		expect(onDone).not.toHaveBeenCalled();
		expect(world.toast.show).not.toHaveBeenCalled();
		expect(categories.update).not.toHaveBeenCalled();
		expect(await outbox.all()).toHaveLength(1);
		// The draft is where it was: Save is still on, and the next press goes through.
		expect(disabled(tree, "Save")).toBe(false);
		await outbox.markFailed("earlier", "offline");
		await save(tree);
		expect(onClose).toHaveBeenCalled();
		expect((await outbox.all()).map((e) => e.baseVersion)).toEqual([
			"4",
			{ after: "earlier" },
		]);
	});

	it("a parked write to it: the sheet stays open and says to fix it first", async () => {
		const { outbox } = categoryKit(mockWrites);
		const { tree, onClose } = await open(gifts);
		await outbox.enqueue({
			clientId: "earlier",
			entity: "categories",
			kind: "update",
			targetId: GIFTS,
			baseVersion: "4",
			payload: { id: GIFTS, color: "red" },
		});
		await outbox.markConflict("earlier", "conflict");
		press(tree, "Icon Gift");
		await save(tree);
		expect(words(tree)).toContain("Fix Gifts under Couldn't sync first.");
		expect(onClose).not.toHaveBeenCalled();
	});

	it("offline, a second Save of the same category queues behind the first and closes", async () => {
		const { categories, outbox } = categoryKit(mockWrites);
		categories.update.mockRejectedValue(network());
		const first = await open(gifts);
		press(first.tree, "Icon Gift");
		await save(first.tree);
		expect(first.onClose).toHaveBeenCalled();
		const second = await open(gifts);
		press(second.tree, "Leave out of totals by default");
		await save(second.tree);
		expect(second.onClose).toHaveBeenCalled();
		const [one, two] = await outbox.all();
		expect(two?.baseVersion).toEqual({ after: one?.clientId });
	});

	it("Save is off until something changed", async () => {
		categoryKit(mockWrites);
		const { tree } = await open(gifts);
		expect(disabled(tree, "Save")).toBe(true);
		press(tree, "Icon Gift");
		expect(disabled(tree, "Save")).toBe(false);
	});
});

describe("a refusal of the device is said, never written online", () => {
	it("offline, a name an unsent create holds: inline name taken, no network call, the sheet stays", async () => {
		const { categories, writes, outbox } = categoryKit(mockWrites);
		categories.create.mockRejectedValue(network());
		writes.book.mockResolvedValue(null as never);
		writes.categoryRefusal.mockResolvedValue("name_taken");
		const { tree, onClose } = await open(null);
		type(tree, "Name", "Gifts");
		await save(tree);
		expect(writes.categoryRefusal).toHaveBeenCalledWith({
			kind: "categoryCreate",
			body: expect.objectContaining({ name: "Gifts" }),
		});
		expect(categories.create).not.toHaveBeenCalled();
		expect(await outbox.all()).toEqual([]);
		expect(onClose).not.toHaveBeenCalled();
		expect(words(tree)).toContain(
			"You already have a category with this name.",
		);
		expect(disabled(tree, "Save")).toBe(true);
		// The same name in other spacing is the same name; case makes another.
		type(tree, "Name", "Gifts ");
		expect(disabled(tree, "Save")).toBe(true);
		type(tree, "Name", "gifts");
		expect(disabled(tree, "Save")).toBe(false);
		expect(words(tree)).not.toContain("already have a category");
	});

	it("an edit of a category with no version says Sync first and writes nothing", async () => {
		const { categories, writes } = categoryKit(mockWrites);
		writes.book.mockResolvedValue(null as never);
		writes.categoryRefusal.mockResolvedValue("sync_first");
		const { tree, onClose } = await open(gifts);
		press(tree, "Icon Gift");
		await save(tree);
		expect(categories.update).not.toHaveBeenCalled();
		expect(onClose).not.toHaveBeenCalled();
		expect(words(tree)).toContain(
			"Couldn't read Gifts. Try again in a moment.",
		);
	});

	it("a taken id is a new id on the next press, with the save error", async () => {
		const { categories, writes } = categoryKit(mockWrites);
		writes.book.mockResolvedValue(null as never);
		writes.categoryRefusal.mockResolvedValue("id_taken");
		const { tree } = await open(null);
		type(tree, "Name", "Gifts");
		await save(tree);
		await save(tree);
		const ids = writes.categoryRefusal.mock.calls.map(
			([op]) => (op as { body: { id: string } }).body.id,
		);
		expect(new Set(ids).size).toBe(2);
		expect(categories.create).not.toHaveBeenCalled();
		expect(words(tree)).toContain("Couldn't save. Try again.");
	});

	it("a device that cannot book it and has no reason leaves it to the server: online", async () => {
		const { categories, writes } = categoryKit(mockWrites);
		writes.book.mockResolvedValue(null as never);
		const { tree } = await open(null);
		type(tree, "Name", "Gifts");
		await save(tree);
		expect(categories.create).toHaveBeenCalledTimes(1);
	});

	it("a name the device's own list holds is refused before Save, in any spacing", async () => {
		categoryKit(mockWrites);
		const unsent = listedCategory({
			id: "c-unsent",
			name: "Gifts",
		}) as Category;
		const { tree } = await open(null, [food, unsent]);
		type(tree, "Name", "Gifts");
		expect(disabled(tree, "Save")).toBe(true);
		type(tree, "Name", "Gifts ");
		expect(disabled(tree, "Save")).toBe(true);
		type(tree, "Name", "gifts");
		expect(disabled(tree, "Save")).toBe(false);
	});
});

describe("the name rule", () => {
	it("allows food beside Food: case counts", async () => {
		categoryKit(mockWrites);
		const { tree } = await open(null);
		type(tree, "Name", "food");
		expect(disabled(tree, "Save")).toBe(false);
		expect(words(tree)).not.toContain("already have a category");
	});

	it("refuses Food with a trailing space, and says so", async () => {
		categoryKit(mockWrites);
		const { tree } = await open(null);
		type(tree, "Name", "Food ");
		expect(disabled(tree, "Save")).toBe(true);
		expect(words(tree)).toContain(
			"You already have a category with this name.",
		);
		type(tree, "Name", "  Food");
		expect(disabled(tree, "Save")).toBe(true);
	});

	it("refuses spaces alone and more than 64 characters", async () => {
		categoryKit(mockWrites);
		const { tree } = await open(null);
		type(tree, "Name", "   ");
		expect(disabled(tree, "Save")).toBe(true);
		type(tree, "Name", "x".repeat(65));
		expect(disabled(tree, "Save")).toBe(true);
		type(tree, "Name", "x".repeat(64));
		expect(disabled(tree, "Save")).toBe(false);
	});

	it("an edit may keep its own name in other spacing, and may take food beside Food", async () => {
		categoryKit(mockWrites);
		const { tree } = await open(food, [food, gifts]);
		type(tree, "Name", "Food ");
		expect(disabled(tree, "Save")).toBe(false);
		const other = await open(gifts, [food, gifts]);
		type(other.tree, "Name", "food");
		expect(disabled(other.tree, "Save")).toBe(false);
		type(other.tree, "Name", "Food");
		expect(disabled(other.tree, "Save")).toBe(true);
	});
});

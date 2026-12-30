import { createOutbox } from "@/data/outbox";
import { PARKED_CATEGORY } from "@/data/outbox-chain";
import { createMemoryStore, ValueDamaged } from "@/data/store";
import { categoryKit, GIFTS } from "../../../test/categoryKit";
import {
	flush,
	lastToast,
	mount,
	pressAsync,
	type,
	words,
} from "../../../test/harness";
import { flushEntries } from "./queue";
import { SyncIssues } from "./SyncIssues";
import { apiTransport, forgetNotFound, forgetUndoTokens } from "./send";
import { forgetSent } from "./sentRetain";

// What Couldn't sync shows for a person's queued category writes: the real
// sender classifies the server's answer, the real outbox parks it, the real
// list reads it back. A name taken offers a new name (the same write under
// it, back in line); a category another device changed reads "Changed on
// another device" with Try again; a write waiting for its category (which is
// parked) reads that, with Discard only.
const mockWrites = jest.fn();
jest.mock("@/data/deviceWrites", () => ({ deviceWrites: () => mockWrites() }));
jest.mock("@/ui/alert", () => ({ showAlert: jest.fn() }));
jest.mock("@/ui/TextField", () => {
	const { Pressable } = require("react-native");
	return {
		FieldLabel: () => null,
		TextField: ({
			label,
			onChangeText,
			invalid,
			maxLength,
		}: Record<string, unknown>) => (
			<Pressable
				accessibilityLabel={label as string}
				invalid={invalid}
				maxLength={maxLength}
				onChangeText={onChangeText}
			/>
		),
	};
});

const LUNCH = "8b3f3e30-7d20-4b7e-9e55-2c6c3e2bac33";
const problem = (status: number, code: string) =>
	Object.assign(new Error(code), { status, code });

beforeEach(() => {
	mockWrites.mockReset().mockReturnValue(null);
	forgetUndoTokens();
	forgetSent();
	forgetNotFound(GIFTS);
});

const send = (kit: ReturnType<typeof categoryKit>) =>
	flushEntries(
		kit.outbox,
		world().api as never,
		apiTransport(world().api as never),
	);
// The harness's world, read lazily (it is reset before each test).
function world() {
	return require("../../../test/harness").world;
}

const buttons = (tree: Awaited<ReturnType<typeof mount>>) => [
	...new Set(
		tree.root
			.findAll(
				(n) =>
					n.props.accessibilityRole === "button" &&
					typeof n.props.accessibilityLabel === "string",
			)
			.map((b) => b.props.accessibilityLabel as string),
	),
];

describe("an entry whose saved value cannot be read", () => {
	it("is listed with Discard only, and Discard takes it off", async () => {
		const store = createMemoryStore();
		const outbox = createOutbox(store, "s");
		await store.set("outbox:s:0000000001:a", "{half");
		categoryKit(mockWrites);
		world().local = { ...world().local, outbox };
		const tree = await mount(<SyncIssues padded />);
		expect(words(tree)).toContain("Unreadable change");
		expect(buttons(tree)).toEqual(["Discard, Unreadable change"]);
		await pressAsync(tree, "Discard, Unreadable change");
		await flush();
		expect(await store.keys("outbox:")).toEqual([]);
		expect(words(tree)).not.toContain("Unreadable change");
	});
});

describe("an entry whose row cannot be written", () => {
	it.each([
		["a send that cannot be counted never leaves", false],
		["an answer that cannot be noted is not called unsent", true],
	])("is listed with Discard only: %s", async (_name, sent) => {
		const store = createMemoryStore();
		let stuck = false;
		const outbox = createOutbox(
			{
				...store,
				commit: async (entries) => {
					// The ack takes the entry out; counting the send writes it.
					const [key, value] = [...entries].at(-1) ?? [""];
					const out = value === null || key.startsWith("discarded:");
					if (stuck && out === sent) throw new ValueDamaged(key);
					await store.commit(entries);
				},
			},
			"s",
		);
		const kit = categoryKit(mockWrites);
		world().local = { ...world().local, outbox };
		await outbox.enqueue({
			clientId: GIFTS,
			entity: "categories",
			kind: "create",
			targetId: GIFTS,
			baseVersion: null,
			payload: { id: GIFTS, name: "Gifts", color: "pink" },
		});
		stuck = true;
		await send({ ...kit, outbox });
		expect(kit.categories.create).toHaveBeenCalledTimes(sent ? 1 : 0);
		const tree = await mount(<SyncIssues padded />);
		expect(words(tree)).toContain("Gifts");
		const unsent = "Still can't send it. Try again later.";
		if (sent) {
			expect(words(tree)).toContain("This may have been saved.");
			expect(words(tree)).not.toContain(unsent);
		} else expect(words(tree)).toContain(unsent);
		expect(buttons(tree)).toEqual(["Discard, Gifts"]);
	});
});

describe("a category the server refused for its name", () => {
	async function parkedCreate() {
		const kit = categoryKit(mockWrites);
		await kit.outbox.enqueue({
			clientId: GIFTS,
			entity: "categories",
			kind: "create",
			targetId: GIFTS,
			baseVersion: null,
			payload: { id: GIFTS, name: "Gifts", color: "pink" },
		});
		kit.categories.create.mockRejectedValueOnce(problem(409, "conflict"));
		await send(kit);
		return { kit, tree: await mount(<SyncIssues padded />) };
	}

	it("is named by the name, says it is taken, and offers a new name with Rename, Try again and Discard", async () => {
		const { tree } = await parkedCreate();
		expect(words(tree)).toContain("Gifts");
		expect(words(tree)).toContain(
			"You already have a category with this name.",
		);
		expect(buttons(tree)).toEqual([
			"Rename, Gifts",
			"Try again, Gifts",
			"Discard, Gifts",
		]);
	});

	it("Rename is off for the same name, however spaced, and for a blank one", async () => {
		const { tree } = await parkedCreate();
		const off = () =>
			tree.root
				.findAll((n) => n.props.accessibilityLabel === "Rename, Gifts")
				.map(
					(n) =>
						(n.props.accessibilityState as { disabled?: boolean } | undefined)
							?.disabled,
				)
				.find((d) => d !== undefined);
		expect(off()).toBe(true);
		type(tree, "Name", "Gifts ");
		expect(off()).toBe(true);
		type(tree, "Name", "   ");
		expect(off()).toBe(true);
		type(tree, "Name", "gifts");
		expect(off()).toBe(false);
	});

	it("the field is invalid with the taken note while the name is the refused one, and limited to the schema's length", async () => {
		const { tree } = await parkedCreate();
		const field = () =>
			tree.root.findAll(
				(n) => n.props.accessibilityLabel === "Name" && "invalid" in n.props,
			)[0];
		const taken = "You already have a category with this name.";
		expect(field()?.props.invalid).toBe(true);
		expect(field()?.props.maxLength).toBe(64);
		expect(words(tree)).toContain(taken);
		type(tree, "Name", "Presents");
		expect(field()?.props.invalid).toBe(false);
		expect(words(tree)).not.toContain(taken);
	});

	it("Rename sends the same category under the new name, as typed, and the row goes", async () => {
		const { kit, tree } = await parkedCreate();
		type(tree, "Name", "Presents ");
		await pressAsync(tree, "Rename, Gifts");
		await flush();
		expect(kit.categories.create).toHaveBeenCalledTimes(2);
		expect(kit.categories.create.mock.calls[1]?.[0]).toMatchObject({
			id: GIFTS,
			name: "Presents ",
		});
		expect(await kit.outbox.all()).toEqual([]);
		expect(words(tree)).not.toContain("Couldn't sync");
	});

	it("a name the device holds too is refused with the taken sentence and nothing changes", async () => {
		const { kit, tree } = await parkedCreate();
		kit.writes.book.mockResolvedValue(null as never);
		type(tree, "Name", "Food");
		await pressAsync(tree, "Rename, Gifts");
		expect(lastToast().message).toBe(
			"You already have a category with this name.",
		);
		expect(kit.categories.create).toHaveBeenCalledTimes(1);
		expect((await kit.outbox.all())[0]?.state).toBe("conflict");
	});
});

describe("other rows of a category", () => {
	it("an edit that met another device's change reads Changed on another device, with no new name field", async () => {
		const kit = categoryKit(mockWrites);
		await kit.outbox.enqueue({
			clientId: "k-edit",
			entity: "categories",
			kind: "update",
			targetId: GIFTS,
			baseVersion: "4",
			payload: { id: GIFTS, icon: "Gift", title: "Gifts" },
		});
		kit.categories.update.mockRejectedValueOnce(
			problem(409, "category_changed"),
		);
		await send(kit);
		const tree = await mount(<SyncIssues padded />);
		expect(words(tree)).toContain("Changed on another device");
		expect(buttons(tree)).toEqual(["Try again, Gifts", "Discard, Gifts"]);
		expect(
			tree.root.findAll((n) => n.props.accessibilityLabel === "Name"),
		).toEqual([]);
	});

	it("an expense waiting for its category, which is parked, says so and has Discard only", async () => {
		const kit = categoryKit(mockWrites);
		await kit.outbox.enqueue({
			clientId: LUNCH,
			entity: "expenses",
			kind: "create",
			targetId: LUNCH,
			baseVersion: null,
			payload: { id: LUNCH, title: "Lunch", categoryId: GIFTS },
			chainOn: [GIFTS],
		});
		await kit.outbox.markConflict(LUNCH, PARKED_CATEGORY);
		const tree = await mount(<SyncIssues padded />);
		expect(words(tree)).toContain(
			"Waiting for its category, which didn't sync.",
		);
		expect(buttons(tree)).toEqual(["Discard, Lunch"]);
	});
});

import { accountScope } from "@/data/scope";
import {
	type ProtectionLifecycle,
	ProtectionLifecycleContext,
	type TurnResult,
	type WithoutPreview,
} from "@/protection/lifecycle-context";
import { protectionState } from "@/protection/state";
import {
	act,
	flush,
	mount,
	type Tree,
	type,
	words,
	world,
} from "../../../../test/harness";
import { RunSheet } from "./RunSheet";
import { protectionRun } from "./run";

// Turning off without the lost records: what the person reads, in which order,
// and what is handed over once they said yes. The rows and the commit are
// tested over the real routes (src/test/device-server).

jest.mock("@/ui/Sheet", () => require("../../../../test/native").sheetMock);
jest.mock("@/ui/Button", () => require("../../../../test/native").buttonMock);
jest.mock("@/ui/Glyph", () => ({ Glyph: () => null }));
jest.mock("@/ui/LoadingIndicator", () => ({ LoadingIndicator: () => null }));
jest.mock("@/features/feedback/runtime", () => ({
	getErrorLog: () => ({ keepStop: async () => undefined }),
}));
jest.mock("@/crypto/native", () => ({ getPrimitives: jest.fn() }));
jest.mock("@/lib/secure-store", () => ({
	secureStore: {
		getItemAsync: async () => null,
		setItemAsync: async () => undefined,
	},
}));
jest.mock("@/protection/key-holder", () => ({
	keyHolderFor: () => ({ unlock: async () => undefined }),
}));
jest.mock("expo-sharing", () => ({
	isAvailableAsync: async () => true,
	shareAsync: async () => undefined,
}));
/** What the person answers an alert with. */
let mockAnswer = "Export";
jest.mock("@/ui/alert", () => ({
	showAlert: (
		_t: string,
		_b: string,
		buttons: { text: string; onPress?: () => void }[],
	) => {
		const button = buttons.find(({ text }) => text === mockAnswer);
		if (!button) throw new Error(`no ${mockAnswer}`);
		button.onPress?.();
	},
}));

const PREVIEW: WithoutPreview = {
	digest: "seen",
	lost: 2,
	isUnsure: false,
	along: 3,
	older: 1,
	losesBudget: true,
	losesSettings: true,
	knowsPeriod: true,
	diff: {
		changes: [
			{
				id: "spent",
				currency: "ARS",
				before: { minor: 90_000, currency: "ARS" },
				after: { minor: 70_000, currency: "ARS" },
				delta: { minor: -20_000, currency: "ARS" },
				figureAfter: [{ minor: 70_000, currency: "ARS" }],
			},
		],
		unchanged: [
			{ id: "netWorth", lines: [{ minor: 209_000_000, currency: "ARS" }] },
		],
		unavailable: [],
	},
};
const turnOff = jest.fn();
const previewWithout = jest.fn();
const turnOffWithout = jest.fn();
const exportData = jest.fn();
const lifecycle = {
	turnOff,
	previewWithout,
	turnOffWithout,
	exportData,
	turnOn: jest.fn(),
	unsettled: async () => null,
} as unknown as ProtectionLifecycle;

let accounts = 0;
let scope: string;
beforeEach(async () => {
	jest.clearAllMocks();
	mockAnswer = "Export";
	previewWithout.mockResolvedValue({ ok: true, preview: PREVIEW });
	turnOffWithout.mockResolvedValue({ ok: true });
	exportData.mockResolvedValue({ uri: "file:///copy.zip" });
	world.me.id = `me${++accounts}`;
	scope = accountScope("https://example.test", world.me.id);
	await protectionState.learn(scope, { protection: "ON" });
	protectionRun.keepOnly(scope);
	const me = async () => ({ id: world.me.id, protection: "ON" });
	world.api = { protection: {}, platform: { me } } as never;
});
const sheet = () =>
	mount(
		<ProtectionLifecycleContext.Provider value={lifecycle}>
			<RunSheet />
		</ProtectionLifecycleContext.Provider>,
	);
const button = (tree: Tree, label: string) =>
	tree.root.findAll(
		(n) => n.props.accessibilityLabel === label && "onPress" in n.props,
	)[0];
const press = async (tree: Tree, label: string) => {
	const onPress = button(tree, label)?.props.onPress as
		| (() => void)
		| undefined;
	if (!onPress) throw new Error(`no button ${label}`);
	await act(async () => onPress());
	await flush();
};
const passwordIn = (tree: Tree) =>
	tree.root.findAll((n) => n.props.accessibilityLabel === "Your password")
		.length;
/** An ordinary turn-off that ended like this. */
async function refused(result: Extract<TurnResult, { ok: false }>) {
	turnOff.mockResolvedValue(result);
	protectionRun.show(scope, "off");
	const tree = await sheet();
	type(tree, "Your password", "right horse");
	await press(tree, "Turn off");
	return tree;
}
const lost = () =>
	refused({ ok: false, reason: "records_lost", without: true });
const atChanges = async () => {
	const tree = await lost();
	await press(tree, "Continue without them");
	return tree;
};

it("offers it only where nothing can be settled any more, after the other phones", async () => {
	const settleable = await refused({ ok: false, reason: "sync_issues" });
	expect(words(settleable)).toContain("Settle your sync issues first.");
	expect(button(settleable, "Continue without them")).toBeUndefined();

	const tree = await lost();
	expect(words(tree)).toContain(
		"Open Retrospend on your other phones first. They may still have these records.",
	);
	expect(words(tree)).not.toContain("Update Retrospend");
	expect(previewWithout).not.toHaveBeenCalled();
	await press(tree, "Try again");
	expect(protectionRun.get(scope)).toEqual({
		phase: "confirm",
		direction: "off",
	});
});

it("makes trying again the primary action, at the end", async () => {
	const button = jest.spyOn(
		require("../../../../test/native").buttonMock,
		"Button",
	);
	await lost();
	const drawn = button.mock.calls.slice(-2).map(([props]) => {
		const { label, variant } = props as { label: string; variant: string };
		return [label, variant];
	});
	expect(drawn).toEqual([
		["Continue without them", "outlined"],
		["Try again", "filled"],
	]);
	button.mockRestore();
});

it("offers it also when the server holds a record back, and not the export alone", async () => {
	const tree = await refused({
		ok: false,
		reason: "server_incomplete",
		without: true,
	});
	expect(words(tree)).toContain("Some records can't be opened.");
	expect(words(tree)).not.toContain("nothing was deleted");
	expect(button(tree, "Export your data")).toBeUndefined();
	await press(tree, "Continue without them");
	expect(words(tree)).toContain("2 records are lost.");
});

it("asks to update this phone first when a newer app may have made the record", async () => {
	const tree = await refused({
		ok: false,
		reason: "app_update",
		without: true,
	});
	expect(words(tree)).toContain("Update Retrospend on this phone first.");
	expect(button(tree, "Continue without them")).toBeDefined();
});

it("shows what goes and what stays, then the export, and only then takes the password", async () => {
	const tree = await atChanges();
	for (const line of [
		"2 records are lost.",
		"3 records that belong to them are lost too.",
		"1 record comes from an older copy.",
		"Your budget is lost.",
		"Your income and default accounts are lost.",
		"Past days in Wealth may change.",
		"Your account balances.",
	])
		expect(words(tree)).toContain(line);
	// The figure that moves, and the one that does not.
	expect(words(tree)).toMatch(/700/);
	expect(words(tree)).toMatch(/net worth/i);
	expect(words(tree)).not.toContain("your other phones have to sign out");
	expect(passwordIn(tree)).toBe(0);
	expect(button(tree, "Turn off without them")).toBeUndefined();

	await press(tree, "Export your data");
	expect(exportData).toHaveBeenCalledWith({ records: true });
	expect(turnOffWithout).not.toHaveBeenCalled();
	type(tree, "Your password", "right horse");
	await press(tree, "Turn off without them");
	expect(turnOffWithout).toHaveBeenCalledTimes(1);
	// What they saw, and nothing else.
	expect(turnOffWithout.mock.calls[0]?.[0]).toBe("seen");
});

it("a canceled export is none: the way on stays closed", async () => {
	mockAnswer = "Cancel";
	const tree = await atChanges();
	await press(tree, "Export your data");
	expect(exportData).not.toHaveBeenCalled();
	expect(passwordIn(tree)).toBe(0);
	expect(button(tree, "Turn off without them")).toBeUndefined();
});

/** Through the export and the password, to a run that ends like this. */
async function ended(result: Extract<TurnResult, { ok: false }>) {
	turnOffWithout.mockResolvedValueOnce(result);
	const tree = await atChanges();
	await press(tree, "Export your data");
	type(tree, "Your password", "right horse");
	await press(tree, "Turn off without them");
	return tree;
}

it("refused for the password it says so where the password goes, and asks for no second export", async () => {
	const tree = await ended({ ok: false, reason: "password" });
	expect(words(tree)).toContain("Enter your current password to continue.");
	expect(button(tree, "Export your data")).toBeUndefined();
	expect(passwordIn(tree)).toBeGreaterThan(0);
	type(tree, "Your password", "right horse");
	await press(tree, "Turn off without them");
	expect(turnOffWithout.mock.calls.map(([seen]) => seen)).toEqual([
		"seen",
		"seen",
	]);
	expect(exportData).toHaveBeenCalledTimes(1);
});

it("after that refusal nothing is confirmed before what it changes is shown again", async () => {
	turnOffWithout.mockResolvedValueOnce({ ok: false, reason: "password" });
	const tree = await atChanges();
	await press(tree, "Export your data");
	type(tree, "Your password", "right horse");
	previewWithout.mockReturnValue(new Promise(() => undefined));
	await press(tree, "Turn off without them");
	type(tree, "Your password", "right horse");
	await expect(press(tree, "Turn off without them")).rejects.toThrow();
	expect(turnOffWithout).toHaveBeenCalledTimes(1);
});

it("goes on also when the export could not be made", async () => {
	exportData.mockRejectedValue(new Error("no zip"));
	const tree = await atChanges();
	await press(tree, "Export your data");
	expect(button(tree, "Turn off without them")).toBeDefined();
	// In the sheet, which covers the app's own toast.
	expect(world.sheetToast.show).toHaveBeenCalledWith({
		message: "Couldn't export.",
	});
	expect(world.toast.show).not.toHaveBeenCalled();
});

it("says when it cannot count, and when the other phones will not follow", async () => {
	previewWithout.mockResolvedValue({
		ok: true,
		preview: { ...PREVIEW, isUnsure: true, knowsPeriod: false },
	});
	const tree = await atChanges();
	expect(words(tree)).toContain(
		"2 records are lost. More records may be lost. We can't tell how many.",
	);
	expect(words(tree)).toContain(
		"If you turn it off here, your other phones have to sign out. Use one of them instead if you can.",
	);
});

it("says that some may be lost when it knows of none", async () => {
	previewWithout.mockResolvedValue({
		ok: true,
		preview: { ...PREVIEW, lost: 0, isUnsure: true },
	});
	const tree = await atChanges();
	expect(words(tree)).toContain(
		"Some records may be lost. We can't tell how many.",
	);
	expect(words(tree)).not.toContain("More records");
	expect(words(tree)).not.toContain("0 records");
});

it("after a change since then it says so, and shows what it changes now", async () => {
	const tree = await ended({ ok: false, reason: "changed" });
	expect(words(tree)).toContain(
		"Your data changed while this ran. Protection is on.",
	);
	previewWithout.mockResolvedValue({
		ok: true,
		preview: { ...PREVIEW, digest: "newer", lost: 5 },
	});
	await press(tree, "Try again");
	expect(words(tree)).toContain("5 records are lost.");
	// It is another copy to make.
	expect(button(tree, "Turn off without them")).toBeUndefined();
});

it("with nothing left to read there is only the way to close", async () => {
	previewWithout.mockResolvedValue({ ok: false, reason: "nothing_left" });
	const tree = await atChanges();
	expect(words(tree)).toContain(
		"No record can be read here. All that is left is deleting the account.",
	);
	expect(button(tree, "Export your data")).toBeUndefined();
	await press(tree, "Close");
	expect(protectionRun.get(scope)).toBeNull();
});

it("leads back to the ordinary turn-off when nothing is lost any more", async () => {
	previewWithout.mockResolvedValue({ ok: false, reason: "changed" });
	const tree = await atChanges();
	expect(words(tree)).toContain("Nothing is lost now.");
	expect(words(tree)).not.toContain("changed while");
	await press(tree, "Turn off");
	expect(protectionRun.get(scope)).toEqual({
		phase: "confirm",
		direction: "off",
	});
});

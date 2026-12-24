import type {
	ProtectionLifecycle,
	TurnResult,
} from "@/protection/lifecycle-context";
import {
	act,
	flush,
	mount,
	type TestNode,
	type Tree,
	world,
} from "../../../../test/harness";
import { RunSheet } from "./RunSheet";
import { protectionRun } from "./run";

jest.mock("@/ui/Sheet", () => require("../../../../test/native").sheetMock);
jest.mock("@/ui/Button", () => require("../../../../test/native").buttonMock);
jest.mock("@/ui/Glyph", () => ({ Glyph: () => null }));
jest.mock("@/ui/LoadingIndicator", () => ({ LoadingIndicator: () => null }));
const mockUnlock = jest.fn();
jest.mock("@/protection/key-holder", () => ({
	keyHolderFor: () => ({ unlock: mockUnlock }),
}));

type Turn = ProtectionLifecycle["turnOn"];
const turnOn = jest.fn<ReturnType<Turn>, Parameters<Turn>>();
const turnOff = jest.fn<ReturnType<Turn>, Parameters<Turn>>();
const lifecycle = { turnOn, turnOff } as unknown as ProtectionLifecycle;
const onMakeKey = jest.fn();

beforeEach(() => {
	protectionRun.close();
	for (const fn of [turnOn, turnOff, mockUnlock, onMakeKey]) fn.mockReset();
	mockUnlock.mockResolvedValue(undefined);
	world.api = { protection: {} } as never;
});

const open = async (direction: "on" | "off") => {
	protectionRun.show(direction);
	return mount(<RunSheet lifecycle={lifecycle} onMakeKey={onMakeKey} />);
};
const shown = (tree: Tree) =>
	JSON.stringify((tree as never as { toJSON(): unknown }).toJSON());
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
};

it("P42: the deletion and backup wording is shown, and nothing starts before the confirm", async () => {
	turnOn.mockResolvedValue({ ok: true });
	const tree = await open("on");
	for (const line of [
		"At the end, the server's readable copy is deleted.",
		"Older server backups keep a copy until they expire, 30 days by default.",
		"Shared costs stay visible to the server and the people in them.",
		"The web app shows only a notice.",
		"Without your password, your recovery key is the only way back.",
	])
		expect(shown(tree)).toContain(line);
	expect(turnOn).not.toHaveBeenCalled();
	await press(tree, "Turn on");
	expect(turnOn).toHaveBeenCalledTimes(1);
	expect(shown(tree)).toContain("Advanced protection is on");
});

it("names the step, and stops until the switch begins", async () => {
	let finish!: (r: TurnResult) => void;
	let report!: Parameters<Turn>[0];
	let signal!: AbortSignal;
	turnOn.mockImplementation((onProgress, s) => {
		report = onProgress;
		signal = s;
		return new Promise((resolve) => {
			finish = resolve;
		});
	});
	const tree = await open("on");
	await press(tree, "Turn on");
	await act(async () => report({ step: "sealing", done: 6840, total: 12480 }));
	expect(shown(tree)).toContain("6,840 of 12,480");
	await act(async () => report({ step: "finishing", done: 0, total: 0 }));
	expect(button(tree, "Stop")).toBeUndefined();
	protectionRun.stop();
	expect(signal.aborted).toBe(false);
	await act(async () => report({ step: "verifying", done: 0, total: 0 }));
	await press(tree, "Stop");
	expect(signal.aborted).toBe(true);
	await act(async () => finish({ ok: false, reason: "failed" }));
	expect(shown(tree)).toContain("Stopped, and protection is still off.");
});

it.each([
	[
		"unsent_changes",
		"Some changes have not reached the server yet.",
		"Try again",
	],
	["offline", "You're offline.", "Try again"],
	["changed", "Your data changed while this ran.", "Try again"],
	[
		"figures_differ",
		"Your figures did not match, so nothing changed.",
		"Try again",
	],
	["no_recovery_key", "Save a recovery key first.", "Make new key"],
	["app_update", "Update Retrospend to continue.", "Close"],
	["failed", "Couldn't finish.", "Try again"],
] as const)(
	"says why it stopped for %s, with one action",
	async (reason, words, action) => {
		turnOn.mockResolvedValue({ ok: false, reason });
		const tree = await open("on");
		await press(tree, "Turn on");
		expect(shown(tree)).toContain(words);
		expect(button(tree, action)).toBeDefined();
	},
);

it("turns off only after the password opens the keys, and ends in a toast with no Undo", async () => {
	turnOff.mockResolvedValue({ ok: true });
	mockUnlock.mockRejectedValueOnce(new Error("wrong"));
	const tree = await open("off");
	const type = async (text: string) => {
		const field = tree.root.findAll((n) => "onChangeText" in n.props)[0];
		await act(async () =>
			((field as TestNode).props.onChangeText as (t: string) => void)(text),
		);
	};
	await type("wrong horse");
	await press(tree, "Turn off");
	expect(turnOff).not.toHaveBeenCalled();
	await type("right horse");
	await press(tree, "Turn off");
	await flush();
	expect(turnOff).toHaveBeenCalledTimes(1);
	expect(world.toast.show).toHaveBeenCalledWith({
		message: "Advanced protection is off",
	});
	expect(protectionRun.get()).toBeNull();
});

import { act, renderHook, world } from "../../../test/harness";
import { useSignOut } from "./useSignOut";

type Button = { style?: string; onPress?: () => void };
const mockAlert = jest.fn((_title: string, _text: string, _b: Button[]) => {});
jest.mock("@/ui/alert", () => ({
	showAlert: (title: string, text: string, buttons: Button[]) =>
		mockAlert(title, text, buttons),
}));

beforeEach(() => mockAlert.mockClear());

async function ask(unsynced: number | null) {
	world.unsynced = unsynced;
	const { result } = await renderHook(() => useSignOut());
	await act(async () => result.current());
	const [, text, buttons] = mockAlert.mock.calls[0] ?? [];
	const confirm = buttons?.find((b) => b.style === "destructive");
	return { text, confirm: () => act(async () => confirm?.onPress?.()) };
}

it("signs out at once with nothing waiting", async () => {
	await ask(0);
	expect(mockAlert).not.toHaveBeenCalled();
	expect(world.signOut).toHaveBeenCalledWith(undefined);
});

it("a count drops the changes on confirm", async () => {
	const { text, confirm } = await ask(2);
	expect(text).toContain("2 changes");
	await confirm();
	expect(world.signOut).toHaveBeenCalledWith({
		discardUnsynced: "mine",
	});
});

it("says every account's changes go when they cannot be counted, and only the confirm signs out", async () => {
	const { text, confirm } = await ask(null);
	expect(text).toBe(
		"Unsent changes of every account on this phone are deleted.",
	);
	expect(world.signOut).not.toHaveBeenCalled();
	await confirm();
	expect(world.signOut).toHaveBeenCalledWith({
		discardUnsynced: "everyone",
	});
});

it("says so when something of the account is still on the phone", async () => {
	world.signOut.mockResolvedValue(false);
	await ask(0);
	expect(mockAlert.mock.calls[0]?.[1]).toBe(
		"Some of your data is still on this phone.",
	);
});

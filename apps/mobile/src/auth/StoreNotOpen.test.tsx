import { act, find, mount, words, world } from "../../test/harness";
import { StoreNotOpen } from "./StoreNotOpen";

type Button = { style?: string; onPress?: () => void };
const mockAlert = jest.fn((_title: string, _text: string, _b: Button[]) => {});
jest.mock("@/ui/alert", () => ({
	showAlert: (title: string, text: string, buttons: Button[]) =>
		mockAlert(title, text, buttons),
}));

const pressText = (tree: Awaited<ReturnType<typeof mount>>, index: number) => {
	const buttons = find(
		tree,
		(p) => p.accessibilityRole === "button" && typeof p.onPress === "function",
	);
	const pressed = buttons.at(index)?.props.onPress as () => void;
	return act(async () => pressed());
};

it("says the data could not be opened, and Try again asks again", async () => {
	const onRetry = jest.fn();
	const tree = await mount(<StoreNotOpen onRetry={onRetry} />);
	expect(words(tree)).toContain("Couldn't open your data on this phone");
	expect(words(tree)).toContain("Try again");
	await pressText(tree, 0);
	expect(onRetry).toHaveBeenCalledTimes(1);
});

it("offers to sign out, and says first that this account's changes may go", async () => {
	world.unsynced = null;
	const tree = await mount(<StoreNotOpen onRetry={jest.fn()} />);
	expect(words(tree)).toContain("Sign out");
	await pressText(tree, -1);
	const [, text, buttons] = mockAlert.mock.calls[0] ?? [];
	// Nor can anybody say here whether the account is protected.
	expect(text).toBe(
		"Your unsent changes on this phone may be lost. To get back in you need your password.",
	);
	expect(world.signOut).not.toHaveBeenCalled();
	await act(async () =>
		buttons?.find((b) => b.style === "destructive")?.onPress?.(),
	);
	expect(world.signOut).toHaveBeenCalledWith({
		discardUnsynced: Number.POSITIVE_INFINITY,
	});
});

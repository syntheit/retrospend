import { act, find, mount, words } from "../../test/harness";
import { StoreNotOpen } from "./StoreNotOpen";

it("says the data could not be opened, and Try again asks again", async () => {
	const onRetry = jest.fn();
	const tree = await mount(<StoreNotOpen onRetry={onRetry} />);
	expect(words(tree)).toContain("Couldn't open your data on this phone");
	expect(words(tree)).toContain("Try again");
	const [button] = find(
		tree,
		(p) => p.accessibilityRole === "button" && typeof p.onPress === "function",
	);
	const pressed = button?.props.onPress as () => void;
	act(() => pressed());
	expect(onRetry).toHaveBeenCalledTimes(1);
});

import "../../test/harness";
import { useExportFlow } from "@/features/settings/protection/useExportFlow";
import { act, find, mount, type Tree, words } from "../../test/harness";
import { AlertHost, showAlert } from "./alert.android";
import { TextAction } from "./TextAction";

// Android's dialog can go without a button: Back, a tap beside it, another ask.
// Whoever asked has to hear of that, or waits for good.
jest.mock("@expo/ui/jetpack-compose", () => {
	const { createElement } = require("react");
	const part = (name: string) => (props: Record<string, unknown>) =>
		createElement(name, props, props.children);
	const slots = ["Title", "Text", "ConfirmButton", "DismissButton"];
	return {
		AlertDialog: Object.assign(
			part("Dialog"),
			Object.fromEntries(slots.map((name) => [name, part(name)])),
		),
		Column: part("Column"),
		Text: part("CText"),
		TextButton: part("CTextButton"),
	};
});
jest.mock("./NativeHost", () => ({
	NativeHost: ({ children }: { children: unknown }) => children,
}));
jest.mock("@/ui/alert", () => require("./alert.android"));

const goesBack = (tree: Tree) =>
	act(async () => {
		const [dialog] = find(tree, (p) => "onDismissRequest" in p);
		(dialog?.props.onDismissRequest as (() => void) | undefined)?.();
	});
const isUp = (tree: Tree) =>
	find(tree, (p) => "onDismissRequest" in p).length > 0;

it("Back and another ask answer with Cancel, once, and never with the other button", async () => {
	const tree = await mount(<AlertHost />);
	const [no, yes] = [jest.fn(), jest.fn()];
	const ask = (title: string) =>
		act(async () =>
			showAlert(title, undefined, [
				{ text: "Cancel", style: "cancel", onPress: no },
				{ text: "Export", onPress: yes },
			]),
		);
	await ask("One?");
	await goesBack(tree);
	expect(isUp(tree)).toBe(false);
	expect(no).toHaveBeenCalledTimes(1);
	await ask("Two?");
	expect(no).toHaveBeenCalledTimes(1);
	await ask("Three?");
	expect(words(tree)).toContain("Three?");
	expect(no).toHaveBeenCalledTimes(2);
	await goesBack(tree);
	expect(no).toHaveBeenCalledTimes(3);
	expect(yes).not.toHaveBeenCalled();
});

const make = jest.fn(() => new Promise<never>(() => undefined));
function Page() {
	const { run } = useExportFlow({});
	return (
		<>
			<TextAction label="Export your data" onPress={() => run(make)} />
			<AlertHost />
		</>
	);
}
it("Back on the question before an export leaves its button as it was", async () => {
	const tree = await mount(<Page />);
	const press = () =>
		act(async () => {
			const [button] = find(tree, (p) => p.label === "Export your data");
			(button?.props.onPress as (() => void) | undefined)?.();
		});
	await press();
	expect(words(tree)).toContain("Export a readable copy?");
	await goesBack(tree);
	await press();
	expect(words(tree)).toContain("Export a readable copy?");
	expect(make).not.toHaveBeenCalled();
	await goesBack(tree);
});

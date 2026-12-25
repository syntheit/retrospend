import { TEST_IDS } from "@/lib/testIds";
import { act, mount } from "../../test/harness";
import type { ToastOptions } from "./Toast";

const { ToastProvider, useToast } =
	jest.requireActual<typeof import("./Toast")>("./Toast");

let show: (options: ToastOptions) => void;
function Screen() {
	show = useToast().show;
	return null;
}

it("runs an Undo once, also when it is pressed again while the toast fades, and shows the next toast meanwhile", async () => {
	jest.useFakeTimers();
	const tree = await mount(
		<ToastProvider>
			<Screen />
		</ToastProvider>,
	);
	const press = () =>
		act(async () => {
			const [button] = tree.root.findAll(
				(n) => n.props.testID === TEST_IDS.toast.undo && "onPress" in n.props,
			);
			(button?.props.onPress as (() => void) | undefined)?.();
		});
	const undone: string[] = [];
	const toast = (name: string) => ({
		message: name,
		undo: { label: "Undo", onUndo: () => void undone.push(name) },
	});
	await act(async () => show(toast("first")));
	await press();
	await press();
	expect(undone).toEqual(["first"]);
	// The next one has its own.
	await act(async () => show(toast("second")));
	await press();
	expect(undone).toEqual(["first", "second"]);
	jest.useRealTimers();
});

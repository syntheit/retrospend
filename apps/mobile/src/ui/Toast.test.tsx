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
		undo: {
			label: "Undo",
			onUndo: async () => {
				undone.push(name);
				return false as const;
			},
		},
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

// The server was too busy for an Undo: nothing was undone, so it is offered
// again on the toast that says so.
it("keeps Undo on the toast of an Undo the server was too busy for", async () => {
	jest.useFakeTimers();
	const tree = await mount(
		<ToastProvider>
			<Screen />
		</ToastProvider>,
	);
	const button = () =>
		tree.root.findAll(
			(n) => n.props.testID === TEST_IDS.toast.undo && "onPress" in n.props,
		)[0];
	const press = () =>
		act(async () => (button()?.props.onPress as (() => void) | undefined)?.());
	const busy = "The server is busy. Try again in a moment.";
	let tries = 0;
	const onUndo = async () => {
		await null;
		tries++;
		show({ message: tries === 1 ? busy : "Undone" });
		return tries === 1 && ("busy" as const);
	};
	await act(async () =>
		show({ message: "Saved", undo: { label: "Undo", onUndo } }),
	);
	await press();
	await press();
	expect(tries).toBe(2);
	expect(button()).toBeUndefined();
	// Busy with no Undo behind it offers none.
	await act(async () => show({ message: busy }));
	expect(button()).toBeUndefined();
	jest.useRealTimers();
});

// Another write was too busy while this Undo was still running: its toast got
// the Undo, under words about something else.
it("leaves another write's busy toast without the Undo that is running", async () => {
	jest.useFakeTimers();
	const tree = await mount(
		<ToastProvider>
			<Screen />
		</ToastProvider>,
	);
	const button = () =>
		tree.root.findAll(
			(n) => n.props.testID === TEST_IDS.toast.undo && "onPress" in n.props,
		)[0];
	let done: () => void = () => undefined;
	const onUndo = async () => {
		await new Promise<void>((resolve) => {
			done = resolve;
		});
		show({ message: "Undone" });
		return false as const;
	};
	await act(async () =>
		show({ message: "Saved", undo: { label: "Undo", onUndo } }),
	);
	const running = button()?.props.onPress as () => void;
	await act(async () => running());
	await act(async () =>
		show({ message: "The server is busy. Try again in a moment." }),
	);
	expect(button()).toBeUndefined();
	await act(async () => done());
	expect(button()).toBeUndefined();
	jest.useRealTimers();
});

it("sits at the end of a sheet's body, and above the tab bar on a screen", async () => {
	const bottomOf = async (inSheet: boolean) => {
		const tree = await mount(
			<ToastProvider inSheet={inSheet}>
				<Screen />
			</ToastProvider>,
		);
		await act(async () => show({ message: "Copied" }));
		const [box] = tree.root.findAll((n) => {
			const style = n.props.style as { position?: string } | undefined;
			return style?.position === "absolute";
		});
		return (box?.props.style as { bottom?: number } | undefined)?.bottom;
	};
	expect(await bottomOf(true)).toBe(8);
	expect(await bottomOf(false)).toBeGreaterThan(60);
});

import { accountScope } from "@/data/scope";
import type { ProtectionLifecycle } from "@/protection/lifecycle-context";
import { ProtectionLifecycleContext } from "@/protection/lifecycle-context";
import { protectionState } from "@/protection/state";
import {
	act,
	flush,
	mount,
	type TestNode,
	type Tree,
	words,
	world,
} from "../../../test/harness";
import { DataSection } from "./DataSection";

// Settings > Data of a protected account: the server makes no file of it, the
// phone does, so no row of the page says that the person's data stays inside.
jest.mock("@/auth/server-connection", () => ({
	useServerConnection: () => ({
		connection: { status: "connected", baseUrl: "https://example.test" },
	}),
}));
jest.mock("@/lib/secure-store", () => ({
	secureStore: {
		getItemAsync: async () => null,
		setItemAsync: async () => undefined,
	},
}));
jest.mock("expo-file-system", () => require("../../../test/fileSystem"));
const mockAlert = jest.fn();
jest.mock("@/ui/alert", () => ({
	showAlert: (...a: unknown[]) => mockAlert(...a),
}));
const exportData = jest.fn();
const lifecycle = {
	exportData,
	isPartial: async () => false,
	subscribe: () => () => undefined,
} as unknown as ProtectionLifecycle;

let accounts = 0;
const request = jest.fn();
beforeEach(() => {
	for (const fn of [mockAlert, exportData, request]) fn.mockReset();
	request.mockRejectedValue(new Error("refused"));
	exportData.mockRejectedValue(new Error("stop here"));
	world.me = { ...world.me, id: `d${++accounts}` };
	world.api = { exports: { request } } as never;
});

async function show(protection: "ON" | "OFF") {
	await protectionState.learn(
		accountScope("https://example.test", world.me.id),
		{ protection },
	);
	const tree = await mount(
		<ProtectionLifecycleContext.Provider value={lifecycle}>
			<DataSection />
		</ProtectionLifecycleContext.Provider>,
	);
	await flush();
	return tree;
}
const row = (tree: Tree, title: string) =>
	tree.root.findAll((n) => n.props.title === title)[0] as TestNode;
const press = async (tree: Tree, title: string) => {
	await act(async () => (row(tree, title).props.onPress as () => void)());
	await flush();
};

it.each([
	["Everything", "ZIP"],
	["Expenses", "Included in Everything"],
])("%s starts the phone's own export while protected", async (title, end) => {
	const tree = await show("ON");
	expect(words(tree)).toContain(end);
	expect(words(tree)).not.toContain("Off while protected");
	await press(tree, title);
	// Asked first, as on the protection page: the copy is readable.
	expect(mockAlert.mock.calls[0]?.[0]).toBe("Export a readable copy?");
	expect(exportData).not.toHaveBeenCalled();
	const buttons = mockAlert.mock.calls[0]?.[2] as {
		text: string;
		onPress: () => void;
	}[];
	await act(async () => buttons.find((b) => b.text === "Export")?.onPress());
	await flush();
	expect(exportData).toHaveBeenCalledTimes(1);
	expect(request).not.toHaveBeenCalled();
});

it("asks the server for the expenses alone for any other account", async () => {
	const tree = await show("OFF");
	expect(words(tree)).not.toContain("Included in Everything");
	await press(tree, "Expenses");
	expect(request.mock.calls[0]?.[0]).toEqual({ kind: "expenses" });
	expect(exportData).not.toHaveBeenCalled();
});

import { Dimensions, Platform } from "react-native";
import { act, renderHook } from "../../test/harness";
import { useBarPlan } from "./useBarPlan";

// A build whose native module is older than this code has no `textWidths`: the
// bar is planned from a guess at the words, and nothing falls over.
jest.mock("../../modules/tab-sidebar", () => ({
	TabSidebar: { isSupported: () => true, configure: () => undefined },
}));

it("plans the bar without the native measure", async () => {
	jest
		.spyOn(Platform as unknown as { isPad: boolean }, "isPad", "get")
		.mockReturnValue(true);
	const now = Dimensions.get("window");
	act(() =>
		Dimensions.set({
			window: { ...now, width: 744, height: 1133 },
			screen: { ...now, width: 744, height: 1133 },
		}),
	);
	const { result } = await renderHook(() =>
		useBarPlan({ icons: 3, menu: false, addWord: "Add", account: true }),
	);
	expect(result.current).toMatchObject({ around: true, icons: 1 });
	jest.restoreAllMocks();
});

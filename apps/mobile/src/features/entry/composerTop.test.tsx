import { Platform } from "react-native";
import { act, mount, type Tree } from "../../../test/harness";
import { ComposerTop } from "./ComposerTop";

// iOS draws the modes as wide as their words. Beside Cancel, long words (es:
// "Transferencia") would run over it, so they get a row of their own.
const mockStretch = jest.fn();
jest.mock("@/ui/Segmented", () => ({
	Segmented: ({ stretch }: { stretch?: boolean }) => {
		mockStretch(Boolean(stretch));
		return null;
	},
}));
jest.mock("@/ui/Menu", () => require("../../../test/native").menuMock);

const top = () =>
	mount(
		<ComposerTop
			actions={[]}
			editing={false}
			mode="expense"
			modes={["expense", "income", "transfer"]}
			onCancel={() => {}}
			onModeChange={() => {}}
		/>,
	);
/** Reports the widths as the first layout does: the row, Cancel, the control. */
const layOut = (tree: Tree, widths: number[]) =>
	act(() => {
		const views = tree.root.findAll(
			(n) => typeof n.type === "string" && "onLayout" in n.props,
		);
		widths.forEach((width, i) => {
			(views[i]?.props.onLayout as undefined | ((e: unknown) => void))?.({
				nativeEvent: { layout: { width } },
			});
		});
	});

beforeEach(() => {
	const { Dimensions } = require("react-native");
	jest
		.spyOn(Dimensions, "get")
		.mockReturnValue({ width: 390, height: 844, scale: 3, fontScale: 1 });
});
afterEach(() => jest.restoreAllMocks());

it.each([
	["stay beside Cancel while they fit", 240, false],
	["take their own row when they would run over it", 307, true],
])("the modes %s", async (_, control, own) => {
	expect(Platform.OS).toBe("ios");
	const tree = await top();
	expect(mockStretch).toHaveBeenLastCalledWith(false);
	layOut(tree, [358, 64, control]);
	expect(mockStretch).toHaveBeenLastCalledWith(own);
});

it("go back beside Cancel when the sheet gets wider", async () => {
	const tree = await top();
	layOut(tree, [358, 64, 307]);
	expect(mockStretch).toHaveBeenLastCalledWith(true);
	layOut(tree, [640]);
	expect(mockStretch).toHaveBeenLastCalledWith(false);
});

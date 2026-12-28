import {
	recoverInitialState,
	recoveryKeyGroups,
} from "@retrospend/crypto/client";
import { StyleSheet } from "react-native";
import { mount, type TestNode, type Tree } from "../../../../test/harness";
import { EnterKeyStep } from "../../recovery/RecoverSteps";
import { RecoveryKeyGrid } from "./RecoveryKeyGrid";

// Nine groups, three in a row, two from 1.3 text on: where the key is shown and
// where it is typed.
let mockScale = 1;
jest.mock("@/ui/fontScale", () => ({ useFontScale: () => mockScale }));
jest.mock("@/protection/useSecretCover", () => ({
	useSecretCover: () => undefined,
}));

const KEY = "000000-000000-000000-000000-000000-000000-000000-000000-00011C";
const styleOf = (n: TestNode) =>
	StyleSheet.flatten(n.props.style as never) as Record<string, unknown>;
/** The cells of each row, the empty ones too. */
const rows = (tree: Tree) =>
	tree.root
		.findAll(
			(n) =>
				typeof n.type === "string" &&
				styleOf(n)?.flexDirection === "row" &&
				n.children.length > 1,
		)
		.map((row) => row.children.length);

it.each([
	[1, [3, 3, 3]],
	[1.29, [3, 3, 3]],
	[1.3, [2, 2, 2, 2, 2]],
	[3.1, [2, 2, 2, 2, 2]],
])("at %s text the rows are %j", async (scale, cells) => {
	mockScale = scale;
	const shown = await mount(<RecoveryKeyGrid keyText={KEY} />);
	expect(rows(shown)).toEqual(cells);
	const named = shown.root.findAll(
		(n) =>
			typeof n.type === "string" &&
			/^Group \d, /.test(String(n.props.accessibilityLabel)),
	);
	expect(named.map((n) => String(n.props.accessibilityLabel)[6])).toEqual(
		recoveryKeyGroups(KEY).map((_, i) => String(i + 1)),
	);
	const typed = await mount(
		<EnterKeyStep
			dispatch={() => undefined}
			locked={false}
			state={recoverInitialState(null)}
		/>,
	);
	expect(rows(typed)).toEqual(cells);
});

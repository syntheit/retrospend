import "../../test/harness";
import type { ReactElement } from "react";
import { Platform } from "react-native";
import { EnterKeyStep } from "@/features/recovery/RecoverSteps";
import { ConfirmKeyStep } from "@/features/settings/protection/KeySteps";
import { NewPasswordsStep } from "@/features/settings/protection/SetupSteps";
import { act, mount, type TestNode } from "../../test/harness";
import { TextField } from "./TextField";

// What the keyboard is told of a secret that shows as it is typed: a keyboard
// that learns keeps the groups of a recovery key in the clear. That every such
// field is a `secret` one: test/secret-screens.test.ts.

const mockQuiet = jest.fn();
jest.mock("../../modules/app-cover", () => ({
	AppCover: { set: () => undefined, quietKeyboard: () => mockQuiet() },
}));
beforeEach(() => mockQuiet.mockClear());

const nothing = () => undefined;
const keyFields = (
	<EnterKeyStep
		dispatch={nothing}
		locked={false}
		state={{ groups: Array.from({ length: 9 }, () => "") } as never}
	/>
);
const confirmFields = (
	<ConfirmKeyStep
		groups={[0, 4]}
		onType={nothing}
		typed={["", ""]}
		wrong={[false, false]}
	/>
);
const youFields = (
	<NewPasswordsStep
		isFixed={false}
		onFocusAt={nothing}
		onSubmit={nothing}
		onType={nothing}
		state={
			{
				next: "",
				again: "",
				current: "",
				code: "",
				busy: false,
				failed: null,
			} as never
		}
		twoFactor
	/>
);

async function inputsOf(ui: ReactElement): Promise<TestNode["props"][]> {
	const tree = await mount(ui);
	return tree.root
		.findAll((n) => typeof n.type === "string" && "onChangeText" in n.props)
		.map((n) => n.props);
}

describe.each(["android", "ios"] as const)("on %s", (system) => {
	let os: { restore(): void };
	beforeEach(() => {
		os = jest.replaceProperty(Platform, "OS", system);
	});
	afterEach(() => os.restore());

	it.each([
		["the whole key", keyFields, 9],
		["two groups of the key", confirmFields, 2],
		["the passwords and the code", youFields, 4],
	])(
		"%s: no suggestion, no correction, nothing learned",
		async (_, ui, count) => {
			const inputs = await inputsOf(ui);
			expect(inputs).toHaveLength(count);
			for (const props of inputs) {
				expect(props).toMatchObject({ autoCorrect: false, spellCheck: false });
				expect(props.smartInsertDelete).toBe(false);
				act(() => (props.onFocus as () => void)());
			}
			expect(mockQuiet).toHaveBeenCalledTimes(count);
		},
	);

	it("a group of the key is a password that shows, and nothing to fill in or save", async () => {
		for (const ui of [keyFields, confirmFields])
			for (const props of await inputsOf(ui)) {
				expect(props.keyboardType).toBe(
					system === "android" ? "visible-password" : undefined,
				);
				expect(props.importantForAutofill).toBe("no");
				expect(props.textContentType).toBe("none");
				// A whole key can be pasted into any of them, in either case.
				expect(props.secureTextEntry).toBeFalsy();
				expect(props.editable).toBe(true);
			}
	});
});

it("a secret in capital letters is not corrected either", async () => {
	const [props] = await inputsOf(
		<TextField
			autoCapitalize="sentences"
			label="Code"
			onChangeText={nothing}
			secret
			value=""
		/>,
	);
	expect(props?.autoCorrect).toBe(false);
});

it("an ordinary field keeps its keyboard as it was", async () => {
	const [props] = await inputsOf(
		<TextField
			autoCapitalize="sentences"
			label="Title"
			onChangeText={nothing}
			value=""
		/>,
	);
	expect(props).toMatchObject({
		autoCorrect: true,
		importantForAutofill: "auto",
	});
	expect([props?.keyboardType, props?.spellCheck]).toEqual([
		undefined,
		undefined,
	]);
	expect(typeof props?.onFocus).toBe("function");
	if (props) act(() => (props.onFocus as () => void)());
	expect(mockQuiet).not.toHaveBeenCalled();
});

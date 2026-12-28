import { light } from "@retrospend/tokens/theme";
import { StyleSheet, Text, type TextStyle, View } from "react-native";
import Svg from "react-native-svg";
import { heroCents } from "@/ui/Money";
import { Avatar, AvatarStack, initialsOf, splitFaces } from "./Avatar";
import { GroupItem, ListGroup, ListRow, NavEnd, tileTint } from "./List";
import { StatusText, toneColors } from "./StatusText";

// The shared list, face and status primitives: the group draws one hairline
// between rows and none after the last, small faces show one initial, a
// stack folds the rest into +N, and a status always carries its word.
const renderer = require("react-test-renderer");
const { act, create } = renderer;

jest.mock("@/theme", () => ({
	useTheme: () => require("@retrospend/tokens/theme").light,
}));
jest.mock("@/ui/fontScale", () => ({ useFontScale: () => 1 }));
jest.mock("@/lib/money", () => ({ useFormatMoney: () => ({}) }));
jest.mock("use-intl", () => ({
	useTranslations: () => (key: string) => `word:${key}`,
	useFormatter: () => ({ dateTime: () => "" }),
}));

interface TestNode {
	type: unknown;
	props: Record<string, unknown>;
	findAllByType(type: unknown): TestNode[];
}

function render(element: React.ReactElement): TestNode {
	let tree: { root: TestNode } | undefined;
	act(() => {
		tree = create(element);
	});
	if (!tree) throw new Error("did not render");
	return tree.root;
}

const texts = (root: TestNode) =>
	root.findAllByType(Text).map((node) => node.props.children);

describe("initialsOf", () => {
	it("takes the first and last words, or two letters of one word", () => {
		expect(initialsOf("Lucía Fernández")).toBe("LF");
		expect(initialsOf("Ana María López")).toBe("AL");
		expect(initialsOf("paz")).toBe("PA");
		expect(initialsOf("  ")).toBe("");
	});

	it("keeps one letter when asked", () => {
		expect(initialsOf("Lucía Fernández", true)).toBe("L");
	});
});

describe("Avatar", () => {
	const face = { key: "user:1", name: "Lucía Fernández" };

	it("shows one initial at 24 and below, two above", () => {
		expect(texts(render(<Avatar face={face} size="sm" />))).toEqual(["L"]);
		expect(texts(render(<Avatar face={face} size="xs" />))).toEqual(["L"]);
		expect(texts(render(<Avatar face={face} size="default" />))).toEqual([
			"LF",
		]);
	});

	it("draws the picture when there is one", () => {
		const root = render(
			<Avatar face={{ ...face, imageUri: "https://x/a.png" }} size="row" />,
		);
		expect(texts(root)).toEqual([]);
	});
});

describe("AvatarStack", () => {
	const faces = ["Ana", "Ben", "Cleo", "Dan", "Eva"].map((name, i) => ({
		key: `user:${i}`,
		name,
	}));

	it("folds the rest into a +N chip in the last slot", () => {
		expect(splitFaces(faces, 4).shown).toHaveLength(3);
		expect(splitFaces(faces, 4).rest).toBe(2);
		expect(splitFaces(faces.slice(0, 4), 4).rest).toBe(0);
		expect(texts(render(<AvatarStack faces={faces} />))).toContain("+2");
	});

	it("puts the payer first", () => {
		const root = render(
			<AvatarStack faces={faces.slice(0, 3)} payerKey="user:2" />,
		);
		expect(texts(root)[0]).toBe("C");
	});
});

describe("ListGroup", () => {
	it("draws a hairline between rows and none after the last", () => {
		const root = render(
			<ListGroup>
				<ListRow title="One" />
				<ListRow title="Two" />
				{[<ListRow key="3" title="Three" />]}
			</ListGroup>,
		);
		const hairlines = root
			.findAllByType(View)
			.filter(
				(node) =>
					(node.props.style as { height?: number } | undefined)?.height === 1,
			);
		expect(hairlines).toHaveLength(2);
		expect(texts(root)).toEqual(["One", "Two", "Three"]);
	});

	it("renders nothing without rows", () => {
		expect(texts(render(<ListGroup>{null}</ListGroup>))).toEqual([]);
	});
});

describe("ListRow", () => {
	it("reads titles at 500, or 400 in a form group", () => {
		const weightOf = (root: TestNode) =>
			StyleSheet.flatten(root.findAllByType(Text)[0]?.props.style as TextStyle)
				?.fontFamily;
		const plain = render(
			<ListGroup>
				<ListRow title="Plain" />
			</ListGroup>,
		);
		const form = render(
			<ListGroup form>
				<ListRow title="Form" />
			</ListGroup>,
		);
		expect(weightOf(plain)).not.toBe(weightOf(form));
	});

	it("draws the disclosure chevron once, after the end", () => {
		const root = render(
			<ListGroup>
				<ListRow chevron title="Open" />
				<ListRow title="Shut" />
			</ListGroup>,
		);
		expect(root.findAllByType(Svg)).toHaveLength(1);
	});

	it("shows an identity lead and the value before the chevron in NavEnd", () => {
		const root = render(<NavEnd lead={<Text>lead</Text>} value="USD" />);
		expect(texts(root)).toEqual(["lead", "USD"]);
	});

	it("holds a control of its own in a GroupItem, not a row", () => {
		const root = render(
			<ListGroup>
				<GroupItem>
					<Text>switch</Text>
				</GroupItem>
			</ListGroup>,
		);
		expect(texts(root)).toEqual(["switch"]);
	});
});

describe("tileTint", () => {
	it("mixes the category color into the surface as an opaque color", () => {
		const tint = tileTint(light.color.category1, light.color.surface);
		expect(tint).toMatch(/^#[0-9a-f]{6}$/);
		expect(tint).not.toBe(light.color.surface);
		expect(tileTint(light.color.surface, light.color.surface)).toBe(
			light.color.surface,
		);
	});
});

describe("StatusText", () => {
	it("shows the kind's word next to the dot", () => {
		expect(texts(render(<StatusText kind="notOnRetrospend" />))).toEqual([
			"word:notOnRetrospend",
		]);
		expect(
			texts(render(<StatusText label="2 need you" tone="attention" />)),
		).toEqual(["2 need you"]);
	});

	it("uses the readable attention text, not the fill", () => {
		expect(toneColors(light.color, "attention").text).toBe(
			light.color.attentionText,
		);
	});
});

describe("heroCents", () => {
	it("drops cents only for currencies shown in whole units", () => {
		expect(heroCents("CLP")).toBe(false);
		expect(heroCents("USD")).toBe("auto");
	});
});

describe("a row that opens nothing", () => {
	type Node = TestNode & { findAll(of: (n: TestNode) => boolean): TestNode[] };
	const hosts = (root: TestNode, of: (n: TestNode) => boolean) =>
		(root as Node).findAll((n) => typeof n.type === "string" && of(n));
	const elements = (root: TestNode) =>
		hosts(root, (n) => n.props.accessible === true);
	const disabled = (root: TestNode) =>
		hosts(
			root,
			(n) =>
				(n.props.accessibilityState as { disabled?: boolean })?.disabled ===
				true,
		);

	it("is no disabled button and reads as one element", () => {
		const root = render(
			<ListRow accessibilityLabel="Uptime, 2 days" title="Uptime" />,
		);
		expect(disabled(root)).toEqual([]);
		expect(elements(root).map((n) => n.props.accessibilityLabel)).toEqual([
			"Uptime, 2 days",
		]);
	});

	it("draws the same views with a control in it and without, so that Android moves none of them", () => {
		const control = <View testID="turn-on" {...{ onPress: () => undefined }} />;
		const kept = [control, undefined].map((end) => {
			const root = render(<ListRow end={end} sub="Off" title="Protection" />);
			// The row and its words: what is one element of the two changes.
			return hosts(root, (n) => n.props.collapsable === false).map(
				(n) => texts(n).length,
			);
		});
		expect(kept).toEqual([
			[2, 2],
			[2, 2],
		]);
	});

	it("leaves a control inside it reachable, beside its words", () => {
		const root = render(
			<ListRow
				end={<View testID="turn-off" {...{ onPress: () => undefined }} />}
				sub="On"
				title="Advanced protection"
			/>,
		);
		const [words, ...others] = elements(root);
		expect(others).toEqual([]);
		expect(texts(words as TestNode)).toEqual(["Advanced protection", "On"]);
		const inside = (node: TestNode) =>
			hosts(node, (n) => n.props.testID === "turn-off").length;
		expect(inside(words as TestNode)).toBe(0);
		expect(inside(root)).toBe(1);
	});
});

describe("a row's words", () => {
	const lines = (root: TestNode, words: string) =>
		root.findAllByType(Text).find((n) => n.props.children === words)?.props
			.numberOfLines;
	const layout = (root: TestNode, words: string, ...parts: string[]) => {
		const node = root
			.findAllByType(Text)
			.find((n) => n.props.children === words);
		if (!node) throw new Error(`no text ${words}`);
		act(() => {
			(node.props.onTextLayout as (event: unknown) => void)({
				nativeEvent: { lines: parts.map((text) => ({ text })) },
			});
		});
	};
	const long = "Wiederherstellungsschlüssel";
	const row = (
		<ListRow end={<Text>Erstellen</Text>} sub="Auf Papier" title={long} />
	);
	/** Whether the end is under the words, in the box that puts it at the end. */
	const under = (root: TestNode) =>
		(root as TestNode & { findAll(of: (n: TestNode) => boolean): TestNode[] })
			.findAll(
				(n) =>
					n.type === View &&
					(n.props.style as { alignSelf?: string })?.alignSelf === "flex-end",
			)
			.some((box) => texts(box).includes("Erstellen"));

	it("wrap in a row that opens nothing, and end in an ellipsis in a list", () => {
		const root = render(row);
		expect(lines(root, long)).toBeUndefined();
		expect(lines(root, "Auf Papier")).toBeUndefined();
		const opens = render(
			<ListRow onPress={() => undefined} sub="Sub" title="Opens" />,
		);
		expect(lines(opens, "Opens")).toBe(1);
		expect(lines(opens, "Sub")).toBe(1);
	});

	it("put the end under them when a word would break", () => {
		const root = render(row);
		layout(root, long, "Wiederherstellungs ", "schlüssel");
		expect(under(root)).toBe(false);
		layout(root, long, "Wiederherstellungss", "chlüssel");
		expect(under(root)).toBe(true);
		expect(texts(root)).toContain("Erstellen");
	});
});

describe("a row whose write is running", () => {
	it("stays the same button, dimmed, and takes no press", () => {
		const onPress = jest.fn();
		const row = (disabled: boolean) => (
			<ListRow disabled={disabled} onPress={onPress} title="Delete" />
		);
		let tree!: { root: TestNode; update(next: React.ReactElement): void };
		act(() => {
			tree = create(row(false));
		});
		const button = () =>
			(
				tree.root as TestNode & {
					findAll(of: (n: TestNode) => boolean): TestNode[];
				}
			).findAll(
				(n) => typeof n.type === "string" && n.props.accessible === true,
			)[0];
		const before = button();
		act(() => tree.update(row(true)));
		const busy = button();
		expect(busy).toBe(before);
		expect(busy?.props.accessibilityRole).toBe("button");
		expect(busy?.props.accessibilityState).toMatchObject({ disabled: true });
		const press = busy?.props.onClick as ((event: object) => void) | undefined;
		act(() => press?.({ nativeEvent: {}, persist: () => undefined }));
		expect(onPress).not.toHaveBeenCalled();
		act(() => tree.update(row(false)));
		const again = button()?.props.onClick as (event: object) => void;
		act(() => again({ nativeEvent: {}, persist: () => undefined }));
		expect(onPress).toHaveBeenCalledTimes(1);
	});
});

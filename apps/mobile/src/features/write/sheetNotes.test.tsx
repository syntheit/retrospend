import type { ReactElement } from "react";
import { ScrollView } from "react-native";
import {
	mount,
	pressAsync,
	type Tree,
	type,
	words,
	world,
} from "../../../test/harness";
import { TEST_IDS } from "../../lib/testIds";
import { AddPersonSheet } from "../people/AddPersonSheet";
import { ReviewSheet } from "../people/ReviewSheet";
import { DeleteProjectSheet } from "../projects/DeleteProjectSheet";
import { ItemSheet } from "../recurring/ItemSheet";
import { MakeRecurringSheet } from "../recurring/MakeRecurringSheet";
import { MethodSheet } from "../settings/payment/MethodSheet";
import { ConfirmSheet } from "../settle/ConfirmSheet";

// Sheets with their own Save (no money form around them): a write that fails
// is said by the sheet above its buttons, once, and nowhere in the body.
jest.mock("@/ui/Button", () => require("../../../test/native").buttonMock);
jest.mock("@/ui/Sheet", () => {
	const { sheetMock } = require("../../../test/native");
	const { Pressable } = require("react-native");
	const Plain = sheetMock.Sheet;
	return {
		...sheetMock,
		Sheet: ({
			edit,
			...props
		}: {
			edit?: { label: string; onPress: () => void };
		}) => (
			<>
				{edit ? (
					<Pressable accessibilityLabel={edit.label} onPress={edit.onPress} />
				) : null}
				<Plain {...props} />
			</>
		),
	};
});
// Its choices carry the button's own words.
jest.mock("@/ui/Segmented", () => ({ Segmented: () => null }));
jest.mock("@/ui/SwitchRow", () => ({ SwitchRow: () => null }));
jest.mock("@/ui/Picker", () => ({ Picker: () => null }));
jest.mock("@/data/deviceWrites", () => ({
	deviceWrites: () => null,
	deviceFlagOn: () => false,
}));

const ars = (minor: number) => ({ minor, currency: "ARS" });
const dry = { changes: [], unchanged: [], unavailable: [] };
const person = { type: "user", id: "p-ana", name: "Ana Gómez" };
const base = { visible: true, onClose: jest.fn(), onDone: jest.fn() };

/** Every dry run answers; every write is refused with a 500. */
const api = new Proxy(
	{},
	{
		get: (_, group) =>
			new Proxy(
				{},
				{
					get: (_, name) => async () => {
						if (String(name).startsWith("preview")) return dry;
						sent.push(`${String(group)}.${String(name)}`);
						throw Object.assign(new Error("no"), { status: 500 });
					},
				},
			),
	},
);
let sent: string[] = [];

const galicia = (rank: number) =>
	({
		id: "m1",
		type: "bank",
		label: "Galicia",
		identifier: "alias",
		visibility: "EVERYONE",
		rank,
	}) as never;

interface Case {
	name: string;
	open: () => ReactElement;
	press: string;
	fill?: (tree: Tree) => unknown;
	says: string;
}
const CASES: Case[] = [
	{
		name: "Confirm payment",
		open: () => (
			<ConfirmSheet
				{...base}
				payment={{ id: "pay-1", amount: ars(500_000) }}
				person={person as never}
			/>
		),
		press: "@settle.confirm",
		says: "@settle.confirmError",
	},
	{
		name: "Review",
		open: () => (
			<ReviewSheet
				{...base}
				need={
					{ kind: "verify", id: "e1", title: "Cena", amount: ars(1) } as never
				}
				person={person as never}
				row={undefined}
			/>
		),
		press: "@review.accept",
		says: "@review.error",
	},
	{
		name: "Delete project",
		open: () => (
			<DeleteProjectSheet
				onClose={base.onClose}
				onDeleted={base.onDone}
				projectId="pr-1"
				projectName="Bariloche"
				visible
			/>
		),
		press: "@projects.delete.confirm",
		says: "@projects.delete.error",
	},
	{
		name: "Add person",
		open: () => <AddPersonSheet onClose={base.onClose} visible />,
		fill: (tree) => type(tree, "Name", "Ana"),
		press: "@people.add.save",
		says: "@people.add.error",
	},
	{
		name: "Make recurring",
		open: () => (
			<MakeRecurringSheet
				{...base}
				item={
					{
						id: "e1",
						title: "Netflix",
						amount: ars(1_000),
						date: "2026-10-01",
						category: null,
					} as never
				}
			/>
		),
		press: "@recurring.make.submit",
		says: "@recurring.make.error",
	},
	{
		name: "Pause recurring",
		open: () => (
			<ItemSheet
				{...base}
				item={
					{
						id: "r1",
						title: "Netflix",
						amount: ars(1_000),
						next: "2026-10-01",
						frequency: "monthly",
						paused: false,
						autoPay: false,
						direction: "in",
					} as never
				}
				onDelete={jest.fn()}
			/>
		),
		fill: (tree) => pressAsync(tree, "Edit"),
		press: "@recurring.item.pause",
		says: "@recurring.item.error",
	},
	{
		name: "Payment method, make primary",
		open: () => <MethodSheet {...base} all={[]} method={galicia(2)} />,
		press: "@settings.payment.prefer",
		says: "@settings.payment.saveError",
	},
	{
		name: "Payment method",
		open: () => <MethodSheet {...base} all={[]} method={galicia(1)} />,
		fill: (tree) => type(tree, "Label", "Santander"),
		press: "@common.save",
		says: "@settings.payment.saveError",
	},
];

/** The English text of a key of the phone's catalog: a renamed word is no failure here. */
const wordsOf = (key: string) =>
	key
		.slice(1)
		.split(".")
		.reduce(
			(at, part) => (at as Record<string, unknown>)[part],
			require("@/lib/i18n").loadMessages("en").mobile as unknown,
		) as string;

it.each(CASES)(
	"$name says it above the buttons",
	async ({ open, press, fill, says }) => {
		sent = [];
		world.api = api as never;
		const tree = await mount(open());
		await fill?.(tree);
		const noteOf = () =>
			tree.root
				.findAll(
					(n) =>
						n.type === ScrollView && n.props.testID === TEST_IDS.sheet.note,
				)
				.map((note) => words({ ...tree, root: note }));
		expect(noteOf()).toEqual([]);
		await pressAsync(tree, wordsOf(press));
		expect(sent).toHaveLength(1);
		expect(noteOf()).toEqual([wordsOf(says)]);
		expect(words(tree).split(wordsOf(says))).toHaveLength(2);
	},
);

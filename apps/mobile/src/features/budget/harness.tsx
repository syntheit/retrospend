import { Pressable, Text } from "react-native";

// Shared pieces of the sheet tests (not a test itself): the mocks every
// press-level test of a money sheet needs, and the helpers that press and
// wait. A test file wires them with `jest.mock(path, () => require("./harness").x)`.
const renderer = require("react-test-renderer");
const { act } = renderer;

export interface TestNode {
	type: unknown;
	props: Record<string, unknown>;
	findAll(match: (node: TestNode) => boolean): TestNode[];
}
export interface Tree {
	root: TestNode;
	unmount(): void;
}

export const session: { api: unknown } = { api: undefined };
export const sessionMock = { useSession: () => ({ api: session.api }) };

export const ids = { counter: 0 };
export const idsMock = {
	newClientId: () =>
		`00000000-0000-4000-8000-${String(++ids.counter).padStart(12, "0")}`,
};

export const toast = { show: jest.fn(), dismiss: jest.fn() };
export const toastMock = { useToast: () => toast };

function HarnessButton({ label, onPress, disabled }: Record<string, unknown>) {
	return (
		<Pressable
			accessibilityLabel={label as string}
			accessibilityState={{ disabled: Boolean(disabled) }}
			onPress={disabled ? undefined : (onPress as () => void)}
		/>
	);
}
export const buttonMock = { Button: HarnessButton };

function HarnessSheet({
	visible,
	children,
	note,
	onClose,
}: Record<string, unknown>) {
	return visible ? (
		<>
			<Pressable
				accessibilityLabel="Close sheet"
				onPress={onClose as () => void}
			/>
			{children as never}
			{note ? <Text testID="sheet.note">{note as string}</Text> : null}
		</>
	) : null;
}
export const sheetMock = { Sheet: HarnessSheet, useSheetBodySize: () => ({}) };

function HarnessSegmented({
	options,
	onChange,
}: {
	options: { value: string; label: string }[];
	onChange: (value: string) => void;
}) {
	return options.map((o) => (
		<Pressable
			accessibilityLabel={o.label}
			key={o.value}
			onPress={() => onChange(o.value)}
		/>
	));
}
export const segmentedMock = { Segmented: HarnessSegmented };

function HarnessSwitchRow({
	label,
	onChange,
	value,
}: {
	label: string;
	onChange: (v: boolean) => void;
	value: boolean;
}) {
	return (
		<Pressable
			accessibilityLabel={label}
			accessibilityState={{ selected: value }}
			onPress={() => onChange(!value)}
		/>
	);
}
export const switchMock = { SwitchRow: HarnessSwitchRow };

export const intlMock = (() => {
	const { loadMessages } = require("@/lib/i18n");
	const messages = loadMessages("en");
	const lookup = (ns: string | undefined, key: string) =>
		(ns ? `${ns}.${key}` : key)
			.split(".")
			// biome-ignore lint/suspicious/noExplicitAny: a walk over the JSON tree
			.reduce((node: any, part: string) => node?.[part], messages);
	return {
		useTranslations: (ns?: string) => {
			const t = (key: string, values: Record<string, unknown> = {}) =>
				String(lookup(ns, key) ?? key).replace(/\{(\w+)\}/g, (_, name) =>
					String(values[name]),
				);
			t.has = (key: string) => lookup(ns, key) !== undefined;
			return t;
		},
		useFormatter: () => ({
			number: (n: number) => String(n),
			dateTime: () => "Oct 1, 2026",
		}),
	};
})();

/** What the sheet says above its button, or null. */
export const noteOf = (tree: Tree) =>
	tree.root.findAll((n) => n.props.testID === "sheet.note")[0]?.props
		.children ?? null;

export const wait = (ms: number) =>
	act(async () => {
		await new Promise((resolve) => setTimeout(resolve, ms));
	});

/** `label` matches exactly, or as a prefix when it ends with a comma (a row also says its figure). */
export function press(tree: Tree, label: string, last = false) {
	const hits = tree.root.findAll(
		(n) =>
			(n.props.accessibilityLabel === label ||
				(label.endsWith(",") &&
					String(n.props.accessibilityLabel).startsWith(label))) &&
			typeof n.props.onPress === "function",
	);
	const hit = label.endsWith(",") || last ? hits[hits.length - 1] : hits[0];
	if (!hit) throw new Error(`nothing to press: ${label}`);
	act(() => {
		(hit.props.onPress as () => void)();
	});
}

/**
 * Opens the picker whose trigger reads "field, ..." and presses the row named
 * `option` in its sheet (a row may also say its figure after a comma). With
 * `nth`, takes that trigger when two fields share a label.
 */
export function pick(tree: Tree, field: string, option: string, nth = 0) {
	const isTrigger = (n: TestNode) =>
		typeof n.props.onPress === "function" &&
		String(n.props.accessibilityLabel).startsWith(`${field},`);
	const trigger = tree.root.findAll(isTrigger)[nth];
	if (!trigger) throw new Error(`no picker: ${field}`);
	act(() => {
		(trigger.props.onPress as () => void)();
	});
	const rows = tree.root.findAll(
		(n) =>
			typeof n.props.onPress === "function" &&
			!isTrigger(n) &&
			(n.props.accessibilityLabel === option ||
				String(n.props.accessibilityLabel).startsWith(`${option},`)),
	);
	const row = rows[rows.length - 1];
	if (!row) throw new Error(`no option: ${option}`);
	act(() => {
		(row.props.onPress as () => void)();
	});
}

/** Types into the text field with this label. */
export function typeInto(tree: Tree, label: string, text: string) {
	const hit = tree.root.findAll(
		(n) =>
			n.props.accessibilityLabel === label &&
			typeof n.props.onChangeText === "function",
	)[0];
	if (!hit) throw new Error(`no field: ${label}`);
	act(() => {
		(hit.props.onChangeText as (t: string) => void)(text);
	});
}

export function disabled(tree: Tree, label: string, last = false) {
	const hits = tree.root.findAll((n) => n.props.accessibilityLabel === label);
	const hit = last ? hits[hits.length - 1] : hits[0];
	return (hit?.props.accessibilityState as { disabled: boolean } | undefined)
		?.disabled;
}

export interface Call {
	route: string;
	input: unknown;
	key?: string;
}

/** A fake budget client: reads answer from `reads`, previews answer empty, writes answer an undo token. */
export function fakeBudget(options: {
	reads?: Record<string, unknown>;
	previews?: string[];
	writes?: string[];
	undo?: string | null;
	extra?: Record<string, unknown>;
}) {
	const calls: Call[] = [];
	const budget: Record<string, unknown> = {};
	for (const [name, out] of Object.entries(options.reads ?? {})) {
		budget[name] = async (input: unknown) => {
			calls.push({ route: name, input });
			return out;
		};
	}
	for (const name of options.previews ?? []) {
		budget[name] = async (input: unknown) => {
			calls.push({ route: name, input });
			return {
				changes: [],
				unchanged: [],
				unavailable: [],
				detail: { kind: "x", result: {} },
			};
		};
	}
	for (const name of options.writes ?? []) {
		budget[name] = async (
			input: unknown,
			init?: { context?: { idempotencyKey?: string } },
		) => {
			calls.push({ route: name, input, key: init?.context?.idempotencyKey });
			return { result: {}, undo: options.undo ?? "undo-token-1" };
		};
	}
	budget.undo = async (input: unknown) => {
		calls.push({ route: "undo", input });
		return { result: {}, redo: null };
	};
	Object.assign(budget, options.extra ?? {});
	return { api: { budget }, calls };
}

/** Presses the toast's Undo and returns once it ran. */
export async function undoFromToast() {
	const shown = toast.show.mock.calls[0]?.[0] as
		| { undo?: { onUndo: () => Promise<void> } }
		| undefined;
	await act(async () => {
		await shown?.undo?.onUndo();
	});
}

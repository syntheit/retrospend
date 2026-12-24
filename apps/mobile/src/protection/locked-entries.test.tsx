import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { contract } from "@retrospend/api-contract";
import { listContractRoutes } from "@retrospend/api-contract/common";
import {
	act,
	flush,
	mount,
	type TestNode,
	type Tree,
	textOf,
	words,
	world,
} from "../../test/harness";
import { accountScope } from "@/data/scope";
import { AccountScreen } from "@/features/account/AccountScreen";
import { InviteCodesScreen } from "@/features/admin/InviteCodesScreen";
import {
	FeedbackProvider,
	useFeedback,
} from "@/features/feedback/FeedbackProvider";
import { setErrorReportsPref } from "@/features/feedback/pref";
import { useExpensesExport } from "@/features/people/useExpensesExport";
import { usePersonMenu } from "@/features/people/usePersonMenu";
import {
	usePersonExport,
	useProjectExport,
} from "@/features/people/useScopedExport";
import { DataSection } from "@/features/settings/DataSection";
import { SettingsScreen } from "@/features/settings/SettingsScreen";
import type { MenuItem } from "@/ui/types";
import { lockedRoute } from "./locked-routes";
import { protectionState } from "./state";

// Every way into a feature a protected account does not have: the control
// stays, says why, and sends nothing. The scan below finds the modules that
// call a locked route or open a door to one, so a new one fails here until it
// has a row in ENTRIES.

jest.mock("@/lib/secure-store", () => ({
	secureStore: {
		getItem: () => null,
		getItemAsync: async () => null,
		setItemAsync: async () => undefined,
	},
}));
jest.mock("@/crypto/native", () => ({ getPrimitives: jest.fn() }));
jest.mock("@/ui/Sheet", () => require("../../test/native").sheetMock);
jest.mock("@/ui/Button", () => require("../../test/native").buttonMock);
jest.mock("@/ui/Glyph", () => ({ Glyph: () => null }));
type MockSwitch = {
	value: boolean;
	disabled?: boolean;
	onChange: jest.Mock;
};
jest.mock("@/ui/NativeSwitch", () => ({
	NativeSwitch: ({ value, disabled, onChange }: MockSwitch) => {
		const { Pressable } = require("react-native");
		return (
			<Pressable
				accessibilityLabel="switch"
				accessibilityState={{ checked: value }}
				onPress={disabled ? undefined : () => onChange(!value)}
			/>
		);
	},
}));
jest.mock("@/ui/NativeHost", () => ({
	NativeHost: ({ children }: { children: unknown }) => children,
}));
// The bar's actions are drawn in place.
jest.mock("expo-router", () => ({
	router: { push: jest.fn() },
	usePathname: () => "/settings",
	useNavigation: () => ({ getParent: () => undefined }),
	Stack: {
		Screen: ({ options }: { options: { headerRight?: () => unknown } }) =>
			options.headerRight?.() ?? null,
	},
}));
jest.mock("@/ui/AddButton", () => ({
	AddButton: (props: { label: string; onPress: () => void }) =>
		require("../../test/native").buttonMock.Button(props),
}));
jest.mock("@/layout/useLayoutClass", () => ({
	useLayoutClass: () => ({ listDetail: false }),
}));
jest.mock("@/push/PushProvider", () => ({ usePush: () => ({ on: false }) }));
jest.mock("@/auth/server-connection", () => ({
	useServerBaseUrl: () => "https://example.test",
	useServerConnection: () => ({
		connection: { status: "connected", baseUrl: "https://example.test" },
	}),
}));
jest.mock("@/auth/token-store", () => ({ createTokenStore: jest.fn() }));
jest.mock("@/features/entry/AddEntryProvider", () => ({
	useOptionalAddEntry: () => null,
}));
jest.mock("@/features/account/useSignOut", () => ({
	useSignOut: () => () => undefined,
}));
jest.mock("@/features/account/AccountTopBar", () => ({
	AccountTopBar: () => null,
	useMyFace: () => null,
}));
const mockCapture = jest.fn(async () => null);
jest.mock("@/features/feedback/screenshot", () => ({
	captureScreen: () => mockCapture(),
	discardTempImage: () => undefined,
}));
jest.mock("@/features/feedback/runtime", () => ({
	currentScreen: () => undefined,
}));
jest.mock("@/features/feedback/FeedbackSheet", () => ({
	FeedbackSheet: ({ visible }: { visible: boolean }) =>
		visible ? "the feedback sheet" : null,
}));
jest.mock("@/features/settings/useSettings", () => {
	const loading = () => ({ state: { status: "loading" } });
	return {
		useCategories: loading,
		useGeneralSettings: loading,
		useNotificationPreferences: loading,
		usePaymentMethods: loading,
		useProfile: loading,
	};
});
// The pages behind the Settings rows are not what is looked at here.
const mockPage = () => null;
jest.mock("@/features/admin/AdminHub", () => ({ AdminHub: mockPage }));
jest.mock("@/features/settings/DangerSection", () => ({
	DangerSection: mockPage,
}));
jest.mock("@/features/settings/NotificationsSection", () => ({
	NotificationsSection: mockPage,
}));
jest.mock("@/features/settings/PreferencesSection", () => ({
	PreferencesSection: mockPage,
}));
jest.mock("@/features/settings/ProfileSection", () => ({
	ProfileSection: mockPage,
}));
jest.mock("@/features/settings/categories/CategoriesScreen", () => ({
	CategoriesScreen: mockPage,
}));
jest.mock("@/features/settings/payment/PaymentMethodsScreen", () => ({
	PaymentMethodsScreen: mockPage,
}));
jest.mock("@/features/settings/security/SecuritySection", () => ({
	SecuritySection: mockPage,
}));

const REASON = "Off while protected";
const Settings = () => <SettingsScreen />;

/** A menu as text and buttons; how the system draws one is locked-menu.test.tsx's. */
function Items({ items }: { items: MenuItem[] }) {
	const { Button } = require("../../test/native").buttonMock;
	const { Text } = require("react-native");
	return items.map((item) => (
		<Text key={item.id}>
			{item.label}
			{item.disabledReason ? ` ${item.disabledReason}` : ""}
			<Button label={item.label} onPress={item.onPress} />
		</Text>
	));
}
const person = { type: "user", id: "p1" } as const;
const summary = {
	person: { ...person, key: "user:p1", name: "Ana", onRetrospend: true },
	net: { minor: 0, currency: "ARS" },
	parts: [],
	lastShared: null,
} as never;

interface Entry {
	name: string;
	/** The control's words. */
	control: string;
	Screen: () => React.ReactNode;
	/** Its own row, on a screen that says the reason in more than one place. */
	own?: (props: Record<string, unknown>) => boolean;
	/** The modules it goes through to a locked route (CALLS). */
	through: string[];
}

const EXPORT = "features/settings/security/useDataExport.ts";
const FEEDBACK = "features/feedback/sendFeedback.ts";
const ENTRIES: Entry[] = [
	{
		name: "Send feedback in the account sheet",
		control: "Send feedback",
		Screen: AccountScreen,
		through: ["features/account/AccountScreen.tsx", FEEDBACK],
	},
	{
		name: "Send feedback in Settings",
		control: "Send feedback",
		own: (props) => props.title === "Send feedback",
		Screen: Settings,
		through: ["features/settings/SettingsScreen.tsx", FEEDBACK],
	},
	{
		name: "the error reports switch",
		control: "switch",
		own: (props) => props.label === "Send error reports to my server",
		Screen: Settings,
		through: ["features/feedback/flush.ts"],
	},
	{
		name: "Export everything",
		control: "Everything",
		own: (props) => props.title === "Everything",
		Screen: DataSection,
		through: ["features/settings/DataSection.tsx", EXPORT],
	},
	{
		name: "Export expenses in Data",
		control: "Expenses",
		own: (props) => props.title === "Expenses",
		Screen: DataSection,
		through: [],
	},
	{
		name: "the People and Projects menu",
		control: "Export expenses",
		Screen: () => <Items items={useExpensesExport()} />,
		through: ["features/people/useExpensesExport.ts"],
	},
	...["Export expenses", "Export settlement plan", "Export project"].map(
		(control) => ({
			name: `${control} in a project's menu`,
			control,
			Screen: () => <Items items={useProjectExport("x")} />,
			through: ["features/people/useScopedExport.ts"],
		}),
	),
	...["Export history", "Share statement"].flatMap((control) => [
		{
			name: `${control} in a person's menu`,
			control,
			Screen: () => <Items items={usePersonExport(person)} />,
			through: ["features/people/useScopedExport.ts"],
		},
		{
			name: `${control} in a person's row menu`,
			control,
			Screen: () => <Items items={usePersonMenu(() => undefined)(summary)} />,
			through: ["features/people/usePersonMenu.ts"],
		},
	]),
	{
		name: "Invite codes",
		control: "Create invite code",
		Screen: InviteCodesScreen,
		through: [
			"features/admin/InviteCodesScreen.tsx",
			"features/admin/InviteSheet.tsx",
		],
	},
];

const LOCKED = listContractRoutes(contract)
	.map((r) => r.key.join("."))
	.filter(lockedRoute);
let called: string[] = [];

/** The client: every call is written down and answers with an empty list. */
function client(path: string[] = []): unknown {
	return new Proxy(() => undefined, {
		get: (_, key) =>
			typeof key === "string" && key !== "then"
				? client([...path, key])
				: undefined,
		apply: async () => {
			called.push(path.join("."));
			return { items: [] };
		},
	});
}

let accounts = 0;
const signIn = async (protection: "ON" | "OFF") => {
	world.me = { ...world.me, id: `m${++accounts}`, canInvite: true } as never;
	world.api = client() as never;
	await protectionState.learn(
		accountScope("https://example.test", world.me.id),
		{ protection },
	);
};

beforeEach(() => {
	called = [];
	mockCapture.mockClear();
	setErrorReportsPref(true);
});

const show = async (Screen: () => React.ReactNode) => {
	const tree = await mount(<Screen />);
	await flush();
	return tree;
};
const labelOf = (n: TestNode) =>
	`${(n.props.accessibilityLabel as string | undefined) ?? ""} ${textOf(n)}`;
/** Whether the control is on screen, whatever it does. */
const has = (tree: Tree, control: string) =>
	tree.root.findAll((n) => labelOf(n).includes(control)).length > 0;
const pressAll = (tree: Tree, control: string) =>
	act(async () => {
		// The drawn view, so a control that is disabled is not pressed past it.
		for (const n of tree.root.findAll(
			(n) =>
				typeof n.type === "string" &&
				typeof n.props.onClick === "function" &&
				labelOf(n).includes(control),
		))
			(n.props.onClick as (event: object) => void)({});
	});

describe.each(ENTRIES)("P44: $name", ({ control, own, Screen }) => {
	const said = (tree: Tree) =>
		own
			? textOf(tree.root.findAll((n) => own(n.props))[0] as TestNode)
			: words(tree);

	it("stays, says why and sends nothing while protected", async () => {
		await signIn("ON");
		const tree = await show(Screen);
		expect(has(tree, control)).toBe(true);
		expect(said(tree)).toContain(REASON);
		await pressAll(tree, control);
		await flush();
		expect(called.filter((r) => LOCKED.includes(r))).toEqual([]);
		expect(mockCapture).not.toHaveBeenCalled();
	});

	it("is as it was for any other account", async () => {
		await signIn("OFF");
		const tree = await show(Screen);
		expect(has(tree, control)).toBe(true);
		expect(words(tree)).not.toContain(REASON);
	});
});

/**
 * Every module that calls a locked route or opens a door to one, with each
 * call: another one in a module that is already here is a new way in too.
 */
const CALLS: Record<string, string[]> = {
	"src/features/account/AccountScreen.tsx": ["useFeedback"],
	"src/features/admin/InviteCodesScreen.tsx": [
		"invite-codes.create",
		"invite-codes.list",
	],
	"src/features/admin/InviteSheet.tsx": ["invite-codes.delete"],
	"src/features/feedback/FeedbackProvider.tsx": ["useFeedback"],
	"src/features/feedback/flush.ts": ["feedback.submitErrorReports"],
	"src/features/feedback/sendFeedback.ts": [
		"feedback.attachScreenshot",
		"feedback.submit",
	],
	"src/features/people/useExpensesExport.ts": ["useDataExport"],
	"src/features/people/usePersonMenu.ts": ["useDataExport"],
	"src/features/people/useScopedExport.ts": ["useDataExport", "useDataExport"],
	"src/features/settings/DataSection.tsx": ["useDataExport"],
	"src/features/settings/SettingsScreen.tsx": ["useFeedback"],
	"src/features/settings/security/useDataExport.ts": [
		"exports.getJob",
		"exports.request",
		"useDataExport",
	],
	"src/features/wealth/WealthView.tsx": ["useDataExport"],
};
const NO_ENTRY = [
	// Holds the sheet; its own test is below.
	"src/features/feedback/FeedbackProvider.tsx",
	// Exports the open accounts, which the phone answers itself.
	"src/features/wealth/WealthView.tsx",
];

it("P44: no module calls a locked route, or opens a door to one, without an entry above", () => {
	const app = join(__dirname, "../..");
	const doors: [string, RegExp][] = [
		...LOCKED.map((route): [string, RegExp] => {
			const [group, name] = route.split(".") as [string, string];
			return [
				route,
				new RegExp(`(\\.|\\[")${group}("\\])?\\s*\\.${name}\\b`, "g"),
			];
		}),
		["useDataExport", /\buseDataExport\(\)/g],
		["useFeedback", /\buseFeedback\(\)/g],
	];
	const found: Record<string, string[]> = {};
	for (const root of ["src", "app"])
		for (const file of readdirSync(join(app, root), { recursive: true })) {
			const path = join(root, String(file));
			if (!/\.tsx?$/.test(path) || /\.test\.|\.d\.ts/.test(path)) continue;
			const text = readFileSync(join(app, path), "utf8");
			const calls = doors.flatMap(([name, door]) =>
				Array.from(text.matchAll(door), () => name),
			);
			if (calls.length > 0) found[path] = calls.sort();
		}
	expect(found).toEqual(CALLS);
	const entered = ENTRIES.flatMap((e) => e.through.map((f) => `src/${f}`));
	expect([...new Set([...entered, ...NO_ENTRY])].sort()).toEqual(
		Object.keys(CALLS).sort(),
	);
});

it("says why on the Send feedback row of Settings itself, not only on the switch under it", async () => {
	const row = (tree: Tree) =>
		tree.root.findAll((n) => n.props.title === "Send feedback")[0]?.props;
	await signIn("ON");
	const locked = row(await show(Settings));
	expect([locked?.sub, locked?.onPress]).toEqual([REASON, undefined]);
	await signIn("OFF");
	const open = row(await show(Settings));
	expect([open?.sub, typeof open?.onPress]).toEqual([undefined, "function"]);
});

it("shows error reports off and disabled while protected, and keeps the choice", async () => {
	const state = (tree: Tree) =>
		tree.root.findAll((n) => n.props.accessibilityLabel === "switch")[0]?.props;
	await signIn("ON");
	const locked = state(await show(Settings));
	expect(locked?.accessibilityState).toEqual({ checked: false });
	expect(locked?.onPress).toBeUndefined();
	await signIn("OFF");
	const open = state(await show(Settings));
	expect(open?.accessibilityState).toEqual({ checked: true });
	expect(open?.onPress).toBeDefined();
});

it("the feedback door itself says why, and captures nothing, whoever opens it", async () => {
	const door = { open: (): void => undefined };
	function Opener() {
		door.open = useFeedback().open;
		return null;
	}
	const Screen = () => (
		<FeedbackProvider>
			<Opener />
		</FeedbackProvider>
	);
	await signIn("ON");
	const tree = await show(Screen);
	await act(async () => door.open());
	expect(world.toast.show).toHaveBeenCalledWith({ message: REASON });
	expect(mockCapture).not.toHaveBeenCalled();
	expect(words(tree)).not.toContain("the feedback sheet");
	await signIn("OFF");
	const other = await show(Screen);
	await act(async () => door.open());
	await flush();
	expect(words(other)).toContain("the feedback sheet");
});

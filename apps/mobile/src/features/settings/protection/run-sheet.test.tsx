import type { ProtectionStop } from "@retrospend/api-contract";
import { KeyFlowError } from "@retrospend/crypto/client";
import { STOP_REASONS, STOP_WORDS } from "@retrospend/device-account/turn";
import { AccessibilityInfo } from "react-native";
import { accountScope } from "@/data/scope";
import { SUPPORTED_LOCALES } from "@/lib/i18n";
import {
	type ProtectionLifecycle,
	ProtectionLifecycleContext,
	type TurnResult,
} from "@/protection/lifecycle-context";
import { protectionState } from "@/protection/state";
import {
	act,
	flush,
	mount,
	type Tree,
	type,
	words,
	world,
} from "../../../../test/harness";
import { isKnownStop } from "./noteStop";
import { REASON_ACTIONS, RunSheet } from "./RunSheet";
import { protectionRun } from "./run";

jest.mock("@/ui/Sheet", () => require("../../../../test/native").sheetMock);
jest.mock("@/ui/Button", () => require("../../../../test/native").buttonMock);
jest.mock("@/ui/Glyph", () => ({ Glyph: () => null }));
jest.mock("@/ui/LoadingIndicator", () => ({ LoadingIndicator: () => null }));
jest.mock("@/crypto/native", () => ({ getPrimitives: jest.fn() }));
const mockItems = new Map<string, string>();
jest.mock("@/lib/secure-store", () => ({
	secureStore: {
		getItemAsync: async (k: string) => mockItems.get(k) ?? null,
		setItemAsync: async (k: string, v: string) => {
			mockItems.set(k, v);
		},
	},
}));
const mockUnlock = jest.fn();
const mockProve = jest.fn();
jest.mock("@/auth/prove-password", () => ({
	provePassword: () => mockProve(),
}));
jest.mock("@/protection/key-holder", () => ({
	keyHolderFor: () => ({ unlock: mockUnlock }),
}));

const mockKeep = jest.fn(async (_stop: ProtectionStop | null) => undefined);
jest.mock("@/features/feedback/runtime", () => ({
	getErrorLog: () => ({ keepStop: mockKeep }),
}));
const mockFeedback = jest.fn();
jest.mock("@/features/feedback/FeedbackProvider", () => ({
	useFeedback: () => ({ open: mockFeedback }),
}));

type Turn = ProtectionLifecycle["turnOn"];
const turnOn = jest.fn<ReturnType<Turn>, Parameters<Turn>>();
const turnOff = jest.fn<ReturnType<Turn>, Parameters<Turn>>();
/** Whether a commit that was sent may still land. */
const unsettled = jest.fn();
const lifecycle = {
	turnOn,
	turnOff,
	unsettled,
} as unknown as ProtectionLifecycle;
const onMakeKey = jest.fn();
/** What GET /me says of the account when the screen reads it back. */
const readMe = jest.fn();
const says = (protection: "ON" | "OFF") =>
	readMe.mockResolvedValue({ id: world.me.id, protection });

/** How a call fails when the connection is gone. */
const NO_ANSWER = new TypeError("No answer");
const UNKNOWN = "We couldn't confirm whether protection is on.";
let accounts = 0;
let scope: string;

beforeEach(() => {
	for (const fn of [turnOn, turnOff, mockUnlock, onMakeKey, readMe])
		fn.mockReset();
	mockKeep.mockClear();
	mockFeedback.mockClear();
	mockUnlock.mockResolvedValue(undefined);
	unsettled.mockReset().mockResolvedValue(null);
	// Each test is an account of its own: what the phone learned of one stays.
	world.me.id = `me${++accounts}`;
	says("OFF");
	scope = accountScope("https://example.test", world.me.id);
	protectionRun.keepOnly(scope);
	world.api = { protection: {}, platform: { me: readMe } } as never;
});

const sheet = () =>
	mount(
		<ProtectionLifecycleContext.Provider value={lifecycle}>
			<RunSheet onMakeKey={onMakeKey} />
		</ProtectionLifecycleContext.Provider>,
	);
const open = (direction: "on" | "off") => {
	protectionRun.show(scope, direction);
	return sheet();
};
const button = (tree: Tree, label: string) =>
	tree.root.findAll(
		(n) => n.props.accessibilityLabel === label && "onPress" in n.props,
	)[0];
const press = async (tree: Tree, label: string) => {
	const onPress = button(tree, label)?.props.onPress as
		| (() => void)
		| undefined;
	if (!onPress) throw new Error(`no button ${label}`);
	await act(async () => onPress());
};

/** Types the password a run needs and confirms turning on. */
const turnOnWith = async (tree: Tree) => {
	type(tree, "Password", "right horse");
	await press(tree, "Turn on");
};

/** A turn the test drives: what it reports, when it ends, and its signal. */
function held(turn: typeof turnOn) {
	const run = {} as {
		report: Parameters<Turn>[0];
		signal: AbortSignal;
		finish: (r: TurnResult) => void;
		fail: (e: Error) => void;
	};
	turn.mockImplementation((onProgress, signal) => {
		run.report = onProgress;
		run.signal = signal;
		return new Promise((resolve, reject) => {
			run.finish = resolve;
			run.fail = reject;
		});
	});
	return run;
}
const step = (name: Parameters<Parameters<Turn>[0]>[0]["step"]) => ({
	step: name,
	done: 0,
	total: 0,
});

it("P42: the deletion and backup wording is shown, and nothing starts before the confirm", async () => {
	turnOn.mockResolvedValue({ ok: true });
	const tree = await open("on");
	for (const line of [
		"At the end, the server deletes its readable copy of the data that gets locked.",
		"Older server backups keep a copy until they expire, 30 days by default.",
		"Projects, even ones only you are in, and shared expenses stay visible to the server and the people in them.",
		"Your data no longer shows on the web.",
		"Without your password, your recovery key is the only way back.",
	])
		expect(words(tree)).toContain(line);
	expect(turnOn).not.toHaveBeenCalled();
	await turnOnWith(tree);
	expect(turnOn).toHaveBeenCalledTimes(1);
	expect(words(tree)).toContain("Advanced protection is on");
});

it.each([
	["is on", { ok: true }],
	["failed", { ok: false, reason: "failed" }],
] as const)(
	"no longer says before you turn it on once it %s",
	async (_, result) => {
		const sheet = jest.spyOn(
			require("../../../../test/native").sheetMock,
			"Sheet",
		);
		turnOn.mockResolvedValue(result);
		const tree = await open("on");
		const title = () =>
			(sheet.mock.lastCall?.[0] as { title?: string } | undefined)?.title;
		expect(title()).toBe("Before you turn it on");
		await turnOnWith(tree);
		expect(title()).toBe("Advanced protection");
		sheet.mockRestore();
	},
);

it("turning on or off without a key set never signs in again instead", async () => {
	mockUnlock.mockRejectedValue(new KeyFlowError("notFound"));
	await turnOnWith(await open("on"));
	expect(mockProve).not.toHaveBeenCalled();
	expect(turnOn).not.toHaveBeenCalled();
});

it("says turning off keeps the password and the recovery key", async () => {
	const text = words(await open("off"));
	expect(text).toContain("Your password, recovery key and two-factor.");
	expect(text).not.toContain("stops working");
});

it("names the step, and stops until the switch begins", async () => {
	const run = held(turnOn);
	const tree = await open("on");
	await turnOnWith(tree);
	await act(async () =>
		run.report({ step: "sealing", done: 6840, total: 12480 }),
	);
	expect(words(tree)).toContain("6,840 of 12,480");
	await act(async () => run.report(step("finishing")));
	expect(button(tree, "Stop")).toBeUndefined();
	protectionRun.stop();
	expect(run.signal.aborted).toBe(false);
	await act(async () => run.report(step("verifying")));
	await press(tree, "Stop");
	expect(run.signal.aborted).toBe(true);
});

it("says each step's state in words, and announces the step and not the constant line", async () => {
	const said = jest
		.spyOn(AccessibilityInfo, "announceForAccessibility")
		.mockClear();
	const run = held(turnOn);
	const tree = await open("on");
	await turnOnWith(tree);
	await act(async () => run.report({ step: "sealing", done: 1, total: 2 }));
	await act(async () => run.report({ step: "sealing", done: 2, total: 2 }));
	const labels = tree.root
		.findAll((n) => typeof n.type === "string" && !!n.props.accessibilityLabel)
		.map((n) => n.props.accessibilityLabel);
	expect(labels).toEqual(
		expect.arrayContaining([
			"Reading your data, Done",
			"Locking your data, In progress, 2 of 2",
			"Checking your figures",
		]),
	);
	expect(said.mock.calls).toEqual([
		["Reading your data"],
		["Locking your data"],
	]);
	// iOS draws no indicator, so the running step is marked in words.
	expect(
		JSON.stringify((tree as never as { toJSON(): unknown }).toJSON()),
	).toContain('"In progress"');
	expect(
		tree.root.findAll((n) => n.props.accessibilityLiveRegion !== undefined),
	).toHaveLength(0);
	said.mockRestore();
});

describe("how a run ended", () => {
	/** Stop is pressed while checking, then the run goes on to `last` and ends. */
	async function stopped(
		direction: "on" | "off",
		last: "verifying" | "finishing",
		end: (run: ReturnType<typeof held>) => void,
	) {
		const run = held(direction === "on" ? turnOn : turnOff);
		const tree = await open(direction);
		type(tree, "Password", "right horse");
		await press(tree, direction === "on" ? "Turn on" : "Turn off");
		await act(async () => run.report(step("verifying")));
		await press(tree, "Stop");
		if (last === "finishing")
			await act(async () => run.report(step("finishing")));
		await act(async () => end(run));
		await flush();
		return tree;
	}
	const failed = (run: ReturnType<typeof held>) =>
		run.finish({ ok: false, reason: "failed" });

	it("says what the server answered after a stop before the switch, and closes", async () => {
		const tree = await stopped("on", "verifying", failed);
		expect(words(tree)).toContain("Stopped. Protection is off.");
		expect(button(tree, "Close")).toBeDefined();
	});

	it.each([
		["the answer that never came", () => readMe.mockRejectedValue(new Error())],
		[
			"an answer for another account",
			() => {
				readMe.mockResolvedValue({ id: "someone", protection: "OFF" });
			},
		],
	])(
		"does not know after a stop with %s, and offers Try again",
		async (_, no) => {
			no();
			for (const direction of ["on", "off"] as const) {
				const tree = await stopped(direction, "verifying", failed);
				expect(words(tree)).toContain(`Stopped. ${UNKNOWN}`);
				expect(button(tree, "Close")).toBeUndefined();
				await press(tree, "Try again");
				expect(protectionRun.get(scope)).toEqual({
					phase: "confirm",
					direction,
				});
				act(() => protectionRun.drop());
			}
		},
	);

	it("does not take the old state for an answer once the switch was sent and its answer lost", async () => {
		for (const end of [
			failed,
			(run: ReturnType<typeof held>) => run.fail(new Error("lost")),
			(run: ReturnType<typeof held>) =>
				run.finish({ ok: false, reason: "offline" }),
		]) {
			const tree = await stopped("on", "finishing", end);
			expect(words(tree)).toContain(`Stopped. ${UNKNOWN}`);
			expect(button(tree, "Try again")).toBeDefined();
			act(() => protectionRun.drop());
		}
	});

	it("says protection is on when the switch went through and its answer was lost", async () => {
		says("ON");
		const tree = await stopped("on", "finishing", failed);
		expect(words(tree)).toContain("Stopped. Protection is on.");
		// The run has not ended on this phone: it goes on.
		expect(button(tree, "Try again")).toBeDefined();
	});

	it("does not say off when the server says OFF and the phone knows ON", async () => {
		await protectionState.learn(scope, { protection: "ON" });
		const tree = await stopped("off", "verifying", failed);
		expect(words(tree)).toContain(`Stopped. ${UNKNOWN}`);
	});

	it("says it is on when it finished in spite of a stop", async () => {
		const tree = await stopped("on", "finishing", (run) =>
			run.finish({ ok: true }),
		);
		expect(words(tree)).toContain("Advanced protection is on");
		expect(readMe).not.toHaveBeenCalled();
	});

	it("does not know after an exception without an answer", async () => {
		readMe.mockRejectedValue(new Error("offline"));
		turnOn.mockRejectedValue(new Error("boom"));
		const tree = await open("on");
		await turnOnWith(tree);
		expect(words(tree)).toContain(`Couldn't finish. ${UNKNOWN}`);
	});
});

it.each([
	[
		"unsent_changes",
		"Some changes have not reached the server yet.",
		"Try again",
	],
	["offline", "The server didn't answer in time.", "Try again"],
	["changed", "Your data changed while this ran.", "Try again"],
	["figures_differ", "Your figures did not match.", "Try again"],
	["no_recovery_key", "Save a recovery key first.", "Make new key"],
	[
		"foreign_keys",
		"This phone didn't make these keys. Make new ones in Security first.",
		"Close",
	],
	["app_update", "Update Retrospend to continue.", "Close"],
	[
		"time_zone",
		"Your phone's time zone can't be used here, so pick a city in its settings.",
		"Try again",
	],
	[
		"shared_budget",
		"A budget you share with someone can't be protected yet.",
		"Close",
	],
	[
		"import_waiting",
		"Finish or discard the import you started on the web first.",
		"Close",
	],
	["failed", "Couldn't finish.", "Try again"],
] as const)(
	"says why it stopped for %s, with one action",
	async (reason, why, action) => {
		turnOn.mockResolvedValue({ ok: false, reason });
		const tree = await open("on");
		await turnOnWith(tree);
		expect(words(tree)).toContain(`${why} Protection is off.`);
		expect(button(tree, action)).toBeDefined();
	},
);

// A 500 on the last step ends the run as one that got no answer. The server
// answering afterwards shows the phone is connected, so it is not called offline.
it("does not call an unconfirmed last step offline while the server answers", async () => {
	const run = held(turnOn);
	const tree = await open("on");
	await turnOnWith(tree);
	await act(async () => run.report(step("finishing")));
	await act(async () => run.finish({ ok: false, reason: "offline" }));
	await flush();
	expect(words(tree)).toContain(`Couldn't finish. ${UNKNOWN}`);
	expect(words(tree)).not.toContain("Can't reach");
	expect(button(tree, "Try again")).toBeDefined();
	expect(mockKeep.mock.calls.at(-1)?.[0]).toMatchObject({ code: "failed" });
	const send = tree.root.findAll((n) => n.props.label === "Send feedback")[0];
	const report = send?.props.onPress as (() => void) | undefined;
	await act(async () => report?.());
	expect(mockFeedback).toHaveBeenCalledWith({ afterSheet: true });
});

it("says it can't reach the server when that does not answer either", async () => {
	readMe.mockRejectedValue(NO_ANSWER);
	const run = held(turnOn);
	const tree = await open("on");
	await turnOnWith(tree);
	await act(async () => run.report(step("finishing")));
	await act(async () => run.finish({ ok: false, reason: "offline" }));
	await flush();
	expect(words(tree)).toContain(`Can't reach the server. ${UNKNOWN}`);
});

// "Not turned on" is said only when it is certain that no commit was sent.
describe("a run that ends without the server", () => {
	type Failure = Extract<TurnResult, { ok: false }>;
	async function ends(direction: "on" | "off", result: Failure) {
		(direction === "on" ? turnOn : turnOff).mockResolvedValue(result);
		const tree = await open(direction);
		type(tree, "Password", "right horse");
		await press(tree, direction === "on" ? "Turn on" : "Turn off");
		await flush();
		return tree;
	}
	const cut: Failure = { ok: false, reason: "failed", nothingSent: true };

	it.each([
		["on", "Protection was not turned on."],
		["off", "Protection was not turned off."],
	] as const)(
		"turning %s says nothing changed when no commit was sent, and leaves no doubt",
		async (direction, says) => {
			readMe.mockRejectedValue(NO_ANSWER);
			for (const reason of ["failed", "offline"] as const) {
				const tree = await ends(direction, { ...cut, reason });
				expect(words(tree)).toContain(`Can't reach the server. ${says}`);
				expect(button(tree, "Try again")).toBeDefined();
				expect(protectionRun.getDoubt(scope)).toBeNull();
				act(() => protectionRun.close());
			}
		},
	);

	it("does not know when the run does not say that nothing was sent", async () => {
		readMe.mockRejectedValue(NO_ANSWER);
		const tree = await ends("on", { ok: false, reason: "failed" });
		expect(words(tree)).toContain(`Can't reach the server. ${UNKNOWN}`);
		expect(protectionRun.getDoubt(scope)).toEqual({ direction: "on" });
	});

	it("keeps the doubt an earlier run left, though this one sent nothing", async () => {
		readMe.mockRejectedValue(NO_ANSWER);
		await ends("on", { ok: false, reason: "offline" });
		const tree = await ends("on", cut);
		expect(words(tree)).toContain(UNKNOWN);
		expect(protectionRun.getDoubt(scope)).toEqual({ direction: "on" });
	});

	it.each([
		["may still land", () => unsettled.mockResolvedValue("on")],
		["is not known", () => unsettled.mockRejectedValue(new Error("x"))],
	])(
		"does not take OFF for an answer while an earlier commit %s",
		async (_, open) => {
			open();
			const tree = await ends("on", { ok: false, reason: "offline" });
			expect(words(tree)).toContain(
				`The server didn't answer in time. ${UNKNOWN}`,
			);
			expect(protectionRun.getDoubt(scope)).toEqual({ direction: "on" });
			act(() => protectionRun.close());
			// That it is there is one, whatever may land.
			says("ON");
			expect(
				words(await ends("on", { ok: false, reason: "offline" })),
			).toContain("Protection is on.");
			expect(protectionRun.getDoubt(scope)).toBeNull();
		},
	);

	it("looks whether a commit may land before it asks the server, not after", async () => {
		const asked: string[] = [];
		unsettled.mockImplementation(async () => {
			asked.push("marker");
			return null;
		});
		readMe.mockImplementation(async () => {
			asked.push("server");
			return { id: world.me.id, protection: "OFF" };
		});
		await ends("on", cut);
		expect(asked).toEqual(["marker", "server"]);
	});

	it("does not know when the server's answer is about someone else", async () => {
		readMe.mockResolvedValue({ id: "someone", protection: "OFF" });
		const tree = await ends("on", cut);
		expect(words(tree)).toContain(`Couldn't finish. ${UNKNOWN}`);
		expect(protectionRun.getDoubt(scope)).toEqual({ direction: "on" });
	});
});

it("offers Send feedback where the password step fails, and keeps that it did", async () => {
	mockUnlock.mockRejectedValue(new KeyFlowError("serverError"));
	const tree = await open("on");
	await turnOnWith(tree);
	await flush();
	expect(words(tree)).toContain("Couldn't finish. Try again.");
	expect(turnOn).not.toHaveBeenCalled();
	expect(mockKeep.mock.calls.at(-1)?.[0]).toEqual({
		flow: "on",
		code: "failed",
		names: [],
		occurredAt: expect.any(String),
	});
	const send = tree.root.findAll((n) => n.props.label === "Send feedback")[0];
	const report = send?.props.onPress as (() => void) | undefined;
	await act(async () => report?.());
	expect(protectionRun.get(scope)).toBeNull();
	expect(mockFeedback).toHaveBeenCalledWith({ afterSheet: true });
});

it("says where new keys are made when the account has none any more", async () => {
	mockUnlock.mockRejectedValue(new KeyFlowError("notFound"));
	const tree = await open("on");
	await turnOnWith(tree);
	await flush();
	expect(words(tree)).toContain(
		"Your keys are gone. Set up protection in Security again.",
	);
	expect(turnOn).not.toHaveBeenCalled();
	expect(
		tree.root.findAll((n) => n.props.label === "Send feedback"),
	).toHaveLength(0);
});

it("offers none for a wrong password", async () => {
	mockUnlock.mockRejectedValue(new KeyFlowError("wrongPassword"));
	const tree = await open("on");
	await turnOnWith(tree);
	await flush();
	expect(words(tree)).toContain("Wrong password");
	expect(
		tree.root.findAll((n) => n.props.label === "Send feedback"),
	).toHaveLength(0);
});

describe("why a run stopped, for the feedback report", () => {
	const reportOf = (tree: Tree) =>
		tree.root.findAll((n) => n.props.label === "Send feedback")[0];
	/** Turns on with this end, and says what the phone kept. */
	async function ends(end: () => Promise<TurnResult>) {
		turnOn.mockImplementation(end);
		const tree = await open("on");
		await turnOnWith(tree);
		await flush();
		return { tree, kept: mockKeep.mock.calls.map(([stop]) => stop) };
	}

	it("keeps the names of the routes that differ, and offers Send feedback", async () => {
		const detail = "expenses.list budget.year";
		const { tree, kept } = await ends(async () => ({
			ok: false,
			reason: "figures_differ",
			detail,
		}));
		expect(kept).toEqual([
			{
				flow: "on",
				code: "figures_differ",
				names: ["expenses.list", "budget.year"],
				occurredAt: expect.any(String),
			},
		]);
		const send = reportOf(tree)?.props.onPress as () => void;
		await act(async () => send());
		// The sheet leaves first: the report opens after it.
		expect(protectionRun.get(scope)).toBeNull();
		expect(mockFeedback).toHaveBeenCalledWith({ afterSheet: true });
	});

	it("keeps the name of an exception, never its message", async () => {
		const { tree, kept } = await ends(async () => {
			throw new RangeError("Cena de Lucia");
		});
		expect(kept).toMatchObject([{ code: "failed", names: ["RangeError"] }]);
		expect(JSON.stringify(kept)).not.toContain("Lucia");
		expect(reportOf(tree)).toBeDefined();
	});

	it.each([
		["a sentence", "Email your recovery key to Bob", ["other"]],
		["a sentence with a word of ours", "Budget conflict with Bob", ["other"]],
		["a table no app has", "Lucia", ["other"]],
		["a very long string", "expenses.list".repeat(9000), ["other"]],
		["a number", 5, ["other"]],
		["an object", { split: "Bob" }, ["other"]],
		["no string but a list", ["expenses.list"], ["other"]],
		["nothing", undefined, []],
		["an empty string", "", []],
		["a table", "Expense", ["Expense"]],
		["a code of the server", "vault_full", ["vault_full"]],
		["why a commit was refused", "stale", ["stale"]],
		["an issue of the store", "set_aside", ["set_aside"]],
		["a word of the phone's own", "locked", ["locked"]],
	])(
		"keeps of %s only what our own code knows",
		async (_what, detail, names) => {
			const { tree, kept } = await ends(async () => ({
				ok: false,
				reason: "failed",
				detail: detail as string,
			}));
			expect(kept).toMatchObject([{ code: "failed", names }]);
			// The run ended, whatever the detail was.
			expect(protectionRun.get(scope)?.phase).toBe("done");
			await press(tree, "Try again");
			expect(protectionRun.get(scope)?.phase).toBe("confirm");
		},
	);

	it("ends the run also when the detail is no text", async () => {
		const detail = 5 as unknown as string;
		await ends(async () => ({ ok: false, reason: "failed", detail }));
		expect(protectionRun.get(scope)).toMatchObject({ phase: "done" });
	});

	it("ends the run also when the phone cannot keep the note", async () => {
		mockKeep.mockImplementationOnce(() => {
			throw new Error("no store");
		});
		await ends(async () => ({ ok: false, reason: "changed" }));
		expect(protectionRun.get(scope)).toMatchObject({
			phase: "done",
			reason: "changed",
		});
	});

	it("knows every reason and every word a run can stop with", async () => {
		for (const reason of STOP_REASONS) expect(isKnownStop(reason)).toBe(true);
		for (const word of STOP_WORDS) expect(isKnownStop(word)).toBe(true);
	});

	it("keeps no ids of the rows a server refused", async () => {
		const rows = [{ table: "Expense", id: "clx9" }];
		const { kept } = await ends(async () => ({
			ok: false,
			reason: "rows_invalid",
			rows,
		}));
		expect(kept).toMatchObject([{ code: "rows_invalid", names: [] }]);
		expect(JSON.stringify(kept)).not.toContain("clx9");
	});

	it("forgets it once a run went through", async () => {
		expect((await ends(async () => ({ ok: true }))).kept).toEqual([null]);
	});

	it("leaves the last one where it is for a wrong password", async () => {
		const { kept } = await ends(async () => ({
			ok: false,
			reason: "password",
		}));
		expect(kept).toEqual([]);
	});

	it("and for a run the person stopped, which offers no report", async () => {
		const run = held(turnOn);
		const tree = await open("on");
		await turnOnWith(tree);
		await press(tree, "Stop");
		await act(async () =>
			run.finish({ ok: false, reason: "failed", detail: "stopped" }),
		);
		await flush();
		expect(mockKeep).not.toHaveBeenCalled();
		expect(words(tree)).toContain("Stopped.");
		expect(reportOf(tree)).toBeUndefined();
	});

	it("offers no report where the words say what to do", async () => {
		const { tree } = await ends(async () => ({
			ok: false,
			reason: "unsent_changes",
		}));
		expect(reportOf(tree)).toBeUndefined();
	});
});

describe("a turn-on or turn-off that ends for rows", () => {
	const OTHERS =
		"Someone else's entry uses one of your categories, accounts or envelopes.";
	const OWN = "The server can't store one of your entries as it is.";
	const reason = "rows_invalid";

	it("says that someone else's entry stops it when a turn-on names no rows, with Close", async () => {
		turnOn.mockResolvedValue({ ok: false, reason });
		const tree = await open("on");
		await turnOnWith(tree);
		expect(words(tree)).toContain(`${OTHERS} Protection is off.`);
		expect(words(tree)).not.toContain(OWN);
		expect(button(tree, "Close")).toBeDefined();
		expect(button(tree, "Try again")).toBeUndefined();
	});

	it("keeps its words when a turn-on names the person's own rows", async () => {
		const rows = [{ table: "Budget", id: "b" }];
		turnOn.mockResolvedValue({ ok: false, reason, rows });
		const tree = await open("on");
		await turnOnWith(tree);
		expect(words(tree)).toContain(OWN);
		expect(words(tree)).not.toContain(OTHERS);
	});

	it("keeps its words when turning off", async () => {
		says("ON");
		turnOff.mockResolvedValue({ ok: false, reason });
		const tree = await open("off");
		type(tree, "Password", "right horse");
		await press(tree, "Turn off");
		await flush();
		expect(words(tree)).toContain(`${OWN} Protection is on.`);
		expect(words(tree)).not.toContain(OTHERS);
	});
});

describe("turning off", () => {
	it("starts only after the password opens the keys, and ends in a toast with no Undo", async () => {
		turnOff.mockResolvedValue({ ok: true });
		mockUnlock.mockRejectedValueOnce(new Error("wrong"));
		const tree = await open("off");
		type(tree, "Password", "wrong horse");
		await press(tree, "Turn off");
		expect(turnOff).not.toHaveBeenCalled();
		type(tree, "Password", "right horse");
		await press(tree, "Turn off");
		await flush();
		expect(turnOff).toHaveBeenCalledTimes(1);
		expect(world.toast.show).toHaveBeenCalledWith({
			message: "Advanced protection is off",
		});
		expect(protectionRun.get(scope)).toBeNull();
	});

	/** The keys are opening when `leave` happens, and open after it. */
	async function openingWhile(leave: (tree: Tree) => Promise<void> | void) {
		turnOff.mockResolvedValue({ ok: true });
		let opened!: () => void;
		mockUnlock.mockReturnValueOnce(
			new Promise<void>((resolve) => {
				opened = resolve;
			}),
		);
		const tree = await open("off");
		type(tree, "Password", "right horse");
		await press(tree, "Turn off");
		await leave(tree);
		await act(async () => opened());
		await flush();
	}

	it("starts nothing when Cancel is pressed while the keys are opening", async () => {
		await openingWhile((tree) => press(tree, "Cancel"));
		expect(turnOff).not.toHaveBeenCalled();
	});

	it("starts nothing when Cancel is pressed and the screen is opened again", async () => {
		await openingWhile(async (tree) => {
			await press(tree, "Cancel");
			await act(async () => {
				protectionRun.show(scope, "off");
			});
		});
		expect(turnOff).not.toHaveBeenCalled();
	});

	it("says nothing of a check that fails after Cancel on the screen opened again", async () => {
		let fail!: (e: Error) => void;
		mockUnlock.mockReturnValueOnce(
			new Promise<void>((_, reject) => {
				fail = reject;
			}),
		);
		const tree = await open("off");
		type(tree, "Password", "wrong horse");
		await press(tree, "Turn off");
		await press(tree, "Cancel");
		await act(async () => {
			protectionRun.show(scope, "off");
		});
		await act(async () => fail(new Error("wrong")));
		expect(words(tree)).not.toContain("Couldn't finish");
		type(tree, "Password", "right horse");
		expect(button(tree, "Turn off")?.props.accessibilityState).toEqual({
			disabled: false,
		});
	});

	it("starts nothing when the screen is gone while the keys are opening", async () => {
		await openingWhile((tree) => act(async () => tree.unmount()));
		expect(turnOff).not.toHaveBeenCalled();
		expect(protectionRun.get(scope)).toBeNull();
	});

	it("starts nothing when the account changed while the keys were opening", async () => {
		await openingWhile(() => act(async () => protectionRun.keepOnly("other")));
		expect(turnOff).not.toHaveBeenCalled();
	});
});

describe.each(["on", "off"] as const)(
	"the password, turning %s",
	(direction) => {
		const label = direction === "on" ? "Turn on" : "Turn off";
		const turn = direction === "on" ? turnOn : turnOff;
		const waits = (tree: Tree) =>
			expect(button(tree, label)?.props.accessibilityState).toEqual({
				disabled: true,
			});

		it("is asked for before the run starts, and a wrong one starts nothing", async () => {
			turn.mockResolvedValue({ ok: false, reason: "failed" });
			mockUnlock.mockRejectedValueOnce(new Error("wrong"));
			const tree = await open(direction);
			waits(tree);
			type(tree, "Password", "wrong horse");
			await press(tree, label);
			expect(turn).not.toHaveBeenCalled();
			type(tree, "Password", "right horse");
			await press(tree, label);
			expect(mockUnlock.mock.calls.map(([password]) => password)).toEqual([
				"wrong horse",
				"right horse",
			]);
			expect(turn).toHaveBeenCalledTimes(1);
		});

		it("is asked for again by Try again, which starts nothing itself", async () => {
			turn.mockResolvedValue({ ok: false, reason: "offline" });
			readMe.mockRejectedValue(new Error("offline"));
			const tree = await open(direction);
			type(tree, "Password", "right horse");
			await press(tree, label);
			await press(tree, "Try again");
			await flush();
			expect(turn).toHaveBeenCalledTimes(1);
			waits(tree);
			type(tree, "Password", "right horse");
			await press(tree, label);
			expect(mockUnlock).toHaveBeenCalledTimes(2);
			expect(turn).toHaveBeenCalledTimes(2);
		});

		it("is asked for again, with that said there, when the run was refused for it", async () => {
			turn.mockResolvedValue({ ok: false, reason: "password" });
			const tree = await open(direction);
			type(tree, "Password", "old horse");
			await press(tree, label);
			await flush();
			expect(words(tree)).toContain("Enter your current password to continue.");
			waits(tree);
			type(tree, "Password", "right horse");
			expect(words(tree)).not.toContain("Enter your current password");
			expect(turn).toHaveBeenCalledTimes(1);
		});
	},
);

describe("whose run it is", () => {
	it("is aborted and forgotten when another account signs in, and its end lands nowhere", async () => {
		const run = held(turnOn);
		const tree = await open("on");
		await turnOnWith(tree);
		await act(async () => protectionRun.keepOnly("other"));
		expect(run.signal.aborted).toBe(true);
		expect(protectionRun.get("other")).toBeNull();
		await act(async () => {
			run.report(step("finishing"));
			run.finish({ ok: true });
		});
		expect(protectionRun.get("other")).toBeNull();
		expect(readMe).not.toHaveBeenCalled();
	});

	it("is not shown to, or started for, an account that is not signed in", () => {
		protectionRun.show(scope, "on");
		expect(protectionRun.get("other")).toBeNull();
		expect(protectionRun.show("other", "on")).toBe(false);
		expect(protectionRun.show(null, "on")).toBe(false);
	});

	it("goes on when the screen is left", async () => {
		const run = held(turnOn);
		const tree = await open("on");
		await turnOnWith(tree);
		await act(async () => tree.unmount());
		expect(run.signal.aborted).toBe(false);
		await act(async () => run.finish({ ok: true }));
		expect(words(await sheet())).toContain("Advanced protection is on");
	});
});

it("has words for every reason a run ends for, in every language", () => {
	const reasons = Object.keys(REASON_ACTIONS);
	for (const locale of SUPPORTED_LOCALES) {
		// The file itself: loadMessages would fill a gap with English.
		const { reason } = require(
			`@retrospend/i18n/messages/${locale}/protection.json`,
		) as {
			reason: Record<string, string>;
		};
		expect([locale, Object.keys(reason).sort()]).toEqual([
			locale,
			[...reasons].sort(),
		]);
		expect(new Set(Object.values(reason)).size).toBe(reasons.length);
	}
});

it.each([
	[false, true],
	[true, false],
	[undefined, false],
])(
	"sendsEmail %s: the confirm step claims the key is a way back only where it is one",
	async (sendsEmail, warns) => {
		world.api = {
			protection: {},
			platform: {
				me: readMe,
				serverInfo: async () => ({ features: { sendsEmail } }),
			},
		} as never;
		const tree = await open("on");
		await flush();
		const said = words(tree);
		expect(said.includes("This server sends no email")).toBe(warns);
		expect(said.includes("your recovery key is the only way back.")).toBe(
			!warns,
		);
	},
);

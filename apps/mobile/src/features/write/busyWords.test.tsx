import "../../../test/harness";
import { BudgetPreviewLine } from "@/features/budget/BudgetChanges";
import { ChangesBlock } from "@/features/entry/ChangesBlock";
import { runDelete } from "@/features/entry/deleteEntry";
import { PreviewLine } from "@/features/entry/PreviewLine";
import { fetchPreview } from "@/features/entry/preview";
import { useDeleteEntry } from "@/features/entry/useDeleteEntry";
import { useReview } from "@/features/people/useReview";
import { DeleteProjectSheet } from "@/features/projects/DeleteProjectSheet";
import { useArchiveProject } from "@/features/projects/useArchiveProject";
import { useSettleAll } from "@/features/projects/useSettleAll";
import { ConfirmSheet } from "@/features/settle/ConfirmSheet";
import { useSettle } from "@/features/settle/useSettle";
import { useMoneyWrite } from "@/features/write/useMoneyWrite";
import { ASK_AGAIN_MS } from "@/lib/useAskAgain";
import { ChangeList } from "@/ui/ChangeList";
import {
	act,
	lastToast,
	mount,
	pressAsync,
	renderHook,
	wait,
	words,
	world,
} from "../../../test/harness";

jest.mock("@/ui/Sheet", () => require("../../../test/native").sheetMock);
jest.mock("@/ui/Button", () => require("../../../test/native").buttonMock);
jest.mock("@/ui/Glyph", () => ({ Glyph: () => null }));
jest.mock("@/ui/LoadingIndicator", () => ({ LoadingIndicator: () => null }));

// A shared write can wait behind someone who turns Advanced protection on, and
// past the server's limit it is told so (`busy`, 503): nothing was stored, and
// the screens say that instead of their own "Couldn't".

const BUSY = "The server is busy. Try again in a moment.";
let error: { status: number; code: string };
const refuses = async () => {
	throw Object.assign(new Error("English of the server's"), error);
};
const nothing = { changes: [], unchanged: [], unavailable: [] };
beforeEach(() => {
	error = { status: 503, code: "busy" };
	world.api = {
		payments: { previewConfirm: async () => nothing, confirm: refuses },
		projects: {
			previewDelete: async () => nothing,
			delete: refuses,
			update: refuses,
			settleAllPlan: async () => ({ planned: [{ id: "x" }] }),
			previewSettleAll: async () => nothing,
			settleAll: refuses,
		},
		"shared-expenses": { previewAccept: async () => nothing, accept: refuses },
	} as never;
});
const other = () => {
	error = { status: 500, code: "internal" };
};
const none = () => undefined;

const UNREAD =
	"First settle what this phone can't read, in Settings, Advanced protection.";

it("a budget change that needs a record this phone cannot read says where to settle that", async () => {
	error = { status: 409, code: "record_unreadable" };
	const write = {
		input: {},
		idempotencyKey: "k",
		preview: refuses,
		debounceMs: 0,
	};
	const { result: sheet } = await renderHook(() =>
		useMoneyWrite({ ...write, write: refuses }),
	);
	await wait(0);
	expect(sheet.current.status).toBe("unread");
	const line = await mount(
		<BudgetPreviewLine
			data={null}
			preview={null}
			status={sheet.current.status}
		/>,
	);
	expect(words(line)).toContain(UNREAD);
	const list = await mount(<ChangeList status={sheet.current.status} />);
	expect(words(list)).toContain(UNREAD);
	await act(async () => void (await sheet.current.commit()));
	expect(sheet.current.commitFailed).toBe("unread");
});

it("confirming a payment", async () => {
	const show = () =>
		mount(
			<ConfirmSheet
				onClose={none}
				onDone={none}
				payment={{ id: "p", amount: { minor: 100, currency: "ARS" } }}
				person={{ name: "Bob Ray" } as never}
				visible
			/>,
		);
	const tree = await show();
	await wait(0);
	await pressAsync(tree, "Confirm");
	expect(words(tree)).toContain(BUSY);
	other();
	const again = await show();
	await wait(0);
	await pressAsync(again, "Confirm");
	expect(words(again)).not.toContain(BUSY);
	expect(words(again)).toContain("Couldn't");
});

it("undoing a confirmation", async () => {
	const payments = (world.api as never as { payments: Record<string, unknown> })
		.payments;
	payments.confirm = async () => ({ undo: "t" });
	payments.undo = refuses;
	const tree = await mount(
		<ConfirmSheet
			onClose={none}
			onDone={none}
			payment={{ id: "p", amount: { minor: 100, currency: "ARS" } }}
			person={{ name: "Bob Ray" } as never}
			visible
		/>,
	);
	await wait(0);
	await pressAsync(tree, "Confirm");
	await act(async () => void (await lastToast().undo?.onUndo()));
	expect(lastToast().message).toBe(BUSY);
	other();
	await pressAsync(tree, "Confirm");
	await act(async () => void (await lastToast().undo?.onUndo()));
	expect(lastToast().message).toContain("Couldn't undo");
});

it.each(["busy", "preview_busy"])(
	"a dry run the server answers %s",
	async (code) => {
		error = { status: 503, code };
		const fails = (name: string, group = "payments") => {
			const api = world.api as never as Record<string, object>;
			Object.assign(api[group] as object, { [name]: refuses });
		};
		fails("previewConfirm");
		fails("previewDelete", "projects");
		fails("previewSettleAll", "projects");
		fails("previewAccept", "shared-expenses");
		const confirm = await mount(
			<ConfirmSheet
				onClose={none}
				onDone={none}
				payment={{ id: "p", amount: { minor: 100, currency: "ARS" } }}
				person={{ name: "Bob Ray" } as never}
				visible
			/>,
		);
		const gone = await mount(
			<DeleteProjectSheet
				onClose={none}
				onDeleted={none}
				projectId="p"
				projectName="Trip"
				visible
			/>,
		);
		const all = await renderHook(() => useSettleAll("p", true));
		const review = await renderHook(() => useReview("e", "accept", "", true));
		await wait(0);
		expect(words(confirm)).toContain(BUSY);
		expect(words(gone)).toContain(BUSY);
		expect(all.result.current.previewFailed).toBe("busy");
		expect(review.result.current.previewFailed).toBe("busy");
	},
);

// A busy dry run left Save or Confirm off until the sheet was opened anew.
it("asks a busy dry run again after a pause", async () => {
	jest.useFakeTimers();
	const busyOnce = () => {
		let asked = 0;
		return jest.fn(async () => {
			if (asked++ === 0) return refuses();
			return nothing;
		});
	};
	const later = async (ms: number) => {
		await act(async () => void jest.advanceTimersByTime(ms));
		await act(async () => undefined);
	};
	const api = world.api as never as Record<string, Record<string, unknown>>;
	const confirms = busyOnce();
	const deletes = busyOnce();
	const settles = busyOnce();
	const reviews = busyOnce();
	const writes = busyOnce();
	Object.assign(api.payments as object, { previewConfirm: confirms });
	Object.assign(api.projects as object, {
		previewDelete: deletes,
		previewSettleAll: settles,
	});
	Object.assign(api["shared-expenses"] as object, { previewAccept: reviews });
	await mount(
		<ConfirmSheet
			onClose={none}
			onDone={none}
			payment={{ id: "p", amount: { minor: 100, currency: "ARS" } }}
			person={{ name: "Bob Ray" } as never}
			visible
		/>,
	);
	await mount(
		<DeleteProjectSheet
			onClose={none}
			onDeleted={none}
			projectId="p"
			projectName="Trip"
			visible
		/>,
	);
	const all = await renderHook(() => useSettleAll("p", true));
	const review = await renderHook(() => useReview("e", "accept", "", true));
	const form = await renderHook(() =>
		useMoneyWrite({
			input: {},
			idempotencyKey: "k",
			preview: writes,
			write: refuses,
			debounceMs: 0,
		}),
	);
	await later(1);
	await later(ASK_AGAIN_MS);
	await later(1);
	for (const asked of [confirms, deletes, settles, reviews, writes])
		expect(asked).toHaveBeenCalledTimes(2);
	expect(all.result.current.previewFailed).toBe(false);
	expect(review.result.current.preview).toBe(nothing);
	expect(form.result.current.status).toBe("ready");
	// Answered: it is not asked any more.
	await later(ASK_AGAIN_MS * 3);
	expect(confirms).toHaveBeenCalledTimes(2);
	jest.useRealTimers();
});

it("asks a busy settle-up dry run again", async () => {
	jest.useFakeTimers();
	const previewRecord = jest
		.fn(async () => nothing as never)
		.mockImplementationOnce(refuses);
	Object.assign(world.api as object, {
		people: {
			settle: async () => ({
				currency: "ARS",
				direction: "incoming",
				lines: [],
				parts: [],
				rates: [],
				rateTypes: [],
			}),
		},
		payments: { previewRecord },
	});
	await renderHook(() => useSettle({ type: "user", id: "p" }, true));
	const later = async (ms: number) => {
		await act(async () => void jest.advanceTimersByTime(ms));
		await act(async () => undefined);
	};
	await later(1);
	await later(ASK_AGAIN_MS);
	expect(previewRecord).toHaveBeenCalledTimes(2);
	jest.useRealTimers();
});

it("a form's dry run", async () => {
	const { result } = await renderHook(() =>
		useMoneyWrite({
			input: {},
			idempotencyKey: "k",
			preview: refuses,
			write: refuses,
			debounceMs: 0,
		}),
	);
	await wait(10);
	expect(result.current.status).toBe("busy");
	const block = await mount(<ChangeList status={result.current.status} />);
	expect(words(block)).toContain(BUSY);
	const line = await mount(
		<BudgetPreviewLine data={null} preview={null} status="busy" />,
	);
	expect(words(line)).toContain(BUSY);
});

it("the composer's dry run", async () => {
	const api = { expenses: { previewCreate: refuses } } as never;
	const state = await fetchPreview(api, {
		entity: "expenses",
		label: "x",
		body: { currency: "ARS" },
	} as never);
	expect(state).toMatchObject({ status: "refused", reason: "busy" });
	for (const block of [
		<ChangesBlock idle="" key="block" state={state} />,
		<PreviewLine key="line" state={state} />,
	])
		expect(words(await mount(block))).toContain(BUSY);
});

it("asking to delete an expense", async () => {
	Object.assign(world.api as object, { expenses: { previewDelete: refuses } });
	const { result } = await renderHook(() => useDeleteEntry());
	const ask = () =>
		act(async () => result.current({ id: "e", shared: false, title: "Tea" }));
	await ask();
	expect(lastToast().message).toBe(BUSY);
	// Income in an account this phone cannot read.
	error = { status: 409, code: "record_unreadable" };
	await ask();
	expect(lastToast().message).toBe(UNREAD);
	other();
	await ask();
	expect(lastToast().message).toContain("Couldn't delete");
});

it("a delete that is refused after its dry run was not", async () => {
	const expenses = { delete: refuses };
	const api = { expenses } as never;
	const target = { id: "e", shared: false };
	error = { status: 409, code: "record_unreadable" };
	expect(await runDelete(api, target, "k")).toEqual({ status: "unread" });
	other();
	expect(await runDelete(api, target, "k")).toEqual({ status: "refused" });
});

it("deleting a project", async () => {
	const tree = await mount(
		<DeleteProjectSheet
			onClose={none}
			onDeleted={none}
			projectId="p"
			projectName="Trip"
			visible
		/>,
	);
	await wait(0);
	await pressAsync(tree, "Delete project");
	expect(words(tree)).toContain(BUSY);
	expect(words(tree)).not.toContain("Couldn't delete");
});

it("restoring a project", async () => {
	const { result } = await renderHook(() => useArchiveProject(none));
	const restore = () =>
		act(async () => result.current.restore({ id: "p", name: "Trip" }));
	await restore();
	expect(lastToast().message).toBe(BUSY);
	other();
	await restore();
	expect(lastToast().message).not.toBe(BUSY);
});

it("settling everything in a project, and answering a share, tell their sheets", async () => {
	const all = await renderHook(() => useSettleAll("p", true));
	await wait(0);
	await act(async () => void (await all.result.current.record()));
	expect(all.result.current.recordFailed).toBe("busy");
	const review = await renderHook(() => useReview("e", "accept", "", true));
	await wait(0);
	await act(async () => void (await review.result.current.send()));
	expect(review.result.current.failed).toBe("busy");
	other();
	await act(async () => void (await review.result.current.send()));
	expect(review.result.current.failed).toBe("error");
});

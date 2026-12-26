// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { keyedServer } from "~/test/keyed-server";
import { CorrectSheet } from "./correct-sheet";

// Correct a split when a save gets no answer: 1,500 sent, 2,000 typed over it.
// What the form itself does is not in question, so it is only its amount here.

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const m = vi.hoisted(() => ({
	server: null as unknown as ReturnType<
		typeof import("~/test/keyed-server").keyedServer
	>,
	draft: { title: "Asado", minor: 0, others: [], currency: "ARS" },
	submit: (async () => undefined) as () => Promise<unknown>,
	toasts: [] as { text: string; hasUndo: boolean }[],
	/** The dry run says no. */
	isRefused: false,
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {} }) }));
vi.mock("next-intl", () => ({
	useTranslations: () => (key: string, values?: { words?: string }) =>
		values?.words ? `${key} ${values.words}` : key,
}));
vi.mock("~/components/ui/toast", () => ({
	useToast: () => ({
		saved: (text: string, options?: { undo?: unknown }) =>
			m.toasts.push({ text, hasUndo: !!options?.undo }),
		failed: (text: string) => m.toasts.push({ text, hasUndo: false }),
	}),
}));
vi.mock("~/components/ui/sheet", () => ({
	Sheet: (props: { onSubmit?: typeof m.submit }) => {
		if (props.onSubmit) m.submit = props.onSubmit;
		return null;
	},
}));
vi.mock("~/components/ui/unsaved-changes-dialog", () => ({
	UnsavedChangesDialog: () => null,
}));
vi.mock("~/components/money/use-money-locale", () => ({
	useMoneyLocale: () => "en-US",
}));
vi.mock("~/components/money/money-input", () => ({ MoneyInput: () => null }));
vi.mock("~/hooks/use-session", () => ({
	useSession: () => ({ data: { user: { id: "me", name: "Me" } } }),
}));
vi.mock("~/hooks/use-settings", () => ({ useSettings: () => ({ data: {} }) }));
vi.mock("../entry/shared-ui", () => ({
	Field: () => null,
	useEntryCatalog: () => ({ data: { homeCurrency: "ARS", categories: [] } }),
}));
vi.mock("../entry/expense/category-line", () => ({ CategoryLine: () => null }));
vi.mock("../entry/expense/split-section", () => ({ SplitSection: () => null }));
vi.mock("../entry/expense/split-view", () => ({ sharesOf: () => [] }));
vi.mock("../entry/expense/draft", () => ({ validate: () => ({}) }));
vi.mock("../entry/expense/use-expense-draft", () => ({
	useExpenseDraft: () => ({ d: m.draft }),
}));
vi.mock("../entry/expense/use-expense-load", () => ({
	useExpenseLoad: () => ({ loaded: { draft: m.draft } }),
}));
vi.mock("./correction-changes", () => ({
	CorrectionChanges: () => null,
	personKey: () => "",
}));
vi.mock("./correction-input", () => ({
	correctionInput: (d: { minor: number }, { id }: { id: string }) => ({
		id,
		amount: d.minor,
	}),
}));
vi.mock("./use-preview", async () => {
	const { useEffect, useRef } = await import("react");
	return {
		usePreview: (run: (i: unknown) => Promise<unknown>, input: object) => {
			const latest = useRef({ run, input });
			latest.current = { run, input };
			const key = JSON.stringify([input, m.isRefused]);
			useEffect(() => {
				if (key) latest.current.run(latest.current.input).catch(() => {});
			}, [key]);
			return { fresh: true, data: { value: { transactionIds: ["x"] } } };
		},
	};
});
vi.mock("~/trpc/react", () => {
	type Options = { trpc: { context: { idempotencyKey: string } } };
	const save = (options: Options) => ({
		trpc: { path: "corrections.correct.save" },
		mutateAsync: (input: never) =>
			m.server.write(
				"corrections.correct.save",
				input,
				options.trpc.context.idempotencyKey,
			),
	});
	const preview = () => ({
		mutateAsync: async () => {
			if (m.isRefused)
				throw Object.assign(new Error(), {
					data: { code: "CONFLICT", httpStatus: 409 },
				});
		},
	});
	const undo = () => ({ mutateAsync: async () => {} });
	return {
		api: {
			profile: { getMyAvatar: { useQuery: () => ({}) } },
			corrections: {
				correct: {
					preview: { useMutation: preview },
					save: { useMutation: save },
				},
				undoCorrection: { save: { useMutation: undo } },
			},
			useUtils: () => ({
				invalidate: async () => {},
				client: {
					writes: { ask: { mutate: (q: never) => m.server.ask(q) } },
				},
			}),
		},
	};
});

let root: Root;
const onDone = vi.fn();
const amount = (minor: number) =>
	act(async () => {
		m.draft = { ...m.draft, minor };
		root.render(
			createElement(CorrectSheet, { id: "s", onBack: () => {}, onDone }),
		);
	});
const save = (ms = 0) =>
	act(async () => {
		const end = m.submit();
		await vi.advanceTimersByTimeAsync(ms);
		await end;
	});
beforeEach(() => {
	vi.useFakeTimers();
	m.server = keyedServer();
	m.toasts = [];
	m.isRefused = false;
	onDone.mockClear();
	root = createRoot(document.createElement("div"));
});
afterEach(async () => {
	await act(async () => root.unmount());
	vi.useRealTimers();
});

it("saves as ever: one write, its toast with Undo", async () => {
	m.server.answer = () => ({
		value: { transactionIds: ["c1"], resolvedRequests: [] },
	});
	await amount(150_000);
	await save();
	expect(m.server.presses).toBe(1);
	expect(m.server.asked).toBe(0);
	expect(m.toasts).toEqual([{ text: "saved", hasUndo: true }]);
	expect(onDone).toHaveBeenCalledTimes(1);
});

it.each(["the next press", "a refused dry run"])(
	"1,500 lands late: %s ends the sheet on it, without an Undo of rows nobody named",
	async (by) => {
		await amount(150_000);
		m.server.next = "late";
		await save(8_000);
		m.server.late[0]?.();
		m.isRefused = by === "a refused dry run";
		await amount(200_000);
		if (by === "the next press") await save();
		expect(m.server.stored).toMatchObject([{ input: { amount: 150_000 } }]);
		expect(m.toasts).toEqual([
			{ text: "failed", hasUndo: false },
			{ text: "earlier saved", hasUndo: false },
		]);
		expect(onDone).toHaveBeenCalledTimes(1);
	},
);

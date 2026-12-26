// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useSavedRow } from "./use-saved-row";

// The web's saved row under an open form, rendered for real: the names a press
// of Save leaves behind.

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface Row {
	amount: string;
	title: string;
	stamp: number;
}
type Draft = Omit<Row, "stamp">;

const answered = (code: string, problem?: string) =>
	Object.assign(new Error(code), {
		data: { code, httpStatus: 400, problem },
	});

async function openForm() {
	const opened: Row = { amount: "10", title: "Kiosk", stamp: 1 };
	const server = { row: opened };
	const seen = { draft: opened as Draft };
	let form!: ReturnType<typeof useSavedRow<Row, Draft, keyof Draft>>;
	function Form() {
		form = useSavedRow<Row, Draft, keyof Draft>({
			opened,
			draftOf: (row) => ({
				amount: row?.amount ?? "",
				title: row?.title ?? "",
			}),
			draft: seen.draft,
			setDraft: (draft) => {
				seen.draft = draft;
			},
			merge: {
				fields: {
					amount: { names: ["amount"], saved: (d) => d.amount },
					title: { names: ["title"], saved: (d) => d.title },
				},
			},
			stampOf: (row) => row.stamp,
			read: async () => server.row,
			cancel: () => {},
			onSaved: () => {},
			onFailed: () => {},
		});
		return null;
	}
	const root = createRoot(document.createElement("div"));
	const type = (patch: Partial<Draft>) =>
		act(async () => {
			seen.draft = { ...seen.draft, ...patch };
			root.render(createElement(Form));
		});
	await type({});
	return {
		server,
		seen,
		type,
		/** A press of Save, and how it ends. */
		press: (error: Error) =>
			act(async () => {
				form.begin();
				await form.failed(error);
			}),
		moved: () => form.moved,
		close: () => act(async () => root.unmount()),
	};
}

const STALE = answered("CONFLICT", "expense_changed");

it("a save the server refused leaves no names: what was put back follows the other device", async () => {
	const form = await openForm();
	await form.type({ amount: "30" });
	await form.press(answered("BAD_REQUEST"));
	// Undo changes, and something else typed.
	await form.type({ amount: "10", title: "Bar" });
	form.server.row = { amount: "25", title: "Kiosk", stamp: 2 };
	await form.press(STALE);
	expect(form.seen.draft).toEqual({ amount: "25", title: "Bar" });
	expect(form.moved()).toEqual([]);
	await form.close();
});

it("one nobody answered keeps them: what was typed back stays and is named", async () => {
	vi.useFakeTimers();
	const form = await openForm();
	await form.type({ amount: "30" });
	await form.press(new TypeError("Failed to fetch"));
	// Three reads, and the row is the old one each time.
	for (const ms of [2_000, 5_000])
		await act(() => vi.advanceTimersByTimeAsync(ms));
	await form.type({ amount: "10", title: "Bar" });
	// Only now does the 30 land, and refuses the next save.
	form.server.row = { amount: "30", title: "Kiosk", stamp: 2 };
	await form.press(STALE);
	expect(form.seen.draft).toEqual({ amount: "10", title: "Bar" });
	expect(form.moved()).toEqual(["amount"]);
	await form.close();
	vi.useRealTimers();
});

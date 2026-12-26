import { describe, expect, it } from "vitest";
import type { EditFields } from "./edit-rebase";
import { isUnheard, settleSave } from "./save-outcome";

describe("whether anybody can tell how a save ended", () => {
	const v1 = (status: number, code: string) =>
		Object.assign(new Error(), { status, code, data: { status, code } });
	const web = (httpStatus: number, code: string) =>
		Object.assign(new Error(), { data: { code, httpStatus, path: "x" } });

	it("the app's own answer tells, whatever its status", () => {
		for (const error of [
			v1(409, "expense_changed"),
			v1(503, "busy"),
			v1(500, "internal"),
			v1(401, "unauthenticated"),
			web(409, "CONFLICT"),
			web(500, "INTERNAL_SERVER_ERROR"),
		])
			expect(isUnheard(error)).toBe(false);
	});

	it("no answer, a gateway's and one still being written do not", () => {
		for (const error of [
			new TypeError("Network request failed"),
			// What the client makes of a proxy's page: a status and no document.
			...[408, 502, 503, 504].map((status) =>
				Object.assign(new Error(), { status, code: "BAD_GATEWAY" }),
			),
			Object.assign(new Error(), {
				status: 502,
				code: "BAD_GATEWAY",
				data: "<html>",
			}),
			v1(409, "idempotency_in_progress"),
			undefined,
		])
			expect(isUnheard(error)).toBe(true);
	});
});

interface Draft {
	title: string;
	amount: string;
	/** Null: the server picks. */
	rate: string | null;
}
const FIELDS: EditFields<Draft, keyof Draft> = {
	title: { names: ["title"], saved: (d) => d.title.trim() },
	amount: { names: ["amount"], saved: (d) => Number(d.amount) },
	rate: {
		names: ["rate"],
		saved: (d) => d.rate,
		isOpen: (d) => d.rate === null,
	},
};
const opened: Draft = { title: "Kiosk", amount: "20", rate: "blue" };
const settle = (
	mine: Partial<Draft>,
	now: Partial<Draft>,
	{ isSameRow = false, from = opened } = {},
) =>
	settleSave({
		fields: FIELDS,
		opened: from,
		mine: { ...from, ...mine },
		now: { ...opened, ...now },
		isSameRow,
	});

describe("the row read after a save nobody can tell of", () => {
	it("holds what is on the screen: saved, also written another way", () => {
		expect(settle({ amount: "30" }, { amount: "30.00" }).kind).toBe("saved");
	});

	it("is the one the form opened with: nothing was saved", () => {
		const same = { isSameRow: true };
		expect(settle({ amount: "30" }, {}, same).kind).toBe("unsaved");
		// An account's name and balance move without its version.
		expect(settle({ title: "Bar" }, { amount: "12.75" }, same)).toMatchObject({
			kind: "moved",
			draft: { title: "Bar", amount: "12.75" },
			both: [],
		});
	});

	it("30 was sent and 40 typed since: 40 is open over the 30, which is named", () => {
		expect(settle({ amount: "40" }, { amount: "30" })).toMatchObject({
			kind: "moved",
			draft: { amount: "40" },
			both: ["amount"],
		});
	});

	it("30 was sent and 20 typed back since is not saved, though 20 is what the form opened with", () => {
		expect(settle({ title: "Bar" }, { title: "Bar", amount: "30" }).kind).toBe(
			"moved",
		);
	});

	it("one part of two saves is not both", () => {
		expect(
			settle({ title: "Bar", amount: "30" }, { title: "Bar" }),
		).toMatchObject({ kind: "moved", draft: { title: "Bar", amount: "30" } });
	});

	it("a rate the server picked is the one that was left to it, a picked one is not", () => {
		const from = { title: "", amount: "", rate: null };
		const typed = { title: "Kiosk", amount: "20" };
		expect(settle(typed, { rate: "blue" }, { from }).kind).toBe("saved");
		expect(
			settle({ ...typed, rate: "mep" }, { rate: "blue" }, { from }),
		).toMatchObject({ kind: "moved", draft: { rate: "mep" } });
	});
});

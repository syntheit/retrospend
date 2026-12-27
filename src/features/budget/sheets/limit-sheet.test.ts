// @vitest-environment jsdom
import { loadCatalog } from "@retrospend/i18n/load";
import { NextIntlClientProvider } from "next-intl";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { SetLimitSheet } from "./limit-sheet";

// The sheet's line names the limit that holds this month, which its row shows,
// not the standing one that the field starts from.

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const en = await loadCatalog("en");

const s = vi.hoisted(() => ({
	env: {} as unknown,
	field: "",
	sent: null as unknown,
	asked: null as unknown,
	type: (() => {}) as (text: string) => void,
}));
const ars = (minor: number) => ({ minor, currency: "ARS" });

vi.mock("~/trpc/react", () => {
	const useMutation = () => ({ mutateAsync: async () => null });
	const route = { useMutation };
	return {
		api: {
			envelope: {
				setLimit: route,
				setLimitPreview: route,
				revertLimit: route,
			},
		},
	};
});
vi.mock("./use-month", () => ({
	useMonth: (month?: number) => {
		s.asked = month;
		return {
			data: { book: { currency: "ARS" } },
			loading: false,
			byId: new Map([["e1", s.env]]),
			envelopes: [],
		};
	},
}));
vi.mock("./pool", () => ({ usePoolName: () => "" }));
vi.mock("./use-write", () => ({
	newId: () => "id",
	useBudgetWrite: () => ({ money: () => "" }),
}));
vi.mock("./use-money-write", () => ({
	useSheetKey: () => ({ options: {} }),
	useKeyedWrite: (o: { input: unknown }) => {
		s.sent = o.input;
		return { ready: false };
	},
}));
vi.mock("~/components/ui/sheet", () => ({
	Sheet: (p: { children: unknown }) => p.children,
}));
vi.mock("~/components/money/money-input", () => ({
	MoneyInput: (p: { value: string; onChange: (text: string) => void }) => {
		s.field = p.value;
		s.type = p.onChange;
		return null;
	},
}));
vi.mock("./envelope-select", () => ({ EnvelopeSelect: () => null }));
vi.mock("./movement-changes", () => ({ MovementChanges: () => null }));

function line(
	assigned: number,
	standing: number | null,
	{ typed, hasLimit = true }: { typed?: string; hasLimit?: boolean } = {},
) {
	s.env = {
		id: "e1",
		name: "Groceries",
		activity: ars(-1_200),
		assigned: ars(assigned),
		hasLimit,
		target:
			standing === null ? null : { kind: "MONTHLY", amount: ars(standing) },
	};
	const sheet = h(SetLimitSheet, {
		open: true,
		onClose: () => {},
		month: 202612,
		envelopeId: "e1",
	});
	const root = createRoot(document.body);
	act(() =>
		root.render(
			h(NextIntlClientProvider, {
				locale: "en",
				messages: en,
				timeZone: "UTC",
				children: sheet,
			}),
		),
	);
	if (typed !== undefined) act(() => s.type(typed));
	const said = document.querySelector("p")?.textContent ?? "";
	act(() => root.unmount());
	return said.replace(/\s/g, " ");
}

describe("the limit sheet's line", () => {
	it("names this month's limit over a standing one, and starts from it", () => {
		expect(line(8_000, 5_000)).toMatch(/spent of a \D*80 limit\.$/);
		expect(s.field).toMatch(/^80/);
	});

	it("names a limit of this month only, and starts from it", () => {
		expect(line(8_000, null)).toMatch(/spent of a \D*80 limit\.$/);
		expect(s.field).toMatch(/^80/);
	});

	it("says only what was spent without one, over an empty field", () => {
		// The 10 it holds was moved in: that is no limit.
		expect(line(1_000, null, { hasLimit: false })).toMatch(/spent\.$/);
		expect(s.field).toBe("");
	});

	it("reads this month, the one a limit is set for, on any month's page", () => {
		line(8_000, null);
		expect(s.asked).toBeUndefined();
	});

	it("sends nothing while this month's limit stands as it is", () => {
		line(8_000, null);
		expect(s.sent).toBeNull();
		line(8_000, null, { typed: "90" });
		expect(s.sent).toMatchObject({ amountMinor: 9_000, scope: "THIS_MONTH" });
	});
});

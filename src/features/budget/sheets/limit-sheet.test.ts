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

const s = vi.hoisted(() => ({ env: {} as unknown, field: "" }));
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
	useMonth: () => ({
		data: { book: { currency: "ARS" } },
		loading: false,
		byId: new Map([["e1", s.env]]),
		envelopes: [],
	}),
}));
vi.mock("./pool", () => ({ usePoolName: () => "" }));
vi.mock("./use-write", () => ({
	newId: () => "id",
	useBudgetWrite: () => ({ money: () => "" }),
}));
vi.mock("./use-money-write", () => ({
	useSheetKey: () => ({ options: {} }),
	useKeyedWrite: () => ({ ready: false }),
}));
vi.mock("~/components/ui/sheet", () => ({
	Sheet: (p: { children: unknown }) => p.children,
}));
vi.mock("~/components/money/money-input", () => ({
	MoneyInput: (p: { value: string }) => {
		s.field = p.value;
		return null;
	},
}));
vi.mock("./envelope-select", () => ({ EnvelopeSelect: () => null }));
vi.mock("./movement-changes", () => ({ MovementChanges: () => null }));

function line(assigned: number, standing: number | null) {
	s.env = {
		id: "e1",
		name: "Groceries",
		activity: ars(-1_200),
		assigned: ars(assigned),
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
	const said = document.querySelector("p")?.textContent ?? "";
	act(() => root.unmount());
	return said.replace(/\s/g, " ");
}

describe("the limit sheet's line", () => {
	it("names this month's limit over a standing one, and starts from the standing one", () => {
		expect(line(8_000, 5_000)).toMatch(/spent of a \D*80 limit\.$/);
		expect(s.field).toMatch(/^50/);
	});

	it("names a limit of this month only", () => {
		expect(line(8_000, null)).toMatch(/spent of a \D*80 limit\.$/);
		expect(s.field).toBe("");
	});

	it("says only what was spent without one", () => {
		expect(line(0, null)).toMatch(/spent\.$/);
	});
});

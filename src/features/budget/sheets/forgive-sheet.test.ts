// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ForgiveSheet } from "./forgive-sheet";

// What the sheet says a forgive changes: the envelope it charges, by its name,
// whether somebody picked it or not. The figures are the server's.

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const m = vi.hoisted(() => ({
	pick: (() => {}) as (value: string) => void,
	places: [] as { value: string; name: string }[],
}));
vi.mock("next-intl", () => {
	const t = (key: string, values: Record<string, unknown> = {}) =>
		[key, ...Object.values(values).filter((v) => typeof v === "string")].join(
			" ",
		);
	return {
		useTranslations: () => Object.assign(t, { rich: t, has: () => true }),
		useLocale: () => "en",
	};
});
vi.mock("~/components/ui/sheet", () => ({
	Sheet: (props: { children: unknown }) => props.children,
}));
vi.mock("~/components/money/money", () => ({
	Money: ({ value }: { value: { minor: number } }) => String(value.minor),
}));
vi.mock("~/components/money/money-input", () => ({ MoneyInput: () => null }));
vi.mock("~/components/ui/avatar-face", () => ({ Face: () => null }));
vi.mock("~/features/entry/shared-ui", () => ({
	Field: (props: { children: unknown }) => props.children,
}));
vi.mock("./envelope-select", () => ({
	POOL: "pool",
	EnvelopeSelect: (props: {
		onChange: typeof m.pick;
		places: typeof m.places;
	}) => {
		m.pick = props.onChange;
		m.places = props.places;
		return null;
	},
}));
vi.mock("./use-month", () => {
	const envelopes = [
		{ id: "food", name: "Food", left: { minor: 5, currency: "ARS" } },
		{
			id: "rest",
			name: "Whatever is left",
			left: { minor: 9, currency: "ARS" },
		},
	];
	const month = {
		data: {
			book: { defaultEnvelopeId: "rest" },
			toAssign: { poolName: "TO_ASSIGN" },
		},
		envelopes,
		byId: new Map(envelopes.map((e) => [e.id, e])),
		loading: false,
	};
	return { useMonth: () => month };
});
vi.mock("./use-write", () => ({
	newId: () => "f1",
	useBudgetWrite: () => ({ money: () => "" }),
}));
vi.mock("./use-money-write", () => ({
	useMoneyWrite: () => ({
		dry: {
			status: "ready",
			preview: {
				changes: [
					{
						id: "envelope.left",
						currency: "ARS",
						before: { minor: 900, currency: "ARS" },
						after: { minor: 700, currency: "ARS" },
					},
				],
				unchanged: [],
				unavailable: [],
			},
		},
		ready: true,
		submit: async () => undefined,
	}),
}));
vi.mock("~/trpc/react", () => {
	const useMutation = () => ({ mutateAsync: async () => ({}) });
	const participant = { type: "shadow", id: "ana" };
	const people = [
		{
			participant,
			name: "Ana",
			lines: [{ amount: { minor: 50_000, currency: "ARS" } }],
		},
	];
	return {
		api: {
			envelope: {
				owed: { useQuery: () => ({ data: { people } }) },
				forgivePreview: { useMutation },
				forgive: { useMutation },
				unforgive: { useMutation },
			},
		},
	};
});

let root: Root;
let page: HTMLElement;
beforeEach(async () => {
	page = document.createElement("div");
	root = createRoot(page);
	await act(async () =>
		root.render(
			createElement(ForgiveSheet, {
				open: true,
				onClose: () => {},
				month: undefined,
				participant: { type: "shadow", id: "ana" },
			}),
		),
	);
});
afterEach(() => act(async () => root.unmount()));

const lines = () =>
	page.querySelector('[data-slot="sheet-changes"]')?.textContent ?? "";

it("names the envelope of Everything else and says what it has left", () => {
	expect(m.places[0]?.name).toBe("Whatever is left");
	expect(lines()).toContain("Whatever is left");
	expect(lines()).toMatch(/900.*700/);
});

it("names the envelope that is picked", async () => {
	await act(async () => m.pick("food"));
	expect(lines()).toContain("Food");
	expect(lines()).not.toContain("Whatever is left");
});

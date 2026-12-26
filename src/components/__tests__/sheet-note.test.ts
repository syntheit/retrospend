// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Unsure } from "~/features/entry/moved";
import { Sheet, SheetNote } from "../ui/sheet";

// A note about Save stands beside the button, so scrolling cannot hide it.

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.mock("~/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("next-intl", () => ({
	useTranslations: () => (key: string) => key,
	useFormatter: () => ({}),
}));
vi.mock("../ui/tooltip", () => ({
	Tip: (props: { children: unknown }) => props.children,
}));

window.matchMedia = () => ({ matches: false }) as MediaQueryList;

let end = async () => {};
async function show(element: ReturnType<typeof createElement>) {
	const place = document.body.appendChild(document.createElement("div"));
	const root = createRoot(place);
	await act(async () => root.render(element));
	end = async () => {
		await act(async () => root.unmount());
		place.remove();
	};
	return place;
}
afterEach(() => end());

describe("SheetNote", () => {
	it("stands under what scrolls and above the button", async () => {
		await show(
			createElement(Sheet, {
				open: true,
				onOpenChange: () => {},
				onSubmit: () => {},
				submitLabel: "Save",
				title: "Limit",
				children: createElement(Unsure, { state: "waiting" }),
			}),
		);
		const note = document.querySelector('[role="status"]');
		expect(note?.textContent).toBe("unsureWaiting");
		expect(note?.closest("[data-sheet-body]")).toBeNull();
		const place = (selector: string) =>
			[...document.querySelectorAll("*")].indexOf(
				document.querySelector(selector) as Element,
			);
		expect(place('[role="status"]')).toBeGreaterThan(
			place("[data-sheet-body]"),
		);
		expect(place('[role="status"]')).toBeLessThan(place("[data-sheet-submit]"));
	});

	it("stays where it is written outside a sheet", async () => {
		const place = await show(createElement(SheetNote, null, "Hello"));
		expect(place.textContent).toBe("Hello");
	});
});

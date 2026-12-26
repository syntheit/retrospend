import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { useBulkCategorize } from "./use-bulk-categorize";

// The hook's dry run is handed to usePreview: it is kept here and run by hand.
const seen = vi.hoisted(() => ({
	run: null as ((input: unknown) => Promise<unknown>) | null,
	refusal: null as unknown,
}));
vi.mock("~/features/corrections/use-preview", () => ({
	usePreview: (run: (input: unknown) => Promise<unknown>) => {
		seen.run = run;
		return {};
	},
}));
vi.mock("~/trpc/react", () => ({
	api: {
		useUtils: () => ({
			entry: {
				expense: {
					categorize: {
						preview: { fetch: () => Promise.reject(seen.refusal) },
					},
				},
			},
		}),
		entry: {
			expense: { categorize: { save: { useMutation: () => ({}) } } },
		},
	},
}));
vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));
vi.mock("~/components/ui/toast", () => ({ useToast: () => ({}) }));
vi.mock("~/components/ui/sheet", () => ({ Sheet: () => null }));
vi.mock("~/features/entry/changes", () => ({ ChangesBlock: () => null }));

function Hook() {
	useBulkCategorize({ onSaved: () => {}, onChanged: async () => {} });
	return null;
}

describe("useBulkCategorize, a refused dry run", () => {
	it.each([
		["busy", "moveBusy"],
		["preview_busy", "moveBusy"],
		["invalid", "moveFailed"],
	])("says %s as %s", async (problem, words) => {
		renderToStaticMarkup(createElement(Hook));
		seen.refusal = { data: { problem } };
		await expect(seen.run?.({})).rejects.toThrow(words);
	});
});

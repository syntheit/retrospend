import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import { render } from "~/components/ui/__tests__/render";
import { HelpSheet } from "./help-sheet";
import { RulesSheet } from "./rules-sheet";

// Texts that name the budget's pool take the name its style gives it.

const m = vi.hoisted(() => ({ poolName: "", style: "" }));
vi.mock("~/components/ui/sheet", () => ({
	Sheet: (props: { children: unknown }) => props.children,
}));
vi.mock("./rule-apply", () => ({ RuleApply: () => null }));
vi.mock("./rule-editor", () => ({ RuleEditor: () => null }));
vi.mock("./use-month", () => ({
	useMonth: () => ({
		data: { book: { style: m.style }, toAssign: { poolName: m.poolName } },
		byId: new Map(),
		envelopes: [],
		loading: false,
	}),
}));
vi.mock("~/trpc/react", () => {
	const useMutation = () => ({ mutateAsync: async () => ({}) });
	return {
		api: {
			useUtils: () => ({}),
			envelope: {
				rules: { useQuery: () => ({ data: [], isLoading: false }) },
				updateRule: { useMutation },
				reorderRules: { useMutation },
				archiveRule: { useMutation },
			},
		},
	};
});

describe.each([
	["EVERY_DOLLAR", "TO_ASSIGN", "To assign", "Not planned yet"],
	["FLEX", "NOT_PLANNED_YET", "Not planned yet", "To assign"],
])("in %s", (style, poolName, name, other) => {
	it.each([
		["the words sheet", HelpSheet, `It lands in ${name}.`],
		["the rules sheet", RulesSheet, `stays in ${name} until you assign it.`],
	])("%s says the pool's name", (_, Sheet, said) => {
		Object.assign(m, { style, poolName });
		const props = { open: true, onClose: () => {}, month: undefined };
		const text = render(h(Sheet, props)).replace(/<[^>]*>/g, "|");
		expect(text).toContain(said);
		expect(text).not.toContain(other);
	});
});

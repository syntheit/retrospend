// Server-rendered markup of the recovery key's two steps and the footer they
// share with the recovery page (the repo has no DOM test setup). Make new key
// shows them; its rules are in packages/crypto/test/client-new-key-model.test.ts.
import { type NewKeyView, recoveryKeyGroups } from "@retrospend/crypto/client";
import protection from "@retrospend/i18n/messages/en/protection.json";
import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import { render } from "~/components/ui/__tests__/render";
import { EnableFooter } from "./enable-footer";
import type { KeyActions, KeyFile } from "./recovery-key-actions";
import { ConfirmKeyStep, SaveKeyStep } from "./recovery-key-steps";

const KEY = "000G40-R40M30-E20918-5GR38E-1W8124-GK2GAH-C5RR34-D1P70X-3RFH8K";
const actions: KeyActions = {
	copy: vi.fn(async () => {}),
	download: vi.fn(),
	print: vi.fn(),
};
const file: KeyFile = {
	labels: { title: "T", account: "A", made: "M", key: "K", keepSafe: "S" },
	account: "ana@example.com",
	made: new Date(2026, 10, 18),
};
const words = (html: string) => html.replaceAll("&#x27;", "'");
const p = protection;

describe("save the key", () => {
	it("shows the nine groups with their numbers and the three ways to keep it", () => {
		const html = words(render(h(SaveKeyStep, { keyText: KEY, actions, file })));
		recoveryKeyGroups(KEY).forEach((group, i) => {
			expect(html).toContain(group);
			expect(html).toContain(`Group ${i + 1}`);
		});
		for (const label of [
			p.recoveryKey.copy,
			p.recoveryKey.download,
			p.recoveryKey.print,
			p.recoveryKey.label,
		])
			expect(html).toContain(label);
		expect(html).not.toContain(p.errors.failed);
	});
});

describe("confirm the key", () => {
	const confirm = (typed: [string, string], locked = false) =>
		words(
			render(
				h(ConfirmKeyStep, {
					state: { keyText: KEY, groups: [2, 6], typed },
					dispatch: () => {},
					locked,
				}),
			),
		);

	it("asks for the two groups by number", () => {
		const html = confirm(["", ""]);
		expect(html).toContain("Type group 3 and group 7.");
		expect(html).toContain("Group 3");
		expect(html).toContain("Group 7");
		expect(html).not.toContain(p.recoveryKey.mismatch);
	});

	it("flags the group that is complete and wrong, and only that one", () => {
		const html = confirm(["E20918", "C5RR35"]);
		expect(html.split(p.recoveryKey.mismatch).length - 1).toBe(1);
		expect(html).toContain('aria-invalid="true"');
	});

	it("locks both fields when told to", () => {
		expect(confirm(["", ""], true).match(/disabled=""/g)?.length).toBe(2);
	});
});

describe("the footer", () => {
	const footer = (view: Partial<NewKeyView>, busy = false) =>
		words(
			render(
				h(EnableFooter, {
					view: {
						title: "x",
						left: "back",
						primary: "protection.newKey.continue",
						primaryDisabled: false,
						...view,
					},
					busy,
					onLeft: () => {},
					onPrimary: () => {},
				}),
			),
		);

	it("is Cancel or Back beside the step's verb", () => {
		expect(footer({ left: "cancel" })).toContain("Cancel");
		const later = footer({});
		expect(later).toContain(p.enable.back);
		expect(later).toContain(p.newKey.continue);
		expect(later).not.toContain("Cancel");
	});

	it("disables the verb until the step is ready, and Back while busy", () => {
		const back = /<button[^>]*disabled=""[^>]*>Back<\/button>/;
		expect(
			footer({ primaryDisabled: true }).match(/disabled=""/g)?.length,
		).toBe(1);
		expect(footer({}, true)).toMatch(back);
		expect(footer({})).not.toMatch(back);
	});

	it("is only Close after a final failure", () => {
		const html = footer({ left: "close", primary: null });
		expect(html).toContain("Close");
		expect(html).not.toContain(p.newKey.continue);
	});
});

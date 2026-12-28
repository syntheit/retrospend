import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

// What the last press of a button came to is said by the frame that owns the
// button bar (ui/BarNote), which a form hands the text. Drawn in the form it
// ends up below the fold, where nobody who pressed the button sees it. This
// walks every screen for one that draws it itself; that the frames keep it in
// sight is BarNote.test.tsx, and that each money sheet does is
// lostAnswer.test.tsx.
const SRC = join(__dirname, "../..");
const files = (dir: string): string[] =>
	readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
		entry.isDirectory()
			? files(join(dir, entry.name))
			: /(?<!\.test)\.tsx$/.test(entry.name)
				? [join(dir, entry.name)]
				: [],
	);
const FORMS = [
	...files(join(SRC, "features")),
	...files(join(SRC, "../app")),
].map((path) => ({
	path: relative(SRC, path),
	source: readFileSync(path, "utf8"),
}));

/** `{failed ? <Text ...`: a failure drawn on the spot, by the state's name. */
const DRAWN =
	/\{\s*!?((?:\w+\.)*(?:\w*[fF]ailed|unsure\w*|refusal|problem|held|error|save)|(?:\w+\.)+note)\s*(?:\?|&&)\s*\(?\s*(?:<|note\()/g;

/**
 * What may say it on the spot, by file and state: it is no save's result, or
 * the page has no button bar and its button is right there.
 */
const ON_THE_SPOT: Record<string, string> = {
	"features/budget/AffordSheet.tsx: failed": "a question; it writes nothing",
	"features/budget/WhatIfSheet.tsx: failed": "a question; it writes nothing",
	"features/budget/CoverForm.tsx: loadFailed": "the sources did not load",
	"features/budget/ReconcileSheet.tsx: failed": "the bank side did not load",
	"features/budget/UsePlanSheet.tsx: loadFailed": "the plan did not load",
	"features/settings/DeleteAccountSheet.tsx: loadFailed":
		"what goes did not load",
	"features/settings/parts.tsx: failed": "the page did not load",
	"features/currencies/ConvertBlock.tsx: failed": "a conversion; no write",
	"features/currencies/CurrenciesScreen.tsx: failed": "a conversion; no write",
	"features/currencies/MoneyCell.tsx: error": "the field's own line",
	"features/entry/AccountPanel.tsx: error": "the field's own line",
	"features/entry/AmountBlock.tsx: error": "the field's own line",
	"features/entry/CategoryPanel.tsx: error": "the field's own line",
	"features/entry/RateField.tsx: error": "the field's own line",
	"features/settings/protection/SetupSteps.tsx: error": "the field's own line",
	"features/projects/shared/JoinFlow.tsx: failed":
		"a page with no bar: right above its button",
};

it("no form draws what a press of its button came to: it hands it to the frame", () => {
	const found = FORMS.flatMap(({ path, source }) =>
		[...source.matchAll(DRAWN)].map((match) => `${path}: ${match[1]}`),
	);
	expect(found.filter((one) => !(one in ON_THE_SPOT))).toEqual([]);
	// An exception goes with what it was for.
	expect(
		Object.keys(ON_THE_SPOT).filter((one) => !found.includes(one)),
	).toEqual([]);
});

it("an error stays in danger where it was, a save nobody can tell of is attention", () => {
	const danger = FORMS.filter(({ source }) =>
		source.includes('noteTone="danger"'),
	);
	expect(danger.map(({ path }) => path).sort()).toEqual([
		"features/feedback/FeedbackSheet.tsx",
		"features/people/AddPersonSheet.tsx",
		"features/recovery/RecoverSheet.tsx",
		"features/settings/DeleteAccountSheet.tsx",
		"features/settings/protection/NewKeySheet.tsx",
		"features/settings/protection/RunSheet.tsx",
		"features/settings/protection/TurnOnSheet.tsx",
		"features/settings/security/PasswordSheet.tsx",
	]);
});

it("only the frames draw the note", () => {
	const drawing = FORMS.filter(({ source }) => /<BarNote\b/.test(source));
	expect(drawing.map(({ path }) => path).sort()).toEqual([
		"features/entry/ComposerFrame.tsx",
		"features/write/KeypadForm.tsx",
		"features/write/WriteFrame.tsx",
	]);
});

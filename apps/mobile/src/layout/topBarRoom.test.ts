import { planBar, roomBeside } from "./topBarRoom";

// The words' widths and where the tab bar starts were read off iPadOS 27: the
// room is what lies before that, up to a point of rounding.
const EN = [46.4, 58.6, 56.6, 54.1, 53.4];
const DE = [38.5, 64.9, 56.6, 80.3, 70];
const ES = [41.5, 73.5, 99, 84.5, 75];

it.each([
	["a mini shows four of five in English", 744, EN, 154.2],
	["a mini in German", 744, DE, 142.2],
	["a mini shows three of five in Spanish", 744, ES, 171.8],
	["an Air shows all five in English", 820, EN, 162.8],
	["a 13-inch shows all five in English", 1032, EN, 268.8],
])("%s", (_name, window, words, room) => {
	expect(Math.abs(roomBeside(window, words) - room)).toBeLessThan(1);
});

const home = { menu: false, addWord: 30.5, account: true };
const plan = (window: number, words: number[], icons: number, addWord = 30.5) =>
	planBar({ ...home, icons, addWord, room: roomBeside(window, words) });

it("keeps all of them after the tab bar where they fit there", () => {
	const together = { around: false, word: true, tight: false };
	expect(plan(1180, EN, 3)).toEqual({ ...together, icons: 3 });
	expect(plan(1376, DE, 3, 87.8)).toEqual({ ...together, icons: 3 });
});

it("splits them where they do not, by the room and not by the class", () => {
	// A 13-inch in portrait has room for the word, not for all of them.
	expect(plan(1032, EN, 3)).toEqual({
		around: true,
		word: true,
		icons: 3,
		tight: false,
	});
	// The long word of German does it to an Air held sideways too.
	expect(plan(1180, DE, 3, 87.8)).toMatchObject({ around: true, word: true });
	expect(plan(820, EN, 3)).toEqual({
		around: true,
		word: false,
		icons: 3,
		tight: true,
	});
});

it("puts what is left over into the menu", () => {
	// Search stays; the converter and Notifications go into the menu.
	const mini = { around: true, word: false, icons: 1, tight: false };
	expect(plan(744, EN, 3)).toEqual(mini);
	expect(plan(744, DE, 3)).toEqual(mini);
	// Two fit everywhere, the menu among them or not.
	expect(plan(744, DE, 2)).toEqual({ ...mini, icons: 2 });
	expect(
		planBar({ ...home, icons: 1, menu: true, room: roomBeside(744, DE) }),
	).toEqual(mini);
	expect(
		planBar({ ...home, icons: 2, menu: true, room: roomBeside(744, DE) }),
	).toEqual(mini);
});

it("leaves room for the account button alone, with no plus", () => {
	expect(
		planBar({ icons: 1, menu: false, addWord: null, account: true, room: 134 }),
	).toMatchObject({ around: false, icons: 1 });
});

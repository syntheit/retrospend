/**
 * What fits in an iPad's navigation bar beside the system's floating tab bar,
 * which lies over the middle of it. The system does not say how wide that bar
 * is, and buttons that do not fit are not squeezed: it takes all of them away
 * and draws an empty overflow mark. So the room is worked out from the words
 * in the tab bar. The numbers were read off iPadOS 27 on an iPad mini, an
 * Air 11 and a 13-inch, in six languages.
 */

/** The sidebar toggle at the bar's start. */
const TOGGLE = 56;
/** What a tab is wider than its word. */
const TAB_PAD = 32;
/** The bar's own ends, with every tab in it. */
const ENDS = 8;
/** The same with the arrow to the tabs that do not fit. */
const PAGED_ENDS = 34.5;
/** The least room the system leaves on a side; below it, it shows fewer tabs. */
const KEPT = 134;

/** From the window's edge to the first button, and from the last to where the system lets the tab bar start. */
const AROUND = 30;
/** A page's icon and the overflow mark. */
const BUTTON = 44;
const GAP = 8;
const PLUS = 58;
/** The plus with its word is this much wider than the word. */
const PLUS_WORD_PAD = 67.5;
const ACCOUNT = 32;

const sum = (widths: readonly number[]) => widths.reduce((a, b) => a + b, 0);

/** The room on each side of the tab bar in a window this wide; `words` are the widths of the tabs' words. */
export function roomBeside(window: number, words: readonly number[]): number {
	for (let shown = words.length; shown > 0; shown--) {
		const ends = shown === words.length ? ENDS : PAGED_ENDS;
		const bar = TOGGLE + sum(words.slice(0, shown)) + shown * TAB_PAD + ends;
		const room = (window - bar) / 2;
		if (room >= KEPT) return room;
	}
	return KEPT;
}

const row = (widths: readonly number[], gap = GAP) =>
	sum(widths) + gap * Math.max(0, widths.length - 1) + AROUND;

export interface BarPlan {
	/** The page's own buttons stand before the tab bar, Add and the account after it. */
	around: boolean;
	/** "Add" beside the plus. */
	word: boolean;
	/** How many of the page's icons stand in the bar; the others go into the overflow menu. */
	icons: number;
	/** The page's buttons stand side by side, with no gap. */
	tight: boolean;
}

/** Where the buttons go: all together at the end while they fit there, else on both sides of the tab bar. */
export function planBar({
	room,
	icons,
	menu,
	addWord,
	account,
}: {
	room: number;
	/** How many icons the page has. */
	icons: number;
	/** The page has an overflow menu. */
	menu: boolean;
	/** The width of the word beside the plus; null without a plus. */
	addWord: number | null;
	account: boolean;
}): BarPlan {
	const page = (count: number, more: boolean) =>
		Array<number>(count + (more ? 1 : 0)).fill(BUTTON);
	const global = (word: boolean) => [
		...(addWord === null ? [] : [word ? addWord + PLUS_WORD_PAD : PLUS]),
		...(account ? [ACCOUNT] : []),
	];
	if (row([...page(icons, menu), ...global(true)]) <= room)
		return { around: false, word: true, icons, tight: false };
	const word = row(global(true)) <= room;
	if (row(page(icons, menu)) <= room)
		return { around: true, word, icons, tight: false };
	// Side by side takes one more; past that the last ones go into the menu,
	// which then needs a place itself. Two always fit.
	let kept = icons;
	while (kept > 1 && row(page(kept, menu || kept < icons), 0) > room) kept--;
	const tight = row(page(kept, menu || kept < icons)) > room;
	return { around: true, word, icons: kept, tight };
}

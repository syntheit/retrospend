import { SheetContext } from "@/ui/sheetContext";
import { act, mount, renderHook } from "../../test/harness";
import { ASK_AGAIN_MAX_MS, ASK_AGAIN_MS, useAskAgain } from "./useAskAgain";

// A busy server is asked again after a pause that grows, and not at all from a
// closed sheet.

const ask = jest.fn();
function Asking() {
	useAskAgain(true, ask);
	return null;
}

beforeEach(() => {
	jest.useFakeTimers();
	ask.mockClear();
});
afterEach(() => jest.useRealTimers());

const later = (ms: number) =>
	act(async () => void jest.advanceTimersByTime(ms));

type Question = { busy: boolean; of: string };
const use = ({ busy, of }: Question) => useAskAgain(busy, ask, of);
type Again = (next: Question) => Promise<void>;

/** Answers busy again after each question, and says when the next one came. */
async function pauses(rerender: Again, times: number, of = "a") {
	const waited: number[] = [];
	for (let i = 0; i < times; i++) {
		const before = ask.mock.calls.length;
		let ms = 0;
		while (ask.mock.calls.length === before && ms < 120_000) {
			await later(1000);
			ms += 1000;
		}
		waited.push(ms);
		// It asks (not busy), and the answer is busy again.
		await rerender({ busy: false, of });
		await rerender({ busy: true, of });
	}
	return waited;
}

it("doubles the pause up to half a minute, and starts short for another question", async () => {
	const { rerender } = await renderHook(use, { busy: true, of: "a" });
	expect(await pauses(rerender, 6)).toEqual([
		ASK_AGAIN_MS,
		6000,
		12_000,
		24_000,
		ASK_AGAIN_MAX_MS,
		ASK_AGAIN_MAX_MS,
	]);
	await rerender({ busy: false, of: "b" });
	await rerender({ busy: true, of: "b" });
	expect(await pauses(rerender, 1, "b")).toEqual([ASK_AGAIN_MS]);
});

it("asks nothing while its sheet is closed", async () => {
	await mount(
		<SheetContext.Provider
			value={{ detent: "large", visible: false, pin: () => {} }}
		>
			<Asking />
		</SheetContext.Provider>,
	);
	await later(ASK_AGAIN_MAX_MS * 2);
	expect(ask).not.toHaveBeenCalled();
});

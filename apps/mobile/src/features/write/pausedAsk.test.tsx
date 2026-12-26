import { ASK_AGAIN_MS } from "@/lib/useAskAgain";
import { act, renderHook } from "../../../test/harness";
import { useMoneyWrite } from "./useMoneyWrite";

// While nobody can tell how a save went, a busy dry run is not asked again,
// and the wait that follows is not longer for it.
it("starts the busy re-ask over at the first wait after a pause", async () => {
	jest.useFakeTimers();
	const preview = jest.fn(async () => {
		throw Object.assign(new Error("busy"), { status: 503, code: "busy" });
	});
	const { rerender } = await renderHook(
		(props: { isUnsure: boolean }) =>
			useMoneyWrite({
				input: { amount: 1 },
				idempotencyKey: "k",
				preview,
				write: async () => null,
				debounceMs: 0,
				isUnsure: props.isUnsure,
			}),
		{ isUnsure: false },
	);
	const pass = (ms: number) =>
		act(async () => void (await jest.advanceTimersByTimeAsync(ms)));
	await pass(1);
	expect(preview).toHaveBeenCalledTimes(1);
	await rerender({ isUnsure: true });
	await pass(ASK_AGAIN_MS * 4);
	expect(preview).toHaveBeenCalledTimes(1);
	await rerender({ isUnsure: false });
	await pass(1);
	expect(preview).toHaveBeenCalledTimes(2);
	await pass(ASK_AGAIN_MS);
	await pass(1);
	expect(preview).toHaveBeenCalledTimes(3);
	jest.useRealTimers();
});

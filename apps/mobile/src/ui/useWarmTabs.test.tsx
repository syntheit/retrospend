import { router } from "expo-router";
import { act, renderHook } from "../../test/harness";
import { useWarmTabs, WARM_AFTER_MS, WARM_GAP_MS } from "./useWarmTabs";

jest.mock("expo-router", () => ({ router: { prefetch: jest.fn() } }));
const prefetch = jest.mocked(router.prefetch);
const ALL = WARM_AFTER_MS + 4 * WARM_GAP_MS;

beforeEach(() => {
	jest.useFakeTimers();
	prefetch.mockReset();
	global.requestIdleCallback = ((run: () => void) =>
		setTimeout(run, 0)) as never;
	global.cancelIdleCallback = ((handle: number) =>
		clearTimeout(handle)) as never;
});
afterEach(() => jest.useRealTimers());

const later = () => act(async () => void jest.advanceTimersByTime(ALL));

it("mounts the four other tabs, one at a time", async () => {
	await renderHook(useWarmTabs);
	await later();
	expect(prefetch.mock.calls.map(([href]) => href)).toEqual([
		"/activity",
		"/budget",
		"/wealth",
		"/people",
	]);
});

// Android replaced the activity: the old root unbinds the router, and the
// timer's call threw "unavailable before the first render" and ended the app.
it("does not throw when there is no router", async () => {
	prefetch.mockImplementation(() => {
		throw new Error(
			"The imperative router is unavailable before the first render has finished.",
		);
	});
	await renderHook(useWarmTabs);
	await later();
	expect(prefetch).toHaveBeenCalledTimes(4);
});

it("asks for nothing once unmounted", async () => {
	const { unmount } = await renderHook(useWarmTabs);
	unmount();
	await later();
	expect(prefetch).not.toHaveBeenCalled();
});

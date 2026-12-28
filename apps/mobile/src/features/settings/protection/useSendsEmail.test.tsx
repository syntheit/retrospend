import { createRetrospendClient } from "@retrospend/api-client";
import { act, renderHook } from "../../../../test/harness";
import { useSendsEmail } from "./useSendsEmail";

// The real client: each of its groups is a new object at every access.
it("asks once, however often the screen draws again", async () => {
	const fetch = jest.fn(async () => new Response("{}", { status: 503 }));
	const api = createRetrospendClient({
		baseUrl: "https://example.test",
		fetch: fetch as never,
	});
	const { rerender } = await renderHook(() => useSendsEmail(api));
	for (let n = 0; n < 10; n++) await rerender(undefined);
	await act(async () => undefined);
	expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([
	[true, "yes"],
	[false, "no"],
	[undefined, "unknown"],
])("a server that says %s: %s", async (sendsEmail, says) => {
	const api = {
		platform: { serverInfo: async () => ({ features: { sendsEmail } }) },
	};
	const { result } = await renderHook(() => useSendsEmail(api as never));
	expect(result.current).toBe(says);
});

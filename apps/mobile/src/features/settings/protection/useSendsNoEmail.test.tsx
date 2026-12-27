import { createRetrospendClient } from "@retrospend/api-client";
import { act, renderHook } from "../../../../test/harness";
import { useSendsNoEmail } from "./useSendsNoEmail";

// The real client: each of its groups is a new object at every access.
it("asks once, however often the screen draws again", async () => {
	const fetch = jest.fn(async () => new Response("{}", { status: 503 }));
	const api = createRetrospendClient({
		baseUrl: "https://example.test",
		fetch: fetch as never,
	});
	const { rerender } = await renderHook(() => useSendsNoEmail(api));
	for (let n = 0; n < 10; n++) await rerender(undefined);
	await act(async () => undefined);
	expect(fetch).toHaveBeenCalledTimes(1);
});

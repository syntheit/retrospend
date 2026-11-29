import type { RetrospendClient } from "@retrospend/api-client";

// What the sender's gate asks of a test's api: the server's features, as
// server-info answers them (the sender asks again before each category and
// Wealth entry). Not a test itself.

/** `api` with a `platform.serverInfo` that names `features`: every write flag on unless the test says otherwise. */
export function takesWrites(
	api: object,
	features: Record<string, boolean> = {
		categoryWrites: true,
		wealthWrites: true,
		budgetMoves: true,
		envelopeEdits: true,
	},
): RetrospendClient {
	return {
		...api,
		platform: { serverInfo: jest.fn(async () => ({ features })) },
	} as unknown as RetrospendClient;
}

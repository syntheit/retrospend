/**
 * The web's own way in for pg tests: the real tRPC route with a signed web
 * cookie, a body as the browser writes it, and the key a money sheet sends.
 * Each file that uses it still mocks next/headers.
 */
import { IDEMPOTENCY_HEADER } from "@retrospend/api-contract/common";
import SuperJSON from "superjson";
import { GET, POST } from "~/app/api/trpc/[trpc]/route";
import { webCookieFor } from "~/server/api/v1/core/__tests__/harness";
import type { RouterInputs } from "~/trpc/react";

export type WebAnswer = {
	status: number;
	// biome-ignore lint/suspicious/noExplicitAny: a test reads what the procedure answered
	data?: any;
	/** The code of a refusal, as the web reads it. */
	problem?: string | null;
};

export async function webOf(userId: string) {
	const { cookie } = await webCookieFor(userId);
	const post = async (path: string, body: unknown, key?: string) => {
		const res = await POST(
			new Request(`http://localhost/api/trpc/${path}`, {
				method: "POST",
				headers: {
					cookie,
					"content-type": "application/json",
					...(key === undefined ? {} : { [IDEMPOTENCY_HEADER]: key }),
				},
				body: JSON.stringify(body),
			}) as never,
		);
		return { status: res.status, body: await res.json() };
	};
	const call = async (
		path: string,
		input: unknown,
		key?: string,
	): Promise<WebAnswer> => {
		const { status, body } = await post(path, SuperJSON.serialize(input), key);
		return body.error
			? {
					status,
					problem: SuperJSON.deserialize<Refused>(body.error).data.problem,
				}
			: { status, data: SuperJSON.deserialize(body.result.data) };
	};
	return {
		cookie,
		call,
		/** A read without input; its status. */
		read: async (path: string, key?: string) => {
			const headers = {
				cookie,
				...(key === undefined ? {} : { [IDEMPOTENCY_HEADER]: key }),
			};
			const url = `http://localhost/api/trpc/${path}`;
			return (await GET(new Request(url, { headers }) as never)).status;
		},
		/** What became of a save, as a money sheet asks after a lost answer. */
		ask: async (input: RouterInputs["writes"]["ask"]) =>
			(await call("writes.ask", input)).data?.is,
		/** Several calls in one request, as the web's batch link sends them. */
		batch: (path: string, inputs: unknown[], key?: string) =>
			post(
				`${inputs.map(() => path).join(",")}?batch=1`,
				Object.fromEntries(inputs.map((i, n) => [n, SuperJSON.serialize(i)])),
				key,
			),
	};
}
type Refused = { data: { problem: string | null } };

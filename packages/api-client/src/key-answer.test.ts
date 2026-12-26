import type { ProblemCode } from "@retrospend/api-contract";
import { PROBLEM_STATUS } from "@retrospend/api-contract/errors";
import { describe, expect, it } from "vitest";
import { callOn, createRetrospendClient } from "./index";
import { askByKey, keyAnswerOf } from "./key-answer";

/** Asks a server that answers with this, and returns the request it got as well. */
async function ask(status: number, body: unknown) {
	const sent: Request[] = [];
	const client = createRetrospendClient({
		baseUrl: "https://example.test",
		fetch: async (input, init) => {
			sent.push(new Request(input, init));
			const type = status >= 400 ? "application/problem+json" : "text/json";
			return Response.json(body, {
				status,
				...(status >= 400 && { headers: { "content-type": type } }),
			});
		},
	});
	const write = { path: ["budget", "undo"], input: { token: "t" }, key: "k" };
	const answer = await askByKey(callOn(client), write).catch(
		(error: { code?: string }) => ({ threw: error.code }),
	);
	return { answer, sent };
}
const refused = (code: ProblemCode) =>
	ask(PROBLEM_STATUS[code], { code, status: PROBLEM_STATUS[code], title: "" });

describe("asking what became of a write by its key", () => {
	it("sends the write itself, marked so that it never runs", async () => {
		const { answer, sent } = await ask(200, { undo: "u" });
		expect(answer).toEqual({ is: "stored", answer: { undo: "u" } });
		expect(sent).toHaveLength(1);
		expect(sent[0]?.headers.get("idempotency-key")).toBe("k");
		expect(sent[0]?.headers.get("idempotency-replay-only")).toBe("true");
	});

	it.each([
		["idempotency_replay_unavailable", "unkept"],
		["idempotency_in_progress", "running"],
		["idempotency_key_reused", "reused"],
		["idempotency_key_unknown", "unknown"],
	] as const)("%s says %s", async (code, is) => {
		expect((await refused(code)).answer).toEqual({ is });
		// As the web's tRPC says it.
		const data = { code: "CONFLICT", httpStatus: 409, problem: code };
		expect(keyAnswerOf(Object.assign(new Error(), { data }))).toEqual({ is });
	});

	it("names every code the contract has about a key", () => {
		const codes = Object.keys(PROBLEM_STATUS).filter(
			// Said before anybody looks at a key.
			(c) => /^idempotency_/.test(c) && c !== "idempotency_key_required",
		);
		expect(codes.filter((code) => !keyAnswerOf({ code }))).toEqual([]);
		expect(codes).toHaveLength(4);
	});

	it.each(["unauthenticated", "busy", "not_found"] as const)(
		"%s says nothing of the write",
		async (code) => {
			expect((await refused(code)).answer).toEqual({ threw: code });
		},
	);
});

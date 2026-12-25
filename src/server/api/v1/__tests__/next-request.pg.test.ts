/**
 * Uploads against the request object Next hands a route handler, in a
 * production build and in `next dev`: a Proxy around its NextRequest, which
 * `new Request(request, ...)` cannot read (every upload answered 500). The
 * guards of the body cap hold on that object too.
 */
import { randomUUID } from "node:crypto";
import { implement } from "@orpc/server";
import { contract } from "@retrospend/api-contract";
import { v1 as contractRoute } from "@retrospend/api-contract/common";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as z from "zod";
import { vaultRowsOf } from "~/server/services/vault/vault-db-support";
import {
	type Sealer,
	sealer,
	writeOf,
} from "~/server/services/vault/vault-test-support";
import { type NextRuntime, throughNext } from "~/test/next-route";
import {
	asMobile,
	BASE,
	createTestUser,
	expectBody,
	expectProblem,
} from "../core/__tests__/harness";
import { createV1Handler, handleV1Request, MULTIPART_LIMIT } from "../handler";
import type { V1InitialContext } from "../middleware";
import {
	accountWithKeys,
	cleanUpVaultTests,
	ipFor,
	mobileHeaders,
	toWire,
} from "../vault/__tests__/vault-route-support";
import { VAULT_WRITES_BODY_LIMIT } from "../vault/body-limit";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

let seal: Sealer;
beforeAll(async () => {
	seal = await sealer();
});
afterAll(cleanUpVaultTests);

const MB = 1024 * 1024;
const CSV = "title,amount,currency,date\nCoffee,12.50,USD,2026-12-01\n";

function csvForm() {
	const form = new FormData();
	form.set("file", new File([CSV], "bank.csv", { type: "text/csv" }));
	form.set("source", "csv");
	return form;
}

const send = (
	path: string,
	headers: Record<string, string>,
	body: BodyInit,
	{ method = "POST", signal }: { method?: string; signal?: AbortSignal } = {},
) =>
	new Request(`${BASE}${path}`, {
		method,
		headers: { "idempotency-key": randomUUID(), ...headers },
		body,
		signal,
		duplex: "half",
	} as RequestInit);

/** `head`, then `filler` a megabyte at a time until `total` bytes, with no declared length. */
function streamed(head: string, filler: string, total: number) {
	const chunk = new TextEncoder().encode(filler.repeat(MB));
	let given = 0;
	const body = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				if (given >= total) return controller.close();
				const next = given === 0 ? new TextEncoder().encode(head) : chunk;
				given += next.byteLength;
				controller.enqueue(next);
			},
		},
		{ highWaterMark: 0 },
	);
	return { body, given: () => given };
}

describe.each<NextRuntime>(["prod", "dev"])("the %s runtime", (runtime) => {
	const answer = throughNext(handleV1Request, runtime);

	it("asks a signed-out upload to sign in", async () => {
		for (const [method, path] of [
			["POST", "/imports/jobs"],
			["PUT", "/profile/avatar"],
			["PUT", "/feedback/x/screenshot"],
		] as const)
			await expectProblem(
				await answer(send(path, ipFor(80), csvForm(), { method })),
				401,
				"unauthenticated",
			);
	});

	it("takes an import file", async () => {
		const { user } = await createTestUser();
		await expectBody(
			await answer(send("/imports/jobs", await asMobile(user.id), csvForm())),
			contract.imports.upload,
			201,
		);
	});

	it("takes a vault write", async () => {
		const id = await accountWithKeys();
		const headers = {
			...(await mobileHeaders(id, 81)),
			"content-type": "application/json",
		};
		const writes = [toWire(writeOf(seal, id, "next-1", 0))];
		await expectBody(
			await answer(send("/vault/writes", headers, JSON.stringify({ writes }))),
			contract.vault.writes,
		);
		expect(await vaultRowsOf(id)).toHaveLength(1);
	});

	it("refuses a declared length over the cap without reading a byte", async () => {
		const id = await accountWithKeys();
		const auth = await mobileHeaders(id, 82);
		for (const [path, type, limit] of [
			["/imports/jobs", "multipart/form-data; boundary=b", MULTIPART_LIMIT],
			["/vault/writes", "application/json", VAULT_WRITES_BODY_LIMIT],
		] as const) {
			const big = streamed("x", " ", limit);
			const res = await answer(
				send(
					path,
					{
						...auth,
						"content-type": type,
						"content-length": String(limit + 1),
					},
					big.body,
				),
			);
			await expectProblem(res, 413, "payload_too_large");
			expect(big.given(), path).toBe(0);
		}
	});

	it("cuts a streamed body at the cap, and runs nothing on what had arrived", async () => {
		const id = await accountWithKeys();
		const auth = await mobileHeaders(id, 83);
		const file = streamed(
			`--b\r\ncontent-disposition: form-data; name="file"; filename="a.csv"\r\ncontent-type: text/csv\r\n\r\n${CSV}`,
			"a",
			4 * MULTIPART_LIMIT,
		);
		const type = "multipart/form-data; boundary=b";
		const upload = await answer(
			send("/imports/jobs", { ...auth, "content-type": type }, file.body),
		);
		await expectProblem(upload, 413, "payload_too_large");
		expect(file.given()).toBeLessThan(MULTIPART_LIMIT + 4 * MB);
		// A whole batch, then spaces: the part before the cut is valid JSON.
		const writes = [toWire(writeOf(seal, id, "cut-1", 0))];
		const batch = streamed(
			JSON.stringify({ writes }),
			" ",
			4 * VAULT_WRITES_BODY_LIMIT,
		);
		const json = { ...auth, "content-type": "application/json" };
		const res = await answer(send("/vault/writes", json, batch.body));
		await expectProblem(res, 413, "payload_too_large");
		expect(batch.given()).toBeLessThan(VAULT_WRITES_BODY_LIMIT + 4 * MB);
		expect(await vaultRowsOf(id)).toEqual([]);
	});

	it("refuses a signed-out vault write before its body is read", async () => {
		const body = streamed("{}", " ", VAULT_WRITES_BODY_LIMIT);
		const headers = { ...ipFor(84), "content-type": "application/json" };
		await expectProblem(
			await answer(send("/vault/writes", headers, body.body)),
			401,
			"unauthenticated",
		);
		expect(body.given()).toBe(0);
	});

	it("tells an upload's route that the client went away", async () => {
		const probe = {
			take: contractRoute
				.route({ method: "POST", path: "/probe/take", operationId: "take" })
				.input(z.object({ file: z.file() }))
				.output(z.object({ states: z.array(z.boolean().optional()) })),
		};
		const client = new AbortController();
		const take = implement(probe)
			.$context<V1InitialContext>()
			.take.handler(async ({ signal }) => {
				const states = [signal?.aborted];
				client.abort();
				states.push(signal?.aborted);
				return { states };
			});
		const own = throughNext(createV1Handler({ take }), runtime);
		const res = await own(
			send("/probe/take", {}, csvForm(), { signal: client.signal }),
		);
		expect(await res.json()).toEqual({ states: [false, true] });
	});
});

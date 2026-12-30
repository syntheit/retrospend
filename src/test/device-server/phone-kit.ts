/**
 * A protected phone for the tests on Postgres: the app's own modules
 * (apps/mobile/src/protection), packages/device-sync and the built bundle over
 * the real v1 routes. Only its disk is a map in memory, and the key holder is
 * the fixture's keys.
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
	createRetrospendClient,
	type RetrospendClient,
} from "@retrospend/api-client";
import { createWebPrimitives } from "@retrospend/crypto/web";
import { answerV1 } from "~/server/api/v1/core/__tests__/harness";
import type { Stamps } from "../../../packages/device-account/src/due-work";
import {
	type AccountHost,
	accountHost,
	type Timed,
} from "../../../packages/device-account/src/host";
import type { CurrentKeys } from "../../../packages/device-account/src/keys";
import type * as Bundle from "../../../packages/device-server/src/bundle";
import {
	type Host,
	memoryStore,
	openProtectedStore,
} from "../../../packages/device-sync/src";
import { adminDb, openTransactionsEnded } from "../pg-harness";

export const primitives = await createWebPrimitives();
export const timed: Timed = (run) => run({});
export const stamps: Stamps = {
	key: () => randomUUID(),
	seed: async () => randomBytes(32).toString("base64url"),
};

/** One account's keys, the same on each of its phones (wrapFixtureKey's collection key). */
export function accountKeys(): CurrentKeys {
	const accountKey = new Uint8Array(randomBytes(32));
	const keyId = new Uint8Array(16).fill(7);
	const key = new Uint8Array(32).fill(9);
	return {
		accountKey: () => accountKey,
		sealKey: () => ({ keyId, key }),
		findKey: (id) => (id.every((b, i) => b === keyId[i]) ? key : undefined),
	};
}

export interface Net {
	/** Every request, as `METHOD /path`. */
	sent: string[];
	/** Asked before each request leaves; a throw is a lost connection. */
	before?: (request: Request) => unknown;
	/** Sees each answer; a throw is an answer that never arrived. */
	after?: (request: Request, response: Response) => unknown;
	/** Told the server's time with each answer that arrived (the Date header). */
	hear?: ((serverTime: number) => void)[];
	/** A `busy` answer (503, nothing stored) is asked again, as a person does: a loaded machine gives one at any step. */
	retriesBusy?: boolean;
}

const BUSY_TRIES = 4;

const isBusy = async (answer: Response) =>
	answer.status === 503 && (await answer.clone().json()).code === "busy";

/** The server's answer, or with `retriesBusy` the first that is not `busy`. */
export async function answerTo(
	request: Request,
	retriesBusy = false,
): Promise<Response> {
	for (let n = 1; ; n++) {
		const answer = await answerV1(request.clone());
		if (!retriesBusy || n === BUSY_TRIES || !(await isBusy(answer)))
			return answer;
		await new Promise((done) => setTimeout(done, 500 * n));
	}
}

/** Asked more than a person asks in a minute, by a test. */
export const freeRequests = () =>
	adminDb.$executeRaw`DELETE FROM "api_rate_limit" WHERE "key" LIKE 'tok:%' OR "key" LIKE 'ip:%'`;

/** The API as a signed-in phone reaches it. */
export const remote = (
	headers: () => Record<string, string>,
	net: Net = { sent: [] },
): RetrospendClient =>
	createRetrospendClient({
		baseUrl: "http://localhost:1997",
		authHeaders: headers,
		fetch: async (input, init) => {
			const request = new Request(input, init);
			net.sent.push(`${request.method} ${new URL(request.url).pathname}`);
			await net.before?.(request);
			const response = await answerTo(request, net.retriesBusy);
			await net.after?.(request, response);
			for (const hear of net.hear ?? []) hear(Date.now());
			return response;
		},
	});

export interface PhoneInput {
	userId: string;
	api: RetrospendClient;
	keys: CurrentKeys;
	bundle: typeof Bundle;
	now?: () => number;
	warned?: string[];
}

/** The host of a phone; a wait is a moment, and one the server asked for ends its limit. */
export async function hostFor({
	userId,
	api,
	keys,
	bundle,
	now = Date.now,
	warned = [],
}: PhoneInput): Promise<AccountHost> {
	const host = await accountHost(
		{
			userId,
			api,
			timed,
			primitives,
			keys: () => keys,
			bundle,
			now,
			defaultName: () => "Everything else",
			warn: (what, detail) => void warned.push(`${what}: ${detail}`),
		},
		memoryStore(),
	);
	return {
		...host,
		async sleep(ms) {
			if (ms >= 1000) await freeRequests();
			// Other test files write to the same cluster, and hold the feed back.
			if (ms >= 500) await openTransactionsEnded();
			await new Promise((done) => setTimeout(done, Math.min(ms, 50)));
		},
	};
}

/** A phone with its two stores, opened. */
export async function openPhone(input: PhoneInput) {
	const cache = memoryStore();
	const actions = memoryStore();
	const warned = input.warned ?? [];
	const host: Host = {
		...(await hostFor({ ...input, warned })),
		cache,
		actions,
	};
	const store = await openProtectedStore(host);
	return { host, cache, actions, warned, store };
}

/** The vault as it is; the answer puts it back. `isTold`: the feed says that the server was restored. */
export async function backupOf(userId: string) {
	const records = await adminDb.vaultRecord.findMany({ where: { userId } });
	return async ({ isTold }: { isTold: boolean }) => {
		await adminDb.vaultRecord.deleteMany({ where: { userId } });
		// Through the insert's own defaults: each gets its place in the feed anew.
		for (const { id, collectionId, entity, version, ciphertext } of records)
			await adminDb.$executeRaw`
				INSERT INTO "vault_record" ("userId", "id", "collectionId", "entity", "version", "ciphertext")
				VALUES (${userId}, ${id}, ${collectionId}, ${entity}, ${version}, ${Buffer.from(ciphertext ?? [])}::bytea)`;
		if (isTold)
			await adminDb.$executeRaw`
				UPDATE "protection_key_set" SET "createdAt" = "createdAt" + interval '1 second'
				WHERE "userId" = ${userId}`;
		await openTransactionsEnded();
	};
}

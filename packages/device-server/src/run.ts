/**
 * Runs a personal v1 route's own handler over a device database. oRPC checks
 * the input and the output against the contract, as it does on the server, and
 * a failure takes the same way out: the server's problem body and status.
 */

import { toORPCError } from "@orpc/client";
import { call, type Router } from "@orpc/server";
import { contract } from "@retrospend/api-contract";
import { listContractRoutes } from "@retrospend/api-contract/common";
import { placeOf } from "@retrospend/api-contract/protection-places";
import { encodeProblem, problem } from "~/server/api/v1/errors";
import type { V1Context } from "~/server/api/v1/middleware";
import { restartIds } from "../../device-db/src/client";
import { routers } from "./routers";
import { db, withDb } from "./stubs/db";
import type { HandlerCall, HandlerDb, Handlers, Outcome } from "./types";
import { inWorld } from "./world";

const onPhone = new Map(
	listContractRoutes(contract)
		.filter((route) => placeOf(route) === "phone")
		.map((route) => [route.key.join("."), route.key]),
);

function handlerOf(route: readonly string[]) {
	const [group, name] = onPhone.get(route.join(".")) ?? [];
	if (!group || !name) throw problem("protected_account");
	const procedure = (
		routers as unknown as Record<
			string,
			Record<string, Router<never, V1Context>>
		>
	)[group]?.[name];
	if (!procedure) throw problem("not_implemented");
	return procedure as unknown as Parameters<typeof call>[0];
}

const contextOf = ({ userId, timeZone }: HandlerCall): V1Context => ({
	headers: new Headers(),
	user: {
		db,
		timeZone,
		principal: {
			kind: "mobile",
			userId,
			role: "USER",
			scopes: [],
			sessionScopes: [],
			tokenId: "device",
			expiresAt: null,
			clientId: null,
			protected: true,
		},
	},
});

async function outcomeOf(given: HandlerCall): Promise<Outcome> {
	restartIds();
	try {
		const value = await call(handlerOf(given.route), given.input, {
			context: contextOf(given),
			path: [...given.route],
		});
		// What a client gets is what JSON carries.
		return {
			ok: true,
			value: value === undefined ? value : JSON.parse(JSON.stringify(value)),
		};
	} catch (thrown) {
		const error = toORPCError(thrown);
		const body = encodeProblem(error);
		// The body hides what went wrong inside; the kind of error helps, its text may hold a title.
		if (body.code === "internal")
			console.warn(
				`[device server] ${given.route.join(".")}: ${(thrown as Error)?.name}`,
			);
		return {
			ok: false,
			error: { code: body.code, status: error.status, data: body },
		};
	}
}

/** The last run's end. Runs wait for it: the clock, the seed and the transaction scope are one variable each. */
let last: Promise<unknown> = Promise.resolve();

export const handlers: Handlers = {
	run(device: HandlerDb, given: HandlerCall): Promise<Outcome> {
		const mine = last.then(() =>
			inWorld(given.at, given.seed, () =>
				withDb(device.client as object, () => outcomeOf(given)),
			),
		);
		last = mine.catch(() => undefined);
		return mine;
	},
};

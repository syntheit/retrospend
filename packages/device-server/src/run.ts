/**
 * Runs a personal v1 route's own handler over a device database. oRPC checks
 * the input and the output against the contract, as it does on the server, and
 * a failure takes the same way out: the server's problem body and status.
 */

import { call, ORPCError, type Router } from "@orpc/server";
import { contract } from "@retrospend/api-contract";
import { listContractRoutes } from "@retrospend/api-contract/common";
import { placeOf } from "@retrospend/api-contract/protection-places";
import { restartIds } from "@retrospend/device-db";
import { encodeProblem, problem } from "~/server/api/v1/errors";
import type { V1Context, V1User } from "~/server/api/v1/middleware";
import { checkKeptMove } from "./check-move";
import { JOINED_PREVIEWS, onPhone as joinedOnPhone } from "./links";
import { phoneRoutes } from "./phone-routes";
import { previewWrite, readMoved } from "./preview-write";
import { routers } from "./routers";
import { leaveScopes } from "./stubs/async-hooks";
import { db, withDb } from "./stubs/db";
import { createTurns, within } from "./turns";
import type { DeviceDb, HandlerCall, Handlers, Outcome } from "./types";
import { inWorld } from "./world";

const onPhone = new Map<string, readonly string[]>([
	...listContractRoutes(contract)
		.filter((route) => placeOf(route) === "phone")
		.map(({ key }) => [key.join("."), key] as const),
	// The phone's part of a preview the server answers, by the same handler.
	...Object.keys(JOINED_PREVIEWS).map(
		(name) => [joinedOnPhone(name).join("."), name.split(".")] as const,
	),
]);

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
			// What the server withholds from a protected caller it has here: every
			// row is open.
			protected: false,
		},
	},
});

async function outcomeOf(given: HandlerCall): Promise<Outcome> {
	restartIds();
	try {
		const context = contextOf(given);
		const own = phoneRoutes[given.route.join(".")];
		const value = own
			? await own(context.user as V1User, given.input as never)
			: await call(handlerOf(given.route), given.input, {
					context,
					path: [...given.route],
				});
		// What a client gets is what JSON carries.
		return {
			ok: true,
			value: value === undefined ? value : JSON.parse(JSON.stringify(value)),
		};
	} catch (error) {
		// Anything else is `internal`, as the API answers it. The words stay here:
		// they may hold a title.
		const known =
			error instanceof ORPCError
				? (error as ORPCError<string, unknown>)
				: problem("internal");
		const body = encodeProblem(known);
		if (body.code === "internal")
			console.warn(`[device server] ${given.route.join(".")}`, {
				error: error instanceof Error ? error.name : typeof error,
			});
		return {
			ok: false,
			error: { code: body.code, status: known.status, data: body },
		};
	}
}

const inTurn = createTurns();
/** Far longer than any handler takes on a slow phone; one that is still going has lost its way. */
const RUN_LIMIT_MS = 30_000;

/** The clock, the seed, the database and the scopes are one variable each, so one runs at a time. */
const runOver = <T>(
	device: DeviceDb,
	{ at, seed }: Pick<HandlerCall, "at" | "seed">,
	work: () => Promise<T>,
): Promise<T> =>
	inTurn(() =>
		inWorld(at, seed, () =>
			withDb(device.client as object, () => {
				leaveScopes();
				return within(RUN_LIMIT_MS, work);
			}),
		),
	);

export const handlers: Required<Handlers> = {
	/** Rejects only when the run was stuck. Its database may then hold an open transaction: take a new one. */
	run: (device, given) => runOver(device, given, () => outcomeOf(given)),
	checkMove: (device, { row, at, userId }) =>
		// It makes no id, so any seed will do.
		runOver(device, { at, seed: "check" }, () => checkKeptMove(userId, row)),
	preview: (device, { write, at, userId }) =>
		previewWrite(
			() => runOver(device, { at, seed: "read" }, () => readMoved(userId)),
			write,
		),
};

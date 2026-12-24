/**
 * The client of a protected account: the same RetrospendClient, except that a
 * personal route is answered by the phone's own store and never becomes a
 * request, and a locked one is refused before there is one. Where a route goes
 * is protection-places' answer alone.
 */
import {
	callOn,
	clientOver,
	NOT_STORED_STATUSES,
	problemError,
	type RetrospendClient,
} from "@retrospend/api-client";
import { contract } from "@retrospend/api-contract";
import {
	isWriteMethod,
	listContractRoutes,
	PROBLEM_STATUS,
	type Problem,
	problemType,
} from "@retrospend/api-contract/common";
import {
	sealedFieldsIn,
	splitUserFields,
} from "@retrospend/api-contract/protection-outgoing";
import {
	placeOf,
	SERVER_PART,
} from "@retrospend/api-contract/protection-places";
import {
	createLinks,
	type LinksInput,
	type OwnLinks,
	overlayLinks,
	READ_LINKS,
	SET_LINKS,
} from "./links";
import { isServerToken } from "./phone-signature";
import type { Outcome, PersonalStore } from "./types";

export type * from "./types";

/**
 * Groups whose writes change nothing the phone keeps a copy of. After any other
 * write to the server the phone syncs. The vault is here for another reason
 * too: a sync writes to it, and would wait for itself.
 */
const NOT_ON_THE_PHONE: ReadonlySet<string> = new Set([
	"account",
	"admin",
	"auth",
	"events",
	"feedback",
	"invite-codes",
	"notifications",
	"payment-methods",
	"platform",
	"protection",
	"push",
	"tokens",
	"vault",
]);

const routes = new Map(
	listContractRoutes(contract).map((route) => [
		route.key.join("."),
		{
			place: placeOf(route),
			serverPart: SERVER_PART[route.key.join(".")],
			// A preview runs the write and rolls it back, so it is a read here.
			writes:
				isWriteMethod(route.method) &&
				!route.meta.previewOf &&
				!route.meta.readsOnly,
			changesRows: !NOT_ON_THE_PHONE.has(route.key[0] ?? ""),
		},
	]),
);

/** A request was about to carry something only the phone may hold. A mistake in the app: nothing was sent. */
export class SealedFieldError extends Error {
	override readonly name = "SealedFieldError";
	constructor(route: string, fields: readonly string[]) {
		super(`${route} would send ${fields.join(", ")}`);
	}
}

/** Whether a protected account's phone refuses a call to this route, as it refuses one the contract does not have. */
export const isLocked = (path: readonly string[]): boolean =>
	(routes.get(path.join("."))?.place ?? "locked") === "locked";

/** The server's own answer to a route a protected account may not call (a test holds the two equal). */
export function protectedAccountError() {
	const status = PROBLEM_STATUS.protected_account;
	const body: Problem = {
		type: problemType("protected_account"),
		title: "Advanced protection is on",
		status,
		code: "protected_account",
	};
	return problemError(body, status);
}

/** The value, or the error the API client throws. A handler's refusal carries the API's body; one of the store's own (`locked`, `not_ready`) only a code. */
function answerOf(outcome: Outcome): unknown {
	if (outcome.ok) return outcome.value;
	const { code, status, data } = outcome.error;
	const body = { title: code, ...(data as object), code, status } as Problem;
	throw problemError(body, status);
}

/** What an action is stamped with when it is asked for. The app passes its own sources: Hermes has no crypto. */
export interface Stamps {
	/** An idempotency key for a write called without one. */
	key(): string;
	/** 32 random bytes, base64url. */
	seed(): Promise<string>;
	now(): Date;
}

type Fields = Readonly<Record<string, unknown>>;
type Options = Parameters<Parameters<typeof clientOver>[0]>[2];

/** What one store has to be told again; a client is made for every call, its store is not. */
interface Behind {
	/** The server took a write this phone has not read back. */
	since: number;
	running: Promise<void> | null;
}
const behindOf = new WeakMap<PersonalStore, Behind>();

/** The calls of a phone whose store is open. */
function openPhone(
	remotely: ReturnType<typeof callOn>,
	store: PersonalStore,
	stamps: Stamps,
) {
	const read = async (route: readonly string[], input: unknown) =>
		answerOf(await store.read({ route, input }));
	const act = async (route: readonly string[], input: unknown, key: string) =>
		store.write({
			key,
			route,
			input,
			at: stamps.now().toISOString(),
			seed: await stamps.seed(),
		});
	const readLinks = (input: LinksInput) =>
		read(READ_LINKS, input) as Promise<OwnLinks>;
	const links = createLinks(
		store.notes,
		async (key, link) => {
			const outcome = await act(SET_LINKS, link, key);
			return outcome.ok ? null : outcome.error;
		},
		readLinks,
		() => stamps.now().getTime(),
	);

	const known = behindOf.get(store);
	const behind: Behind = known ?? { since: 0, running: null };
	/** Reads back what the server took, then stores the links that waited for it. Tried again at the next call until it works. */
	const catchUp = (): Promise<void> => {
		behind.running ??= (async () => {
			const since = behind.since;
			const synced = await store.sync().catch(() => null);
			if (!synced) return;
			// The rows a link is about come with every sync that got anywhere; only a
			// whole one can say that a row is not coming.
			const isWhole = synced.status === "ok";
			await links.settle(isWhole);
			if (isWhole && behind.since === since) behind.since = 0;
		})().finally(() => {
			behind.running = null;
		});
		return behind.running;
	};
	if (!known) {
		behindOf.set(store, behind);
		// The app may have died between a server's answer and its link.
		void links
			.waiting()
			.then((waiting) => {
				if (waiting) behind.since++;
				return waiting ? catchUp() : undefined;
			})
			.catch(() => undefined);
	}
	const afterServerWrite = async () => {
		behind.since++;
		// One already running may have read before the write.
		await behind.running?.catch(() => undefined);
		await catchUp().catch(() => undefined);
	};

	async function send(path: readonly string[], input: unknown, o: Options) {
		const name = path.join(".");
		const route = routes.get(name);
		if (!route?.writes) {
			const sent = links.preview(name, (input ?? {}) as Fields);
			const answer = await sendOpen(
				remotely,
				path,
				input === undefined ? input : sent,
				o,
			);
			return overlayLinks(name, answer, readLinks);
		}
		const key = o.context.idempotencyKey ?? stamps.key();
		const options = { ...o, context: { ...o.context, idempotencyKey: key } };
		const linked = await links.writing(
			name,
			(input ?? {}) as Fields,
			key,
			stamps.key,
		);
		const sent = linked ? linked.sent : input;
		refuseSealed(name, sent);
		await linked?.prepare();
		let told: unknown;
		try {
			told = await remotely(path, sent, options);
		} catch (error) {
			const { status } = error as { status?: number };
			if (status !== undefined && NOT_STORED_STATUSES.includes(status))
				await linked?.refused();
			else {
				linked?.unknown();
				if (route.changesRows) behind.since++;
			}
			throw error;
		}
		await linked?.taken((told ?? {}) as Fields);
		if (route.changesRows) await afterServerWrite();
		return told;
	}

	return {
		send,
		async answer(path: readonly string[], input: unknown, options: Options) {
			const route = routes.get(path.join("."));
			const { token } = (input ?? {}) as Fields;
			if (route?.serverPart === "token" && isServerToken(token))
				return send(path, input, options);
			if (behind.since > 0) void catchUp().catch(() => undefined);

			const key = options.context.idempotencyKey ?? stamps.key();
			const write = async (given: unknown) =>
				answerOf(await act(path, given, key));
			if (!route?.writes) return read(path, input);
			if (route.serverPart !== "columns") return write(input);

			const { plain, own } = splitUserFields((input ?? {}) as Fields);
			if (Object.keys(plain).length === 0) return write(own);
			// The server first: when it refuses, nothing changes here either.
			const told = await send(path, plain, {
				...options,
				context: { ...options.context, idempotencyKey: key },
			});
			const here =
				Object.keys(own).length > 0
					? await write(own)
					: await read(["settings", "get"], undefined);
			return { ...(told as Fields), ...splitUserFields(here as Fields).own };
		},
	};
}

function refuseSealed(route: string, input: unknown): void {
	const sealed = sealedFieldsIn(input).filter(
		// A forgive must name an envelope, and "none" says nothing.
		(name) => (input as Fields)[name] !== null,
	);
	if (sealed.length > 0) throw new SealedFieldError(route, sealed);
}

/** Sends a call that stores nothing, after the check every request passes. */
async function sendOpen(
	remotely: ReturnType<typeof callOn>,
	path: readonly string[],
	input: unknown,
	options: Options,
) {
	refuseSealed(path.join("."), input);
	return remotely(path, input, options);
}

/**
 * `store` is null while none is open (no keys yet): personal routes are refused
 * then, and so is a shared write whose link the phone could not keep.
 */
export function protectedClient(
	remote: RetrospendClient,
	store: PersonalStore | null,
	stamps: Stamps,
): RetrospendClient {
	const remotely = callOn(remote);
	const phone = store && openPhone(remotely, store, stamps);
	return clientOver(async (path, input, options) => {
		const place = routes.get(path.join("."))?.place;
		if (place === "server")
			return phone
				? phone.send(path, input, options)
				: sendOpen(remotely, path, input, options);
		if (place !== "phone" || !phone) throw protectedAccountError();
		return phone.answer(path, input, options);
	});
}

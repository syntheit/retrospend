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
import type { PreviewResult } from "@retrospend/api-contract";
import { contract } from "@retrospend/api-contract";
import {
	isWriteMethod,
	listContractRoutes,
	PROBLEM_STATUS,
	type Problem,
	problemType,
} from "@retrospend/api-contract/common";
import type { ProblemCode } from "@retrospend/api-contract/errors";
import {
	sealedValuesIn,
	splitUserFields,
} from "@retrospend/api-contract/protection-outgoing";
import {
	placeOf,
	SERVER_PART,
} from "@retrospend/api-contract/protection-places";
import { type CatchUp, createCatchUp } from "./catch-up";
import type { Said } from "./link-notes";
import {
	type Fields,
	JOINED_PREVIEWS,
	joinPreviews,
	type OwnLinks,
	onPhone,
	overlayLinks,
	READ_LINKS,
	SET_LINKS,
	withoutLink,
} from "./links";
import { isServerToken } from "./phone-signature";
import { givesRowsBack, SealedFieldError } from "./turn-off";
import type { Outcome, PersonalStore } from "./types";

export {
	SealedFieldError,
	type SendBack,
	whileTurningOff,
} from "./turn-off";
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

const entries = listContractRoutes(contract);
const entryOf = new Map(entries.map((entry) => [entry.key.join("."), entry]));

/**
 * The write a dry run is of, with the input that one takes. By the names of the
 * contract `previewAssign` is the one of `assign`. A dry run takes its input
 * flat; a write whose input the contract tells apart by place ("detailed", as a
 * delete that takes a stamp) gets it so.
 */
export function writeOfPreview(
	[group = "", name = ""]: readonly string[],
	input: unknown,
): { route: readonly string[]; input: unknown } | undefined {
	if (!/^preview[A-Z]/.test(name)) return undefined;
	const route = [group, name.charAt(7).toLowerCase() + name.slice(8)];
	const write = entryOf.get(route.join("."));
	if (!write) return undefined;
	const { inputStructure } = write.procedure["~orpc"].route;
	if (inputStructure !== "detailed") return { route, input };
	const inPath = new Set(
		[...(write.path ?? "").matchAll(/\{(\w+)\}/g)].map(([, field]) => field),
	);
	const given = Object.entries((input ?? {}) as Fields);
	const part = (isPath: boolean) =>
		Object.fromEntries(given.filter(([field]) => inPath.has(field) === isPath));
	const rest = ["GET", "DELETE"].includes(write.method) ? "query" : "body";
	return { route, input: { params: part(true), [rest]: part(false) } };
}

const routes = new Map(
	entries.map((route) => [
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

/** What a server answers when it is asked about a key it does not know. */
function unknownKeyError() {
	const code = "idempotency_key_unknown";
	const status = PROBLEM_STATUS[code];
	const title = "No response is stored for this key";
	return problemError({ type: problemType(code), title, status, code }, status);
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

type Remotely = ReturnType<typeof callOn>;
type Options = Parameters<Remotely>[2];

/** What carries the calls of a phone whose store is open. */
interface Phone {
	remotely: Remotely;
	stamps: Stamps;
	catchUp: CatchUp;
	read(route: readonly string[], input: unknown): Promise<unknown>;
	unreadCategoryOf: PersonalStore["unreadCategoryOf"];
	write(
		route: readonly string[],
		input: unknown,
		key: string,
	): Promise<unknown>;
	/** What a write under this key was answered, without running it. */
	answerTo(key: string): Promise<unknown>;
}

function openPhone(
	remotely: Remotely,
	store: PersonalStore,
	stamps: Stamps,
): Phone {
	const actionOf = async (
		route: readonly string[],
		input: unknown,
		key: string,
	) => ({
		key,
		route,
		input,
		at: stamps.now().toISOString(),
		seed: await stamps.seed(),
	});
	const read: Phone["read"] = async (route, input) => {
		const previews = writeOfPreview(route, input);
		return answerOf(
			await store.read({ route, input, ...(previews ? { previews } : {}) }),
		);
	};
	const catchUp = createCatchUp(store, {
		replay: (route, sent, key) => storedAnswer(remotely, route, sent, key),
		async act(key, link) {
			const outcome = await store.write(await actionOf(SET_LINKS, link, key));
			return outcome.ok ? null : outcome.error;
		},
		report: async (key, link, error) =>
			store.report(await actionOf(SET_LINKS, link, key), error),
		readLinks: (input) => read(READ_LINKS, input) as Promise<OwnLinks>,
		unreadCategoryOf: (id) => store.unreadCategoryOf("sharedTransaction", id),
		now: () => stamps.now().getTime(),
	});
	return {
		remotely,
		stamps,
		catchUp,
		read,
		unreadCategoryOf: store.unreadCategoryOf,
		write: async (route, input, key) =>
			answerOf(await store.write(await actionOf(route, input, key))),
		answerTo: async (key) => {
			const outcome = await store.answerTo(key);
			if (!outcome) throw unknownKeyError();
			return answerOf(outcome);
		},
	};
}

/** Codes of an answer about the key itself; any other says nothing of the write. */
const ABOUT_THE_KEY: readonly string[] = [
	"idempotency_key_unknown",
	"idempotency_in_progress",
	"idempotency_key_reused",
] satisfies ProblemCode[];

/**
 * What the server answered to a write, without running it. Every server that
 * has protected accounts knows `replayOnly`; one that did not would run it.
 */
async function storedAnswer(
	remotely: Remotely,
	route: string,
	sent: Fields,
	key: string,
): Promise<Said> {
	try {
		const context = { idempotencyKey: key, replayOnly: true as const };
		const told = await remotely(route.split("."), sent, { context });
		return { told: (told ?? {}) as Fields };
	} catch (error) {
		const { code } = error as { code?: string };
		// It ran, and its answer was too big to keep.
		if (code === "idempotency_replay_unavailable") return { told: null };
		if (code !== undefined && ABOUT_THE_KEY.includes(code))
			return { code: code as ProblemCode };
		throw error;
	}
}

/**
 * The phone's part of a preview the server answered. The server took the dry
 * run, so a phone that refuses it (a row, a role or a lock it has not heard
 * of), or that starts from another version of the expense, is behind: it syncs
 * and runs it once more.
 */
async function previewHere(
	{ catchUp, read }: Phone,
	name: string,
	input: unknown,
	server: PreviewResult,
): Promise<PreviewResult> {
	const run = () => read(onPhone(name), input) as Promise<PreviewResult>;
	await catchUp.settled();
	const first = await run().catch(() => null);
	if (first && first.detail?.updatedAt === server.detail?.updatedAt)
		return first;
	catchUp.follow();
	await catchUp.settled();
	return run();
}

/**
 * One expense, for the screen that edits it: the category it names is said also
 * when nobody here can read it, under no name. A list goes without.
 */
async function withUnreadCategory(
	phone: Phone,
	route: string,
	answer: unknown,
): Promise<unknown> {
	const row = answer as Fields & { id: string };
	if (route === "expenses.get" && row.categoryId === null) {
		const categoryId = await phone.unreadCategoryOf("expense", row.id);
		// Said apart: a category the person does not know may also be somebody else's.
		return categoryId ? { ...row, categoryId, unreadCategory: true } : row;
	}
	if (route !== "shared-expenses.get" || row.category) return answer;
	const id = await phone.unreadCategoryOf("sharedTransaction", row.id);
	return id ? { ...row, category: { ...UNREAD_CATEGORY, id } } : answer;
}
const UNREAD_CATEGORY = { name: "", icon: null, color: "", tone: 0 };

/** Sends a call that stores nothing, and lays the phone's part over the answer. */
async function readFromServer(
	phone: Phone,
	path: readonly string[],
	input: unknown,
	options: Options,
) {
	const { remotely, catchUp } = phone;
	const name = path.join(".");
	const given = (input ?? {}) as Fields;
	const answer = await sendOpen(
		remotely,
		path,
		input === undefined ? input : withoutLink(name, given),
		options,
	);
	const joined = JOINED_PREVIEWS[name];
	if (joined)
		return joinPreviews(
			answer as PreviewResult,
			await previewHere(phone, name, input, answer as PreviewResult),
			joined.detail,
		);
	return withUnreadCategory(
		phone,
		name,
		await overlayLinks(name, answer, catchUp.links.ownLinks),
	);
}

/**
 * Sends a write under one key, with its link noted before it leaves. One that
 * only asks what became of the write (`replayOnly`) leaves the note as it is
 * unless the server took it: one that is not there yet may still arrive.
 */
async function writeToServer(
	{ remotely, stamps, catchUp }: Phone,
	path: readonly string[],
	input: unknown,
	options: Options,
) {
	const name = path.join(".");
	const changesRows = routes.get(name)?.changesRows === true;
	const key = options.context.idempotencyKey ?? stamps.key();
	const linked = await catchUp.links.writing(
		name,
		(input ?? {}) as Fields,
		key,
		stamps.key,
	);
	const sent = linked ? linked.sent : input;
	refuseSealed(name, sent, options);
	const isAsking = options.context.replayOnly === true;
	if (!isAsking) await linked?.prepare();
	let told: unknown;
	try {
		told = await remotely(path, sent, {
			...options,
			context: { ...options.context, idempotencyKey: key },
		});
	} catch (error) {
		if (isAsking) throw error;
		const { status } = error as { status?: number };
		if (status !== undefined && NOT_STORED_STATUSES.includes(status))
			await linked?.refused(status);
		else {
			linked?.unknown();
			if (changesRows) catchUp.note();
		}
		throw error;
	}
	await linked?.taken((told ?? {}) as Fields);
	if (changesRows) catchUp.follow();
	return told;
}

const send = (
	phone: Phone,
	path: readonly string[],
	input: unknown,
	o: Options,
) =>
	routes.get(path.join("."))?.writes
		? writeToServer(phone, path, input, o)
		: readFromServer(phone, path, input, o);

/** A personal call: the phone's own rows answer it, or for a few routes the server's part comes first. */
async function answerHere(
	phone: Phone,
	path: readonly string[],
	input: unknown,
	options: Options,
) {
	const route = routes.get(path.join("."));
	const { token } = (input ?? {}) as Fields;
	if (route?.serverPart === "token" && isServerToken(token))
		return send(phone, path, input, options);
	await phone.catchUp.settled();
	if (!route?.writes)
		return withUnreadCategory(
			phone,
			path.join("."),
			await phone.read(path, input),
		);

	const key = options.context.idempotencyKey ?? phone.stamps.key();
	// Each side keeps its own part of `columns`; no form asks for one.
	if (options.context.replayOnly) return phone.answerTo(key);
	if (route.serverPart !== "columns") return phone.write(path, input, key);
	const { plain, own } = splitUserFields((input ?? {}) as Fields);
	if (Object.keys(plain).length === 0) return phone.write(path, own, key);
	// The server first: when it refuses, nothing changes here either.
	const told = await send(phone, path, plain, {
		...options,
		context: { ...options.context, idempotencyKey: key },
	});
	const here =
		Object.keys(own).length > 0
			? await phone.write(path, own, key)
			: await phone.read(["settings", "get"], undefined);
	return { ...(told as Fields), ...splitUserFields(here as Fields).own };
}

/** Every request passes here. A null says nothing: a forgive must name an envelope, and has none. */
function refuseSealed(route: string, input: unknown, options: Options): void {
	// Rows go back to the server only with a pass; the client's last step holds
	// it to the account (turn-off.ts, refuseRowsBack).
	if (givesRowsBack(route, options.context.turnOff)) return;
	const sealed = sealedValuesIn(input);
	if (sealed.length > 0) throw new SealedFieldError(route, sealed);
}

/** Sends a call after the check, with nothing around it. */
async function sendOpen(
	remotely: Remotely,
	path: readonly string[],
	input: unknown,
	options: Options,
) {
	refuseSealed(path.join("."), input, options);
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
				? send(phone, path, input, options)
				: sendOpen(remotely, path, input, options);
		if (place !== "phone" || !phone) throw protectedAccountError();
		return answerHere(phone, path, input, options);
	});
}

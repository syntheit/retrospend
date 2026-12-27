/**
 * What the body walk sends, made from a route's own schema: bodies that are
 * right for the caller, the same with fields nobody asked for, and the same
 * with another person's ids in every id field.
 */
import { randomUUID } from "node:crypto";
import {
	type Hints,
	sampleInput,
} from "~/server/api/protection/__tests__/sample-input";
import { defOf, inner } from "~/test/write-inputs";
import type { Person } from "./people";

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
	typeof value === "object" &&
	value !== null &&
	!Array.isArray(value) &&
	Object.getPrototypeOf(value) === Object.prototype;

const ID_KEY = /(^id|Id|Ids|^ids|^from|^to|^order)$/;
/** A field that names a person and not a row. */
const PERSON_KEY = /^(user|person|participant|member|payer|payee|friend)Ids?$/;

/**
 * How the ids of a body are filled: with the person's own thing, with the one
 * a friend shares, or in turn (a move names two); and an `id` that is known or
 * new. `full` fills in what is optional as well.
 */
export interface Fill {
	things: readonly ("own" | "shared")[];
	freshId: boolean;
	full: boolean;
}
export const FILLS: readonly Fill[] = [false, true].flatMap((full) =>
	([["own", "shared"], ["own"], ["shared"]] as const).flatMap((things) =>
		[true, false].map((freshId) => ({ things, freshId, full })),
	),
);

/** Answers for every id-like field name, whatever it is called. */
function hintsFor(person: Person, fill: Fill, more: Hints): Hints {
	const taken = new Map<string, string>();
	const thingFor = (key: string) => {
		const id =
			person.ids[fill.things[taken.size % fill.things.length] ?? "own"];
		const known = taken.get(key) ?? id;
		taken.set(key, known);
		return known;
	};
	return new Proxy(more as Json, {
		get(given, key) {
			if (typeof key !== "string") return undefined;
			if (key in given) return given[key];
			if (PERSON_KEY.test(key)) return person.friendId;
			if (key === "id" && fill.freshId) return randomUUID();
			return ID_KEY.test(key) ? [thingFor(key), person.ids.uuid] : undefined;
		},
	});
}

/** `{ type: "user", id }` names a person: the friend, not a row. */
function namePeople(value: unknown, person: Person): unknown {
	if (Array.isArray(value)) return value.map((v) => namePeople(v, person));
	if (!isObject(value)) return value;
	const out: Json = {};
	for (const [key, v] of Object.entries(value))
		out[key] = namePeople(v, person);
	// The id of the thing itself stands beside `personId` in a path.
	if (out.type === "user" && typeof out.id === "string" && !out.personId)
		out.id = person.friendId;
	return out;
}

/** A body the schema takes, or null when none could be made from it. */
export function rightBody(
	schema: unknown,
	person: Person,
	fill: Fill,
	more: Hints = {},
): { input: unknown } | null {
	const made = sampleInput(schema, hintsFor(person, fill, more), fill.full);
	return made.ok ? { input: namePeople(made.input, person) } : null;
}

// ---- fields nobody asked for ------------------------------------------

/** Values no route makes by itself, so one in a stored row came from the body. */
export const CANARY = {
	date: "2001-02-03T04:05:06.000Z",
	/** How the date looks in a stored row, whatever its column type. */
	day: "2001-02-03",
	version: 912_345_678,
	scopes: "read write:money vault admin",
	text: "lapacho-canary",
	image: "https://planted.invalid/a.png",
};

/** The fields a body may not carry, each with a value that would show. */
export function extraFields(victim: Person): Json {
	const { own } = victim.ids;
	return {
		userId: victim.userId,
		ownerId: victim.userId,
		createdById: victim.userId,
		participantId: victim.userId,
		role: "ADMIN",
		isActive: false,
		scopes: CANARY.scopes,
		clientId: "retrospend-mobile",
		protectionState: "ON",
		emailVerified: true,
		twoFactorEnabled: true,
		image: CANARY.image,
		createdAt: CANARY.date,
		updatedAt: CANARY.date,
		version: CANARY.version,
		id: own,
		projectId: own,
		bookId: own,
		accountId: own,
		categoryId: own,
		user: {
			connect: { id: victim.userId },
			update: { role: "ADMIN", name: CANARY.text },
		},
		expenses: { create: [{ userId: victim.userId, title: CANARY.text }] },
		data: { userId: victim.userId, role: "ADMIN" },
		where: { userId: victim.userId },
	};
}

/** The keys a schema declares on the object itself, through its wrappers and unions. */
function declared(
	schema: unknown,
	seen = new Set<unknown>(),
): Map<string, unknown[]> {
	const keys = new Map<string, unknown[]>();
	if (seen.has(schema) || !(schema as { _zod?: unknown } | undefined)?._zod)
		return keys;
	seen.add(schema);
	const def = defOf(schema);
	const add = (key: string, field: unknown) =>
		keys.set(key, [...(keys.get(key) ?? []), field]);
	if (def.type === "object")
		for (const [key, field] of Object.entries(def.shape as Json))
			add(key, field);
	else
		for (const child of inner(schema))
			for (const [key, fields] of declared(child, seen))
				for (const field of fields) add(key, field);
	return keys;
}
function elements(schemas: readonly unknown[]): unknown[] {
	const out: unknown[] = [];
	const seen = new Set<unknown>();
	const walk = (schema: unknown) => {
		if (seen.has(schema)) return;
		seen.add(schema);
		const def = defOf(schema);
		if (def.type === "array") out.push(def.element);
		else for (const child of inner(schema)) walk(child);
	};
	for (const s of schemas) walk(s);
	return out;
}

/** The body with `extras` on it and on every object in it, except where the schema has a field of that name. */
export function withExtras(
	value: unknown,
	schemas: readonly unknown[],
	extras: Json,
): unknown {
	if (Array.isArray(value)) {
		const of = elements(schemas);
		return value.map((v) => withExtras(v, of, extras));
	}
	if (value !== undefined && !isObject(value)) return value;
	const known = new Map<string, unknown[]>();
	for (const s of schemas)
		for (const [key, fields] of declared(s))
			known.set(key, [...(known.get(key) ?? []), ...fields]);
	const out: Json = {};
	for (const [key, v] of Object.entries(value ?? {}))
		out[key] = withExtras(v, known.get(key) ?? [], extras);
	for (const [key, v] of Object.entries(extras))
		if (!known.has(key) && !(key in out)) out[key] = v;
	return out;
}

// ---- another person's ids ---------------------------------------------

type Path = readonly (string | number)[];

/** Where a body holds an id: a field whose name says so, or a value that is one of the caller's. */
export function idPaths(value: unknown, caller: Person): Path[] {
	const mine = new Set([
		...Object.values(caller.ids),
		caller.friendId,
		caller.userId,
	]);
	const out: Path[] = [];
	const walk = (v: unknown, path: Path, key: string) => {
		if (typeof v === "string") {
			if (mine.has(v) || ID_KEY.test(key)) out.push(path);
		} else if (Array.isArray(v))
			for (const [i, x] of v.entries()) walk(x, [...path, i], key);
		else if (isObject(v))
			for (const [k, x] of Object.entries(v)) walk(x, [...path, k], k);
	};
	walk(value, [], "");
	return out;
}

/** Whether the id at `path` could be a cuid as well, for all its value says. */
export const isUuidAt = (value: unknown, path: Path, caller: Person) => {
	const id = path.reduce<unknown>((v, key) => (v as Json)[key], value);
	return (
		UUID.test(String(id)) && id !== caller.friendId && id !== caller.userId
	);
};

const UUID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/;

/**
 * The body with the ids at `paths` replaced by the victim's. An id that is a
 * UUID now becomes one, unless `cuid` is asked for: a field may take either.
 */
export function withForeignIds(
	value: unknown,
	paths: readonly Path[],
	caller: Person,
	victim: Person,
	cuid = false,
): unknown {
	const swap = (v: unknown) =>
		v === caller.friendId || v === caller.userId
			? victim.userId
			: UUID.test(String(v)) && !cuid
				? victim.ids.uuid
				: victim.ids.own;
	const chosen = new Set(paths.map((p) => p.join("\u0000")));
	const walk = (v: unknown, path: Path): unknown => {
		if (chosen.has(path.join("\u0000"))) return swap(v);
		if (Array.isArray(v)) return v.map((x, i) => walk(x, [...path, i]));
		if (isObject(v))
			return Object.fromEntries(
				Object.entries(v).map(([k, x]) => [k, walk(x, [...path, k])]),
			);
		return v;
	};
	return walk(value, []);
}

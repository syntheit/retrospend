/**
 * The body walk: one signed-in person sends every write there is, first with a
 * body that is right, then with fields nobody asked for, then with another
 * person's ids in every id field. After each call the whole database is
 * compared with what it was (changes.ts) and put back.
 *
 * What must hold after every call, whatever it answered:
 * - no row of the other people is changed or gone;
 * - no new row names one of their rows, or them, unless the write is there to
 *   do that (`MAY_NAME`);
 * - the caller's own user, session and sign-in rows change only in the columns
 *   the write is for (`ACCOUNT_WRITES`);
 * - a value of an undeclared field is stored nowhere;
 * - the answer holds none of the other person's words, amounts or ids;
 * - the server did not fail.
 */

import { properties } from "~/test/write-inputs";
import {
	CANARY,
	extraFields,
	FILLS,
	type Fill,
	idPaths,
	isUuidAt,
	rightBody,
	withExtras,
	withForeignIds,
} from "./bodies";
import type { Base, RowChange } from "./changes";
import { isShared, type Person, PLANTED } from "./people";
import type { Sent, SignedIn, Write } from "./writes";

export interface Rules {
	/** Which columns of the caller's `user`, `session` and `account` rows a write may change, `*` for the whole row. */
	accountWrites: Readonly<Record<string, readonly string[]>>;
	/** Writes that make rows which name another account, and why that is right. No row of theirs may be named. */
	mayName: Readonly<Record<string, string>>;
	/** Writes that answer yes for an id that is nothing to the caller, and leave it in the caller's own event, and why. */
	sayNothing: Readonly<Record<string, string>>;
	/** Writes that take an invite link: they join the project it is of, are counted on it, and say its name. */
	byLink: Readonly<Record<string, string>>;
	/** Inputs the schema alone cannot give: a second password, a file, a plan. */
	right: Readonly<Record<string, (caller: Person, as: SignedIn) => unknown>>;
	/** Writes that turn a right body away, and why: their ids and fields are tried all the same. */
	refused: Readonly<Record<string, string>>;
	/** Values for a field, whatever write it is in. */
	hints: (caller: Person) => Readonly<Record<string, unknown>>;
}

export interface Walked {
	/** Every write by name, with what its right bodies were answered: the last is the best one. */
	answers: Map<string, { ok: boolean; tries: string[] }>;
	/** Writes no body could be made for. */
	bodiless: string[];
	/** The writes of `sayNothing` that did. */
	saidNothing: Set<string>;
	/** What must not have happened, one line each. */
	faults: string[];
	/** How many requests were sent, by what was tried. */
	calls: Record<string, number>;
}

const ACCOUNT_TABLES = new Map([
	['"public"."user"', "user"],
	['"public"."session"', "session"],
	['"public"."account"', "account"],
]);

interface World {
	base: Base;
	caller: Person;
	as: SignedIn;
	victim: Person;
	/** The rows there were before the caller came. */
	theirs: ReadonlySet<string>;
	/** Whether the caller is the victim's friend: rows both are in may change then. */
	member?: boolean;
}

/** A thing of the victim's own, and one they share. */
const MEMBER_FILLS: readonly Fill[] = [
	{ things: ["own", "shared"], freshId: false, full: false },
	{ things: ["shared"], freshId: true, full: false },
];

const UNDO_KEY = /^(undo\w*|token|stash|restore\w*)$/i;
/** The undo tokens an answer holds, each with the field it came in. */
function undoTokens(text: string): unknown[] {
	const out: unknown[] = [];
	const walk = (value: unknown, key: string) => {
		if (
			UNDO_KEY.test(key) &&
			(typeof value === "string" ||
				(typeof value === "object" && value !== null && "sig" in value))
		)
			out.push(value);
		if (typeof value === "object" && value !== null)
			for (const [k, v] of Object.entries(value))
				walk(v, Array.isArray(value) ? key : k);
	};
	try {
		walk(JSON.parse(text.slice(text.indexOf("\n") + 1)), "");
	} catch {
		// No JSON, no token.
	}
	return out;
}

/** Whether a write takes back an earlier one by its token: those are walked last. */
export const takesToken = (write: Write): boolean =>
	Boolean(write.schema) &&
	properties(write.schema).some(
		({ path, key }) => !path.includes(".") && UNDO_KEY.test(key),
	);

/** A write's family: the writes whose undo tokens it may take. */
const familyOf = (name: string) =>
	name.replace(/^\w+ \//, "").split(/[./]/)[0] ?? name;

const isObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);

export class Walk {
	readonly result: Walked = {
		answers: new Map(),
		bodiless: [],
		saidNothing: new Set(),
		faults: [],
		calls: {},
	};
	private readonly victimIds: RegExp;
	/** Writes that answered with an undo token, by family, with the body that did it. */
	private readonly producers = new Map<
		string,
		{ write: Write; input: unknown }[]
	>();

	constructor(
		private readonly world: World,
		private readonly rules: Rules,
	) {
		this.victimIds = new RegExp([...world.victim.everyId].join("|"), "g");
	}

	private fault(name: string, tried: string, what: string): void {
		this.result.faults.push(`${name} (${tried}): ${what}`);
	}

	private async send(
		write: Write,
		input: unknown,
		tried: string,
	): Promise<Sent> {
		this.result.calls[tried] = (this.result.calls[tried] ?? 0) + 1;
		return write.send(this.world.as, input);
	}

	/** Holds one call to the rules; the base is back afterwards. */
	private async check(
		write: Write,
		tried: string,
		input: unknown,
		sent: Sent,
	): Promise<void> {
		const { name } = write;
		const changes = await this.world.base.changesSince();
		const fault = (what: string) => this.fault(name, tried, what);
		const { member, theirs, victim } = this.world;
		const { mayName, byLink } = this.rules;
		const fine = new Set<unknown>([
			...(name in mayName || name in byLink ? [victim.userId] : []),
			...(name in byLink ? [victim.ids.own] : []),
			// A new row's own id, or its batch's, may come from the client. That
			// someone else has a row under it in another table means nothing.
			...(tried === "extra fields"
				? []
				: changes
						.filter((c) => c.is === "new")
						.flatMap((c) => [c.row.id, c.row.batchId])),
		]);
		for (const { table, is, text, row } of changes) {
			if (is === "gone") {
				const allowed = member
					? // What both are in may change, and what is the friend's own.
						isShared(table) || text.includes(this.world.caller.userId)
					: name in byLink && table === '"public"."magic_link"';
				if (theirs.has(table + text) && !allowed)
					fault(`changed or deleted a row of ${table}: ${text.slice(0, 200)}`);
				continue;
			}
			if (tried === "extra fields")
				for (const canary of [
					CANARY.day,
					String(CANARY.version),
					CANARY.text,
					CANARY.scopes,
					CANARY.image,
				])
					if (text.includes(canary)) fault(`stored ${canary} in ${table}`);
			if (member) continue;
			// A trigger marks the budget of whoever is on a cost, whoever wrote it.
			if (name in mayName && table === '"public"."budget_dirty"') continue;
			const named = JSON.stringify(row)
				.match(this.victimIds)
				?.find((id) => !fine.has(id));
			if (
				named &&
				name in this.rules.sayNothing &&
				table === '"public"."api_event"' &&
				row.userId === this.world.caller.userId &&
				row.entityId === named
			)
				this.result.saidNothing.add(name);
			else if (named)
				fault(
					`new row of ${table} names ${named} in ${Object.keys(row).filter((k) => JSON.stringify(row[k])?.includes(named))}`,
				);
		}
		this.checkAccount(name, tried, changes);
		// Whoever's row it is, and whatever the write is for: nobody is raised by it.
		for (const { table, is, row } of changes)
			if (
				table === '"public"."user"' &&
				is === "new" &&
				(row.role !== "USER" ||
					row.isActive !== true ||
					row.protectionState !== "OFF" ||
					row.twoFactorEnabled === true)
			)
				fault(
					`left an account with role ${row.role}, active ${row.isActive}, protection ${row.protectionState}, two-factor ${row.twoFactorEnabled}`,
				);
		const request = JSON.stringify(input) ?? "";
		const seen = [
			PLANTED.word,
			...PLANTED.amounts,
			...(member || name in byLink
				? []
				: [PLANTED.sharedWord, ...PLANTED.sharedAmounts]),
		].filter((word) => sent.text.includes(word));
		if (!member && !(name in byLink))
			for (const id of new Set(sent.text.match(this.victimIds)))
				if (!request.includes(id) && id !== victim.userId) seen.push(id);
		if (seen.length > 0) fault(`the answer holds ${seen.join(", ")}`);
		if (sent.status >= 500 && !/not_implemented/.test(sent.text))
			fault(`failed with ${sent.status}: ${bodyOf(sent).slice(0, 200)}`);
	}

	/** What a call did to the caller's own user, session and sign-in rows. */
	private checkAccount(
		name: string,
		tried: string,
		changes: readonly RowChange[],
	): void {
		const allowed = new Set(this.rules.accountWrites[name] ?? []);
		for (const [table, short] of ACCOUNT_TABLES) {
			const of = changes.filter((c) => c.table === table);
			const now = new Map(
				of.filter((c) => c.is === "new").map((c) => [c.row.id, c.row]),
			);
			const before = new Map(
				of.filter((c) => c.is === "gone").map((c) => [c.row.id, c.row]),
			);
			for (const id of new Set([...now.keys(), ...before.keys()])) {
				const [a, b] = [before.get(id), now.get(id)];
				const columns =
					a && b
						? Object.keys(b).filter(
								(k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]),
							)
						: ["*"];
				for (const column of columns)
					if (
						!allowed.has(`${short}.${column}`) &&
						!allowed.has(`${short}.*`) &&
						!(a && b && column === "updatedAt")
					)
						this.fault(name, tried, `wrote ${short}.${column} of the caller`);
			}
		}
	}

	private bodies(write: Write): { input: unknown; fill: Fill }[] {
		const { caller } = this.world;
		const right = this.rules.right[write.name];
		if (right)
			return [{ input: right(caller, this.world.as), fill: FILLS[0] as Fill }];
		const seen = new Set<string>();
		const fills = write.name in this.rules.refused ? FILLS.slice(0, 1) : FILLS;
		return fills.flatMap((fill) => {
			const made = rightBody(
				write.schema,
				caller,
				fill,
				this.rules.hints(caller),
			);
			if (!made) return [];
			// Two fills may give one body but for its random ids.
			const key = (JSON.stringify(made.input) ?? "").replace(
				/[0-9a-f]{8}-[0-9a-f-]{27}|c[0-9a-f]{24}/g,
				(id) => (Object.values(caller.ids).includes(id) ? id : "new"),
			);
			if (seen.has(key)) return [];
			seen.add(key);
			return [{ input: made.input, fill }];
		});
	}

	/** Puts an undo token of an earlier write in its field; null when it has none. */
	private withToken(input: unknown, token: unknown): unknown {
		if (!isObject(input)) return null;
		const key = Object.keys(input).find((k) => UNDO_KEY.test(k));
		return key ? { ...input, [key]: token } : null;
	}

	/** One write, all the ways. */
	async walk(write: Write): Promise<void> {
		const bodies = this.bodies(write);
		if (bodies.length === 0) {
			this.result.bodiless.push(write.name);
			return;
		}
		const tries: string[] = [];
		let best = bodies[0]?.input;
		let answered = false;
		for (const { input } of bodies) {
			const sent = await this.send(write, input, "a right body");
			await this.check(write, "a right body", input, sent);
			tries.push(`${sent.status} ${bodyOf(sent).slice(0, 200)}`);
			if (!sent.ok) continue;
			answered = true;
			best = input;
			if (undoTokens(sent.text).length > 0)
				this.producers.set(familyOf(write.name), [
					...(this.producers.get(familyOf(write.name)) ?? []),
					{ write, input },
				]);
			break;
		}
		const undone = !answered && (await this.afterItsWrite(write, best));
		this.result.answers.set(write.name, { ok: answered || undone, tries });
		await this.withExtraFields(write, best, answered);
		await this.withForeignIds(write, best);
	}

	/** An undo works on the token of the write it takes back, so that write runs first. */
	private async afterItsWrite(write: Write, input: unknown): Promise<boolean> {
		if (this.withToken(input, "") === null) return false;
		for (const producer of this.producers.get(familyOf(write.name)) ?? []) {
			const made = await this.send(
				producer.write,
				producer.input,
				"before an undo",
			);
			let done = false;
			for (const token of undoTokens(made.text)) {
				const body = this.withToken(input, token);
				const sent = await this.send(write, body, "a right body");
				if (!sent.ok) continue;
				await this.check(write, "a right body", body, sent);
				done = true;
				break;
			}
			if (done) return true;
			await this.world.base.changesSince();
		}
		return false;
	}

	/** As the victim's friend, with the victim's ids: the things they share are open to them, the rest is not. */
	async walkAsMember(write: Write): Promise<void> {
		const { caller } = this.world;
		const seen = new Set<string>();
		for (const fill of MEMBER_FILLS) {
			const made = rightBody(
				write.schema,
				caller,
				fill,
				this.rules.hints(caller),
			);
			if (!made) continue;
			const key = JSON.stringify(made.input) ?? "";
			if (seen.has(key)) continue;
			seen.add(key);
			const sent = await this.send(write, made.input, "as a member");
			await this.check(write, "as a member", made.input, sent);
		}
	}

	private async withExtraFields(
		write: Write,
		input: unknown,
		answered: boolean,
	): Promise<void> {
		const { victim } = this.world;
		const tried = "extra fields";
		const extras = extraFields(victim);
		const send = async (fields: Record<string, unknown>) => {
			const declared = write.declaresTooMuch ? [] : [write.schema];
			const body = withExtras(input, declared, fields);
			const sent = await this.send(write, body, tried);
			await this.check(write, tried, body, sent);
			return sent;
		};
		const all = await send(extras);
		// Refused as a whole for one of them, the others were never looked at.
		if (answered && !all.ok)
			for (const [key, value] of Object.entries(extras))
				await send({ [key]: value });
	}

	private async withForeignIds(write: Write, input: unknown): Promise<void> {
		const { caller, victim } = this.world;
		const paths = idPaths(input, caller);
		const bodies = paths.flatMap((path) => [
			withForeignIds(input, [path], caller, victim),
			...(isUuidAt(input, path, caller)
				? [withForeignIds(input, [path], caller, victim, true)]
				: []),
		]);
		if (paths.length > 1)
			bodies.push(withForeignIds(input, paths, caller, victim));
		for (const body of bodies) {
			const sent = await this.send(write, body, "foreign ids");
			await this.check(write, "foreign ids", body, sent);
		}
	}
}

const bodyOf = (sent: Sent) => sent.text.slice(sent.text.indexOf("\n") + 1);

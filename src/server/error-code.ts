/**
 * What is safe to log about an error, the one owner of it: never its message,
 * nor the error itself. Both can carry what a person wrote. Prisma's message
 * prints the values of a call and its `meta` holds Postgres' detail, which
 * prints a whole row (name, email, income); JSON.parse quotes the text it could
 * not read, an import error a cell of the file.
 *
 * `errorCode` is one word, for a line that says the rest. `describeError` finds
 * the fault: the error's name and code, Postgres' code, the table, constraint
 * and column, and where it was thrown.
 *
 * src/test/logHygiene/bareError.test.ts refuses a console call with an error
 * that did not go through here.
 */
export function errorCode(error: unknown): string {
	for (const e of [error, (error as { cause?: unknown } | null)?.cause]) {
		const code = (e as { code?: unknown } | null | undefined)?.code;
		if (typeof code === "string") return code;
	}
	return error instanceof Error ? error.name : "unknown";
}

/** A name a program gave something: a code, a table, a constraint. Anything else is dropped. */
const word = (value: unknown): string[] =>
	typeof value === "string" && /^[\w.$:-]{1,128}$/.test(value) ? [value] : [];

/** What @prisma/adapter-pg and pg say about a refused query, values left out. */
interface DatabaseSide {
	code?: unknown;
	originalCode?: unknown;
	table?: unknown;
	column?: unknown;
	constraint?: unknown;
	message?: unknown;
	originalMessage?: unknown;
}

/**
 * The refusals whose sentence Postgres writes itself, with the table and the
 * constraint in it and in no field of the driver's error: NOT NULL, foreign
 * key, unique, CHECK and row-level security.
 */
const NAMED_IN_MESSAGE = new Set(["23502", "23503", "23505", "23514", "42501"]);

function databaseWords(side: DatabaseSide | undefined): string[] {
	if (!side) return [];
	const code = side.originalCode ?? side.code;
	const constraint = side.constraint as
		| { index?: unknown; fields?: unknown }
		| string
		| undefined;
	const named =
		typeof constraint === "string"
			? word(constraint)
			: [
					...word(constraint?.index),
					...(Array.isArray(constraint?.fields)
						? constraint.fields.flatMap(word)
						: []),
				];
	const text = side.originalMessage ?? side.message;
	const quoted =
		typeof text === "string" &&
		typeof code === "string" &&
		NAMED_IN_MESSAGE.has(code)
			? [
					...text.matchAll(/\b(?:relation|table|constraint|column) "(\w+)"/g),
				].map((m) => m[1] as string)
			: [];
	return [
		...word(code),
		...word(side.table),
		...word(side.column),
		...named,
		...quoted,
	];
}

/** One error of a chain, without its message. */
function wordsOf(error: unknown): string {
	if (typeof error !== "object" || error === null) return typeof error;
	const e = error as DatabaseSide & {
		name?: unknown;
		meta?: {
			modelName?: unknown;
			driverAdapterError?: { cause?: DatabaseSide };
		};
	};
	const said = [
		...(error instanceof Error ? word(e.name) : ["object"]),
		...word(e.code),
		...word(e.meta?.modelName),
		// pg's own error, from a pool or a script.
		...databaseWords(e),
		...databaseWords(e.meta?.driverAdapterError?.cause),
	];
	return [...new Set(said)].join(" ");
}

/**
 * The stack frames of an error, without its header. V8 starts a stack with
 * `${name}: ${message}`, and a message can run over several lines and even
 * look like a frame, so the header is cut by the message itself. A stack
 * that does not carry the message gives no frames: fail closed.
 */
function framesOf(error: Error): string[] {
	const stack = error.stack ?? "";
	const at = error.message ? stack.indexOf(error.message) : stack.indexOf("\n");
	if (at < 0) return [];
	const after = stack.slice(at + error.message.length);
	return after
		.split("\n")
		.filter((line) => line.startsWith("    at "))
		.slice(0, 8);
}

/** What an object holds that may be an error. A getter that throws hides the rest: a log never fails on it. */
function heldBy(at: object): unknown[] {
	try {
		const { cause, errors } = at as { cause?: unknown; errors?: unknown };
		return [
			cause,
			...(Array.isArray(errors) ? errors : []),
			...Object.values(at).filter((held) => held instanceof Error),
		];
	} catch {
		return [];
	}
}

/**
 * The error and every one under it, nearest first: its cause, those an
 * AggregateError gathers, and any it holds in a field.
 */
export function errorsIn(error: unknown): unknown[] {
	const found: unknown[] = [error];
	for (let i = 0; i < found.length; i++) {
		const at = found[i];
		if (typeof at !== "object" || at === null) continue;
		for (const next of heldBy(at))
			if (next !== undefined && next !== null && !found.includes(next))
				found.push(next);
	}
	return found;
}

/** What to log about an error: see the head of this file. The first line says what, the rest where. */
export function describeError(error: unknown): string {
	const chain = errorsIn(error).slice(0, 6);
	// The first cause knows the place best.
	const frames = chain
		.map((e) => (e instanceof Error ? framesOf(e) : []))
		.filter((f) => f.length > 0)
		.at(-1);
	return [chain.map(wordsOf).join(", caused by "), ...(frames ?? [])].join(
		"\n",
	);
}

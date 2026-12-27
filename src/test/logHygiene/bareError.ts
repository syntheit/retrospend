// Finds a console call that prints an error as it is: the error itself, its
// message or its stack. All three can carry what a person wrote, and Prisma's
// carry whole rows; `describeError` and `errorCode` (src/server/error-code.ts)
// say what may be logged of one. Pure, over source text.
//
// An error is what a `catch` binds, a callback's parameter with an error's
// name or type, a name or field that says it is one (dbError, result.error),
// and whatever is made of one of these in the same file (`const why = err.message`, or
// `const { message } = err`).
//
// Limits: a lexical scan, not a type check. It cannot see an error in a
// variable or a field whose name says nothing, nor one a helper prints for it.
import { withoutCommentsAndStrings } from "../source-scan";
import { readBalanced } from "./scan";

export type BareError = { line: number; name: string; call: string };

/** What may be said of an error: these take one and give its name and codes. */
export const SAYS_SAFELY = [
	"errorCode",
	"describeError",
	"describeInternalError",
	"describeSendError",
	"sqlstateOf",
	"pgCode",
	"keyProblem",
] as const;
const SAFE_CALL = new RegExp(`(?<![\\w$.])(?:${SAYS_SAFELY.join("|")})\\(`);

const PRINTS =
	/(?<![\w$.])(?:console\.(?:log|info|warn|error|debug|trace|dir|table)|process\.(?:stdout|stderr)\.write)(?![\w$])/g;
/** `const say = console.error`, `const { error: say } = console`: what it is called after that nobody checks. */
const ALIAS = /=\s*console(?:\.\w+)?\s*(?=[;,)\n}])|(?<![\w$.])console\s*\[/g;
const ERROR_NAME = /^(?:err|error|cause|exception|\w+(?:Err|Error|Exception))$/;
/** The same as a field of something: `result.error`, or a settled promise's `.reason`. */
const ERROR_FIELD = /\.(?:err|error)(?![\w$(])/g;
const SETTLED = /\ballSettled\b/;
const IDENT = /(?<![\w$.])[A-Za-z_$][\w$]*/g;

/** `code` without the safe calls and what they are given. */
function withoutSafeCalls(code: string): string {
	let out = code;
	for (let m = SAFE_CALL.exec(out); m; m = SAFE_CALL.exec(out)) {
		const { end } = readBalanced(out, m.index + m[0].length, "(", ")", "ts");
		out = `${out.slice(0, m.index)} "" ${out.slice(end)}`;
	}
	return out;
}

/** The errors a stretch of code holds as they are. `error.name` and `error.code` are what may be said. */
function errorsIn(code: string, known: ReadonlySet<string>): string[] {
	const plain = withoutSafeCalls(code)
		.replace(
			/(?<![\w$.])[\w$]+(?:\??\.cause)?\??\.(?:name|code|meta\??\.modelName)(?![\w$])/g,
			'""',
		)
		.replace(/(?<![\w$.])[\w$]+\s+instanceof\s+[\w$.]+/g, '""')
		.replace(/\btypeof\s+[\w$]+/g, '""')
		// An object's key and a function's own name are not the thing.
		.replace(/(?<=[{,;]\s*)[\w$]+\s*:(?!:)/g, "")
		.replace(/(?<![\w$.])[\w$]+\s*\(/g, "(");
	return [
		...[...new Set(plain.match(IDENT) ?? [])].filter(
			(name) => known.has(name) || ERROR_NAME.test(name),
		),
		...(plain.match(ERROR_FIELD) ?? []),
	];
}

/** Every name that holds an error, or something made of one, anywhere in the file. */
function errorNames(code: string): Set<string> {
	const names = new Set<string>();
	for (const pattern of [
		/\bcatch\s*\(\s*([\w$]+)/g,
		/\.catch\(\s*(?:async\s*)?\(?\s*([\w$]+)\s*(?::[^)]*)?\)?\s*=>/g,
		// The second of `.then`: after a comma, up to its own arrow.
		/\.then\((?:[^()]|\([^()]*\))*?,\s*(?:async\s*)?\(?\s*([\w$]+)\s*(?::[^)]*)?\)?\s*=>/g,
		/\.on\(\s*["'`]\s*["'`]\s*,\s*\(?\s*([\w$]+)\s*(?::[^)]*)?\)?\s*=>/g,
	])
		for (const [, name] of code.matchAll(pattern)) if (name) names.add(name);
	// What is taken out of one by name: all of it but its name and code.
	const parts = (fields: string) =>
		fields.split(",").flatMap((field) => {
			const [from, to] = field.split(":").map((f) => f.trim().split(/\s*=/)[0]);
			return from && !["name", "code"].includes(from) ? [to || from] : [];
		});
	for (const [, fields] of code.matchAll(
		/(?:\bcatch\s*\(|\.catch\(\s*(?:async\s*)?\()\s*\{([^{}]*)\}/g,
	))
		for (const name of parts(fields ?? "")) names.add(name);
	const taken = [
		...code.matchAll(
			/\b(?:const|let|var)\s+\{([^{}]*)\}(?:\s*:[^=;]+)?\s*=(?!=)/g,
		),
	].map((m) => {
		const from = m.index + m[0].length;
		return {
			names: parts(m[1] ?? ""),
			of: code.slice(from, statementEnd(code, from)),
		};
	});
	const made = [
		...code.matchAll(/\b(?:const|let|var)\s+([\w$]+)(?:\s*:[^=;]+)?\s*=(?!=)/g),
	].map((m) => {
		const from = m.index + m[0].length;
		return {
			name: m[1] as string,
			of: code.slice(from, statementEnd(code, from)),
		};
	});
	for (let before = -1; before !== names.size; ) {
		before = names.size;
		for (const { name, of } of made)
			if (!/=>|\bfunction\b|\bawait\b/.test(of) && errorsIn(of, names).length)
				names.add(name);
		for (const { names: fields, of } of taken)
			if (!/=>|\bfunction\b|\bawait\b/.test(of) && errorsIn(of, names).length)
				for (const name of fields) names.add(name);
	}
	return names;
}

/** The end of the statement that starts at `from`: its `;` outside every bracket. */
function statementEnd(code: string, from: number): number {
	let depth = 0;
	for (let i = from; i < code.length; i++) {
		const c = code[i] as string;
		if ("([{".includes(c)) depth++;
		else if (")]}".includes(c) && --depth < 0) return i;
		else if (c === ";" && depth === 0) return i;
	}
	return code.length;
}

export function bareErrors(src: string): BareError[] {
	const code = withoutCommentsAndStrings(src);
	const names = errorNames(code);
	const found: BareError[] = [...code.matchAll(ALIAS)].map((m) => ({
		line: code.slice(0, m.index).split("\n").length,
		name: "console",
		call: m[0].trim(),
	}));
	const settled = SETTLED.test(code);
	for (const m of code.matchAll(PRINTS)) {
		const after = m.index + m[0].length;
		const open = /^\s*\(/.exec(code.slice(after));
		const line = code.slice(0, m.index).split("\n").length;
		if (!open) {
			// Handed over to be called with whatever comes: `.catch(console.error)`.
			if (/\.(?:catch|on|then)\([^()]*$/.test(code.slice(0, m.index)))
				found.push({ line, name: m[0], call: m[0] });
			continue;
		}
		const args = readBalanced(code, after + open[0].length, "(", ")", "ts");
		const reasons = settled
			? (withoutSafeCalls(args.code).match(/\.reason(?![\w$(])/g) ?? [])
			: [];
		for (const name of [...errorsIn(args.code, names), ...reasons])
			found.push({
				line,
				name,
				// From the source: blanking keeps every offset.
				call: src
					.slice(after + open[0].length, args.end - 1)
					.replace(/\s+/g, " ")
					.trim()
					.slice(0, 160),
			});
	}
	return found;
}

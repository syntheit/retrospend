import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// No web form sends a typed password: what leaves is a derived secret or a
// credential text, and typed text goes only from old-account.ts, for an account
// that has not moved yet.
//
// What is a behavior test and what is not. What each helper sends is tested in
// password.test.ts, sign-in-secret.test.ts, enable.test.ts and
// rotate-password.test.ts against a recording server. Rendering the prompts is
// not practical here (the repo has no DOM environment or component test setup
// and no new dependency may be added), so this file checks the other half, that
// each prompt sends only what a helper returned, by reading the source with a
// small scanner (not one regex per call site): every object-literal entry named
// *password* in a file is found, in single or multiple lines, shorthand or not,
// and its value must be the helper's result. The scanner's own tests below show
// it flags the forms a regex missed (`password: password`, shorthand,
// multiline), and the inventory finds a password field by its autocomplete, not
// only by type.
const ROOT = join(import.meta.dirname, "../..");

const SKIPPED = new Set([
	"__tests__",
	"docs",
	"node_modules",
	"ios",
	"android",
]);

function files(dir: string, kind: RegExp): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory())
			return SKIPPED.has(entry.name) || entry.name.startsWith(".")
				? []
				: files(path, kind);
		return kind.test(entry.name) && !/\.test\./.test(entry.name) ? [path] : [];
	});
}

/** Prompts for a password the server checks, as paths under src. */
const CHECKING_PROMPTS = [
	"app/(site)/login/_components/login-form.tsx",
	"features/profile/email-sheet.tsx",
	"features/settings/danger/delete-account-sheet.tsx",
	"features/settings/security/two-factor-on-sheet.tsx",
	"features/settings/security/two-factor-sheets.tsx",
];

/** Forms that set a new password, as a credential text. */
const SETTING_FORMS = [
	"app/(site)/signup/_components/signup-form.tsx",
	"features/recovery/plain-reset-form.tsx",
	"features/settings/security/password-sheet.tsx",
];

/** Password fields that send nothing themselves. */
const NOT_SENDING = [
	// The enable sheet's new password becomes keys in the browser (makeKeys) and
	// is dropped. Its Confirm it's you step only hands the typed text to the
	// sheet's `save` callback and sends nothing itself. What `save` sends is
	// built in one place, the shared enable callbacks, which the "enable
	// callbacks" test below inventories (it is not a .tsx prompt, so it cannot
	// join CHECKING_PROMPTS); the web adapter sends only what they hand it.
	"features/settings/protection/enable-steps.tsx",
	"features/settings/protection/finish-steps.tsx",
	// The recovery sheet's new password becomes wraps in the browser
	// (finishRecovery) and goes nowhere else; Make new key's password step only
	// hands the typed text to the sheet's `makeKey`, which derives the sign-in
	// secret in the shared callbacks. The "recovery and new key callbacks"
	// test below inventories what each sends.
	"features/recovery/recover-steps.tsx",
	"features/recovery/new-key-sheet.tsx",
];

const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

type Entry = { key: string; value: string };

/** The source with comments gone and the inside of string literals emptied, so a bracket in text cannot confuse the scan. */
function bare(source: string): string {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/(^|[^:])\/\/.*$/gm, "$1")
		.replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
		.replace(/'(?:[^'\\\n]|\\.)*'/g, "''")
		.replace(/`(?:[^`\\]|\\.)*`/g, "``");
}

/** The index of the bracket that closes the one at `open`, or -1. */
function closeOf(text: string, open: number): number {
	let depth = 0;
	for (let i = open; i < text.length; i++) {
		if ("([{".includes(text[i] as string)) depth++;
		else if (")]}".includes(text[i] as string) && --depth === 0) return i;
	}
	return -1;
}

/**
 * Every object-literal entry whose key has "password" in it (any case),
 * shorthand or not, on one line or many, with its value as written. JSX
 * attributes (`value={password}`), destructuring patterns and parameter lists
 * are not object literals and are skipped.
 */
function passwordEntries(source: string): Entry[] {
	const text = bare(source);
	const out: Entry[] = [];
	for (const m of text.matchAll(/[{,]\s*(\w*[Pp]assword\w*)(?=\s*[:,}])/g)) {
		const at = (m.index ?? 0) + m[0].indexOf(m[1] as string);
		// The innermost bracket around the key must be a brace.
		let depth = 0;
		let open = -1;
		for (let i = at - 1; i >= 0; i--) {
			const c = text[i] as string;
			if (")]}".includes(c)) depth++;
			else if ("([{".includes(c) && depth-- === 0) {
				open = i;
				break;
			}
		}
		if (open < 0 || text[open] !== "{") continue;
		// `attr={x}` is a JSX expression.
		if (text[open - 1] === "=") continue;
		const close = closeOf(text, open);
		const after = text.slice(close + 1).match(/^\s*(:|=(?!>))/);
		const before = text.slice(0, open).match(/(\w+)\s*$/)?.[1];
		// A destructuring pattern or an import list.
		if (after || before === "import" || before === "export") continue;
		const rest = text.slice(at + (m[1] as string).length);
		const colon = rest.match(/^\s*:/);
		if (!colon) {
			out.push({ key: m[1] as string, value: m[1] as string });
			continue;
		}
		let end = colon[0].length;
		for (let d = 0; end < rest.length; end++) {
			const c = rest[end] as string;
			if ("([{".includes(c)) d++;
			else if (")]}".includes(c)) {
				if (d === 0) break;
				d--;
			} else if (c === "," && d === 0) break;
		}
		out.push({
			key: m[1] as string,
			value: rest.slice(colon[0].length, end).replace(/\s+/g, " ").trim(),
		});
	}
	return out;
}

/** What each form sends, key and value as written: a helper's result and nothing typed. */
const SENDS: Record<string, Entry[]> = {
	// It hands what was typed to signInWithPassword and sends nothing itself.
	"app/(site)/login/_components/login-form.tsx": [],
	"features/profile/email-sheet.tsx": [
		{ key: "currentPassword", value: "await signInSecret(password)" },
	],
	"features/settings/danger/delete-account-sheet.tsx": [
		{ key: "password", value: "await signInSecret(password)" },
	],
	"features/settings/security/two-factor-on-sheet.tsx": [
		{ key: "password", value: "await signInSecret(password)" },
	],
	// Backup codes and turning off: two sends in one file.
	"features/settings/security/two-factor-sheets.tsx": [
		{ key: "password", value: "await signInSecret(password)" },
		{ key: "password", value: "await signInSecret(password)" },
	],
	// signupError's, which only checks the form, then useCreateAccount's below.
	"app/(site)/signup/_components/signup-form.tsx": [
		{ key: "password", value: "password" },
		{ key: "confirmPassword", value: "confirmPassword" },
		{ key: "password", value: "password" },
	],
	"features/recovery/plain-reset-form.tsx": [
		{ key: "newPassword", value: "await newPasswordText(password)" },
	],
	"features/settings/security/password-sheet.tsx": [
		{ key: "currentPassword", value: "secret" },
		{ key: "newPassword", value: "credential" },
		{ key: "confirmPassword", value: "credential" },
	],
};

describe("typed text", () => {
	const OLD_ACCOUNT = "lib/protection/old-account.ts";
	const CLIENT = "../packages/crypto/src/client";
	/** Everything but type literals, whose fields scan as entries too. */
	const sent = (path: string) =>
		passwordEntries(read(path)).filter((e) => !/^string\b/.test(e.value));

	it("leaves from old-account.ts, in the sign-in and the move of an old account", () => {
		expect(sent(OLD_ACCOUNT)).toEqual([
			{ key: "password", value: "typed" },
			{ key: "currentPassword", value: "typed" },
			{ key: "newPassword", value: "credential" },
		]);
	});

	it("leaves from no other file of src/lib, and only the web imports that one", () => {
		const others: Record<string, Entry[]> = {};
		for (const path of files(join(ROOT, "lib"), /\.tsx?$/)) {
			const name = relative(ROOT, path);
			const found = name === OLD_ACCOUNT ? [] : sent(name);
			if (found.length > 0) others[name] = found;
		}
		expect(others).toEqual({
			// The secrets better-auth's client gets.
			"lib/protection/enable.ts": [{ key: "password", value: "secret" }],
			"lib/protection/password.ts": [{ key: "password", value: "secret" }],
		});
		const importers = [
			...files(ROOT, /\.tsx?$/),
			...files(join(ROOT, "../packages"), /\.tsx?$/),
			...files(join(ROOT, "../apps/mobile"), /\.tsx?$/),
		]
			.filter((path) =>
				/from "[^"]*old-account"/.test(readFileSync(path, "utf8")),
			)
			.map((path) => relative(ROOT, path))
			.sort();
		expect(importers).toEqual([
			"lib/protection/enable.ts",
			"lib/protection/password.ts",
		]);
	});

	it("never goes from the shared enable callbacks: the proof is the derived secret", () => {
		expect(sent(`${CLIENT}/enable-flow.ts`)).toEqual([
			{ key: "currentPassword", value: "proof.secret" },
			// The new password, handed to prepareEnable, which makes the keys.
			{ key: "password", value: "password" },
		]);
	});
});

describe("recovery and new key callbacks", () => {
	const CLIENT = "../packages/crypto/src/client";

	it("have web adapters that build no request with a typed password", () => {
		expect(passwordEntries(read("lib/protection/recovery.ts"))).toEqual([]);
		expect(passwordEntries(read("lib/protection/new-key.ts"))).toEqual([]);
	});

	it("hand the typed password only to the step that derives from it, and put none in a request", () => {
		// Recovery: the new password goes to finishRecovery, which wraps the key
		// and sends nothing but the derived sign-in secret.
		// (Type literals with a password field also scan as entries, as `string`.)
		const sent = (path: string) =>
			passwordEntries(read(path)).filter((e) => e.value !== "string");
		expect(sent(`${CLIENT}/recovery-flow.ts`)).toEqual([
			{ key: "password", value: "input.password" },
		]);
		// Make new key: the current password goes to prepareNewRecoveryKey, which
		// derives the sign-in secret in the browser; the commit body has none.
		expect(sent(`${CLIENT}/new-key-flow.ts`)).toEqual([
			{ key: "password", value: "password" },
		]);
	});
});

describe("the scan for what a prompt sends", () => {
	it("finds the forms a single regex missed", () => {
		const find = (code: string) => passwordEntries(code);
		expect(find("send({ password: password });")).toEqual([
			{ key: "password", value: "password" },
		]);
		expect(find("send({ email, password });")).toEqual([
			{ key: "password", value: "password" },
		]);
		expect(
			find("send({\n\tpassword:\n\t\tawait other(password),\n});"),
		).toEqual([{ key: "password", value: "await other(password)" }]);
		expect(find("send({ a: 1, currentPassword: typed, b: f(1, 2) });")).toEqual(
			[{ key: "currentPassword", value: "typed" }],
		);
	});

	it("skips what is not an object literal", () => {
		expect(
			passwordEntries(
				'<Input value={password} />; const { password } = props; function f({ password }: P) {} import { x, password } from "y"; call(a, password, b);',
			),
		).toEqual([]);
	});
});

describe("web password prompts", () => {
	it("lists every password field in the app", () => {
		// By type or by autocomplete (a field that passes either through a helper
		// has the other literal in the file too).
		const field =
			/type="password"|autoComplete="(?:current|new)-password"|,\s*["'](?:current|new)-password["']/;
		const found = files(ROOT, /\.tsx$/)
			.filter((p) => field.test(read(relative(ROOT, p))))
			.map((p) => relative(ROOT, p))
			.sort();
		expect(found).toEqual(
			[...CHECKING_PROMPTS, ...SETTING_FORMS, ...NOT_SENDING].sort(),
		);
	});

	it("each form sends what a helper returned and nothing typed", () => {
		const forms = [...CHECKING_PROMPTS, ...SETTING_FORMS];
		expect(Object.keys(SENDS).sort()).toEqual([...forms].sort());
		for (const path of forms)
			expect(passwordEntries(read(path)), path).toEqual(SENDS[path]);
		// The two helpers' results that go through a variable.
		const sheet = read("features/settings/security/password-sheet.tsx");
		expect(sheet).toContain("const credential = await newPasswordText(next);");
		expect(sheet).toContain("const secret = await signInSecret(current);");
		const signUp = read("app/(site)/signup/_components/use-create-account.ts");
		expect(
			passwordEntries(signUp).filter((e) => !/^string\b/.test(e.value)),
		).toEqual([{ key: "password", value: "credential" }]);
		expect(signUp).toContain("credential = await newPasswordText(password);");
		expect(signUp.match(/\bcredential =/g)).toHaveLength(1);
	});

	it("the prompts inside the app get their secret from the hook", () => {
		for (const path of [...CHECKING_PROMPTS.slice(1), SETTING_FORMS[2] ?? ""])
			expect(read(path), path).toContain(
				"const signInSecret = useSessionSignInSecret();",
			);
	});

	it("asks whether the account is keyed before the password change sends anything, and rotates the keyed ones", () => {
		const sheet = read("features/settings/security/password-sheet.tsx");
		expect(sheet).toMatch(
			/if \(await isKeyed\(\)\) \{\s*await rotate\(current, next\);[\s\S]*?return;\s*\}[\s\S]*mutateAsync/,
		);
	});

	it("does what is left of the sign-in before leaving the page, on both code steps", () => {
		const login = read("app/(site)/login/_components/login-form.tsx");
		expect(login.match(/await finishWithCode\(\)/g)).toHaveLength(2);
		expect(login).toMatch(
			/await afterCode\.current\?\.\(\);\s*window\.location\.href/,
		);
	});

	it("says to reload where the server names a typed password", () => {
		for (const path of [
			...CHECKING_PROMPTS.slice(1),
			...SETTING_FORMS.slice(1),
		])
			expect(read(path), path).toMatch(/reloadMessage\(/);
	});

	it("forgets the address once the account is deleted", () => {
		expect(read("features/settings/danger/delete-account-sheet.tsx")).toMatch(
			/mutateAsync\([\s\S]*?\);[\s\S]*?await forgetAddress\(email\)/,
		);
	});

	it("words the prompts inside the app without mentioning sign-in", () => {
		const catalog = JSON.parse(
			read("../packages/i18n/messages/en/settingsV2.json"),
		) as { passwordCheck: Record<string, string> };
		for (const text of Object.values(catalog.passwordCheck))
			expect(text.toLowerCase()).not.toContain("sign");
	});

	it("shows the locked reason when the server refuses a password change", () => {
		expect(read("features/settings/security/password-sheet.tsx")).toContain(
			'"protected_password"',
		);
	});
});

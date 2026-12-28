import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { contract } from "@retrospend/api-contract";
import { listContractRoutes } from "@retrospend/api-contract/common";

// Every place of the app where a password can be typed, and every call that
// can carry one, found by reading the sources. What really leaves the phone is
// lying-server.test.tsx; this holds that nothing new appears beside what that
// test covers. The calls come from the contract's own route table.

const ROOT = join(__dirname, "..");
function* sources(dir: string): Generator<string> {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) yield* sources(path);
		else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name))
			yield path;
	}
}
const text = new Map(
	["app", "src", "modules"]
		.flatMap((dir) => [...sources(join(ROOT, dir))])
		.filter((path) => !path.includes("node_modules"))
		.map((path) => [relative(ROOT, path), readFileSync(path, "utf8")]),
);

const SECRET = /password|authkey/i;

/** The operations whose input has a password or a proof, by client name. */
const operations = [
	...new Set(
		listContractRoutes(contract)
			.filter((route) => {
				const { inputSchema } = route.procedure["~orpc"] as {
					inputSchema?: { shape?: Record<string, unknown> };
				};
				return Object.keys(inputSchema?.shape ?? {}).some((f) =>
					SECRET.test(f),
				);
			})
			.map((route) => route.key.at(-1) as string),
	),
];

/** The arguments of each call `name(` in `source`, as text. */
function callsOf(source: string, name: string): string[] {
	const found: string[] = [];
	const open = new RegExp(`\\.${name.replace(".", "\\.")}\\(`, "g");
	for (let m = open.exec(source); m; m = open.exec(source)) {
		let depth = 1;
		let end = open.lastIndex;
		while (depth > 0 && end < source.length) {
			const c = source[end++];
			if (c === "(") depth++;
			if (c === ")") depth--;
		}
		found.push(source.slice(open.lastIndex, end - 1));
	}
	return found;
}

/** `field: value` pairs of secret fields in an argument list; a shorthand is its own value. */
const secretsIn = (args: string): string[] =>
	[...args.matchAll(/\b(\w+)\b(?:\s*:\s*([\w.]+))?(?=\s*[,}])/g)]
		.filter(([, field]) => SECRET.test(field ?? ""))
		.map(([, field, value]) => `${field}: ${value ?? field}`);

const calls = (names: readonly string[]) =>
	[...text].flatMap(([file, source]) =>
		names.flatMap((name) =>
			callsOf(source, name).map((args) => ({ file, name, args })),
		),
	);

it("finds the calls of the contract that can carry a password", () => {
	expect(operations).toEqual(
		expect.arrayContaining(["changePassword", "delete", "enable", "openKeys"]),
	);
});

it("no call to the server names a password or a proof that was typed", () => {
	// better-auth's own calls, which the contract does not list.
	const auth = calls(["signIn.email", "signUp.email", "twoFactor.enable"]);
	expect(auth.map(({ file, args }) => [file, secretsIn(args)])).toEqual([
		["src/auth/auth-api.ts", ["password: result.secret"]],
	]);

	const named = calls(operations)
		.map(({ file, name, args }) => [file, name, secretsIn(args)] as const)
		.filter(([, , secrets]) => secrets.length > 0);
	expect(named).toEqual([
		[
			"src/features/settings/DeleteAccountSheet.tsx",
			"delete",
			["password: secret.secret"],
		],
		[
			"src/features/settings/security/PasswordSheet.tsx",
			"changePassword",
			["currentPassword: proof.secret", "newPassword: made.text"],
		],
	]);
});

it("the other calls pass on the body the shared core made, from the adapters only", () => {
	// Too common a name to tell a route by; the test above reads what they name.
	const common = ["update", "delete"];
	const passed = calls(operations.filter((name) => !common.includes(name)))
		.filter(({ args }) => args.trim() !== "" && secretsIn(args).length === 0)
		.map(
			({ file, name, args }) =>
				`${file} ${name}(${args.split(",")[0]?.trim()})`,
		);
	expect([...new Set(passed)].sort()).toEqual([
		"src/auth/enable.ts enable(body)",
		"src/auth/new-key.ts newRecoveryKey(body)",
		"src/auth/recovery.ts beginRecovery({ token)",
		"src/auth/recovery.ts recover({ token)",
		"src/auth/sign-in-secret.ts beginPasswordRotation(body)",
		"src/auth/sign-in-secret.ts openKeys(body)",
		"src/auth/sign-in-secret.ts rotatePassword(body)",
		// A project link's, which takes no password.
		"src/features/projects/ShareSheet.tsx turnOff(role)",
		// The lifecycle's, which take no password: the sheet checked it before.
		"src/features/settings/protection/run.ts turnOff(onProgress)",
		"src/features/settings/protection/run.ts turnOn(onProgress)",
	]);
});

it("a password is typed in these files only", () => {
	const typed = [...text]
		.filter(([, source]) =>
			/^\s*(secure|secureTextEntry)\b(?!\?)/m.test(source),
		)
		.map(([file]) => file)
		.sort();
	expect(typed).toEqual([
		"app/sign-in.tsx",
		"src/features/protection/UnlockScreen.tsx",
		"src/features/settings/DeleteAccountSheet.tsx",
		"src/features/settings/protection/EnableSteps.tsx",
		"src/features/settings/protection/NewKeySheet.tsx",
		"src/features/settings/protection/SetupSteps.tsx",
		"src/features/settings/security/PasswordSheet.tsx",
		// The field itself.
		"src/ui/TextField.tsx",
	]);
});

it("the web's sender of typed text is not in the app", () => {
	for (const [file, source] of text)
		expect([file, /old-account|moveSignIn/.test(source)]).toEqual([
			file,
			false,
		]);
});

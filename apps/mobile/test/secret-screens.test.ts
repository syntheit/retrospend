import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

// Every place that shows or takes a secret of the person asks for the native
// cover (src/protection/useSecretCover.ts). The places are searched for, not
// listed, so a new password field or a new screen with the key fails here until
// it asks. That asking does cover the app: src/protection/app-cover.test.tsx.

const ROOT = join(__dirname, "..");
const files = new Map<string, string>();
function read(dir: string) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) read(path);
		else if (/\.tsx$/.test(entry.name) && !/\.test\.tsx$/.test(entry.name))
			files.set(relative(ROOT, path), readFileSync(path, "utf8"));
	}
}
read(join(ROOT, "src"));
read(join(ROOT, "app"));
const having = (pattern: RegExp) =>
	[...files].filter(([, text]) => pattern.test(text)).map(([name]) => name);

/** Every source file of the app, not only the ones with elements in them. */
function code(): Map<string, string> {
	const all = new Map<string, string>();
	const walk = (dir: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) walk(path);
			else if (/\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path))
				all.set(relative(ROOT, path), readFileSync(path, "utf8"));
		}
	};
	walk(join(ROOT, "src"));
	walk(join(ROOT, "app"));
	return all;
}

/** The text of each element of this name, its closing `/>` not included. */
function elements(tag: string): { file: string; text: string }[] {
	return [...files].flatMap(([file, text]) =>
		text
			.split(new RegExp(`<${tag}(?=\\s)`))
			.slice(1)
			.map((rest) => ({ file, text: rest.slice(0, rest.search(/\n\s*\/>/)) })),
	);
}
const covers = (text: string) => /^\s*(secure|secret)$/m.test(text);

it("every field the system may fill with a password or a code covers the app", () => {
	const fields = elements("TextField").filter(({ text }) =>
		/password|one-?time-?code|otp/i.test(text),
	);
	expect(new Set(fields.map(({ file }) => file)).size).toBeGreaterThan(6);
	expect(
		fields
			.filter(({ text }) => !covers(text))
			.map(({ file, text }) => [file, text]),
	).toEqual([]);
});

it("no field hides what is typed but through TextField, which asks for the cover", () => {
	expect(having(/secureTextEntry/)).toEqual(["src/ui/TextField.tsx"]);
	expect(files.get("src/ui/TextField.tsx")).toContain("useSecretCover(");
});

it("every component that has the recovery key, or a group of it, covers the app", () => {
	const PASSES_ON: Readonly<Record<string, string>> = {
		"src/features/recovery/RecoverSheet.tsx": "The fields of both steps ask",
		"src/features/settings/protection/TurnOnConfirm.tsx":
			"Picks the screen; the screen and the sheet around it ask",
	};
	const found = having(
		/keyText|recoveryKeyGroups|recoverKeyText|cleanGroup|groupMatches/,
	);
	expect(found).toEqual(
		expect.arrayContaining([
			"src/features/recovery/RecoverSheet.tsx",
			"src/features/recovery/RecoverSteps.tsx",
			"src/features/settings/protection/TurnOnConfirm.tsx",
			"src/features/settings/protection/NewKeySheet.tsx",
			"src/features/settings/protection/RecoveryKeyGrid.tsx",
		]),
	);
	expect(
		found
			.filter((name) => {
				const text = files.get(name) ?? "";
				return !/useSecretCover\(/.test(text) && !covers(text);
			})
			.sort(),
	).toEqual(Object.keys(PASSES_ON).sort());
});

/**
 * The packages whose Android code can start an activity or a system dialog, found
 * by reading that code, and the calls of theirs that do. Null: why none of it is
 * ours to cover.
 */
const STARTS: Readonly<Record<string, RegExp | string>> = {
	"expo-file-system":
		"Its own pickers (pickFileAsync, pickDirectoryAsync), which nothing here calls",
	"expo-image-picker": /ImagePicker\.(?:launch|request)\w+\(/g,
	"expo-local-authentication": /LocalAuthentication\.authenticateAsync\(/g,
	"expo-notifications": "On iOS only (package.json, autolinking)",
	"expo-secure-store":
		"Only for an item that asks for a fingerprint: none does",
	"expo-sharing": /Sharing\.shareAsync\(/g,
	"expo-web-browser": /WebBrowser\.open\w+\(/g,
	"react-native":
		/\b(?:Share\.share|PermissionsAndroid\.request\w*|Linking\.(?:open\w+|sendIntent))\(/g,
	"modules/surfaces":
		/\bown\.(?:share|saveDocument)\(|\bsave\(file\.contentUri/g,
};
const NEVER_CALLED =
	/\bpick(?:File|Directory)Async\(|requireAuthentication: true|getDocumentAsync\(/;

const STARTING =
	/startActivity(?:ForResult)?\(|registerForActivityResult|RegisterActivityContracts|askForPermissions|BiometricPrompt|startIntentSender/;
function starts(dir: string): boolean {
	if (!existsSync(dir)) return false;
	return readdirSync(dir, { withFileTypes: true }).some((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory())
			return !/^(build|test|androidTest)$/.test(entry.name) && starts(path);
		return (
			/\.(kt|java)$/.test(path) && STARTING.test(readFileSync(path, "utf8"))
		);
	});
}

it("every package and module that can start an activity is known, with the calls that do", () => {
	const { dependencies } = JSON.parse(
		readFileSync(join(ROOT, "package.json"), "utf8"),
	) as { dependencies: Record<string, string> };
	const found = [
		...Object.keys(dependencies).filter((name) =>
			starts(join(ROOT, "node_modules", name, "android")),
		),
		...readdirSync(join(ROOT, "modules"))
			.filter((name) => starts(join(ROOT, "modules", name, "android")))
			.map((name) => `modules/${name}`),
		// It has no android folder of that name: Share, Linking and the permissions.
		"react-native",
	];
	expect(found.sort()).toEqual(Object.keys(STARTS).sort());
});

it("whatever starts an activity does it behind the cover, through its one owner", () => {
	const found: string[] = [];
	let calls = 0;
	for (const [name, text] of code()) {
		if (NEVER_CALLED.test(text)) found.push(`${name}: a picker of its own`);
		for (const pattern of Object.values(STARTS)) {
			if (typeof pattern === "string") continue;
			for (const match of text.matchAll(pattern)) {
				calls++;
				// Inside the call that covers the app: the nearest one before it is still open.
				const before = text.slice(0, match.index);
				const from = Math.max(
					-1,
					...[...before.matchAll(/behindAnother(?:<\w+>)?\(/g)].map(
						(m) => m.index,
					),
				);
				const inner = before.slice(from);
				const depth =
					(inner.match(/\(/g)?.length ?? 0) - (inner.match(/\)/g)?.length ?? 0);
				if (from < 0 || depth <= 0) found.push(`${name}: ${match[0]}`);
			}
		}
	}
	expect(found).toEqual([]);
	expect(calls).toBeGreaterThan(8);
	// Only the owner talks to the native side, so neither half goes without the other.
	expect(
		[...code()].filter(([, t]) => /\bAppCover\b/.test(t)).map(([n]) => n),
	).toEqual(["src/protection/app-cover.ts"]);
});

it("one file has the share sheet, so none offers this app or loses its answer", () => {
	expect(
		[...code()]
			.filter(([, text]) => /expo-sharing|\bShare\.share\(/.test(text))
			.map(([name]) => name),
	).toEqual(["src/lib/share.ts"]);
});

it("one module talks to the native cover, and its config names classes that are there", () => {
	expect(
		[...code()]
			.filter(([, t]) => /modules\/app-cover"/.test(t))
			.map(([n]) => n),
	).toEqual(["src/protection/app-cover.ts"]);

	const at = (file: string) =>
		readFileSync(join(ROOT, "modules/app-cover", file), "utf8");
	const config = JSON.parse(at("expo-module.config.json"));
	const kotlin = at(
		"android/src/main/java/app/retrospend/appcover/RetrospendAppCoverModule.kt",
	);
	const swift = at("ios/AppCoverModule.swift");
	const [, pkg = ""] = /^package (\S+)/m.exec(kotlin) ?? [];
	const [, kotlinClass = ""] = /^class (\w+)/m.exec(kotlin) ?? [];
	const [, swiftClass = ""] = /class (\w+): Module/.exec(swift) ?? [];
	// Another part of the module may be in there too, in a file of its own name.
	expect(config.android.modules).toContain(`${pkg}.${kotlinClass}`);
	for (const name of config.android.modules as string[])
		expect(
			at(`android/src/main/java/${name.replaceAll(".", "/")}.kt`),
		).toContain(`class ${name.split(".").pop()} : Module()`);
	expect(config.apple.modules).toContain(swiftClass);
	for (const name of config.apple.modules as string[])
		expect(at(`ios/${name}.swift`)).toContain(`class ${name}: Module`);
	const [, name = ""] =
		/requireOptionalNativeModule<\w+>\("(\w+)"\)/.exec(at("index.ts")) ?? [];
	for (const native of [kotlin, swift])
		expect(native).toContain(`Name("${name}")`);
});

it("the picture cache can be emptied on both systems, under the name the app asks for", () => {
	const at = (file: string) =>
		readFileSync(join(ROOT, "modules/app-cover", file), "utf8");
	const { apple, android } = JSON.parse(at("expo-module.config.json"));
	const name = /\("(\w+)"\)/.exec(at("urlCache.ts"))?.[1];
	expect(name).toBeTruthy();
	expect(apple.modules).toContain("UrlCacheModule");
	expect(android.modules).toContain("app.retrospend.appcover.UrlCacheModule");
	for (const file of [
		"ios/UrlCacheModule.swift",
		"android/src/main/java/app/retrospend/appcover/UrlCacheModule.kt",
	])
		expect(at(file)).toContain(`Name("${name}")`);
});

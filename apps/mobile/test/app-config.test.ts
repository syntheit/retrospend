/**
 * @jest-environment node
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import config, {
	apnsEnvironment,
	associatedDomains,
	assertBuildProfile,
	defaultServer,
	LINK_HOSTS,
	releaseVersion,
	WEB_LINK_PATHS,
} from "../app.config";
import { APP_LOCALES } from "../src/lib/locales";
import {
	WEB_LINK_HOSTS,
	WEB_LINK_PATHS as ROUTED_PATHS,
} from "../src/surfaces/links";

// Owner decision (2026-10-22): plain http servers are allowed after a
// warning, so release builds must not block them at the OS level.
describe("app config", () => {
	it("lets iOS release builds reach http servers", () => {
		expect(config.ios?.infoPlist?.NSAppTransportSecurity).toEqual({
			NSAllowsArbitraryLoads: true,
		});
	});

	it("adds the Android network security config", () => {
		expect(config.plugins).toContain("./plugins/with-cleartext-servers");
	});

	it("builds expo-sqlite with SQLCipher, which the store and the device engine's database need", () => {
		expect(config.plugins).toContainEqual([
			"expo-sqlite",
			{ useSQLCipher: true },
		]);
	});

	it("keeps the keystore's items and every database out of Android's backups and transfers", () => {
		// The manifest a build gets, from Expo itself: a later plugin may undo it.
		const root = join(__dirname, "..");
		const made = execFileSync(
			process.execPath,
			["node_modules/expo/bin/cli", "config", "--type", "introspect", "--json"],
			{
				cwd: root,
				env: { ...process.env, EXPO_OFFLINE: "1", EXPO_NO_TELEMETRY: "1" },
				encoding: "utf8",
				maxBuffer: 1 << 25,
				stdio: ["ignore", "pipe", "ignore"],
			},
		);
		const { _internal } = JSON.parse(made.slice(made.indexOf("{")));
		const app = _internal.modResults.android.manifest.manifest.application[0].$;
		expect(app["android:fullBackupContent"]).toBe(
			"@xml/secure_store_backup_rules",
		);
		expect(app["android:dataExtractionRules"]).toBe(
			"@xml/secure_store_data_extraction_rules",
		);
		const rules = join(
			dirname(require.resolve("expo-secure-store/package.json")),
			"android/src/main/res/xml",
		);
		for (const [file, times] of [
			["secure_store_backup_rules.xml", 1],
			// To the cloud, and to another phone.
			["secure_store_data_extraction_rules.xml", 2],
		] as const) {
			const text = readFileSync(join(rules, file), "utf8");
			// Only what is included is copied, and no database is.
			const included = [...text.matchAll(/<include domain="(\w+)"/g)];
			expect(included.map(([, domain]) => domain)).toEqual(
				Array(times).fill("sharedpref"),
			);
			const left = text.split(
				'<exclude domain="sharedpref" path="SecureStore"/>',
			);
			expect(left).toHaveLength(times + 1);
		}
	});

	it("leaves the connect address empty unless the build names a server", () => {
		expect(defaultServer({})).toBe("");
		expect(defaultServer({ RETROSPEND_DEFAULT_SERVER: " " })).toBe("");
		expect(
			defaultServer({
				RETROSPEND_DEFAULT_SERVER: "https://dev.retrospend.app",
			}),
		).toBe("https://dev.retrospend.app");
		expect(config.extra).toHaveProperty("defaultServer");
	});

	it("uses the production APNs host unless an Xcode debug build says otherwise", () => {
		// TestFlight and App Store builds set nothing: production tokens must
		// register with apnsSandbox false.
		expect(apnsEnvironment({})).toBe("production");
		expect(apnsEnvironment({ RETROSPEND_APNS_ENV: "" })).toBe("production");
		expect(apnsEnvironment({ RETROSPEND_APNS_ENV: "sandbox" })).toBe(
			"production",
		);
		expect(apnsEnvironment({ RETROSPEND_APNS_ENV: "development" })).toBe(
			"development",
		);
		expect(config.extra?.apnsSandbox).toBe(false);
		expect(config.plugins).toContainEqual([
			"./plugins/with-ios-push",
			{ mode: "production" },
		]);
	});

	it("keeps the agreed identity", () => {
		expect(config.ios?.bundleIdentifier).toBe("app.retrospend");
		expect(config.android?.package).toBe("app.retrospend");
		expect(config.scheme).toBe("retrospend");
		expect(config.android?.predictiveBackGestureEnabled).toBe(false);
	});

	it("ties the iOS app to both server domains for Password AutoFill", () => {
		expect(config.ios?.associatedDomains).toEqual(
			expect.arrayContaining([
				"webcredentials:dev.retrospend.app",
				"webcredentials:retrospend.app",
			]),
		);
	});

	it("adds iOS universal links only when RETROSPEND_IOS_APPLINKS=1", () => {
		expect(associatedDomains({})).toEqual([
			"webcredentials:retrospend.app",
			"webcredentials:dev.retrospend.app",
		]);
		expect(associatedDomains({ RETROSPEND_IOS_APPLINKS: "0" })).not.toContain(
			"applinks:retrospend.app",
		);
		const on = associatedDomains({ RETROSPEND_IOS_APPLINKS: "1" });
		for (const host of ["retrospend.app", "dev.retrospend.app"]) {
			expect(on).toContain(`applinks:${host}`);
			expect(on).toContain(`webcredentials:${host}`);
		}
	});

	it("verifies the same hosts and paths as app links on Android", () => {
		const filters = config.android?.intentFilters ?? [];
		expect(filters).toHaveLength(1);
		const [filter] = filters;
		expect(filter?.autoVerify).toBe(true);
		expect(filter?.action).toBe("VIEW");
		expect(filter?.category).toEqual(["BROWSABLE", "DEFAULT"]);
		const data = (filter?.data ?? []) as {
			scheme: string;
			host: string;
			pathPrefix: string;
		}[];
		expect(new Set(data.map((d) => d.scheme))).toEqual(new Set(["https"]));
		expect(new Set(data.map((d) => d.host))).toEqual(
			new Set(["retrospend.app", "dev.retrospend.app"]),
		);
		expect(new Set(data.map((d) => d.pathPrefix))).toEqual(
			new Set(WEB_LINK_PATHS.map((p) => `/${p}`)),
		);
	});

	it("keeps the link hosts and paths equal to the ones the router maps", () => {
		expect(LINK_HOSTS).toEqual([...WEB_LINK_HOSTS]);
		expect(WEB_LINK_PATHS).toEqual([...ROUTED_PATHS]);
	});

	it("tells Android and iOS which languages the app speaks", () => {
		const entry = config.plugins?.find(
			(p) => Array.isArray(p) && p[0] === "expo-localization",
		) as [string, { supportedLocales: string[] }] | undefined;
		expect(entry?.[1].supportedLocales).toEqual([...APP_LOCALES]);
		expect(entry?.[1].supportedLocales).toContain("es-AR");
	});

	it("words the photo and camera permissions in every language", () => {
		expect(Object.keys(config.locales ?? {}).sort()).toEqual(
			[...APP_LOCALES].sort(),
		);
		for (const code of APP_LOCALES) {
			const file = JSON.parse(
				readFileSync(join(__dirname, "..", "locales", `${code}.json`), "utf8"),
			) as { ios: Record<string, string> };
			// iOS only: Android lint refuses strings with no default locale.
			expect(Object.keys(file)).toEqual(["ios"]);
			expect(file.ios.NSPhotoLibraryUsageDescription).toBeTruthy();
			expect(file.ios.NSCameraUsageDescription).toBeTruthy();
			expect(file.ios.NSFaceIDUsageDescription).toBeTruthy();
			expect(config.locales?.[code]).toBe(`./locales/${code}.json`);
		}
		const picker = config.plugins?.find(
			(p) => Array.isArray(p) && p[0] === "expo-image-picker",
		) as [string, { microphonePermission: false }] | undefined;
		expect(picker?.[1].microphonePermission).toBe(false);
		const auth = config.plugins?.find(
			(p) => Array.isArray(p) && p[0] === "expo-local-authentication",
		) as [string, { faceIDPermission: string }] | undefined;
		expect(auth?.[1].faceIDPermission).toBeTruthy();
	});

	describe("assertBuildProfile", () => {
		it("allows a release build with no dev variables", () => {
			expect(() =>
				assertBuildProfile({ EXPO_PUBLIC_OTHER: "x" }),
			).not.toThrow();
		});

		it.each([
			{ EXPO_PUBLIC_DEV_PASSWORD: "secret" },
			{ EXPO_PUBLIC_DEV_SERVER: "http://x" },
			{ EXPO_PUBLIC_DEV_DEVICE_ENGINE: "1" },
			{ EXPO_PUBLIC_GALLERY: "1" },
		])("refuses %j in a release build", (env) => {
			expect(() => assertBuildProfile(env)).toThrow(/release build/);
			expect(() =>
				assertBuildProfile({ ...env, RETROSPEND_BUILD_PROFILE: "release" }),
			).toThrow();
		});

		// The test-only sign-in link (maestro-plan.md 2.2) is stricter than the
		// dev variables: only the e2e profile may carry it.
		it.each([
			{},
			{ RETROSPEND_BUILD_PROFILE: "release" },
			{ RETROSPEND_BUILD_PROFILE: "development" },
			{ RETROSPEND_BUILD_PROFILE: "simulator" },
			{ RETROSPEND_BUILD_PROFILE: "testflight" },
		])("refuses EXPO_PUBLIC_E2E outside the e2e profile: %j", (env) => {
			expect(() => assertBuildProfile({ ...env, EXPO_PUBLIC_E2E: "1" })).toThrow(
				/EXPO_PUBLIC_E2E must not be set in a release build/,
			);
		});

		it("allows EXPO_PUBLIC_E2E in the e2e profile only", () => {
			expect(() =>
				assertBuildProfile({
					EXPO_PUBLIC_E2E: "1",
					RETROSPEND_BUILD_PROFILE: "e2e",
				}),
			).not.toThrow();
			expect(() => assertBuildProfile({ EXPO_PUBLIC_E2E: "" })).not.toThrow();
		});

		it.each(["development", "simulator"])("allows them for %s", (profile) => {
			expect(() =>
				assertBuildProfile({
					EXPO_PUBLIC_DEV_PASSWORD: "secret",
					EXPO_PUBLIC_GALLERY: "1",
					RETROSPEND_BUILD_PROFILE: profile,
				}),
			).not.toThrow();
		});
	});

	describe("version", () => {
		const root = JSON.parse(
			readFileSync(join(__dirname, "..", "..", "..", "package.json"), "utf8"),
		) as { version: string };

		it("is the Retrospend release version, not a number kept here", () => {
			expect(releaseVersion()).toBe(root.version);
			expect(config.version).toBe(root.version);
		});

		it("is the same one the server reports", () => {
			const server = readFileSync(
				join(__dirname, "..", "..", "..", "src", "lib", "version.ts"),
				"utf8",
			);
			expect(server).toContain(`"${root.version}"`);
		});

		it("hands the build number to the app next to it", () => {
			expect(config.extra?.buildNumber).toBe(
				Number(process.env.RETROSPEND_BUILD_NUMBER || 1),
			);
		});
	});
});

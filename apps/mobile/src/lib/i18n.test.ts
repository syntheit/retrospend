import { loadMessages, resolveLocale, SUPPORTED_LOCALES } from "./i18n";
import { APP_LOCALES } from "./locales";

/** The catalog for one tag, with the system's region setting when given. */
const matchLocale = (
	tag: string | null | undefined,
	regionCode?: string | null,
) => resolveLocale([{ languageTag: tag, regionCode }]);

describe("matchLocale", () => {
	it.each([
		["es-AR", "es-AR"],
		["es_AR", "es-AR"],
		["es-MX", "es"],
		["pt-BR", "pt-BR"],
		// The only Portuguese catalog is pt-BR: nearer than English.
		["pt-PT", "pt-BR"],
		["pt", "pt-BR"],
		["pt_AO", "pt-BR"],
		["de-AT", "de"],
		["ja-JP", "en"],
		[undefined, "en"],
	])("%s -> %s", (tag, expected) => {
		expect(matchLocale(tag)).toBe(expected);
	});

	// An iPhone set to Spanish with the region Argentina: the tag can arrive
	// bare, as Latin American Spanish, or with the region appended.
	it.each([
		["es", "AR", "es-AR"],
		["es-419", "AR", "es-AR"],
		["es-419-AR", undefined, "es-AR"],
		["es_AR", "AR", "es-AR"],
		["pt", "BR", "pt-BR"],
		["pt", "PT", "pt-BR"],
		["es", "ES", "es"],
		["es", undefined, "es"],
		// The language's own region has no catalog: the settings region does.
		["es-ES", "AR", "es-AR"],
		["es-MX", "AR", "es-AR"],
		["es-MX", "MX", "es"],
		["es-ES", "ES", "es"],
		["en-US", "AR", "en"],
		["zh-Hans-CN", "AR", "en"],
	])("%s with region %s -> %s", (tag, region, expected) => {
		expect(matchLocale(tag, region)).toBe(expected);
	});
});

describe("resolveLocale", () => {
	it("takes the first preferred language the app has a catalog for", () => {
		expect(
			resolveLocale([
				{ languageTag: "ja-JP" },
				{ languageTag: "es-AR" },
				{ languageTag: "en-US" },
			]),
		).toBe("es-AR");
	});

	it("prefers language-region over the bare language", () => {
		expect(resolveLocale([{ languageTag: "es-AR", regionCode: "ES" }])).toBe(
			"es-AR",
		);
		expect(resolveLocale([{ languageTag: "pt-BR" }])).toBe("pt-BR");
	});

	it("falls back to English", () => {
		expect(resolveLocale([])).toBe("en");
		expect(resolveLocale(null)).toBe("en");
		expect(resolveLocale([{ languageTag: "ja-JP" }])).toBe("en");
	});
});

describe("app locales", () => {
	it("lists the same languages as the catalogs the app loads", () => {
		expect([...SUPPORTED_LOCALES].sort()).toEqual([...APP_LOCALES].sort());
	});
});

describe("loadMessages", () => {
	it("loads the shared catalog and the mobile namespace for every locale", () => {
		for (const locale of SUPPORTED_LOCALES) {
			const messages = loadMessages(locale);
			expect(typeof messages.mobile.tabs.home).toBe("string");
			expect(typeof messages.mobile.connect.title).toBe("string");
			expect(typeof messages.mobile.common.cancel).toBe("string");
		}
	});

	it("loads the protection namespace for every locale, translated", () => {
		for (const locale of SUPPORTED_LOCALES) {
			const messages = loadMessages(locale);
			expect(typeof messages.protection.row.notFinished).toBe("string");
			expect(typeof messages.protection.toast.newKeySaved).toBe("string");
			if (locale !== "en") {
				expect(messages.protection.methods.person).not.toBe("Trusted person");
			}
		}
		expect(loadMessages("en").protection.methods.person).toBe("Trusted person");
	});

	// The files themselves, not loadMessages: its English fallback would hide a
	// key a locale file is missing.
	it("has every protection key as a non-empty string with English's placeholders", () => {
		const flat = (
			node: unknown,
			prefix = "",
			into: Record<string, unknown> = {},
		): Record<string, unknown> => {
			if (typeof node === "object" && node !== null) {
				for (const [key, child] of Object.entries(node)) {
					flat(child, prefix ? `${prefix}.${key}` : key, into);
				}
			} else {
				into[prefix] = node;
			}
			return into;
		};
		const placeholders = (text: string) =>
			(text.match(/\{\w+\}/g) ?? []).sort().join(",");
		const read = (locale: string) =>
			flat(require(`@retrospend/i18n/messages/${locale}/protection.json`));
		const english = read("en") as Record<string, string>;
		expect(
			Object.keys(english).filter((key) => placeholders(english[key] ?? "")),
		).toEqual([
			"recoveryKey.confirmBody",
			"recoveryKey.group",
			"run.count",
			"page.keyMade",
			"issues.keepTitle",
			"issues.kept",
			"issues.deleteTitle",
			"issues.deleted",
			"issues.check_balance",
			"issues.check_balance_budget",
		]);
		for (const locale of SUPPORTED_LOCALES) {
			const messages = read(locale);
			expect(Object.keys(messages)).toEqual(Object.keys(english));
			for (const [key, value] of Object.entries(messages)) {
				expect(typeof value === "string" && value.trim() !== "").toBe(true);
				expect(`${locale} ${key} ${placeholders(value as string)}`).toBe(
					`${locale} ${key} ${placeholders(english[key] ?? "")}`,
				);
			}
		}
	});

	it("translates the tabs (es-AR is not an English copy)", () => {
		expect(loadMessages("es-AR").mobile.tabs.home).toBe("Inicio");
		expect(loadMessages("en").mobile.tabs.home).toBe("Home");
	});
});

import {
	CURRENCY_TO_COUNTRY,
	getCountryCodeFromCurrency,
	isEuroRegion,
} from "./currency-country";
import { isCrypto } from "./currency-format";

/**
 * The flags an account can wear: ISO 3166-1 alpha-2 codes in lower case plus
 * "eu", each with a drawing in public/images/flags. The folder also holds
 * regions, movements and countries that no longer exist; those are not here.
 */
export const FLAG_CODES: readonly string[] =
	"ad ae af ag ai al am ao aq ar as at au aw ax az ba bb bd be bf bg bh bi bj bl bm bn bo br bs bt bw by bz ca cc cd cf cg ch ci ck cl cm cn co cr cu cv cw cx cy cz de dj dk dm do dz ec ee eg eh er es et eu fi fj fk fm fo fr ga gb gd ge gf gg gh gi gl gm gn gp gq gr gs gt gu gw gy hk hn hr ht hu id ie il im in io iq ir is it je jm jo jp ke kg kh ki km kn kp kr kw ky kz la lb lc li lk lr ls lt lu lv ly ma mc md me mf mg mh mk ml mm mn mo mp mq mr ms mt mu mv mw mx my mz na nc ne nf ng ni nl no np nr nu nz om pa pe pf pg ph pk pl pm pn pr ps pt pw py qa re ro rs ru rw sa sb sc sd se sg si sk sl sm sn so sr ss st sv sx sy sz tc td tf tg th tj tk tl tm tn to tr tt tv tw tz ua ug us uy uz va vc ve vg vi vn vu wf ws ye yt za zm zw".split(
		" ",
	);

const KNOWN = new Set(FLAG_CODES);

export const isFlagCode = (code: string): boolean => KNOWN.has(code);

/**
 * The flag a currency stands for, or null: crypto has none, and a currency
 * whose country is not a listed flag (a made-up code, a commodity) has none.
 */
export function flagCodeForCurrency(currency: string): string | null {
	if (isCrypto(currency)) return null;
	const code = getCountryCodeFromCurrency(currency);
	return code && KNOWN.has(code) ? code : null;
}

/**
 * Whether a country belongs under a flag: the country's own, or any country
 * that uses the euro under "eu".
 */
export const countryUnderFlag = (flag: string, country: string): boolean =>
	flag === country || (flag === "eu" && isEuroRegion(country));

const BY_FLAG = new Map<string, string[]>();
for (const [currency, country] of Object.entries(CURRENCY_TO_COUNTRY)) {
	if (flagCodeForCurrency(currency) !== country) continue;
	BY_FLAG.set(country, [...(BY_FLAG.get(country) ?? []), currency]);
}

/**
 * The currencies whose flag this is ("ar": ARS, "eu": EUR), so the Flags
 * search finds Argentina by typing ARS. Only listed mappings, only flags.
 */
export const currenciesOfFlag = (code: string): readonly string[] =>
	BY_FLAG.get(code) ?? [];

const names = new Map<string, Intl.DisplayNames | null>();

function displayNames(locale: string): Intl.DisplayNames | null {
	if (!names.has(locale)) {
		try {
			names.set(locale, new Intl.DisplayNames([locale], { type: "region" }));
		} catch {
			names.set(locale, null);
		}
	}
	return names.get(locale) ?? null;
}

/**
 * A flag's country in the reader's language ("Argentina", "Alemania"), for
 * the Flags search. Names come from the runtime's CLDR data; a code it does
 * not know comes back as the upper case code.
 */
export function countryName(code: string, locale: string): string {
	const upper = code.toUpperCase();
	try {
		const name = displayNames(locale)?.of(upper);
		return name && name !== upper ? name : upper;
	} catch {
		return upper;
	}
}

// Writes the account icon data:
//   src/lib/account-icons/brands.json  the finance subset of Simple Icons (CC0);
//     the paths ship in our bundle, nothing is fetched at runtime.
//   public/images/account-logos/*.svg and src/lib/account-icons/logos.json
//     the full-color logos, when a folder is given: its manifest.json (slug,
//     title, countries, aliases, kind, sourceUrl, license, one row per logo, and `edited` when the file was changed from its source)
//     and one <slug>.svg each.
// Run after editing SLUGS or when the logo set changes (under tsx, which
// reads the guard's TypeScript):
//   pnpm exec tsx scripts/gen-account-icons.mjs [--logos <folder>]
// A slug that Simple Icons no longer has stops the script, so the list never
// drifts silently when the package updates. A logo file the SVG guard refuses
// (src/lib/account-icons/svg-guard.ts) stops it too, so a bad file never
// lands. Slugs are unique across both sets.
import {
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import * as icons from "simple-icons";
import { FLAG_CODES } from "../packages/domain/src/flag-codes.ts";
import { inkOf } from "../src/lib/account-icons/logo-ink.ts";
import { checkSvg } from "../src/lib/account-icons/svg-guard.ts";
import { normalizeSvg } from "../src/lib/account-icons/svg-normalize.ts";

const ROOT = join(import.meta.dirname, "..");
const ICONS = join(ROOT, "src/lib/account-icons");
const LOGO_DIR = join(ROOT, "public/images/account-logos");
const KINDS = ["bank", "broker", "fintech", "card", "wallet"];

const SLUGS = [
	// Banks
	"hsbc",
	"chase",
	"goldmansachs",
	"deutschebank",
	"commerzbank",
	"sparkasse",
	"barclays",
	"caixabank",
	"aib",
	"axisbank",
	"hdfcbank",
	"icicibank",
	// Fintechs and neobanks
	"revolut",
	"wise",
	"n26",
	"monzo",
	"starlingbank",
	"nubank",
	"bunq",
	"klarna",
	"afterpay",
	"neon",
	"picpay",
	"pagseguro",
	"kueski",
	"tide",
	"lydia",
	// Wallets and payments
	"paypal",
	"cashapp",
	"venmo",
	"zelle",
	"applepay",
	"googlepay",
	"samsungpay",
	"payoneer",
	"alipay",
	"wechat",
	"paytm",
	"phonepe",
	"rakuten",
	"vivawallet",
	"webmoney",
	"westernunion",
	"moneygram",
	"pix",
	"stripe",
	"square",
	"sumup",
	// Cards
	"visa",
	"mastercard",
	"americanexpress",
	"discover",
	"jcb",
	"dinersclub",
	// Brokers
	"robinhood",
	"zerodha",
	// Crypto exchanges, wallets and coins
	"binance",
	"coinbase",
	"kucoin",
	"okx",
	"uphold",
	"blockchaindotcom",
	"trezor",
	"bitcoin",
	"ethereum",
	"solana",
	"tether",
	"litecoin",
	"dogecoin",
];

const byTitle = (a, b) =>
	a.title.localeCompare(b.title, "en", { sensitivity: "base" });

const bySlug = new Map(Object.values(icons).map((i) => [i.slug, i]));
const brands = SLUGS.map((slug) => {
	const i = bySlug.get(slug);
	if (!i) throw new Error(`Simple Icons has no "${slug}"`);
	return { slug: i.slug, title: i.title, hex: i.hex, path: i.path };
}).sort(byTitle);

const logosJson = join(ICONS, "logos.json");

async function importLogos(folder) {
	const manifest = JSON.parse(
		readFileSync(join(folder, "manifest.json"), "utf8"),
	);
	const flags = new Set(FLAG_CODES);
	const rows = [];
	const files = new Map();
	const problems = [];
	for (const m of manifest) {
		const fail = (why) => problems.push(`${m.slug}: ${why}`);
		if (!/^[a-z0-9]+$/.test(m.slug ?? ""))
			fail("the slug is not lower case letters and digits");
		if (!m.title) fail("no title");
		if (!KINDS.includes(m.kind)) fail(`kind ${m.kind} is not one of ${KINDS}`);
		if (
			!Array.isArray(m.countries) ||
			m.countries.some((c) => !flags.has(c))
		)
			fail("countries must be a list of flag codes (empty for a logo of no one country)");
		if (!Array.isArray(m.aliases)) fail("aliases must be a list");
		if (!/^https:\/\//.test(m.sourceUrl ?? ""))
			fail("sourceUrl must be an https URL");
		if (!m.license) fail("no license");
		if (brands.some((b) => b.slug === m.slug))
			fail("the slug is also a Simple Icons slug");
		let svg;
		try {
			svg = normalizeSvg(readFileSync(join(folder, `${m.slug}.svg`), "utf8"));
		} catch (e) {
			fail(`cannot be cleaned: ${e.message}`);
			continue;
		}
		const refused = [...new Set(checkSvg(svg))];
		for (const why of refused) fail(`the SVG guard refuses it: ${why}`);
		// A refused file is only listed, never rasterized.
		if (refused.length) continue;
		if (files.has(m.slug)) fail("the slug is repeated");
		files.set(m.slug, svg);
		// Computed from the file, never copied: a replaced file cannot keep stale flags.
		const ink = await inkOf(svg);
		if (ink.darkInk !== m.darkInk || ink.lightInk !== m.lightInk)
			console.log(
				`${m.slug}: ink flags are ${ink.darkInk}/${ink.lightInk} (the manifest said ${m.darkInk}/${m.lightInk})`,
			);
		rows.push({
			slug: m.slug,
			title: m.title,
			countries: m.countries,
			aliases: m.aliases,
			kind: m.kind,
			sourceUrl: m.sourceUrl,
			license: m.license,
			...(m.edited ? { edited: m.edited } : {}),
			darkInk: ink.darkInk,
			lightInk: ink.lightInk,
		});
	}
	if (problems.length) throw new Error(`Not imported:\n${problems.join("\n")}`);
	mkdirSync(LOGO_DIR, { recursive: true });
	for (const f of readdirSync(LOGO_DIR)) rmSync(join(LOGO_DIR, f));
	for (const [slug, svg] of files)
		writeFileSync(join(LOGO_DIR, `${slug}.svg`), svg);
	rows.sort(byTitle);
	writeFileSync(logosJson, `${JSON.stringify(rows, null, "\t")}\n`);
	console.log(`wrote ${rows.length} full-color logos to ${LOGO_DIR}`);
	return rows;
}

const at = process.argv.indexOf("--logos");
const logos =
	at === -1
		? JSON.parse(readFileSync(logosJson, "utf8"))
		: await importLogos(process.argv[at + 1]);

const clash = logos.filter((l) => brands.some((b) => b.slug === l.slug));
if (clash.length)
	throw new Error(`Slugs in both sets: ${clash.map((l) => l.slug).join(", ")}`);

writeFileSync(
	join(ICONS, "brands.json"),
	`${JSON.stringify(brands, null, "\t")}\n`,
);
console.log(`wrote ${brands.length} marks to ${join(ICONS, "brands.json")}`);

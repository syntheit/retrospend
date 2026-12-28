/**
 * Whose address a request comes from: the one owner of that question. The
 * limits by address and the audit log stand on it, so a header counts only when
 * something that may write it did.
 *
 * TRUSTED_PROXIES says what may:
 * - Not set: a connection from a private address is a proxy (a proxy on this
 *   machine, on the Docker network or on the LAN), and the last address in its
 *   `x-forwarded-for` is the client. Any other connection is the client itself,
 *   and its headers are ignored.
 * - A list of addresses, ranges and the words `private` and `cloudflare`: only
 *   those are proxies, and `x-forwarded-for` is read from the right past them.
 * - `none`: no proxy. The address of the connection is the client.
 *
 * A request whose connection nobody recorded has no known sender, and its
 * headers count for nothing: Next listens before it runs instrumentation.ts, so
 * the requests it holds during a start arrive that way. They share the address
 * "unknown", one count in every limit, and are answered like any other.
 *
 * `cf-connecting-ip` counts only when the address found this way is
 * Cloudflare's own, which is a request its network passed on. It is on without
 * the setting, so a server behind Cloudflare and a proxy keeps telling people
 * apart.
 */
import { BlockList, isIP } from "node:net";
import { env } from "~/env";
import { peerAddress, plainAddress } from "./peer-address";

/** Loopback, private, link-local and carrier-grade (Tailscale) ranges. */
const PRIVATE = [
	"127.0.0.0/8",
	"10.0.0.0/8",
	"172.16.0.0/12",
	"192.168.0.0/16",
	"169.254.0.0/16",
	"100.64.0.0/10",
	"::1/128",
	"fc00::/7",
	"fe80::/10",
];

/**
 * https://www.cloudflare.com/ips/, read 2026-12-27: where its network calls a
 * server from. People on its VPN (WARP) come from other addresses.
 */
const CLOUDFLARE = [
	"173.245.48.0/20",
	"103.21.244.0/22",
	"103.22.200.0/22",
	"103.31.4.0/22",
	"141.101.64.0/18",
	"108.162.192.0/18",
	"190.93.240.0/20",
	"188.114.96.0/20",
	"197.234.240.0/22",
	"198.41.128.0/17",
	"162.158.0.0/15",
	"104.16.0.0/13",
	"104.24.0.0/14",
	"172.64.0.0/13",
	"131.0.72.0/22",
	"2400:cb00::/32",
	"2606:4700::/32",
	"2803:f800::/32",
	"2405:b500::/32",
	"2405:8100::/32",
	"2a06:98c0::/29",
	"2c0f:f248::/32",
];

const WORDS: Record<string, readonly string[]> = {
	private: PRIVATE,
	cloudflare: CLOUDFLARE,
};

const family = (ip: string) => (isIP(ip) === 6 ? "ipv6" : "ipv4");

function blockList(ranges: readonly string[]): BlockList {
	const list = new BlockList();
	for (const range of ranges) {
		const [address = "", bits, more] = range.split("/");
		const kind = isIP(address);
		const most = kind === 6 ? 128 : 32;
		const prefix = bits === undefined ? most : Number(bits);
		if (
			!kind ||
			more !== undefined ||
			!/^\d{1,3}$/.test(bits ?? "0") ||
			prefix > most
		)
			throw new Error(
				`TRUSTED_PROXIES: "${range}" is not an address, a range, "private", "cloudflare" or "none"`,
			);
		list.addSubnet(address, prefix, family(address));
	}
	return list;
}

const has = (list: BlockList, ip: string) =>
	isIP(ip) !== 0 && list.check(ip, family(ip));

const cloudflare = blockList(CLOUDFLARE);
const isCloudflare = (ip: string) => has(cloudflare, ip);

interface Trust {
	isProxy: (ip: string) => boolean;
	cloudflare: boolean;
	/** Nobody set it. */
	guessed: boolean;
	/** Read the forwarded list past every proxy, not only its last entry. */
	pastProxies: boolean;
}

/** Throws on an entry it does not know, so a typing mistake stops the start (src/instrumentation.ts). */
export function readTrust(setting: string | undefined): Trust {
	const entries = (setting ?? "")
		.split(",")
		.map((entry) => entry.trim().toLowerCase())
		.filter(Boolean);
	if (entries.length === 0) {
		const near = blockList(PRIVATE);
		return {
			isProxy: (ip) => has(near, ip),
			cloudflare: true,
			guessed: true,
			pastProxies: false,
		};
	}
	if (entries.includes("none")) {
		if (entries.length > 1)
			throw new Error('TRUSTED_PROXIES: "none" goes with nothing else');
		return {
			isProxy: () => false,
			cloudflare: false,
			guessed: false,
			pastProxies: false,
		};
	}
	const listed = blockList(entries.flatMap((entry) => WORDS[entry] ?? [entry]));
	return {
		isProxy: (ip) => has(listed, ip),
		cloudflare: entries.includes("cloudflare"),
		guessed: false,
		pastProxies: true,
	};
}

/** Nobody can say whose request it is. Known to no account. */
export const UNKNOWN = "unknown";

let trust: Trust | undefined;

/** Reads the setting now, so a bad one is known at the start. */
export function assertTrustedProxies(): void {
	trust = readTrust(env.TRUSTED_PROXIES);
}

/** Where better-auth reads the address from (`advanced.ipAddress`): only this server writes it. */
export const CLIENT_HEADER = "x-retrospend-client";

/** The request with its client's address in `CLIENT_HEADER`, whatever the sender put there. */
export function withClientAddress(request: Request): Request {
	const headers = new Headers(request.headers);
	headers.set(CLIENT_HEADER, getClientIp(request.headers));
	// Built from its parts: Next's request is a wrapper that cannot be copied.
	return new Request(request.url, {
		method: request.method,
		headers,
		body: request.body,
		signal: request.signal,
		// Node asks for this with a streamed body; the DOM types do not know it.
		...{ duplex: "half" },
	});
}

/**
 * Handlers called without a server, as the tests do, have no connection; there
 * a proxy on this machine stands for it. Never in a build: Next writes the
 * value of NODE_ENV into it.
 */
const recordedPeer = (headers: Headers): string | null =>
	peerAddress(headers) ??
	(process.env.NODE_ENV === "test" ? "127.0.0.1" : null);

let warned = false;
/** The one setup an upgrade can lump together: a proxy with a public address. */
function warnOnce(): void {
	if (warned) return;
	warned = true;
	console.warn(
		"A request with x-forwarded-for came straight from a public address, and the header was ignored. If that is a proxy of yours, put its address in TRUSTED_PROXIES, or everyone behind it counts as one address.",
	);
}

/** `resolveClient` under the setting of this server. */
export function getClientIp(headers: Headers): string {
	trust ??= readTrust(env.TRUSTED_PROXIES);
	return resolveClient(headers, trust);
}

export function resolveClient(headers: Headers, trust: Trust): string {
	const viaCloudflare = (ip: string) => {
		const named = headers.get("cf-connecting-ip")?.trim() ?? "";
		return trust.cloudflare && isCloudflare(ip) && isIP(named) ? named : ip;
	};
	const peer = recordedPeer(headers);
	if (peer === null) return UNKNOWN;
	const forwarded = (headers.get("x-forwarded-for") ?? "")
		.split(",")
		.map((ip) => ip.trim())
		.filter(Boolean);
	if (!trust.isProxy(peer)) {
		// Next writes the peer itself where the header is missing.
		const said = plainAddress(forwarded.at(-1) ?? peer);
		if (trust.guessed && said !== peer && !isCloudflare(peer)) warnOnce();
		return viaCloudflare(peer);
	}
	const client = trust.pastProxies
		? ([...forwarded].reverse().find((ip) => !trust.isProxy(ip)) ??
			forwarded[0])
		: forwarded.at(-1);
	return viaCloudflare(plainAddress(client ?? peer));
}

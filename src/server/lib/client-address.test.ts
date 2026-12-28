/**
 * Whose address a request counts under, in each setup a server can stand in.
 * The peer of a connection comes from a real http server; the table goes
 * through the same stamp with a made peer.
 */
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { createServer, get, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
	CLIENT_HEADER,
	getClientIp,
	readTrust,
	resolveClient,
	withClientAddress,
} from "./client-address";
import { peerAddress, recordPeerAddresses } from "./peer-address";

beforeAll(recordPeerAddresses);
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

const asHeaders = (raw: IncomingHttpHeaders) => {
	const headers = new Headers();
	for (const [name, value] of Object.entries(raw))
		if (value !== undefined) headers.set(name, String(value));
	return headers;
};

type Sent = Record<string, string>;
/** What a handler gets for a connection from `peer` with these headers. */
function from(peer: string, sent: Sent = {}) {
	const request = { headers: { ...sent }, socket: { remoteAddress: peer } };
	channel("http.server.request.start").publish({ request });
	return asHeaders(request.headers);
}
const quiet = () =>
	vi.spyOn(console, "warn").mockImplementation(() => undefined);

const PUBLIC = "203.0.113.9";
const OTHER = "198.51.100.7";
const EDGE = "172.70.1.1";
const PROXY = "172.18.0.1";

describe("without a setting", () => {
	const auto = readTrust(undefined);
	const setups: Record<string, { peer: string; sent?: Sent; client: string }> =
		{
			"a port open to the internet: made-up headers change nothing": {
				peer: PUBLIC,
				sent: {
					"x-forwarded-for": OTHER,
					"cf-connecting-ip": OTHER,
					"x-real-ip": OTHER,
				},
				client: PUBLIC,
			},
			"nginx, Caddy or Traefik on this machine: the entry it added": {
				peer: PROXY,
				sent: { "x-forwarded-for": `${OTHER}, ${PUBLIC}` },
				client: PUBLIC,
			},
			"the same, with a made-up Cloudflare header": {
				peer: PROXY,
				sent: { "x-forwarded-for": PUBLIC, "cf-connecting-ip": OTHER },
				client: PUBLIC,
			},
			"a Cloudflare tunnel, as retrospend.app: the client Cloudflare saw": {
				peer: PROXY,
				sent: {
					"x-forwarded-for": `${OTHER}, ${PUBLIC}`,
					"cf-connecting-ip": PUBLIC,
				},
				client: PUBLIC,
			},
			"Cloudflare, then a proxy: the client Cloudflare names": {
				peer: PROXY,
				sent: {
					"x-forwarded-for": `${PUBLIC}, ${EDGE}`,
					"cf-connecting-ip": PUBLIC,
				},
				client: PUBLIC,
			},
			"Cloudflare straight to an open port": {
				peer: EDGE,
				sent: { "x-forwarded-for": PUBLIC, "cf-connecting-ip": PUBLIC },
				client: PUBLIC,
			},
			"somebody on Cloudflare WARP with a made-up header": {
				peer: PROXY,
				sent: { "x-forwarded-for": "104.28.5.5", "cf-connecting-ip": OTHER },
				client: "104.28.5.5",
			},
			"somebody on the LAN, no proxy": {
				peer: "192.168.1.5",
				client: "192.168.1.5",
			},
			"an IPv4 connection to a socket that listens on both": {
				peer: `::ffff:${PUBLIC}`,
				sent: { "x-forwarded-for": `::ffff:${PUBLIC}` },
				client: PUBLIC,
			},
			IPv6: {
				peer: "2001:db8::1",
				sent: { "x-forwarded-for": OTHER },
				client: "2001:db8::1",
			},
		};
	for (const [setup, { peer, sent, client }] of Object.entries(setups))
		it(setup, () => {
			quiet();
			expect(resolveClient(from(peer, sent), auto)).toBe(client);
		});

	it("says once that a public proxy is not believed, without its address", async () => {
		vi.resetModules();
		const fresh = await import("./client-address");
		const warn = quiet();
		const trust = fresh.readTrust(undefined);
		// Next writes the peer where the header is missing: no reason to warn.
		fresh.resolveClient(from(PUBLIC, { "x-forwarded-for": PUBLIC }), trust);
		expect(warn).not.toHaveBeenCalled();
		for (let i = 0; i < 3; i++)
			fresh.resolveClient(from(PUBLIC, { "x-forwarded-for": OTHER }), trust);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(String(warn.mock.calls[0])).toContain("TRUSTED_PROXIES");
		expect(String(warn.mock.calls[0])).not.toContain(PUBLIC);
	});
});

describe("with TRUSTED_PROXIES", () => {
	const seen = (setting: string, peer: string, sent: Sent) => {
		quiet();
		return resolveClient(from(peer, sent), readTrust(setting));
	};
	const VPS = "192.0.2.10";

	it("none: the connection's own address, whatever stands in front", () => {
		expect(seen("none", PROXY, { "x-forwarded-for": PUBLIC })).toBe(PROXY);
		expect(seen("none", EDGE, { "cf-connecting-ip": PUBLIC })).toBe(EDGE);
	});

	it("a proxy with a public address is believed once it is listed", () => {
		const sent = { "x-forwarded-for": `${OTHER}, ${PUBLIC}` };
		expect(seen("", VPS, sent)).toBe(VPS);
		expect(seen(VPS, VPS, sent)).toBe(PUBLIC);
		expect(seen("192.0.2.0/24", VPS, sent)).toBe(PUBLIC);
		expect(seen("192.0.2.0/29", VPS, sent)).toBe(VPS);
	});

	it("reads the list from the right, past each proxy it knows", () => {
		const sent = { "x-forwarded-for": `${OTHER}, ${PUBLIC}, 10.0.0.2` };
		expect(seen("private", PROXY, sent)).toBe(PUBLIC);
		expect(seen(PROXY, PROXY, sent)).toBe("10.0.0.2");
	});

	it("takes Cloudflare's word only with the word cloudflare", () => {
		const sent = { "x-forwarded-for": EDGE, "cf-connecting-ip": PUBLIC };
		expect(seen("private", PROXY, sent)).toBe(EDGE);
		expect(seen("cloudflare", EDGE, { "cf-connecting-ip": PUBLIC })).toBe(
			PUBLIC,
		);
	});

	it.each(["10.0.0.0/33", "proxy", "none, private", "10.0.0.1/x", "::1/129"])(
		"stops at %s",
		(setting) => {
			expect(() => readTrust(setting)).toThrow(/TRUSTED_PROXIES/);
		},
	);
});

describe("the peer", () => {
	async function answered(sent: Sent) {
		const server = createServer((request, response) => {
			response.end(JSON.stringify(request.headers));
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const { port } = server.address() as AddressInfo;
		try {
			const [response] = await once(
				get({ port, host: "127.0.0.1", headers: sent }),
				"response",
			);
			let text = "";
			for await (const chunk of response) text += chunk;
			return asHeaders(JSON.parse(text));
		} finally {
			server.close();
		}
	}

	it("is the socket's, on every request of a real server", async () => {
		expect(peerAddress(await answered({}))).toBe("127.0.0.1");
	});

	it("is never what a client writes into the header", async () => {
		const forged = { "x-retrospend-peer": `word ${OTHER}` };
		expect(peerAddress(await answered(forged))).toBe("127.0.0.1");
		expect(peerAddress(new Headers(forged))).toBeNull();
	});
});

describe("a request nobody recorded the connection of", () => {
	const forged = () =>
		new Headers({ "x-forwarded-for": OTHER, "cf-connecting-ip": OTHER });

	it("has no address on a server, whatever its headers and the setting say", () => {
		vi.stubEnv("NODE_ENV", "production");
		for (const setting of [undefined, "none", "private", "cloudflare"])
			expect(resolveClient(forged(), readTrust(setting)), setting).toBe(
				"unknown",
			);
		// One count for all of them, and the ones after it are told apart.
		expect(resolveClient(from(PUBLIC), readTrust(undefined))).toBe(PUBLIC);
	});

	it("is taken for one through a proxy on this machine in a test alone", () => {
		expect(resolveClient(forged(), readTrust(undefined))).toBe(OTHER);
		expect(resolveClient(forged(), readTrust("none"))).toBe("127.0.0.1");
	});
});

describe("better-auth's header", () => {
	it("holds the resolved address, never the client's own", async () => {
		const request = withClientAddress(
			new Request("http://localhost/api/auth/sign-in/email", {
				method: "POST",
				headers: { "x-forwarded-for": PUBLIC, [CLIENT_HEADER]: OTHER },
				body: "{}",
			}),
		);
		expect(request.headers.get(CLIENT_HEADER)).toBe(PUBLIC);
		expect(getClientIp(request.headers)).toBe(PUBLIC);
		expect(await request.text()).toBe("{}");
	});
});

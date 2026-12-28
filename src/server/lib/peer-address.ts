/**
 * The address at the other end of the connection. A request handler only gets
 * headers, and Next keeps an `x-forwarded-for` the sender wrote, so the socket's
 * own address is put into a header before Next reads the request. The value
 * starts with a word made at this start of the server, so one a client sends is
 * never read as ours.
 */
import { randomBytes } from "node:crypto";
import { subscribe } from "node:diagnostics_channel";
import type { IncomingMessage } from "node:http";

const PEER_HEADER = "x-retrospend-peer";

/** One word per process, whichever bundle of the server asks for it. */
const slot = globalThis as { retrospendPeerWord?: string };

function stamp(message: unknown): void {
	const { request } = message as { request?: IncomingMessage };
	if (!request) return;
	const address = request.socket.remoteAddress;
	request.headers[PEER_HEADER] = address
		? `${slot.retrospendPeerWord} ${address}`
		: undefined;
}

/** Runs once at the start of the server, before it answers anything. What came in earlier and waits has no address. */
export function recordPeerAddresses(): void {
	if (slot.retrospendPeerWord) return;
	slot.retrospendPeerWord = randomBytes(16).toString("hex");
	subscribe("http.server.request.start", stamp);
}

/** Null when nobody recorded it: a request from before `recordPeerAddresses`, or a handler called without a server. */
export function peerAddress(headers: Headers): string | null {
	const [word, address] = (headers.get(PEER_HEADER) ?? "").split(" ");
	if (!word || word !== slot.retrospendPeerWord || !address) return null;
	return plainAddress(address);
}

/** An IPv4 address as itself, also when a socket that listens on both wrote it as IPv6. */
export const plainAddress = (address: string): string =>
	address.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");

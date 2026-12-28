// How the phone app names itself when it signs in, so that a person can tell two
// phones apart in the list of signed-in devices. It is the User-Agent the server
// keeps with every session. Written by the phone, read by both lists.

const LONGEST = 64;
/** What a header can carry, and nothing that ends one of its parts. */
const plain = (text: string) =>
	text
		.replace(/[^\x20-\x7e]|[;()]/g, "")
		.trim()
		.slice(0, LONGEST);

/** `model` as the phone calls itself ("iPhone 15"), undefined when it does not say. */
export function appAgent(app: {
	version: string | undefined;
	model: string | undefined;
	system: string;
}): string {
	const about = [app.model, app.system].map((part) => plain(part ?? ""));
	return `Retrospend/${plain(app.version ?? "") || "0"} (${about.join("; ")})`;
}

/** The model in it, or null: an app from before, or a phone that does not say. Anybody can send any text here, so it is cut to what the app would write. */
export function modelOfAgent(userAgent: string | null): string | null {
	const found = /^Retrospend\/\S+ \(([^;()]+); [^;()]*\)$/.exec(
		userAgent ?? "",
	);
	return plain(found?.[1] ?? "") || null;
}

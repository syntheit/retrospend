// A new password for an account without keys (sign-up, reset, change and the
// move of an old account): a fresh salt, the sign-in secret, and the text that
// carries both to the server (credential-text.ts). The secret is derived a
// second time from the text as it will be sent and compared, so a device that
// derives two answers never stores one nobody can sign in with.
import { toBase64Url } from "../base64url";
import { credentialText, parseCredentialText } from "../credential-text";
import { SALT_BYTES } from "../primitives";
import {
	asKeyFlowError,
	type FlowPorts,
	KeyFlowError,
	NEW_PASSWORD_PARAMS,
} from "./flow";
import { deriveSignInSecret } from "./secret";

export type NewCredential = {
	/** What the server gets as the new password. */
	readonly text: string;
	/** What proves the password from then on. */
	readonly secret: string;
	readonly salt: string;
};

/** Throws KeyFlowError; `malformed` when the two derivations differ. */
export async function makeCredential(
	ports: Pick<FlowPorts, "primitives" | "paint">,
	password: string,
): Promise<NewCredential> {
	try {
		const p = await ports.primitives();
		const salt = toBase64Url(p.randomBytes(SALT_BYTES));
		const kdf = { ...NEW_PASSWORD_PARAMS, salt };
		const secret = await deriveSignInSecret(ports, password, kdf);
		const text = credentialText({ kdf, secret });
		const sent = parseCredentialText(text);
		if (
			!sent ||
			(await deriveSignInSecret(ports, password, sent.kdf)) !== sent.secret
		)
			throw new KeyFlowError("malformed");
		return { text, secret, salt };
	} catch (error) {
		throw asKeyFlowError(error);
	}
}

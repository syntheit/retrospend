import {
	SealedTextError,
	stripUserTextControls,
	userText,
} from "@retrospend/api-contract/common";
import { TRPCError } from "@trpc/server";

const nameText = userText("user.name", 100);

/**
 * The one rule for a person's name, at sign-up and in the profile. A name is
 * user text, but Undo of a name change sends the previous stored name back,
 * and an old name may hold a control character. So the transports take any
 * string and the name is cleaned here: the characters userText refuses are
 * dropped, then it must pass userText.
 */
export function cleanName(name: string): string {
	let cleaned: string;
	try {
		cleaned = stripUserTextControls(name);
	} catch (error) {
		if (!(error instanceof SealedTextError)) throw error;
		throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid name" });
	}
	if (!nameText.safeParse(cleaned).success)
		throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid name" });
	return cleaned;
}

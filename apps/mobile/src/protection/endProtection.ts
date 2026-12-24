import { accountScope } from "@/data/scope";
import { type KeyAccount, type KeyHolder, keyHolderFor } from "./key-holder";
import { type ProtectionState, protectionState } from "./state";

/**
 * Ends protection on this phone, for an account whose server has no key set
 * (restored from before it) and whose phone holds no keys: nothing sealed can
 * be opened here any more, and nothing else lets the person back in. Only a
 * person's confirm calls it, never a server's answer. Refused (false) while
 * the phone holds keys or cannot tell: they may be the last copy.
 */
export async function endProtectionWithoutKeys(
	account: KeyAccount,
	holder: Pick<KeyHolder, "load"> = keyHolderFor(account),
	state: Pick<ProtectionState, "turnedOff"> = protectionState,
): Promise<boolean> {
	if ((await holder.load()) !== "none") return false;
	await state.turnedOff(accountScope(account.baseUrl, account.userId));
	return true;
}

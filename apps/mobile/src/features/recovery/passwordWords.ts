/**
 * What the sign-in screen says after a recovery, by how it ended (a key of the
 * protection catalog). A spent link after a lost answer is no proof that the
 * new password was set: that one only says to sign in with it.
 */
export const PASSWORD_WORDS = {
	set: "recover.passwordChanged",
	linkSpent: "recover.signInNew",
} as const;

/** The words for the sign-in route's `password` parameter; null for any other text. */
export const passwordWordsOf = (param: string | undefined) =>
	param === "set" || param === "linkSpent" ? PASSWORD_WORDS[param] : null;

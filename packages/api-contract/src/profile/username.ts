import * as z from "zod";

/** Letters and numbers only. The server stores a username in lower case. */
export const USERNAME_PATTERN = /^[a-zA-Z0-9]+$/;

/** The one rule for a username a person picks, at sign-up and in the profile. */
export const usernameSchema = z
	.string("Username is required")
	.min(1, "Username is required")
	.max(50, "Username can have at most 50 characters")
	.regex(USERNAME_PATTERN, "Username can only contain letters and numbers");

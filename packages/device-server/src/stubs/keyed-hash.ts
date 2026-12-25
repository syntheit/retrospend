import type { KeyedHashPurpose } from "~/server/lib/keyed-hash";
import { phoneSignature } from "../phone-signature";

export const keyedHash = (purpose: KeyedHashPurpose, value: string): string =>
	phoneSignature(purpose, value);

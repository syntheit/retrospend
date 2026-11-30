// Runs the known-answer vectors against one libsodium build. Web (vitest),
// mobile (jest) and the on-device benchmark screen all call this, so a native
// build that disagrees with the others is caught where it runs. The expected
// values come from other implementations (see the vectors file), never from
// the code under test.
import formatVectors from "../vectors/format.vectors.json";
import keyVectors from "../vectors/keys.vectors.json";
import vectors from "../vectors/primitives.vectors.json";
import {
	canonicalJson,
	decodeSealed,
	encodeSealed,
	type Json,
	openRecord,
	type RecordContext,
	sealRecordWithNonce,
} from "./format";
import { frozenValueId } from "./frozen-values";
import { fromHex, toHex } from "./hex";
import {
	deriveMasterKey,
	encodeProquint,
	encodeRecoveryKey,
	fingerprintPhrase,
	frozenValueIdKey,
	masterSubkeys,
	monthCloseIdKey,
	type PublicRole,
	parseRecoveryKey,
	recoverySubkeys,
	recoveryWrapDigest,
	type SymmetricRole,
	unwrapKey,
	wrapKeyWithNonce,
} from "./keys";
import {
	monthCloseAckId,
	monthCloseId,
	planFundBatchId,
	planFundRowId,
} from "./month-close";
import type { Primitives } from "./primitives";
import { unwrapKeyFromPublic } from "./public-wraps";

/** Names of the vectors that failed; empty means every primitive matched. */
export function runKnownAnswerTests(p: Primitives): string[] {
	const failed: string[] = [];
	const check = (name: string, run: () => string, expected: string) => {
		let got: string;
		try {
			got = run();
		} catch {
			got = "threw";
		}
		if (got !== expected) failed.push(name);
	};

	for (const v of vectors.aead) {
		const key = fromHex(v.key);
		const nonce = fromHex(v.nonce);
		check(
			`aead encrypt: ${v.name}`,
			() => toHex(p.aeadEncrypt(key, nonce, fromHex(v.plaintext), v.aad)),
			v.ciphertext,
		);
		check(
			`aead decrypt: ${v.name}`,
			() => toHex(p.aeadDecrypt(key, nonce, fromHex(v.ciphertext), v.aad)),
			v.plaintext,
		);
	}
	for (const v of vectors.argon2id) {
		check(
			`argon2id: ${v.name}`,
			() =>
				toHex(
					p.argon2id(
						fromHex(v.password),
						fromHex(v.salt),
						{ memoryKiB: v.memoryKiB, passes: v.passes },
						v.length,
					),
				),
			v.output,
		);
	}
	for (const v of vectors.kdf) {
		check(
			`kdf: ${v.name}`,
			() =>
				toHex(
					p.kdfDerive(fromHex(v.masterKey), v.subkeyId, v.context, v.length),
				),
			v.output,
		);
	}
	for (const v of vectors.blake2b as {
		name: string;
		message: string;
		key?: string;
		length: number;
		output: string;
	}[]) {
		check(
			`blake2b: ${v.name}`,
			() =>
				toHex(
					p.blake2b(
						fromHex(v.message),
						v.length,
						v.key ? fromHex(v.key) : undefined,
					),
				),
			v.output,
		);
	}
	for (const v of vectors.boxSeed) {
		check(
			`box seed: ${v.name}`,
			() => {
				const pair = p.boxKeypairFromSeed(fromHex(v.seed));
				return `${toHex(pair.publicKey)}:${toHex(pair.privateKey)}`;
			},
			`${v.publicKey}:${v.privateKey}`,
		);
	}
	for (const v of vectors.seal) {
		check(
			`seal open: ${v.name}`,
			() =>
				toHex(
					p.sealOpen(
						fromHex(v.ciphertext),
						fromHex(v.publicKey),
						fromHex(v.privateKey),
					),
				),
			v.plaintext,
		);
	}
	for (const v of formatVectors.records) {
		const ctx: RecordContext = v.context;
		const recordKey = { keyId: fromHex(v.keyId), key: fromHex(v.key) };
		check(
			`format seal: ${v.name}`,
			() =>
				toHex(
					sealRecordWithNonce(
						p,
						recordKey,
						ctx,
						v.schemaVersion,
						v.record as { [key: string]: Json },
						fromHex(v.nonce),
					),
				),
			v.sealed,
		);
		check(
			`format open: ${v.name}`,
			() => {
				const opened = openRecord(
					p,
					() => recordKey.key,
					ctx,
					decodeSealed(v.base64url),
				);
				return `${opened.schemaVersion}:${canonicalJson(opened.record)}`;
			},
			`${v.schemaVersion}:${v.canonicalJson}`,
		);
		check(
			`format base64url: ${v.name}`,
			() => encodeSealed(fromHex(v.sealed)),
			v.base64url,
		);
	}
	runKeyTests(p, check);
	return failed;
}

type Check = (name: string, run: () => string, expected: string) => void;

/** The key hierarchy vectors (keys.vectors.json, made by scripts/gen-keys.mjs). */
function runKeyTests(p: Primitives, check: Check): void {
	for (const v of keyVectors.masters) {
		const derive = () =>
			deriveMasterKey(p, v.password, fromHex(v.salt), {
				memoryKiB: v.memoryKiB,
				passes: v.passes,
			});
		check(`master key: ${v.name}`, () => toHex(derive()), v.masterKey);
		check(
			`master subkeys: ${v.name}`,
			() => {
				const k = masterSubkeys(p, derive());
				return `${toHex(k.authKey)}:${toHex(k.wrapKey)}`;
			},
			`${v.authKey}:${v.wrapKey}`,
		);
	}
	for (const v of keyVectors.recoveryKeys) {
		const key = fromHex(v.recoveryKey);
		check(`recovery key text: ${v.name}`, () => encodeRecoveryKey(key), v.text);
		check(
			`recovery key parse: ${v.name}`,
			() => toHex(parseRecoveryKey(v.text.toLowerCase().replaceAll("-", " "))),
			v.recoveryKey,
		);
		check(
			`recovery subkeys: ${v.name}`,
			() => {
				const k = recoverySubkeys(p, key);
				return `${toHex(k.wrapKey)}:${toHex(k.authKey)}`;
			},
			`${v.wrapKey}:${v.authKey}`,
		);
	}
	for (const v of keyVectors.symmetricWraps) {
		const role = v.role as SymmetricRole;
		check(
			`wrap: ${v.name}`,
			() =>
				toHex(
					wrapKeyWithNonce(
						p,
						fromHex(v.wrappingKey),
						role,
						v.id,
						fromHex(v.key),
						fromHex(v.nonce),
					),
				),
			v.wrapped,
		);
		check(
			`unwrap: ${v.name}`,
			() =>
				toHex(
					unwrapKey(p, fromHex(v.wrappingKey), role, v.id, fromHex(v.wrapped)),
				),
			v.key,
		);
		check(
			`wrap digest: ${v.name}`,
			() => toHex(recoveryWrapDigest(p, fromHex(v.wrapped))),
			v.digest,
		);
	}
	for (const v of keyVectors.boxWraps) {
		check(
			`unwrap from public: ${v.name}`,
			() =>
				toHex(
					unwrapKeyFromPublic(
						p,
						{
							publicKey: fromHex(v.publicKey),
							privateKey: fromHex(v.privateKey),
						},
						v.role as PublicRole,
						v.id,
						fromHex(v.wrapped),
					),
				),
			v.key,
		);
	}
	for (const v of keyVectors.fingerprints) {
		check(
			`fingerprint: ${v.name}`,
			() => fingerprintPhrase(p, v.publicKeys.map(fromHex)),
			v.phrase,
		);
	}
	const frozen = keyVectors.frozenValues;
	const idKey = () => frozenValueIdKey(p, fromHex(frozen.accountKey));
	check("frozen value id key", () => toHex(idKey()), frozen.idKey);
	for (const v of frozen.ids) {
		check(
			`frozen value id: ${v.name}`,
			() => frozenValueId(p, fromHex(frozen.idKey), v.bookId, v.key),
			v.id,
		);
	}
	const month = keyVectors.monthClose;
	check(
		"month close id key",
		() => toHex(monthCloseIdKey(p, fromHex(month.accountKey))),
		month.idKey,
	);
	for (const v of month.ids) {
		const key = fromHex(month.idKey);
		const derive = () => {
			if (v.label === "close") return monthCloseId(p, key, v.bookId, v.month);
			if (v.label === "ack") return monthCloseAckId(p, key, v.bookId, v.month);
			return "envelopeId" in v && typeof v.envelopeId === "string"
				? planFundRowId(p, key, v.bookId, v.month, v.envelopeId)
				: planFundBatchId(p, key, v.bookId, v.month);
		};
		check(`month close id: ${v.name}`, derive, v.id);
	}
	for (const [bytes, words] of Object.entries(keyVectors.proquint)) {
		check(
			`proquint: ${words}`,
			() => encodeProquint(fromHex(bytes)).join("-"),
			words,
		);
	}
}

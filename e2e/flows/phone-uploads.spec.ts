import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { toBase64Url } from "../../packages/crypto/src/base64url";
import { sealRecord } from "../../packages/crypto/src/format";
import { createWebPrimitives } from "../../packages/crypto/src/web";
import { E2E_BASE_URL } from "../constants";
import { KEYED_USER } from "../fixtures/keyed-user";
import { type PhoneSession, phoneSession } from "../fixtures/phone-session";
import { expect, test } from "../fixtures/sealed-guard";

// The bodies /api/v1 counts as they come in, sent to the running server as the
// phone sends them. A test that calls the handler itself passes its own request
// object; only a server shows what Next hands the route.
test.use({ storageState: { cookies: [], origins: [] } });

const MB = 1024 * 1024;
/** Over the import's 11 MB cap and the vault's 36.1 MB one. */
const TOO_LARGE = { "/imports/jobs": 13 * MB, "/vault/writes": 38 * MB };

let phone: PhoneSession;
test.beforeAll(async () => {
	phone = await phoneSession(KEYED_USER.email);
});

async function send(
	path: string,
	method: string,
	body: BodyInit,
	headers: Record<string, string> = {
		authorization: `Bearer ${phone.token}`,
	},
) {
	const res = await fetch(`${E2E_BASE_URL}/api/v1${path}`, {
		method,
		headers: { "idempotency-key": randomUUID(), ...headers },
		body,
		duplex: "half",
	} as RequestInit);
	const text = await res.text();
	return { status: res.status, text, json: () => JSON.parse(text) };
}

function fileForm(name: string, type: string, bytes: BlobPart) {
	const form = new FormData();
	form.set("file", new File([bytes], name, { type }));
	return form;
}

function csvForm() {
	const form = fileForm(
		"bank.csv",
		"text/csv",
		"title,amount,currency,date\nCoffee,12.50,USD,2026-12-01\nTrain,40,USD,2026-12-02\n",
	);
	form.set("source", "csv");
	return form;
}

test("an import file is taken and read", async () => {
	const sent = await send("/imports/jobs", "POST", csvForm());
	expect(sent.status, sent.text).toBe(201);
	const path = `/api/v1/imports/jobs/${sent.json().id}`;
	const headers = { authorization: `Bearer ${phone.token}` };
	await expect
		.poll(async () => {
			const res = await fetch(`${E2E_BASE_URL}${path}`, { headers });
			const job = await res.json();
			return { state: job.state, rowCount: job.rowCount };
		})
		.toEqual({ state: "ready", rowCount: 2 });
});

test("a profile picture is taken and served", async () => {
	const png = await readFile(
		join(process.cwd(), "public/android-chrome-192x192.png"),
	);
	const sent = await send(
		"/profile/avatar",
		"PUT",
		fileForm("me.png", "image/png", new Uint8Array(png)),
	);
	expect(sent.status, sent.text).toBe(200);
	const picture = await fetch(
		new URL(sent.json().avatarUrl as string, E2E_BASE_URL),
	);
	expect(picture.status).toBe(200);
	expect(picture.headers.get("content-type")).toBe("image/webp");
});

test("a sealed record is written to the vault", async () => {
	const id = randomUUID();
	const sealed = sealRecord(
		await createWebPrimitives(),
		{ keyId: phone.keyId, key: new Uint8Array(32).fill(9) },
		{
			userId: phone.userId,
			collectionId: "col1",
			entity: 40,
			recordId: id,
			version: 1,
		},
		1,
		{ note: "x" },
	);
	const write = {
		id,
		collectionId: "col1",
		entity: 40,
		baseVersion: 0,
		ciphertext: toBase64Url(sealed),
	};
	const sent = await send(
		"/vault/writes",
		"POST",
		JSON.stringify({ writes: [write] }),
		{
			authorization: `Bearer ${phone.token}`,
			"content-type": "application/json",
		},
	);
	expect(sent.status, sent.text).toBe(200);
	expect(sent.json().results).toMatchObject([{ id, version: 1 }]);
});

test("nobody uploads without a session", async () => {
	const form = () => fileForm("a.png", "image/png", "x");
	for (const [method, path] of [
		["POST", "/imports/jobs"],
		["PUT", "/profile/avatar"],
		["PUT", "/feedback/x/screenshot"],
	] as const)
		expect((await send(path, method, form(), {})).status, path).toBe(401);
	const json = { "content-type": "application/json" };
	expect((await send("/vault/writes", "POST", "{}", json)).status).toBe(401);
});

for (const [path, size] of Object.entries(TOO_LARGE))
	for (const declared of [true, false])
		test(`${path} refuses a body over its cap, ${declared ? "declared" : "streamed"}`, async () => {
			const chunk = new Uint8Array(MB).fill(32);
			let given = 0;
			const stream = new ReadableStream<Uint8Array>({
				pull(controller) {
					if (given >= size) return controller.close();
					given += MB;
					controller.enqueue(chunk);
				},
			});
			const sent = await send(
				path,
				"POST",
				declared ? new Uint8Array(size).fill(32) : stream,
				{
					authorization: `Bearer ${phone.token}`,
					"content-type": path.startsWith("/vault")
						? "application/json"
						: "multipart/form-data; boundary=b",
				},
			);
			expect(sent.status, sent.text).toBe(413);
			expect(sent.json().code).toBe("payload_too_large");
		});

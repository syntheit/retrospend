/**
 * Looking an account up by a username or an address takes the text as it is
 * written, in any case: a pattern finds nobody, and a name with an underscore
 * finds its own account only. A search never tells part of an address the
 * searcher may not see.
 */
import { randomBytes } from "node:crypto";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import * as payLayout from "~/app/(site)/pay/[username]/layout";
import payImage from "~/app/(site)/pay/[username]/opengraph-image";
import * as profileLayout from "~/app/(site)/u/[username]/layout";
import profileImage from "~/app/(site)/u/[username]/opengraph-image";
import { createCallerFactory } from "~/server/api/trpc";
import { adminDb, createTestUser, fixtureDb } from "~/test/pg-harness";
import { makeSession } from "~/test/trpc-test-utils";
import { peopleRouter } from "../people";
import { profileRouter } from "../profile";

vi.mock("~/server/mailer", () => ({ sendEmail: vi.fn() }));
// The picture as its element, so a test can read the text on it.
vi.mock("next/og", () => ({
	ImageResponse: class {
		constructor(readonly element: ReactElement) {}
	},
}));

const tag = randomBytes(4).toString("hex");
const MAIL = "@pg-test.invalid";

type Account = { id: string; name: string; username: string };

async function account(username: string, previous: string): Promise<Account> {
	const { user } = await createTestUser();
	return adminDb.user.update({
		where: { id: user.id },
		data: {
			name: `Name of ${username}`,
			username,
			email: `${username}${MAIL}`,
			emailVerified: true,
			usernameHistory: { create: { previousUsername: previous } },
		},
		select: { id: true, name: true, username: true },
	});
}

let me: Awaited<ReturnType<typeof createTestUser>>;
let mira: Account;
let underscore: Account;
let lookalike: Account;

beforeAll(async () => {
	me = await createTestUser();
	mira = await account(`mira${tag}`, `oldmira${tag}`);
	// The lookalike comes first, so a pattern would find it first.
	lookalike = await account(`jox${tag}`, `oldjox${tag}`);
	underscore = await account(`jo_${tag}`, `oldjo_${tag}`);
});

/** A dinner of the searcher and `personId`. */
const shareWith = (personId: string) =>
	adminDb.sharedTransaction.create({
		data: {
			description: "Dinner",
			amount: "10",
			currency: "ARS",
			date: new Date("2026-10-08"),
			paidByType: "user",
			paidById: me.user.id,
			createdByType: "user",
			createdById: me.user.id,
			splitParticipants: {
				create: [me.user.id, personId].map((participantId) => ({
					participantType: "user" as const,
					participantId,
					shareAmount: "5",
				})),
			},
		},
	});

/** Texts that match `text` as a pattern and are not `text`. */
const patternsFor = (text: string) => [
	"%",
	`${text.slice(0, 4)}%`,
	`_${text.slice(1)}`,
	"_".repeat(text.length),
	`\\${text}`,
	"\\",
];

const people = () =>
	createCallerFactory(peopleRouter)({
		session: makeSession({ id: me.user.id }),
		db: me.db,
		headers: new Headers(),
	});
const found = async (query: string) =>
	(await people().search({ query })).users.map((u) => u.participantId);

describe("people.search", () => {
	it("finds nobody by a pattern of a username", async () => {
		for (const query of patternsFor(mira.username))
			expect(await found(query), query).toEqual([]);
	});

	it("finds nobody by a pattern of an address", async () => {
		// An @ is in no username, so only the address can match these.
		for (const query of [
			`%${MAIL}`,
			`mira%${MAIL}`,
			`_ira${tag}${MAIL}`,
			`\\mira${tag}${MAIL}`,
		])
			expect(await found(query), query).toEqual([]);
	});

	it("finds an account by its exact username or address in any case", async () => {
		expect(await found(`mIRA${tag}`)).toEqual([mira.id]);
		expect(await found(`MIRA${tag}${MAIL}`)).toEqual([mira.id]);
	});

	it("finds an underscore's own account, not a lookalike", async () => {
		expect(await found(`JO_${tag}`)).toEqual([underscore.id]);
		expect(await found(`JO_${tag}${MAIL}`)).toEqual([underscore.id]);
	});
});

describe("people.search among contacts", () => {
	const address = `privado${tag}${MAIL}`;
	let contact: Account;

	beforeAll(async () => {
		const { user } = await createTestUser();
		contact = await adminDb.user.update({
			where: { id: user.id },
			data: {
				name: `Rocío ${tag}`,
				username: `kontakt${tag}`,
				email: address,
				emailVerified: true,
			},
			select: { id: true, name: true, username: true },
		});
		await shareWith(contact.id);
	});

	it("finds nobody by a part of an address", async () => {
		for (const query of [
			"privado",
			`vado${tag}`,
			address.slice(0, -1),
			address.slice(1),
			MAIL,
		])
			expect(await found(query), query).toEqual([]);
	});

	it("finds nobody by a pattern of an address", async () => {
		for (const query of [`%${MAIL}`, `_${address.slice(1)}`, `\\${address}`])
			expect(await found(query), query).toEqual([]);
	});

	it("finds a contact by the whole address in any case", async () => {
		expect(await found(address.toUpperCase())).toEqual([contact.id]);
	});

	it("finds a contact by a part of the name or username", async () => {
		expect(await found(`OCÍO ${tag}`)).toEqual([contact.id]);
		expect(await found(`ONTAKT${tag}`)).toEqual([contact.id]);
	});

	it("finds nobody by a pattern of the name or username", async () => {
		// Only the name has a space, only the username a k.
		for (const query of [`roc_o ${tag}`, `kon%${tag}`, "%"])
			expect(await found(query), query).toEqual([]);
	});
});

describe("people.search among ghosts", () => {
	const ghosts = async (query: string) =>
		(await people().search({ query })).shadows.map((s) => s.name);

	it("takes the text as it is written", async () => {
		await fixtureDb.shadowProfile.createMany({
			data: [
				{ name: `a\\b ${tag}`, email: null, createdById: me.user.id },
				{
					name: `Slash ${tag}`,
					email: `c\\d${tag}${MAIL}`,
					createdById: me.user.id,
				},
			],
		});
		expect(await ghosts(`A\\B ${tag}`)).toEqual([`a\\b ${tag}`]);
		expect(await ghosts(`C\\D${tag}`)).toEqual([`Slash ${tag}`]);
		for (const query of [`sl_sh ${tag}`, `sla%${tag}`])
			expect(await ghosts(query), query).toEqual([]);
	});

	it("answers the same however many hidden addresses match", async () => {
		const owner = await createTestUser();
		const project = await fixtureDb.project.create({
			data: { name: "Trip", createdById: owner.user.id },
			select: { id: true },
		});
		// Older than the caller's own ghost and with a lower id, so a cut would
		// keep these.
		const hidden = Array.from({ length: 60 }, (_, i) => ({
			id: `hidden-${tag}-${i}`,
			name: `Hidden ${i}`,
			email: `needle${tag}.${i}${MAIL}`,
			createdById: owner.user.id,
		}));
		await fixtureDb.shadowProfile.createMany({ data: hidden });
		await adminDb.projectParticipant.createMany({
			data: [
				...hidden.map((h) => ({
					projectId: project.id,
					participantType: "shadow" as const,
					participantId: h.id,
				})),
				{
					projectId: project.id,
					participantType: "user" as const,
					participantId: me.user.id,
					role: "CONTRIBUTOR" as const,
				},
			],
		});
		await fixtureDb.shadowProfile.create({
			data: {
				id: `own-${tag}`,
				name: `Needle${tag}`,
				createdById: me.user.id,
			},
		});
		// The caller does see the hidden ghosts, only not their addresses.
		expect(await ghosts("hidden 59")).toEqual(["Hidden 59"]);
		expect(await ghosts(`needle${tag}`)).toEqual([`Needle${tag}`]);
	});
});

describe("people.createShadow", () => {
	const create = (email: string) =>
		people().createShadow({ name: "Typed", email });

	// Only of somebody they share with are they told that there is an account.
	beforeAll(async () => {
		for (const { id } of [mira, underscore, lookalike]) await shareWith(id);
	});

	it("adds a ghost for an address that only matches as a pattern", async () => {
		for (const email of [
			`_ira${tag}${MAIL}`,
			`${"_".repeat(4 + tag.length)}${MAIL}`,
		])
			expect(await create(email), email).toMatchObject({
				participantType: "shadow",
				name: "Typed",
			});
	});

	it("refuses an address with a percent sign or a backslash", async () => {
		for (const email of [`mira%${MAIL}`, `\\mira${tag}${MAIL}`])
			await expect(create(email), email).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
	});

	it("finds the exact address of somebody they share with in any case, and not a lookalike", async () => {
		expect(await create(`MIRA${tag}${MAIL}`)).toMatchObject({
			participantType: "user",
			participantId: mira.id,
		});
		expect(await create(`JO_${tag}${MAIL}`)).toMatchObject({
			participantType: "user",
			participantId: underscore.id,
		});
	});
});

describe("profile.publicProfile", () => {
	const profile = (username: string) =>
		createCallerFactory(profileRouter)({
			session: null,
			db: adminDb,
			headers: new Headers(),
		}).publicProfile({ username });

	it("finds nobody by a pattern of a username", async () => {
		for (const username of patternsFor(mira.username))
			await expect(profile(username), username).rejects.toMatchObject({
				code: "NOT_FOUND",
			});
	});

	it("redirects nobody by a pattern of a previous username", async () => {
		for (const username of patternsFor(`oldmira${tag}`))
			await expect(profile(username), username).rejects.toMatchObject({
				code: "NOT_FOUND",
			});
	});

	it("finds the exact name in any case, and not a lookalike", async () => {
		expect(await profile(`mIRA${tag}`)).toMatchObject({
			username: mira.username,
		});
		expect(await profile(`JO_${tag}`)).toMatchObject({
			username: underscore.username,
		});
	});

	it("redirects the exact previous name in any case, and not a lookalike", async () => {
		expect(await profile(`oldMIRA${tag}`)).toEqual({ redirect: mira.username });
		expect(await profile(`OLDJO_${tag}`)).toEqual({
			redirect: underscore.username,
		});
	});
});

const params = (username: string) => ({
	params: Promise.resolve({ username }),
});
const text = (image: unknown) =>
	renderToStaticMarkup((image as { element: ReactElement }).element);

/** Everything a page file says about the account a name leads to. */
const PAGES: [string, (username: string) => Promise<string>][] = [
	[
		"u title",
		async (u) => JSON.stringify(await profileLayout.generateMetadata(params(u))),
	],
	["u picture", async (u) => text(await profileImage(params(u)))],
	[
		"pay title",
		async (u) => JSON.stringify(await payLayout.generateMetadata(params(u))),
	],
	["pay picture", async (u) => text(await payImage(params(u)))],
];

describe.each(PAGES)("the public %s", (_name, says) => {
	it("names nobody for a pattern of a username", async () => {
		for (const username of patternsFor(mira.username))
			expect(await says(username), username).not.toContain("Name of");
	});

	it("names nobody for a pattern of a previous username", async () => {
		for (const username of patternsFor(`oldmira${tag}`))
			expect(await says(username), username).not.toContain("Name of");
	});

	it("names the account of an exact name or previous name in any case", async () => {
		for (const username of [`mIRA${tag}`, `oldMIRA${tag}`])
			expect(await says(username), username).toContain(mira.name);
		for (const username of [`JO_${tag}`, `OLDJO_${tag}`])
			expect(await says(username), username).toContain(underscore.name);
	});
});

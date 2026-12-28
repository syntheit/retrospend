/**
 * Everything the phone's bundle takes from somewhere other than the server
 * does, each with its reason. build.ts reads this file and nothing else does:
 * a Node module, or a server-only service a personal route starts to import,
 * fails the build until it has a line here. So does a line nothing needs.
 *
 * Keys are a file from the repo root, or a package as it is imported.
 * - `use`: a file of src/stubs that stands in. A name it does not have fails
 *   the build.
 * - `never`: a module no personal route may run. Every name it exports is
 *   there and throws when used.
 * - `package`, `of`: another package, found as a dependency of `of`.
 *
 * One rule needs no line: a file of SQL functions, `X.sql.ts`, is its twin
 * `X.device.ts` here (src/test/device-db/twins.test.ts keeps the pairs equal).
 */
export const twinOf = (file: string): string | null =>
	/^src\/server\/.*\.sql\.ts$/.test(file)
		? file.replace(/\.sql\.ts$/, ".device.ts")
		: null;

export type Alias = { why: string } & (
	| { use: string }
	| { never: true }
	| { package: string; of: string }
);

export const ALIASES: Readonly<Record<string, Alias>> = {
	"server-only": { use: "empty.ts", why: "Throws outside a server build" },
	"node:async_hooks": { use: "async-hooks.ts", why: "Node" },
	"node:crypto": { use: "crypto.ts", why: "Node" },

	"generated/prisma/client.ts": {
		use: "prisma.ts",
		why: "The Postgres client and its query compiler",
	},
	"@prisma/client/runtime/client": {
		package: "@prisma/client-runtime-utils",
		of: "@prisma/client",
		why: "Decimal, Sql and the errors, without the Node client around them",
	},
	jszip: {
		use: "jszip.ts",
		why: "100 KB of compression, for an export that is a few text files",
	},

	"src/server/db.ts": { use: "db.ts", why: "Connects to Postgres" },
	"src/env.js": { use: "env.ts", why: "Checks the server's settings" },
	"src/server/lib/keyed-hash.ts": {
		use: "keyed-hash.ts",
		why: "Signs with the server's secret",
	},
	"src/server/api/v1/middleware.ts": {
		use: "middleware.ts",
		why: "Sessions, scopes, limits and idempotency belong to a request",
	},
	"src/server/services/events/scope.ts": {
		use: "event-scope.ts",
		why: "The event feed, which wakes push and webhooks",
	},
	"src/server/services/events/notify.ts": {
		never: true,
		why: "Wakes the push and webhook workers",
	},
	"src/server/services/shared-expenses/audit-log.ts": {
		use: "audit-log.ts",
		why: "The history of shared rows, which the server writes",
	},
	"src/server/storage.ts": { use: "storage.ts", why: "The server's disk" },

	"src/server/crypto/blind-index.ts": {
		never: true,
		why: "Hashes made with the server's keys",
	},
	"src/server/crypto/field-crypto.ts": {
		never: true,
		why: "Seals text under the server's keys",
	},
	"src/server/crypto/field-open.ts": {
		use: "field-open.ts",
		why: "Opens text sealed under the server's keys",
	},
	"src/server/crypto/master-key.ts": {
		use: "master-key.ts",
		why: "Seals text under the server's key",
	},
	"src/server/services/keys/data-key.service.ts": {
		use: "data-key.ts",
		why: "Seals text under keys the server holds",
	},

	"src/server/services/api-v1/rate-sync.ts": {
		never: true,
		why: "Shared rates, answered by the server",
	},
	"src/server/services/api-v1/trpc-bridge.ts": {
		never: true,
		why: "Every tRPC router, for routes the server answers",
	},
	"src/server/services/auth/credential.ts": {
		never: true,
		why: "Sign-in checks; serve.ts asks whether an error is one of theirs",
	},
	"src/server/services/auth/reset-tokens.ts": {
		never: true,
		why: "Password resets; serve.ts asks whether an error is one of theirs",
	},
	"src/server/services/email-change-tokens.ts": {
		never: true,
		why: "The links of an email change, which a new password ends on the server",
	},
	"src/server/services/notification-text.ts": {
		never: true,
		why: "The words of notices the server sends",
	},
	"src/server/services/notifications.ts": {
		never: true,
		why: "Notices about shared costs, which the server books",
	},
};

/** What the server's code finds as a global, and the file and name that stand in. */
export const GLOBALS: Readonly<Record<string, readonly [string, string]>> = {
	Buffer: ["stubs/buffer.ts", "Buffer"],
	Date: ["world.ts", "Date"],
	"Math.random": ["world.ts", "random"],
	crypto: ["world.ts", "crypto"],
	performance: ["world.ts", "performance"],
	"globalThis.crypto": ["world.ts", "crypto"],
	process: ["stubs/process.ts", "process"],
};

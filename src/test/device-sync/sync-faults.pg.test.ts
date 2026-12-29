/**
 * packages/device-sync over the real vault routes: what goes wrong, and the
 * random storm. The others are in sync.pg.test.ts.
 */
import { afterAll, vi } from "vitest";
import { cleanUpVaultTests } from "~/server/api/v1/vault/__tests__/vault-route-support";
import { faultsSuite } from "../../../packages/device-sync/test/suites/faults";
import { openersSuite } from "../../../packages/device-sync/test/suites/openers";
import { randomSuite } from "../../../packages/device-sync/test/suites/random";
import { ratesSuite } from "../../../packages/device-sync/test/suites/rates";
import { restoreSuite } from "../../../packages/device-sync/test/suites/restore";
import { uploadSuite } from "../../../packages/device-sync/test/suites/upload";
import { withheldSuite } from "../../../packages/device-sync/test/suites/withheld";
import { withoutLostSuite } from "../../../packages/device-sync/test/suites/without-lost";
import { newWorld } from "../../../packages/device-sync/test/world";
import { routes } from "./sync-routes";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));
// Whole days of two phones, each call through the real routes. On a busy machine
// of GitHub that takes eight times as long; what hangs is still found.
vi.setConfig({ testTimeout: 120_000 });
afterAll(cleanUpVaultTests);

const world = async () => newWorld(await routes());
faultsSuite(world);
ratesSuite(world);
restoreSuite(world);
uploadSuite(world);
withheldSuite(world);
withoutLostSuite(world);
openersSuite(world);
randomSuite(world, 12);

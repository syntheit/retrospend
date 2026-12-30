/**
 * packages/device-sync over the real vault routes: the suites it also runs in
 * memory. The others are in sync-faults.pg.test.ts.
 */
import { afterAll, vi } from "vitest";
import { cleanUpVaultTests } from "~/server/api/v1/vault/__tests__/vault-route-support";
import { aboutSuite } from "../../../packages/device-sync/test/suites/about";
import { decidedSuite } from "../../../packages/device-sync/test/suites/decided";
import { doubtSuite } from "../../../packages/device-sync/test/suites/doubt";
import { endPeriodSuite } from "../../../packages/device-sync/test/suites/end-period";
import { entryLegsSuite } from "../../../packages/device-sync/test/suites/entry-legs";
import { givenUpSuite } from "../../../packages/device-sync/test/suites/given-up";
import { headGoneSuite } from "../../../packages/device-sync/test/suites/head-gone";
import { hostileSuite } from "../../../packages/device-sync/test/suites/hostile";
import { periodSuite } from "../../../packages/device-sync/test/suites/period";
import { proofSuite } from "../../../packages/device-sync/test/suites/proof";
import { pullSuite } from "../../../packages/device-sync/test/suites/pull";
import { pushSuite } from "../../../packages/device-sync/test/suites/push";
import { replaySuite } from "../../../packages/device-sync/test/suites/replay";
import { sealSuite } from "../../../packages/device-sync/test/suites/seal";
import { undoKeepSuite } from "../../../packages/device-sync/test/suites/undo-keep";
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
pullSuite(world);
pushSuite(world);
replaySuite(world);
periodSuite(world);
endPeriodSuite(world);
givenUpSuite(world);
entryLegsSuite(world);
doubtSuite(world);
sealSuite(world);
proofSuite(world);
aboutSuite(world);
decidedSuite(world);
headGoneSuite(world);
undoKeepSuite(world);
hostileSuite(world);

/** The suites over the vault in memory; src/test/device-sync runs them on the real routes. */
import { memoryBackend } from "./memory-vault";
import { doubtSuite } from "./suites/doubt";
import { givenUpSuite } from "./suites/given-up";
import { openersSuite } from "./suites/openers";
import { periodSuite } from "./suites/period";
import { pullSuite } from "./suites/pull";
import { pushSuite } from "./suites/push";
import { randomSuite } from "./suites/random";
import { ratesSuite } from "./suites/rates";
import { replaySuite } from "./suites/replay";
import { restoreSuite } from "./suites/restore";
import { uploadSuite } from "./suites/upload";
import { withheldSuite } from "./suites/withheld";
import { newWorld } from "./world";

const world = async () => newWorld(await memoryBackend());
pullSuite(world);
pushSuite(world);
replaySuite(world);
periodSuite(world);
givenUpSuite(world);
doubtSuite(world);
ratesSuite(world);
restoreSuite(world);
uploadSuite(world);
withheldSuite(world);
openersSuite(world);
randomSuite(world, 60);

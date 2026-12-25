/** Runs in the browser before the app. */
import { config } from "zod";

// zod compiles object parsers with `new Function` when it can, and finds out by
// trying. The page CSP refuses it either way, and Trusted Types reports the try.
config({ jitless: true });

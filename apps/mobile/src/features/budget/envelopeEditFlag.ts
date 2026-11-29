import { serverFlagCache } from "@/features/write/serverFlagCache";
import { serverEnvelopeEdits } from "@/lib/server-info";

// Whether this server takes the envelope edits a phone queues
// (features.envelopeEdits), kept for the next offline start.
const flag = serverFlagCache("server.envelopeEdits", serverEnvelopeEdits);

export const envelopeEditsOn = flag.ask;
export const cachedEnvelopeEdits = flag.cached;

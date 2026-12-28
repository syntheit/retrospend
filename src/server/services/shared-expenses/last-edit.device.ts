/**
 * last-edit.sql.ts on a phone, which holds no history. It only previews an edit
 * the server allowed already, by the same rules with the history at hand.
 */
import type * as sql from "./last-edit.sql";

export const lastEditOf: typeof sql.lastEditOf = async () => null;

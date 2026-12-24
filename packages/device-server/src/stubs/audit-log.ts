/** audit-log.ts on a phone: the history of shared rows is the server's, and it writes it. */
import type * as real from "~/server/services/shared-expenses/audit-log";

export const logAudit: typeof real.logAudit = async () => {};
export const logAuditMany: typeof real.logAuditMany = async () => {};

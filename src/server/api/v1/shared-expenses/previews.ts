import {
	previewAddSharedExpense,
	previewReplaceSharedExpense,
} from "~/server/services/api-v1/shared-expenses";
import { serve } from "../core/serve";
import { signedIn, v1 } from "../middleware";

const s = v1["shared-expenses"];

/** The dry runs of the composer. A protected account's phone runs them too, for the figures the server cannot measure (packages/device-server, links.ts). */
export const sharedPreviewsRouter = {
	previewCreate: s.previewCreate.handler(
		serve(({ context, input }) =>
			previewAddSharedExpense(signedIn(context), input),
		),
	),
	previewUpdate: s.previewUpdate.handler(
		serve(({ context, input }) =>
			previewReplaceSharedExpense(signedIn(context), input),
		),
	),
};

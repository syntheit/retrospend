import { IDEMPOTENCY_HEADER } from "@retrospend/api-contract/common";
import * as protection from "~/server/services/api-v1/protection";
import { serve } from "../core/serve";
import { withTries } from "../core/with-tries";
import { signedIn, v1 } from "../middleware";

const p = v1.protection;

export const protectionRouter = {
	enable: p.enable.handler(
		serve(({ context, input }) =>
			withTries(context, () => protection.enable(signedIn(context), input)),
		),
	),
	keys: p.keys.handler(
		serve(({ context }) => protection.readKeys(signedIn(context))),
	),
	openKeys: p.openKeys.handler(
		serve(({ context, input }) =>
			withTries(context, () =>
				protection.openKeys(signedIn(context), input.authKey),
			),
		),
	),
	beginPasswordRotation: p.beginPasswordRotation.handler(
		serve(({ context, input }) =>
			withTries(context, () =>
				protection.beginPasswordRotation(
					signedIn(context),
					input.currentAuthKey,
				),
			),
		),
	),
	rotatePassword: p.rotatePassword.handler(
		serve(({ context, input }) =>
			withTries(context, () =>
				protection.changeKeyedPassword(signedIn(context), input),
			),
		),
	),
	newRecoveryKey: p.newRecoveryKey.handler(
		serve(({ context, input }) =>
			withTries(context, () =>
				protection.newRecoveryKey(signedIn(context), input),
			),
		),
	),
	state: p.state.handler(
		serve(({ context }) => protection.readState(signedIn(context))),
	),
	exportRows: p.exportRows.handler(
		serve(({ context, input }) =>
			protection.exportRows(signedIn(context), input),
		),
	),
	turnOn: p.turnOn.handler(
		serve(({ context, input }) =>
			withTries(context, () =>
				protection.turnOn(
					signedIn(context),
					input,
					context.headers.get(IDEMPOTENCY_HEADER) ?? "",
				),
			),
		),
	),
	stageRows: p.stageRows.handler(
		serve(({ context, input }) =>
			protection.stageRows(signedIn(context), input),
		),
	),
	dropStagedRows: p.dropStagedRows.handler(
		serve(({ context }) => protection.dropStagedRows(signedIn(context))),
	),
	turnOff: p.turnOff.handler(
		serve(({ context, input }) =>
			withTries(context, () => protection.turnOff(signedIn(context), input)),
		),
	),
};

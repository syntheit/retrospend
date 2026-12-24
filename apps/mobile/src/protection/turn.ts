// How turning protection on or off goes on and ends, for the flow and the
// screens. Without React, so the flow can be tested on Postgres.
export type TurnOnStep =
	| "checking"
	| "reading"
	| "sealing"
	| "verifying"
	| "finishing";

export interface Progress {
	step: TurnOnStep;
	done: number;
	total: number;
}

export type TurnResult =
	| { ok: true }
	| {
			ok: false;
			reason:
				| "unsent_changes"
				| "offline"
				| "changed"
				| "figures_differ"
				| "no_recovery_key"
				| "app_update"
				| "failed";
			detail?: string;
	  };

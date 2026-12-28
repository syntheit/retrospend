// The client flows the web and the phone share: derive the sign-in secret,
// refuse a downgrade, change the password of a keyed account. Platform code
// fills in the ports (flow.ts) and maps KeyFlowError to its own wording.

export { makeCredential, type NewCredential } from "./credential";
export {
	type EnableBody,
	type EnableOptions,
	type EnableWrap,
	type PreparedEnable,
	type PreparedKeys,
	prepareKeys,
} from "./enable";
export {
	EnableFailure,
	enableFailureFor,
	FAILURE_CODES,
	type FailureCode,
	failureCode,
	isFinalFailure,
} from "./enable-failure";
export {
	createEnableCallbacks,
	type EnableCallbacks,
	type EnableDraft,
	type EnablePorts,
	type EnableRequest,
	type EnableSignInStep,
	type EnableTyped,
	KEPT_SECRET_MS,
} from "./enable-flow";
export {
	createEnableLifecycle,
	type EnableLifecycle,
	type JobOutcome,
	type KeyDraft,
	type LifecyclePorts,
} from "./enable-lifecycle";
export {
	asKeyFlowError,
	classifyRefusal,
	couldNotAsk,
	type FlowPorts,
	type Kdf,
	type KeyFlowCode,
	KeyFlowError,
	type LookupAnswer,
	lookupKdf,
	lookupSignIn,
	mayHaveCommitted,
	NEW_PASSWORD_PARAMS,
} from "./flow";
export {
	isDateOf,
	isMadeHere,
	type MadeSet,
	readMadeSet,
} from "./made-set";
export {
	makeNewRecoveryKey,
	type NewKeyBody,
	type NewKeyCommitBody,
	type NewKeyInput,
	type NewKeyPasswordInput,
	type NewKeyPorts,
	type PreparedNewKey,
	type PreparedNewKeyFromPassword,
	prepareNewRecoveryKey,
} from "./new-key";
export {
	createNewKeyCallbacks,
	type NewKeyCallbacks,
	type NewKeyFlowPorts,
} from "./new-key-flow";
export {
	NEW_KEY_INITIAL_STATE,
	type NewKeyAction,
	type NewKeyState,
	type NewKeyStep,
	type NewKeyView,
	newKeyFieldsLocked,
	newKeyReducer,
	newKeyView,
} from "./new-key-model";
export {
	type AccountKeys,
	type AdoptKeys,
	type OpenAnswer,
	type OpenPorts,
	openAccountKeys,
	openKeysWith,
	openKeysWithPassword,
	readOpenAnswer,
	wipeAccountKeys,
} from "./open-keys";
export {
	type DeviceRecords,
	recordedKeySet,
	recordSignedIn,
} from "./records";
export {
	beginRecovery,
	finishRecovery,
	type RecoverBeginAnswer,
	type RecoverBody,
	type RecoverInput,
	type RecoverOptions,
	type RecoverPorts,
	type RecoveryDraft,
	type RecoveryLink,
	readRecoverBeginAnswer,
	readRecoveryLink,
	recoverAccount,
} from "./recover";
export {
	cleanGroup,
	GROUP_COUNT,
	GROUP_LENGTH,
	keyComplete,
	passwordsAlike,
	pasteGroups,
	type RecoverAction,
	type RecoverState,
	type RecoverStep,
	type RecoverView,
	recoverFieldsLocked,
	recoverInitialState,
	recoverKeyText,
	recoverReducer,
	recoverView,
} from "./recover-model";
export {
	blocksRecoveryScreen,
	ENDS_RECOVERY_HANDLE,
	endsRecoveryHandle,
	isFinalRecoveryFailure,
	RECOVERY_FAILURE_CODES,
	type RecoveryFailureCode,
	recoveryFailureFor,
	recoveryFailureOf,
} from "./recovery-failure";
export {
	createRecoveryCallbacks,
	type RecoveryCallbacks,
	type RecoveryFlowPorts,
	type RecoveryHandle,
} from "./recovery-flow";
export {
	type ConfirmGroups,
	groupMatches,
	groupMismatch,
	groupsConfirmed,
	type KeyConfirmState,
	pickConfirmGroups,
	RECOVERY_KEY_FILE_NAME,
	type RecoveryFileLabels,
	randomBelow,
	recoveryKeyFileText,
	recoveryKeyGroups,
} from "./recovery-key";
export {
	type BeginAnswer,
	type CommitBody,
	type RotateInput,
	type RotateOptions,
	type RotatePorts,
	readBeginAnswer,
	rotatePassword,
} from "./rotate";
export {
	accountIsKeyed,
	deriveSignInSecret,
	type PasswordUnlock,
	type SignInAnswer,
	signInSecretFor,
} from "./secret";

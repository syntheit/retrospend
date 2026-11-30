/**
 * What a month closes with (SPEC §5.5 step 3, 02 §2). The summary and how it is
 * made live in @retrospend/domain/envelope/month-close, shared with devices;
 * this module keeps the server's import path.
 */
export {
	type CloseInput,
	closeSummary,
} from "@retrospend/domain/envelope/month-close";

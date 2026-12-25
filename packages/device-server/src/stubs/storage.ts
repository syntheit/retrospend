/** Addresses of pictures are plain text; the files are the server's. */
export { getImageUrl } from "~/lib/image-url";

const no = (what: string) => async (): Promise<never> => {
	throw new Error(`${what} never runs on a device`);
};
export const uploadFile = no("uploadFile");
export const deleteFile = no("deleteFile");
export const readUpload = no("readUpload");

/**
 * A user message a terminal's `pi` ended, as the phone shows it. The phone's own prompt carries its `clientRequestId`
 * and the images it sent; an image the terminal attached is named by the message's timestamp and slot
 * (`ts:<timestamp>:<index>`); and image paths typed in the text are read as files (`mapping/image-paths.ts`).
 */

import { type AttachmentRef, type ImageRef, MAX_LIST_ITEMS, type UserMessageEvent } from "../../../contract";
import { mintMessageId } from "../ids";
import { extractUserImagePaths } from "../mapping/image-paths";
import type { EndedMessage } from "./protocol";
import type { ClaimedPrompt } from "./sent-prompts";

export function userMessageEvent(
	message: Extract<EndedMessage, { role: "user" }>,
	claimed: ClaimedPrompt | undefined,
	cwd: string | undefined,
): UserMessageEvent {
	let text = message.text;
	let attachments: AttachmentRef[] = [];
	if (claimed !== undefined && claimed.images.length > 0) {
		attachments = [...claimed.images];
	} else if (message.images !== undefined && message.images.length > 0 && message.timestamp !== undefined) {
		attachments = message.images.map(
			(slot): ImageRef => ({
				kind: "image_ref",
				id: `ts:${message.timestamp}:${slot.index}`,
				mimeType: slot.mimeType,
			}),
		);
	} else {
		const extracted = extractUserImagePaths(text, cwd);
		text = extracted.text;
		attachments = [...extracted.files].slice(0, MAX_LIST_ITEMS);
	}
	return {
		type: "user_message",
		messageId: mintMessageId(),
		text,
		attachments,
		...(claimed !== undefined && { clientRequestId: claimed.clientRequestId }),
	};
}

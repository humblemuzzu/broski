/**
 * `PhoneRun` (terminal/extension/phone-run.ts) driven as the link's handlers drive it, in Pi 1.10.0's order: `input`
 * (`passed`), `before_agent_start` (`runStarting`), `agent_start` (`take`), a user `message_end` (`delivered`), with a
 * prompt queued during a run delivered as a user message of that run (`dist/core/agent-session.js:1939-1965`).
 */

import { expect, test } from "bun:test";
import type { ImageContent } from "@earendil-works/pi-ai";
import { PhoneRun } from "../../backends/pi/terminal/extension/phone-run";

const PNG: ImageContent = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" };

/** `/tpl <args>` expands to `TPL <args>`, as a template whose body is `TPL $ARGUMENTS`; anything else is itself. */
function expansionOf(text: string): string {
	return text.startsWith("/tpl ") ? `TPL ${text.slice(5)}` : text;
}

function phoneRun(): PhoneRun {
	return new PhoneRun((text) => (prompt) => prompt === expansionOf(text));
}

function typed(run: PhoneRun, text: string, images?: ImageContent[]): void {
	run.passed({ text, source: "interactive", ...(images && { images }) });
}

function started(run: PhoneRun, text: string, images?: ImageContent[]): string | undefined {
	run.runStarting({ messageType: "user", prompt: expansionOf(text), ...(images && { images }) });
	const id = run.take();
	run.delivered(expansionOf(text), images ?? []);
	return id;
}

function phoneSent(run: PhoneRun, id: string, text: string, images?: ImageContent[]): void {
	run.sent(id, text);
	run.passed({ text, source: "extension", ...(images && { images }) });
}

/** The terminal's queued `/tpl x` with `typedImage`, delivered into a run as Pi wrote it, then the phone's `/tpl x`. */
function deliveredThenPhone(typedImage: ImageContent, deliveredText: string, deliveredImage: ImageContent) {
	const run = phoneRun();
	typed(run, "other");
	expect(started(run, "other")).toBeUndefined();
	typed(run, "/tpl x", [typedImage]);
	run.delivered(deliveredText, [deliveredImage]);
	phoneSent(run, "phone-id", "/tpl x", [typedImage]);
	return started(run, "/tpl x", [typedImage]);
}

test("a typed template held without an image, and its copy queued with one and delivered, keep the held one blocking", () => {
	const run = phoneRun();
	typed(run, "/tpl x");
	typed(run, "other");
	expect(started(run, "other")).toBeUndefined();
	typed(run, "/tpl x", [PNG]);
	run.delivered(expansionOf("/tpl x"), [PNG]);

	phoneSent(run, "phone-id", "/tpl x");
	expect(started(run, "/tpl x")).toBeUndefined();
});

test("a delivered copy whose image's MIME name Pi normalized, with the same bytes, settles its prompt", () => {
	const jpg: ImageContent = { type: "image", data: "/9j/4AAQ", mimeType: "image/jpg" };
	expect(deliveredThenPhone(jpg, "TPL x", { ...jpg, mimeType: "image/jpeg" })).toBe("phone-id");
});

test("a delivered copy whose text carries Pi's image hint settles nothing, so the same send is not named", () => {
	const hinted =
		"TPL x\n\n[Image: original 4000x3000, displayed at 2000x1500. Multiply coordinates by 2.00 to map to original image.]";
	expect(deliveredThenPhone(PNG, hinted, { ...PNG, data: "resized" })).toBeUndefined();
});

test("a kept terminal prompt whose expansion cannot be told could be any run's: the phone's run is not named", () => {
	const run = new PhoneRun((text) => (text === "/edited x" ? undefined : (prompt) => prompt === expansionOf(text)));
	typed(run, "/edited x");
	phoneSent(run, "phone-id", "/tpl x");
	expect(started(run, "/tpl x")).toBeUndefined();
});

test("the phone's own prompt whose expansion cannot be told names no run, and holds up no later one", () => {
	const run = new PhoneRun((text) => (text === "/edited a" ? undefined : (prompt) => prompt === expansionOf(text)));
	phoneSent(run, "first", "/edited a");
	expect(started(run, "/edited a")).toBeUndefined();
	phoneSent(run, "second", "/tpl b");
	expect(started(run, "/tpl b")).toBe("second");
});

test("the phone's own prompt whose expansion cannot be told, starting after a later send, takes neither id", () => {
	const run = new PhoneRun((text) => (text === "/edited a" ? undefined : (prompt) => prompt === expansionOf(text)));
	phoneSent(run, "first", "/edited a");
	typed(run, "go");
	expect(started(run, "go")).toBeUndefined();
	phoneSent(run, "second", "/tpl b");
	expect(started(run, "/edited a")).toBeUndefined();
	expect(started(run, "/tpl b")).toBeUndefined();
});

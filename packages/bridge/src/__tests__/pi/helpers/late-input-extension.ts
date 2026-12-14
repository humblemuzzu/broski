/**
 * A user's own extension whose `input` handler runs after the Broski link's, when the world's `settings.json` names it
 * after the link's own entry (Pi loads the settings' extensions first, in their order, before what it finds in the
 * agent dir: pi-coding-agent 1.10.0 `dist/core/package-manager.js:765-780`). It handles an input ending in
 * ` late-drop`, so Pi starts no run for it (noted as an input), holds one ending in ` late:<gate>` at the gate
 * `rig:<gate>` until the test opens it, one ending in ` late-hold` at the gate of its source (`rig:interactive`,
 * `rig:extension`), so two prompts of one text can be held apart, and rewrites one that begins `rewrite: `, as Pi's `transform` lets a handler do
 * (pi-coding-agent 1.10.0 `dist/core/extensions/runner.js:1233-1236`): `rewrite: fix it late:x` goes on as
 * `fix it (rewritten)`.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const endpoint = () => process.env.BROSKI_TEST_ENDPOINT;

export default function lateInputExtension(pi: ExtensionAPI): void {
	pi.on("input", async (event) => {
		if (event.text.endsWith(" late-drop")) {
			await fetch(`${endpoint()}/note`, { method: "POST", body: JSON.stringify({ kind: "input", text: event.text }) });
			return { action: "handled" };
		}
		const held = /\slate:(\S+)$/.exec(event.text);
		if (held) await fetch(`${endpoint()}/gate/${encodeURIComponent(`rig:${held[1]}`)}`);
		if (event.text.endsWith(" late-hold"))
			await fetch(`${endpoint()}/gate/${encodeURIComponent(`rig:${event.source}`)}`);
		if (!event.text.startsWith("rewrite: ")) return { action: "continue" };
		const text = event.text.slice("rewrite: ".length).replace(/\slate:\S+$/, "");
		return { action: "transform", text: `${text} (rewritten)` };
	});
}

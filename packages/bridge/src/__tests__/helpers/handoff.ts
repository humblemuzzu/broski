import type { AgentBackend, HandoffResult, SessionRef } from "../../contract";

/** A session let go as the core lets one go that nothing has open: the backend's offer, then its release. */
export async function letGo(backend: AgentBackend, ref: SessionRef): Promise<HandoffResult> {
	if (backend.handoff === undefined) throw new Error(`${backend.id} has no handoff`);
	const offer = await backend.handoff(ref);
	if (offer.status === "rejected") return offer;
	const released = await offer.release();
	return released.status === "accepted" ? { status: "accepted", ...offer.resume } : released;
}

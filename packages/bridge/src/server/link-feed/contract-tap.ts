import type { Interaction, InteractionId, SessionRef } from "../../contract";
import type { ObservedEvent } from "../../core/observer";
import { contractApproval, contractAttention, contractDone } from "./contract-format";
import { type PermissionVerdicts, permissionVerdicts } from "./contract-replies";
import type { DoneAlert, LinkFeedTracker } from "./tracker";

const NO_ALERT: DoneAlert = async () => undefined;

/**
 * Turns what the core observes of its open sessions into the feed's busy state and alerts: a run, and background
 * work left running after it, is work; the end of both is a `done` (or a `failed`), a pending interaction is an `approval` when a lock screen can give
 * the verdict (a tool permission with a plain Allow and Deny) or an `attention` (anything that needs the app), and an
 * interaction that ends closes its alert.
 */
export class ContractFeedTap {
	/** Interactions announced but not yet delivered, because the session's row is still being read. */
	private readonly describing = new Set<string>();

	constructor(private readonly tracker: LinkFeedTracker) {}

	observe(observed: ObservedEvent): void {
		this.followRun(observed);
		this.followInteractions(observed);
		if (observed.event.type === "session_replaced") {
			this.tracker.forgetSession(observed.session.backend, observed.session.sessionId);
		}
	}

	reset(): void {
		this.describing.clear();
	}

	private followRun(observed: ObservedEvent): void {
		const { session, event, before, after, describe, at } = observed;
		const { backend, sessionId } = session;
		if (after.run) {
			this.tracker.runStarted(backend, sessionId);
			return;
		}
		const stillWorking = after.backgroundTasks.length > 0;
		if (!before.run) {
			if (stillWorking !== before.backgroundTasks.length > 0) {
				this.tracker.backgroundChanged(backend, sessionId, stillWorking);
			}
			return;
		}
		this.tracker.runStarted(backend, sessionId);
		if (event.type !== "run_finished") {
			this.tracker.runEnded(backend, sessionId, NO_ALERT, stillWorking);
			return;
		}
		const done: DoneAlert = async () => contractDone(observed, await describe(), event.outcome, before, at);
		this.tracker.runEnded(backend, sessionId, done, stillWorking);
	}

	private followInteractions(observed: ObservedEvent): void {
		const beforeList = observed.before.interactions;
		const afterList = observed.after.interactions;
		if (beforeList === afterList || (beforeList.length === 0 && afterList.length === 0)) return;
		const before = new Set(beforeList.map((interaction) => interaction.id));
		const after = new Set(afterList.map((interaction) => interaction.id));
		for (const interaction of afterList) {
			if (!before.has(interaction.id)) this.announce(observed, interaction);
		}
		for (const id of before) {
			if (!after.has(id)) this.close(observed.session, id, observed.at);
		}
	}

	private announce(observed: ObservedEvent, interaction: Interaction): void {
		const { session, at } = observed;
		const key = interactionKey(session, interaction.id);
		this.describing.add(key);
		void observed.describe().then((summary) => {
			if (!this.describing.delete(key)) return;
			const { request } = interaction;
			const target = { session, interaction: interaction.id };
			const replies: PermissionVerdicts = request.kind === "tool_permission" ? permissionVerdicts(request) : {};
			if (request.kind === "tool_permission" && replies.allow && replies.deny) {
				this.tracker.announce(
					session.backend,
					session.sessionId,
					interaction.id,
					{ kind: "approval", contract: { ...target, replies } },
					contractApproval(observed, summary, interaction, request, at),
				);
				return;
			}
			this.tracker.announce(
				session.backend,
				session.sessionId,
				interaction.id,
				{ kind: "attention", contract: { ...target, replies: {} } },
				contractAttention(observed, summary, interaction, at),
			);
		});
	}

	private close(session: SessionRef, id: InteractionId, at: number): void {
		if (this.describing.delete(interactionKey(session, id))) return;
		this.tracker.withdrawRequest(session.backend, session.sessionId, id, at);
	}
}

function interactionKey(session: SessionRef, id: InteractionId): string {
	return JSON.stringify([session.backend, session.sessionId, id]);
}

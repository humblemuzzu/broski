import type { ClientMessage, ServerMessage } from "../contract";
import type { CoreClient } from "./client";
import type { CoreContext } from "./context";
import {
	fsImage,
	fsList,
	fsRead,
	fsSearch,
	gitBranches,
	gitCheckout,
	gitCommit,
	gitDiff,
	gitLog,
	gitStage,
	gitStatus,
	gitUnstage,
	workspaceInfo,
} from "./requests-workspace";

/** The workspace requests (contract README §20); with `routeRequest`'s, every request type has a handler. */
export type WorkspaceMessage = Extract<ClientMessage, { type: "workspace.info" | `fs.${string}` | `git.${string}` }>;

/** Every workspace request to its handler; one without a handler does not compile. */
export function routeWorkspaceRequest(
	ctx: CoreContext,
	client: CoreClient,
	request: WorkspaceMessage,
	respond: (message: ServerMessage) => boolean,
): Promise<void> {
	switch (request.type) {
		case "workspace.info":
			return workspaceInfo(ctx, client, request, respond);
		case "fs.list":
			return fsList(ctx, client, request, respond);
		case "fs.read":
			return fsRead(ctx, client, request, respond);
		case "fs.image":
			return fsImage(ctx, client, request, respond);
		case "fs.search":
			return fsSearch(ctx, client, request, respond);
		case "git.status":
			return gitStatus(ctx, client, request, respond);
		case "git.diff":
			return gitDiff(ctx, client, request, respond);
		case "git.stage":
			return gitStage(ctx, client, request, respond);
		case "git.unstage":
			return gitUnstage(ctx, client, request, respond);
		case "git.commit":
			return gitCommit(ctx, client, request, respond);
		case "git.branches":
			return gitBranches(ctx, client, request, respond);
		case "git.checkout":
			return gitCheckout(ctx, client, request, respond);
		case "git.log":
			return gitLog(ctx, client, request, respond);
	}
}

package com.muzammil.broski.feature.workspace

import androidx.annotation.StringRes
import com.muzammil.broski.R
import uniffi.broski_contract.ProtocolErrorCode
import uniffi.broski_contract.Rejection
import uniffi.broski_contract.RejectionCode
import uniffi.broski_core.ClientException
import uniffi.broski_mux_proto.MuxErrorKind

/** Why a workspace request did not do what was asked (contract README §20.4), and the bridge's own words. */
data class WorkspaceFailure(val reason: Reason, val detail: String?) {
    enum class Reason(@param:StringRes val sentence: Int) {
        Forbidden(R.string.workspace_failure_forbidden),
        NotFound(R.string.workspace_failure_not_found),

        /** Git or the file system said no; [detail] holds git's own words, which are the sentence. */
        Refused(R.string.workspace_failure_refused),
        Closed(R.string.workspace_failure_closed),
        TooMany(R.string.workspace_failure_too_many),
        Unsupported(R.string.workspace_failure_unsupported),
        MachineError(R.string.workspace_failure_machine),
        Timeout(R.string.workspace_failure_timeout),
        Offline(R.string.workspace_failure_offline),
        Incompatible(R.string.workspace_failure_incompatible),

        /** The request was turned away before anything was done: past a bound the phone or the bridge checks. */
        TurnedAway(R.string.workspace_failure_turned_away),
        ProviderOffline(R.string.workspace_failure_provider_offline),
    }

    companion object {
        fun of(rejection: Rejection) = WorkspaceFailure(
            reason = when (rejection.code) {
                RejectionCode.FORBIDDEN -> Reason.Forbidden
                RejectionCode.NOT_FOUND -> Reason.NotFound
                RejectionCode.INVALID_INPUT -> Reason.Refused
                RejectionCode.UNSUPPORTED -> Reason.Unsupported
                RejectionCode.BACKEND_ERROR, RejectionCode.AUTH, RejectionCode.NO_MODEL,
                RejectionCode.NOT_STEERABLE, RejectionCode.STALE, RejectionCode.CLOSED, RejectionCode.BUSY -> Reason.MachineError
            },
            detail = rejection.message,
        )

        fun of(error: ClientException) = when (error) {
            is ClientException.Timeout -> WorkspaceFailure(Reason.Timeout, null)
            is ClientException.LinkReset, is ClientException.NotSent, is ClientException.Closed,
            is ClientException.Revoked, is ClientException.Link -> WorkspaceFailure(Reason.Offline, error.message)
            is ClientException.Overloaded -> WorkspaceFailure(Reason.TooMany, null)
            is ClientException.Refused ->
                if (error.code == ProtocolErrorCode.RATE_LIMITED) {
                    WorkspaceFailure(Reason.TooMany, error.detail)
                } else {
                    WorkspaceFailure(Reason.MachineError, error.detail)
                }
            is ClientException.Rejected -> WorkspaceFailure(Reason.MachineError, error.detail)
            is ClientException.Mux -> WorkspaceFailure(error.kind.reason, error.detail)
            is ClientException.Incompatible -> WorkspaceFailure(Reason.Incompatible, error.detail)
            is ClientException.InvalidRequest -> WorkspaceFailure(Reason.TurnedAway, error.detail)
            is ClientException.UnexpectedAnswer -> WorkspaceFailure(Reason.Incompatible, error.message)
        }

        /** The terminal hub's error kinds; the provider's own words stay in [detail]. */
        private val MuxErrorKind.reason: Reason
            get() = when (this) {
                MuxErrorKind.NOT_FOUND -> Reason.NotFound
                MuxErrorKind.FINISHED -> Reason.Closed
                MuxErrorKind.PROVIDER_OFFLINE -> Reason.ProviderOffline
                MuxErrorKind.UNSUPPORTED -> Reason.Unsupported
                MuxErrorKind.CAPACITY -> Reason.TooMany
                MuxErrorKind.HUMAN_TYPING, MuxErrorKind.AGENT_BUSY, MuxErrorKind.AGENT_BLOCKED,
                MuxErrorKind.INVALID, MuxErrorKind.CONFLICT -> Reason.MachineError
            }

        /** An answer of another type than the request's: a bridge this app does not speak. */
        val Unexpected = WorkspaceFailure(Reason.Incompatible, null)
    }
}

package com.muzammil.broski.feature.terminals

import org.junit.Assert.assertEquals
import org.junit.Test
import uniffi.broski_core.MuxSnapshot
import uniffi.broski_mux_proto.MuxGroup
import uniffi.broski_mux_proto.MuxProvider
import uniffi.broski_mux_proto.MuxProviderCaps
import uniffi.broski_mux_proto.MuxProviderKind
import uniffi.broski_mux_proto.MuxProviderState
import uniffi.broski_mux_proto.MuxTerminal

class TerminalsModelTest {
    @Test
    fun terminalsAreListedByProviderThenByGroupInTheirOwnOrder() {
        val snapshot = MuxSnapshot(
            live = true,
            providers = listOf(provider("herdr-core:default", "Herdr"), provider("idle", "Idle"), provider("broski", "Broski")),
            groups = listOf(
                MuxGroup("herdr-core:default/space:b", "herdr-core:default", "web", null, null, 1u),
                MuxGroup("herdr-core:default/tab:2", "herdr-core:default", "2", null, "herdr-core:default/space:b", 1u),
                MuxGroup("herdr-core:default/tab:1", "herdr-core:default", "1", null, "herdr-core:default/space:b", 0u),
                MuxGroup("herdr-core:default/space:a", "herdr-core:default", "api", null, null, 0u),
            ),
            terminals = listOf(
                terminal("broski/1", "broski", null),
                terminal("herdr-core:default/t2", "herdr-core:default", "herdr-core:default/tab:2"),
                terminal("herdr-core:default/t1", "herdr-core:default", "herdr-core:default/tab:1"),
                terminal("herdr-core:default/t0", "herdr-core:default", "herdr-core:default/space:a"),
                terminal("herdr-core:default/loose", "herdr-core:default", null),
                terminal("broski/closing", "broski", null, undoUntilMs = 1u),
            ),
            previews = emptyList(),
        )
        val listed = providerTerminals(snapshot)
        assertEquals("a provider with no terminal is not listed", listOf("Herdr", "Broski"), listed.map { it.provider.label })
        assertEquals(listOf(null, "api", "web › 1", "web › 2"), listed[0].cards.map { it.label })
        assertEquals(listOf("herdr-core:default/loose", "herdr-core:default/t0", "herdr-core:default/t1", "herdr-core:default/t2"), listed[0].cards.flatMap { card -> card.terminals.map { it.id } })
        assertEquals("a close that can still be undone hides its terminal", listOf("broski/1"), listed[1].cards.single().terminals.map { it.id })
    }

    private fun provider(id: String, label: String) = MuxProvider(
        id,
        MuxProviderKind.BROSKI,
        label,
        MuxProviderState.CONNECTED,
        null,
        true,
        MuxProviderCaps(passiveAttach = true, sizeControl = true, sizeRelease = true, automaticInput = true, atomicSend = true, undoClose = false, nativeUpload = false, status = false, groups = true, create = true, readScreen = false, clipboard = true),
    )

    private fun terminal(id: String, provider: String, group: String?, undoUntilMs: ULong? = null) =
        MuxTerminal(id, provider, group, id, null, 80u, 24u, null, null, null, null, null, undoUntilMs, null)
}

package com.muzammil.broski.feature.workspace.terminal

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.muzammil.broski.R
import com.muzammil.broski.design.GlassButton
import com.muzammil.broski.design.IosSwitch
import com.muzammil.broski.design.mono

/**
 * A long command written in peace, with the keyboard's own editing, dictation and paste, then sent
 * to the terminal as a paste and, when wanted, Return. The last ones sent wait below to go again.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TerminalComposeSheet(preferences: TerminalPreferences, onSend: (text: String, pressReturn: Boolean) -> Unit, onDismiss: () -> Unit) {
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    var text by rememberSaveable { mutableStateOf("") }
    var pressReturn by remember { mutableStateOf(preferences.composeReturns) }
    val recents = remember { preferences.recentCommands }
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = sheet) {
        Column(
            Modifier.fillMaxWidth().imePadding().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Text(stringResource(R.string.terminal_compose), style = MaterialTheme.typography.titleMedium, modifier = Modifier.align(Alignment.CenterHorizontally))
            OutlinedTextField(
                value = text,
                onValueChange = { text = it },
                placeholder = { Text(stringResource(R.string.terminal_compose_placeholder), style = MaterialTheme.typography.bodyLarge.mono()) },
                textStyle = MaterialTheme.typography.bodyLarge.mono(),
                minLines = 3,
                maxLines = 12,
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false),
                modifier = Modifier.fillMaxWidth().focusRequester(focus),
            )
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(stringResource(R.string.terminal_compose_return), style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f))
                IosSwitch(pressReturn) {
                    pressReturn = it
                    preferences.setComposeReturns(it)
                }
            }
            Text(stringResource(R.string.terminal_compose_footer), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            GlassButton(
                stringResource(R.string.terminal_compose_send),
                onClick = {
                    preferences.remember(text)
                    onSend(text, pressReturn)
                },
                prominent = true,
                enabled = text.isNotEmpty(),
            )
            if (recents.isNotEmpty()) {
                Text(stringResource(R.string.terminal_compose_recent), style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                recents.forEach { recent ->
                    Text(
                        recent,
                        style = MaterialTheme.typography.bodyMedium.mono(),
                        maxLines = 2,
                        overflow = TextOverflow.MiddleEllipsis,
                        modifier = Modifier.fillMaxWidth().heightIn(min = 40.dp).clickable { text = recent }.padding(vertical = 8.dp),
                    )
                }
            }
        }
    }
}

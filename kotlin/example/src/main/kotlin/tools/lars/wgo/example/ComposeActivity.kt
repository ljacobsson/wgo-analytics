package tools.lars.wgo.example

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import tools.lars.wgo.sdk.compose.wgoMask
import tools.lars.wgo.sdk.compose.wgoTrack

/** Compose: taps are found through the semantics tree, with no changes to the composables. */
class ComposeActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            MaterialTheme {
                Surface {
                    Column(
                        Modifier.safeDrawingPadding().padding(24.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        var query by remember { mutableStateOf("") }
                        var agreed by remember { mutableStateOf(false) }
                        // reported as Button#buy "Buy"
                        Button(onClick = {}, modifier = Modifier.fillMaxWidth().testTag("buy")) { Text("Buy") }
                        // reported as newsletter
                        OutlinedButton(onClick = {}, modifier = Modifier.fillMaxWidth().wgoTrack("newsletter")) { Text("Subscribe") }
                        // reports its label, never the query
                        OutlinedTextField(query, { query = it }, label = { Text("Search") }, modifier = Modifier.fillMaxWidth())
                        Row(
                            Modifier.fillMaxWidth().clickable { agreed = !agreed }.padding(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Checkbox(agreed, null)
                            Text("I agree to the terms")
                        }
                        Text("Grace Hopper", Modifier.fillMaxWidth().wgoMask().clickable {}.padding(8.dp))
                    }
                }
            }
        }
    }
}

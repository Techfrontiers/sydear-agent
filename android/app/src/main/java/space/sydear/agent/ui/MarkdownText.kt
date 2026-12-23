package space.sydear.agent.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.ClickableText
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import space.sydear.agent.agent.MarkdownParser
import space.sydear.agent.agent.MdBlock

fun openExternalUrl(context: Context, url: String) {
    val uri = Uri.parse(url)
    try {
        CustomTabsIntent.Builder().build().launchUrl(context, uri)
    } catch (_: Exception) {
        context.startActivity(Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }
}

@Composable
fun MarkdownText(text: String, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    Column(modifier) {
        MarkdownParser.parse(text).forEach { block ->
            when (block) {
                is MdBlock.Heading -> Text(
                    block.text,
                    fontWeight = FontWeight.Bold,
                    fontSize = when (block.level) { 1 -> 22.sp; 2 -> 19.sp; else -> 17.sp },
                    modifier = Modifier.padding(vertical = 4.dp),
                )
                is MdBlock.Paragraph -> InlineMarkdown(block.text, context)
                is MdBlock.Bullet -> block.items.forEach { InlineMarkdown("• $it", context) }
                is MdBlock.Numbered -> block.items.forEachIndexed { i, item -> InlineMarkdown("${i + 1}. $item", context) }
                is MdBlock.Code -> CodeBlock(block.code, context)
            }
        }
    }
}

@Composable
private fun CodeBlock(code: String, context: Context) {
    Column(
        Modifier
            .fillMaxWidth()
            .padding(vertical = 6.dp)
            .background(Color(0xFF010409), RoundedCornerShape(10.dp))
            .padding(10.dp),
    ) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text("โค้ด", color = TextMuted, modifier = Modifier.weight(1f), fontSize = 12.sp)
            TextButton(onClick = {
                val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                cm.setPrimaryClip(ClipData.newPlainText("code", code))
            }) { Text("คัดลอก") }
        }
        Text(code, fontFamily = FontFamily.Monospace, fontSize = 13.sp, color = TextPrimary)
    }
}

@Composable
private fun InlineMarkdown(text: String, context: Context) {
    val annotated = buildAnnotatedString {
        var i = 0
        val src = text
        while (i < src.length) {
            when {
                src.startsWith("**", i) -> {
                    val end = src.indexOf("**", i + 2)
                    if (end > i) {
                        withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { append(src.substring(i + 2, end)) }
                        i = end + 2
                    } else { append(src[i]); i++ }
                }
                src.startsWith("`", i) -> {
                    val end = src.indexOf('`', i + 1)
                    if (end > i) {
                        withStyle(SpanStyle(fontFamily = FontFamily.Monospace, background = Color(0xFF21262D))) {
                            append(src.substring(i + 1, end))
                        }
                        i = end + 1
                    } else { append(src[i]); i++ }
                }
                src.startsWith("http://", i) || src.startsWith("https://", i) -> {
                    val match = Regex("""https?://[^\s)]+""").find(src.substring(i))
                    if (match != null && match.range.first == 0) {
                        val url = match.value.trimEnd('.', ',', ';')
                        pushStringAnnotation("url", url)
                        withStyle(SpanStyle(color = AccentSoft, textDecoration = TextDecoration.Underline)) { append(url) }
                        pop()
                        i += url.length
                    } else { append(src[i]); i++ }
                }
                else -> { append(src[i]); i++ }
            }
        }
    }
    ClickableText(
        text = annotated,
        style = MaterialTheme.typography.bodyLarge.copy(color = TextPrimary),
        modifier = Modifier.padding(vertical = 2.dp),
        onClick = { offset ->
            annotated.getStringAnnotations("url", offset, offset).firstOrNull()?.let {
                openExternalUrl(context, it.item)
            }
        },
    )
}

# DeepSeek

How Nexus AI Chat Importer handles DeepSeek exports, and what is specific to
this provider. The shared import workflow is in
[Importing conversations](../importing.md).

## Get your export

Request a data export from your account settings on
[chat.deepseek.com](https://chat.deepseek.com). For where the option currently
sits, see DeepSeek's own help. Import the `.zip` as downloaded. Do not extract
it or select a file inside it.

## Recognised archive layout

A `.zip` containing a `chat_session_index.json` file, and next to it a
`chat_sessions/` folder that holds one `.json` file per conversation. Files you
uploaded sit in a `<conversation id>_files/` folder beside that conversation's
file. The export's account file (`user.json`) is not read.

The plugin finds these files whether they are at the root of the archive or
inside a single folder, such as `deepseek_data-<date>/`.

## Conversations

- The note title is the one DeepSeek gave the conversation. The note links back
  to the conversation on `chat.deepseek.com/a/chat/s/<id>`.
- When you edited a question or regenerated an answer, DeepSeek keeps every
  version as a branch. The note holds **the branch you last saw**, as the
  ChatGPT importer does. The other versions are not imported.
- With **DeepThink** on, the model's reasoning is shown above its answer in a
  collapsed *Thinking* callout.
- After a **web search**, the pages DeepSeek opened or found are listed below the
  answer in a collapsed *Sources* callout, up to 15, each linking to the page.
- An answer with no text is left out. This covers *The server is busy* notices,
  interrupted answers and lone warning banners. A conversation made only of such
  messages is not imported, and the [report](../reports.md#reading-the-summary)
  counts it as *Ignored — no messages*.
- The "AI-generated, for reference only" notice DeepSeek adds under some answers
  is not imported.

Notes go to `<Conversation folder>/deepseek/<YYYY>/<MM>/`.

## Attachments

- **Images you uploaded** are extracted from the export and embedded in your
  message. They are named after the conversation, the file id and the original
  name (`deepseek_<conversation>_<file>_<name>.png`).
- **Documents you uploaded** are not in the export: DeepSeek keeps only the
  text it read from them, and the export carries neither. They are listed on
  your message as *Attachment not provided by export*, with a link to the
  conversation.

See [Attachments](../attachments.md) for how saved files are stored and linked.

More detail on the export structure and on how the plugin reads it:
[architecture / DeepSeek export format](../../architecture/providers/deepseek-export-format.md).

## Provider-specific troubleshooting

- The archive is not recognised: check it contains `chat_session_index.json`
  and the `chat_sessions/` folder. A partially extracted or re-packed archive
  may have lost one of them. An archive re-compressed in the macOS Finder is
  fine: the hidden `__MACOSX` entries it adds are ignored.
- A message you remember is missing: it may sit on a branch you did not view
  last (an edited question or a regenerated answer). Open the conversation from
  the note's link to see every version.

## Related

- [Importing conversations](../importing.md): the shared workflow, modes,
  updates, and rebuilds
- [Attachments](../attachments.md) · [What gets created](../output.md) ·
  [Import reports](../reports.md) · [Troubleshooting](../troubleshooting.md)

# DeepSeek export format

Maintainer reference for the DeepSeek data export the importer consumes.
DeepSeek publishes no format spec, so this is observation from one real
contributor export (`export_format_version` 3: 114 conversations, 1,965
messages, 11 exported files) plus the types the adapter relies on. It can change
without notice, and a single archive is thin evidence. Treat the counts below as
what was seen, not as guarantees.

Companion: the user-facing page is
[docs/user/providers/deepseek.md](../../user/providers/deepseek.md).

## Archive layout

| Entry | Role |
|---|---|
| `manifest.json` | `{"export_format_version": 3}`; not read |
| `user.json` | account data (`user_id`, `email`, `mobile`, `oauth_profiles`); never read |
| `chat_session_index.json` | array of `{id, title, pinned, message_count, inserted_at, updated_at}`; used for recognition only |
| `chat_sessions/<session id>.json` | one conversation per file |
| `chat_sessions/<session id>_files/<file id>_<original name>` | uploaded files, when exported |

The observed export was extracted from a folder named `deepseek_data-<date>`.
Recognition does not depend on whether the archive wraps the files in such a
folder.

## Recognition

Classification is in
[`zip-content-reader.ts`](../../../src/utils/zip-content-reader.ts)
(`findDeepSeekSessionFiles`): an archive is DeepSeek when any entry's base name
is `chat_session_index.json`. Its sessions are then every entry matching
`…chat_sessions/<name>.json`, at any depth, except archive noise (`__MACOSX/`,
AppleDouble `._` files) that a Finder re-zip adds. DeepSeek is checked first: the
export holds no `conversations.json`, so it cannot be mistaken for ChatGPT or
Claude, but the explicit order keeps it that way.

Each session file is read whole (`readText()` + `JSON.parse`). The largest
observed file was about 0.5 MB, so no streaming parser is needed.

## Data shape

Types: [`deepseek-types.ts`](../../../src/providers/deepseek/deepseek-types.ts).

```
{ id, title, pinned, current_message_id, inserted_at, updated_at,
  messages: [ { id, parent_id, role, status, thinking_enabled, search_enabled,
                accumulated_token_usage, inserted_at,
                fragments: [ { type, … } ] } ] }
```

- Ids: the session `id` is a UUID. Message `id`s are **integers, unique only
  within their session**, so the importer writes `<session id>-<message id>` as
  the note UID.
- Times are ISO 8601 UTC strings with milliseconds.
- `role` is `USER` or `ASSISTANT`. No model name is exported.
- `status` seen: `FINISHED` (1,927), `TIMEOUT` (22), `INCOMPLETE` (13),
  `CONTEXT_LENGTH_EXCEEDED` (3).

### Message tree

`parent_id` is `null` for exactly one root per session. Messages form a tree:
9 of 114 sessions had a parent with more than one child (edited questions,
regenerated answers). `current_message_id` was the last message of the array in
every observed session, and is the leaf of the branch the user last saw. The
converter walks from it up to the root (`activeBranch`), as the ChatGPT adapter
follows `current_node`. When the pointer is missing it falls back to the last
message's ancestry.

### Fragments

Content lives in `fragments`, in display order. Observed types and how the
converter treats them:

| Role | Type | Count | Fields | Treatment |
|---|---|---|---|---|
| USER | `REQUEST` | 974 | `content` | message text |
| USER | `FILE` | 9 | `files[]` | attachments (below) |
| ASSISTANT | `RESPONSE` | 963 | `content` | answer text |
| ASSISTANT | `THINK` | 80 | `content`, `elapsed_secs` | collapsed *Thinking* callout above the answer |
| ASSISTANT | `TOOL_SEARCH` | 156 | `queries`, `results[]`, `status`, `stage_id?` | `results[].url/title` feed the *Sources* callout |
| ASSISTANT | `TOOL_OPEN` | 57 | `url`, `title`, `snippet`, `site_name`, `published_at`, `site_icon`, `status`, `stage_id` | opened pages, listed first in *Sources* |
| ASSISTANT | `TEMPLATE_RESPONSE` | 22 | `content` | dropped ("The server is busy…") |
| ASSISTANT | `CONTENT_RISK` | 5 | `content`, `style` | dropped ("AI-generated, for reference only") |

With DeepThink and search on, `THINK` and tool fragments interleave
(`THINK > TOOL_SEARCH* > THINK > TOOL_OPEN* > THINK > RESPONSE`). The converter
joins all `THINK` text into one callout and all `RESPONSE` text into the answer.
Sources are de-duplicated by URL and capped at 15 (`MAX_SOURCES`). Both
callouts can be switched off with `INCLUDE_THINKING` / `INCLUDE_SOURCES` in
[`deepseek-converter.ts`](../../../src/providers/deepseek/deepseek-converter.ts).

An assistant message with no `RESPONSE` text is dropped. Seen: 22 `TIMEOUT`
templates, 3 `INCOMPLETE` with no fragments, and 2 `FINISHED` with no answer
(one empty, one holding only a search).
The `[n]` citation markers DeepSeek sometimes leaves in search answers (8
occurrences) are kept as written: nothing in the fragments maps a number to a
source.

### Files

```
{ id, file_name, file_size, token_usage, inserted_at,
  export_path, is_image, width, height }
```

- `export_path` is relative to the export root
  (`chat_sessions/<session id>_files/<file id>_<file_name>`) and was present for
  every image (11 of 11).
- For documents (`is_image: false`; one Markdown file was seen) it is `null`:
  DeepSeek keeps only the extracted text, and that text is not in the export
  either. The extractor marks these `not_in_export` with the same placeholder
  Claude uses (*Attachment not provided by export* and a link to the
  conversation).
- The same original name can appear twice in one message with different `id`s,
  so written files carry the file id
  (`deepseek_<session 8>_<file id 8>_<file_name>`).

[`deepseek-attachment-extractor.ts`](../../../src/providers/deepseek/deepseek-attachment-extractor.ts)
maps each `export_path` to the ZIP entry by its `chat_sessions/…` suffix, which
tolerates a wrapping folder.

## Updates and identity

- Conversation identity is the session UUID. The chat URL is
  `https://chat.deepseek.com/a/chat/s/<id>` (`PROVIDER_URLS.DEEPSEEK`).
- `update_time` is the later of `updated_at` and the newest imported message.
- New messages are found by UID, like every id-based provider. A regenerated
  answer on a new branch has a new integer id and is appended on the next
  import.

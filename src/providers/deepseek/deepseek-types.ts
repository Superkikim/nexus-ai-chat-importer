// SPDX-License-Identifier: GPL-3.0-or-later
//
// DeepSeek data export (export_format_version 3), as observed:
//
//   manifest.json                     {"export_format_version": 3}
//   user.json                         account data, never read
//   chat_session_index.json           [{id, title, pinned, message_count, inserted_at, updated_at}]
//   chat_sessions/<uuid>.json         one session per file (DeepSeekSession)
//   chat_sessions/<uuid>_files/<fileId>_<name>   uploaded files, when exported
//
// Messages form a tree (edits and regenerations branch from a parent);
// `current_message_id` is the leaf of the branch the user last saw.

export type DeepSeekRole = "USER" | "ASSISTANT";

export interface DeepSeekFile {
    id: string;
    file_name: string;
    file_size?: number;
    inserted_at?: string;
    /** Path inside the export, relative to its root; null when not exported. */
    export_path: string | null;
    is_image?: boolean;
    width?: number | null;
    height?: number | null;
}

export interface DeepSeekSearchResult {
    url: string;
    title?: string;
    snippet?: string;
    site_name?: string | null;
    published_at?: number | string | null;
}

export type DeepSeekFragment =
    | { type: "REQUEST"; content: string }
    | { type: "RESPONSE"; content: string }
    | { type: "THINK"; content: string; elapsed_secs?: number }
    | { type: "TEMPLATE_RESPONSE"; content: string }
    | { type: "CONTENT_RISK"; content: string; style?: string }
    | { type: "FILE"; files: DeepSeekFile[] }
    | {
          type: "TOOL_SEARCH";
          queries?: unknown[];
          results?: DeepSeekSearchResult[];
          status?: string;
          stage_id?: number;
      }
    | ({
          type: "TOOL_OPEN";
          status?: string;
          stage_id?: number;
      } & DeepSeekSearchResult)
    | { type: string; [key: string]: unknown };

export interface DeepSeekMessage {
    id: number;
    parent_id: number | null;
    role: DeepSeekRole;
    status: string;
    thinking_enabled?: boolean;
    search_enabled?: boolean;
    inserted_at: string;
    fragments: DeepSeekFragment[];
}

export interface DeepSeekSession {
    id: string;
    title: string;
    pinned?: boolean;
    current_message_id: number | null;
    inserted_at: string;
    updated_at: string;
    messages: DeepSeekMessage[];
}

export function isDeepSeekSession(value: unknown): value is DeepSeekSession {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        return false;
    }
    const v = value as Record<string, unknown>;
    return (
        typeof v.id === "string" &&
        typeof v.inserted_at === "string" &&
        "current_message_id" in v &&
        Array.isArray(v.messages) &&
        (v.messages.length === 0 ||
            (typeof v.messages[0] === "object" &&
                v.messages[0] !== null &&
                Array.isArray(
                    (v.messages[0] as Record<string, unknown>).fragments
                )))
    );
}

// SPDX-License-Identifier: GPL-3.0-or-later

import {
    StandardAttachment,
    StandardConversation,
    StandardMessage,
} from "../../types/standard";
import { renderCollapsedCallout } from "../../utils/collapsed-callout";
import {
    DeepSeekFile,
    DeepSeekMessage,
    DeepSeekSearchResult,
    DeepSeekSession,
} from "./deepseek-types";

/** Render the model's reasoning as a folded callout above the answer. */
export const INCLUDE_THINKING = true;

/** Render the web pages a search answer drew on as a folded source list. */
export const INCLUDE_SOURCES = true;

const MAX_SOURCES = 15;

export function toUnixSeconds(iso: string | undefined | null): number {
    if (!iso) return 0;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

export function deepSeekMessageId(sessionId: string, messageId: number) {
    return `${sessionId}-${messageId}`;
}

/**
 * The branch the user last saw: from `current_message_id` up to the root.
 * Edited questions and regenerated answers on other branches are dropped,
 * the same way the ChatGPT importer follows `current_node`.
 */
export function activeBranch(session: DeepSeekSession): DeepSeekMessage[] {
    const byId = new Map(session.messages.map((m) => [m.id, m]));
    const leaf =
        session.current_message_id != null
            ? byId.get(session.current_message_id)
            : undefined;

    if (!leaf) {
        // No usable pointer: fall back to the newest message's ancestry.
        const last = session.messages[session.messages.length - 1];
        if (!last) return [];
        return walkUp(last, byId);
    }
    return walkUp(leaf, byId);
}

function walkUp(
    leaf: DeepSeekMessage,
    byId: Map<number, DeepSeekMessage>
): DeepSeekMessage[] {
    const chain: DeepSeekMessage[] = [];
    const seen = new Set<number>();
    let node: DeepSeekMessage | undefined = leaf;
    while (node && !seen.has(node.id)) {
        seen.add(node.id);
        chain.push(node);
        node = node.parent_id != null ? byId.get(node.parent_id) : undefined;
    }
    return chain.reverse();
}

function textOf(fragment: unknown): string {
    const content = (fragment as { content?: unknown }).content;
    return typeof content === "string" ? content : "";
}

function convertUserMessage(
    sessionId: string,
    message: DeepSeekMessage
): StandardMessage | null {
    const text = message.fragments
        .filter((f) => f.type === "REQUEST")
        .map(textOf)
        .join("\n\n")
        .trim();

    const files = message.fragments
        .filter((f) => f.type === "FILE")
        .flatMap((f) => (f as { files?: DeepSeekFile[] }).files ?? [])
        .map(toAttachment);

    if (!text && files.length === 0) return null;

    return {
        id: deepSeekMessageId(sessionId, message.id),
        role: "user",
        content: text,
        timestamp: toUnixSeconds(message.inserted_at),
        attachments: files.length > 0 ? files : undefined,
    };
}

function toAttachment(file: DeepSeekFile): StandardAttachment {
    return {
        fileName: file.file_name,
        fileSize: file.file_size,
        fileType: file.is_image ? guessImageMime(file.file_name) : undefined,
        fileId: file.export_path ?? undefined,
        attachmentType: "file",
        providerMetadata: {
            deepseekFileId: file.id,
            exportPath: file.export_path,
            isImage: file.is_image === true,
        },
    };
}

function guessImageMime(name: string): string | undefined {
    const ext = name.split(".").pop()?.toLowerCase();
    switch (ext) {
        case "jpg":
        case "jpeg":
            return "image/jpeg";
        case "png":
            return "image/png";
        case "webp":
            return "image/webp";
        case "gif":
            return "image/gif";
        case "heic":
            return "image/heic";
        default:
            return undefined;
    }
}

function convertAssistantMessage(
    sessionId: string,
    message: DeepSeekMessage
): StandardMessage | null {
    const answer = message.fragments
        .filter((f) => f.type === "RESPONSE")
        .map(textOf)
        .join("\n\n")
        .trim();

    // Messages without a real answer — "The server is busy" templates,
    // aborted generations, warning banners alone — are left out, as the
    // ChatGPT importer leaves out empty and system messages.
    if (!answer) return null;

    const parts: string[] = [];

    if (INCLUDE_THINKING) {
        const thinking = message.fragments
            .filter((f) => f.type === "THINK")
            .map(textOf)
            .map((t) => t.trim())
            .filter(Boolean)
            .join("\n\n");
        if (thinking) {
            parts.push(renderCollapsedCallout("quote", "Thinking", thinking));
        }
    }

    parts.push(answer);

    if (INCLUDE_SOURCES) {
        const sources = collectSources(message);
        if (sources.length > 0) {
            const list = sources
                .map((s) => `- [${escapeLinkText(s.title || s.url)}](${s.url})`)
                .join("\n");
            parts.push(
                renderCollapsedCallout(
                    "info",
                    `Sources (${sources.length})`,
                    list
                )
            );
        }
    }

    return {
        id: deepSeekMessageId(sessionId, message.id),
        role: "assistant",
        content: parts.join("\n\n"),
        timestamp: toUnixSeconds(message.inserted_at),
    };
}

/** Pages DeepSeek opened first, then search hits, without duplicates. */
function collectSources(message: DeepSeekMessage): DeepSeekSearchResult[] {
    const opened: DeepSeekSearchResult[] = [];
    const searched: DeepSeekSearchResult[] = [];
    for (const f of message.fragments) {
        if (f.type === "TOOL_OPEN") {
            const r = f as DeepSeekSearchResult;
            if (r.url) opened.push(r);
        } else if (f.type === "TOOL_SEARCH") {
            const results = (f as { results?: DeepSeekSearchResult[] }).results;
            if (Array.isArray(results)) {
                searched.push(...results.filter((r) => r && r.url));
            }
        }
    }

    const seen = new Set<string>();
    const out: DeepSeekSearchResult[] = [];
    for (const r of [...opened, ...searched]) {
        if (seen.has(r.url)) continue;
        seen.add(r.url);
        out.push(r);
        if (out.length >= MAX_SOURCES) break;
    }
    return out;
}

function escapeLinkText(text: string): string {
    return text
        .replace(/[[\]]/g, (c) => `\\${c}`)
        .replace(/\s+/g, " ")
        .trim();
}

export function convertDeepSeekMessages(
    session: DeepSeekSession
): StandardMessage[] {
    const out: StandardMessage[] = [];
    for (const message of activeBranch(session)) {
        const converted =
            message.role === "USER"
                ? convertUserMessage(session.id, message)
                : message.role === "ASSISTANT"
                ? convertAssistantMessage(session.id, message)
                : null;
        if (converted) out.push(converted);
    }
    return out;
}

export function deriveDeepSeekTitle(session: DeepSeekSession): string {
    const title = (session.title || "").trim();
    if (title) return title;
    const firstQuestion = activeBranch(session)
        .find((m) => m.role === "USER")
        ?.fragments.filter((f) => f.type === "REQUEST")
        .map(textOf)
        .join(" ")
        .trim();
    if (firstQuestion) {
        return firstQuestion.length > 50
            ? `${firstQuestion.slice(0, 50).trim()}…`
            : firstQuestion;
    }
    return "Untitled";
}

export function convertDeepSeekSession(
    session: DeepSeekSession
): StandardConversation {
    const messages = convertDeepSeekMessages(session);
    const createTime = toUnixSeconds(session.inserted_at);
    const lastMessageTime = messages.reduce(
        (max, m) => Math.max(max, m.timestamp),
        0
    );
    return {
        id: session.id,
        title: deriveDeepSeekTitle(session),
        provider: "deepseek",
        createTime,
        updateTime: Math.max(
            toUnixSeconds(session.updated_at),
            lastMessageTime,
            createTime
        ),
        messages,
        metadata: { pinned: session.pinned === true },
    };
}

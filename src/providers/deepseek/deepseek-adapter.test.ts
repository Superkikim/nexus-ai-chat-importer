// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it, vi } from "vitest";

vi.mock("../../utils/zip-loader", () => ({
    writeZipEntryToVault: vi.fn(async (_entry, resolveTarget) => {
        const targetPath = await resolveTarget(
            { detectedExtension: "png", detectedMimeType: "image/png" },
            new Uint8Array([1, 2, 3])
        );
        return { targetPath, byteLength: 3, detectedMimeType: "image/png" };
    }),
}));
vi.mock("../../utils", async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    ensureFolderExists: vi.fn(async () => ({ success: true })),
}));
vi.mock("../../utils/attachment-target", () => ({
    resolveAttachmentTarget: vi.fn(async (_a, path) => path),
}));

import { DeepSeekAdapter } from "./deepseek-adapter";
import { classifyArchiveEntries } from "../../utils/zip-content-reader";
import { DeepSeekSession } from "./deepseek-types";

const SID = "11111111-2222-3333-4444-555555555555";

function session(): DeepSeekSession {
    return {
        id: SID,
        title: "Example chat",
        pinned: false,
        current_message_id: 5,
        inserted_at: "2025-01-01T10:00:00.000Z",
        updated_at: "2025-01-01T10:05:00.000Z",
        messages: [
            {
                id: 1,
                parent_id: null,
                role: "USER",
                status: "FINISHED",
                inserted_at: "2025-01-01T10:00:01.000Z",
                fragments: [
                    {
                        type: "FILE",
                        files: [
                            {
                                id: "aaaaaaaa-0000-0000-0000-000000000000",
                                file_name: "photo.png",
                                export_path: `chat_sessions/${SID}_files/aaaaaaaa-0000-0000-0000-000000000000_photo.png`,
                                is_image: true,
                            },
                            {
                                id: "bbbbbbbb-0000-0000-0000-000000000000",
                                file_name: "notes.md",
                                export_path: null,
                                is_image: false,
                            },
                        ],
                    },
                    { type: "REQUEST", content: "What is in the picture?" },
                ],
            },
            {
                // abandoned regeneration
                id: 2,
                parent_id: 1,
                role: "ASSISTANT",
                status: "FINISHED",
                inserted_at: "2025-01-01T10:00:02.000Z",
                fragments: [{ type: "RESPONSE", content: "Old answer" }],
            },
            {
                id: 3,
                parent_id: 1,
                role: "ASSISTANT",
                status: "FINISHED",
                inserted_at: "2025-01-01T10:00:03.000Z",
                fragments: [
                    { type: "THINK", content: "Let me look.", elapsed_secs: 2 },
                    {
                        type: "TOOL_SEARCH",
                        queries: [],
                        status: "FINISHED",
                        results: [
                            { url: "https://example.com/a", title: "Page [A]" },
                            {
                                url: "https://example.com/a",
                                title: "Duplicate",
                            },
                        ],
                    },
                    { type: "RESPONSE", content: "A cat." },
                    {
                        type: "CONTENT_RISK",
                        content: "AI-generated",
                        style: "WARNING",
                    },
                ],
            },
            {
                id: 4,
                parent_id: 3,
                role: "USER",
                status: "FINISHED",
                inserted_at: "2025-01-01T10:04:00.000Z",
                fragments: [{ type: "REQUEST", content: "Thanks" }],
            },
            {
                id: 5,
                parent_id: 4,
                role: "ASSISTANT",
                status: "TIMEOUT",
                inserted_at: "2025-01-01T10:04:01.000Z",
                fragments: [
                    {
                        type: "TEMPLATE_RESPONSE",
                        content: "The server is busy.",
                    },
                ],
            },
        ],
    };
}

describe("DeepSeekAdapter", () => {
    const plugin = {
        logger: { error() {}, warn() {}, info() {}, debug() {} },
        settings: { attachmentFolder: "Attachments" },
        app: { vault: { adapter: {} } },
    } as never;
    const adapter = new DeepSeekAdapter(plugin);

    it("classifies the export, wrapped in a folder or not", () => {
        const names = [
            "manifest.json",
            "user.json",
            "chat_session_index.json",
            `chat_sessions/${SID}.json`,
        ];
        expect(classifyArchiveEntries(names).provider).toBe("deepseek");
        expect(
            classifyArchiveEntries(
                names.map((n) => `deepseek_data-2025-01-01/${n}`)
            ).provider
        ).toBe("deepseek");
    });

    it("follows the active branch and drops busy templates", () => {
        const conv = adapter.convertChat(session());
        expect(conv.provider).toBe("deepseek");
        expect(conv.messages.map((m) => m.id)).toEqual([
            `${SID}-1`,
            `${SID}-3`,
            `${SID}-4`,
        ]);
        expect(conv.messages.map((m) => m.content).join("\n")).not.toContain(
            "Old answer"
        );
        expect(conv.messages.map((m) => m.content).join("\n")).not.toContain(
            "server is busy"
        );
    });

    it("renders thinking and deduplicated sources around the answer", () => {
        const answer = adapter.convertChat(session()).messages[1].content;
        expect(answer).toMatch(
            /^>\[!quote\]- \*\*Thinking\*\*\n> Let me look\./
        );
        expect(answer).toContain("A cat.");
        expect(answer).toContain(">[!info]- **Sources (1)**");
        expect(answer).toContain("[Page \\[A\\]](https://example.com/a)");
        expect(answer).not.toContain("AI-generated");
    });

    it("counts only new messages", () => {
        expect(
            adapter
                .getNewMessages(session(), [`${SID}-1`, `${SID}-3`])
                .map((m) => m.id)
        ).toEqual([`${SID}-4`]);
    });

    it("extracts exported images and marks documents as not exported", async () => {
        const conv = adapter.convertChat(session());
        const zip = {
            listEntries: async () => [
                {
                    path: `wrap/chat_sessions/${SID}_files/aaaaaaaa-0000-0000-0000-000000000000_photo.png`,
                    size: 3,
                },
            ],
            get: (p: string) => (p.startsWith("wrap/") ? {} : undefined),
        } as never;
        const [user] = await adapter.processMessageAttachments(
            conv.messages.slice(0, 1),
            SID,
            zip
        );
        const [img, doc] = user.attachments!;
        expect(img.status?.found).toBe(true);
        expect(img.url).toBe(
            "Attachments/deepseek/images/deepseek_11111111_aaaaaaaa_photo.png"
        );
        expect(doc.status).toMatchObject({
            found: false,
            reason: "not_in_export",
        });
    });

    it("falls back to the newest message when the branch pointer is missing", () => {
        const s = { ...session(), current_message_id: 999 };
        expect(adapter.convertChat(s).messages.map((m) => m.id)).toEqual([
            `${SID}-1`,
            `${SID}-3`,
            `${SID}-4`,
        ]);
    });

    it("titles an untitled session with its first question", () => {
        expect(adapter.getTitle({ ...session(), title: "" })).toBe(
            "What is in the picture?"
        );
    });

    it("excludes a session with no message to import", () => {
        const s = {
            ...session(),
            messages: session().messages.slice(4),
            current_message_id: 5,
        };
        expect(adapter.getExclusionReason(s)).toBe("no messages");
    });
});

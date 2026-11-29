import { describe, expect, it } from "vitest";
import {
    classifyArchiveEntries,
    extractConversationsStream,
    extractRawConversations,
    resolveArchiveClassification,
} from "./zip-content-reader";
import { ZipArchiveReader, ZipEntryHandle, ZipEntryMeta } from "./zip-loader";

class MemoryZipEntry implements ZipEntryHandle {
    readonly name: string;

    constructor(name: string, private text: string) {
        this.name = name;
    }

    async readText(): Promise<string> {
        return this.text;
    }

    async readBytes(): Promise<Uint8Array> {
        return new TextEncoder().encode(this.text);
    }

    async *readTextChunks(): AsyncGenerator<string> {
        yield this.text;
    }
}

class MemoryZipReader implements ZipArchiveReader {
    constructor(private files: Record<string, string>) {}

    async listEntries(): Promise<ZipEntryMeta[]> {
        return Object.entries(this.files).map(([path, content]) => ({
            path,
            size: content.length,
        }));
    }

    has(name: string): boolean {
        return Object.prototype.hasOwnProperty.call(this.files, name);
    }

    get(name: string): ZipEntryHandle | null {
        const content = this.files[name];
        return content === undefined ? null : new MemoryZipEntry(name, content);
    }
}

describe("zip-content-reader", () => {
    describe("DeepSeek", () => {
        const session = (id: string) =>
            JSON.stringify({
                id,
                title: "t",
                current_message_id: null,
                inserted_at: "2025-01-01T00:00:00.000Z",
                updated_at: "2025-01-01T00:00:00.000Z",
                messages: [],
            });
        const archive = (prefix: string) => ({
            [`${prefix}manifest.json`]: '{"export_format_version":3}',
            [`${prefix}user.json`]: "{}",
            [`${prefix}chat_session_index.json`]: "[]",
            [`${prefix}chat_sessions/s-2.json`]: session("s-2"),
            [`${prefix}chat_sessions/s-1.json`]: session("s-1"),
            [`${prefix}chat_sessions/s-1_files/f_photo.png`]: "png",
        });

        it("classifies the export at the root or inside one folder", () => {
            for (const prefix of ["", "deepseek_data-2025-01-01/"]) {
                expect(
                    classifyArchiveEntries(Object.keys(archive(prefix)))
                        .provider
                ).toBe("deepseek");
            }
        });

        it("leaves other providers' classification unchanged", () => {
            expect(
                classifyArchiveEntries(["conversations.json"]).provider
            ).toBe("chatgpt");
            expect(
                classifyArchiveEntries(["conversations.json", "users.json"])
                    .provider
            ).toBe("claude");
            expect(
                classifyArchiveEntries(["chat_sessions/x.json"]).provider
            ).toBeUndefined();
        });

        it("reads one session per file, in both extraction paths, ignoring Finder noise", async () => {
            const files = {
                ...archive("deepseek_data-2025-01-01/"),
                "__MACOSX/deepseek_data-2025-01-01/chat_sessions/._s-1.json":
                    "\u0000\u0005binary",
                "deepseek_data-2025-01-01/chat_sessions/._s-2.json":
                    "\u0000\u0005binary",
            };
            const raw = await extractRawConversations(
                new MemoryZipReader(files)
            );
            expect(
                raw.conversations.map((c) => (c as { id: string }).id)
            ).toEqual(["s-1", "s-2"]);

            const streamed: string[] = [];
            for await (const c of extractConversationsStream(
                new MemoryZipReader(files)
            )) {
                streamed.push((c as { id: string }).id);
            }
            expect(streamed).toEqual(["s-1", "s-2"]);
        });
    });

    it("extracts numbered conversation files without loading attachments", async () => {
        const reader = new MemoryZipReader({
            "conversations-001.json": JSON.stringify([{ id: "c1" }]),
            "conversations-002.json": JSON.stringify([{ id: "c2" }]),
            "file-something.png": "ignored",
        });

        const result = await extractRawConversations(reader);

        expect(result.conversations).toHaveLength(2);
        expect(
            result.conversations.map((conv) => (conv as { id: string }).id)
        ).toEqual(["c1", "c2"]);
    });

    it("streams legacy conversations.json one conversation at a time", async () => {
        const reader = new MemoryZipReader({
            "conversations.json": JSON.stringify([{ id: "c1" }, { id: "c2" }]),
        });

        const ids: string[] = [];
        for await (const conversation of extractConversationsStream(reader)) {
            ids.push((conversation as { id: string }).id);
        }

        expect(ids).toEqual(["c1", "c2"]);
    });

    it("extracts Perplexity thread JSON files", async () => {
        const reader = new MemoryZipReader({
            "perplexity_selected_0001_test.json": JSON.stringify({
                metadata: { thread_id: "t1", thread_title: "Thread 1" },
                conversations: [{ uuid: "u1", query: "Q", answer: "A" }],
            }),
            "perplexity_selected_0002_test.json": JSON.stringify({
                metadata: { thread_id: "t2", thread_title: "Thread 2" },
                conversations: [{ uuid: "u2", query: "Q2", answer: "A2" }],
            }),
        });

        const result = await extractRawConversations(reader);

        expect(result.conversations).toHaveLength(2);
        expect(
            result.conversations.map(
                (conv) =>
                    (conv as { metadata: { thread_id: string } }).metadata
                        .thread_id
            )
        ).toEqual(["t1", "t2"]);
    });

    it("streams Perplexity thread JSON one file at a time", async () => {
        const reader = new MemoryZipReader({
            "perplexity_selected_0001_test.json": JSON.stringify({
                metadata: { thread_id: "t1", thread_title: "Thread 1" },
                conversations: [{ uuid: "u1", query: "Q", answer: "A" }],
            }),
            "perplexity_selected_0002_test.json": JSON.stringify({
                metadata: { thread_id: "t2", thread_title: "Thread 2" },
                conversations: [{ uuid: "u2", query: "Q2", answer: "A2" }],
            }),
        });

        const ids: string[] = [];
        for await (const conversation of extractConversationsStream(reader)) {
            ids.push(
                (conversation as { metadata: { thread_id: string } }).metadata
                    .thread_id
            );
        }

        expect(ids).toEqual(["t1", "t2"]);
    });

    it("extracts Perplexity entries[] JSON files", async () => {
        const reader = new MemoryZipReader({
            "perplexity_entries_0001.json": JSON.stringify({
                status: "success",
                thread_metadata: {
                    title: "Entries Thread",
                },
                entries: [
                    {
                        uuid: "entry-1",
                        thread_url_slug: "entries-thread-abc",
                        query_str: "Question?",
                        blocks: [
                            {
                                markdown_block: {
                                    answer: "Answer text",
                                },
                            },
                        ],
                    },
                ],
            }),
        });

        const result = await extractRawConversations(reader);

        expect(result.conversations).toHaveLength(1);
        expect(
            Array.isArray(
                (result.conversations[0] as { entries: unknown[] }).entries
            )
        ).toBe(true);
    });

    it("streams Perplexity entries[] JSON one file at a time", async () => {
        const reader = new MemoryZipReader({
            "perplexity_entries_0001.json": JSON.stringify({
                status: "success",
                entries: [
                    {
                        uuid: "entry-1",
                        thread_url_slug: "entries-thread-abc",
                        query_str: "Question?",
                        blocks: [
                            {
                                markdown_block: {
                                    answer: "Answer text",
                                },
                            },
                        ],
                    },
                ],
            }),
        });

        const streamed: any[] = [];
        for await (const conversation of extractConversationsStream(reader)) {
            streamed.push(conversation);
        }

        expect(streamed).toHaveLength(1);
        expect(Array.isArray(streamed[0].entries)).toBe(true);
    });

    it("classifies nested ZIP containers with a dedicated guidance message", () => {
        const classification = classifyArchiveEntries(
            [
                "perplexity_export_1777357714391_part1of3.zip",
                "perplexity_export_1777357714391_part2of3.zip",
                "perplexity_export_1777357714391_part3of3.zip",
            ],
            "perplexity"
        );

        expect(classification.supported).toBe(false);
        if (classification.supported) return;
        expect(classification.reason).toBe("nested-zip-container");
        expect(classification.message).toContain("Extract the outer ZIP");
    });
});

describe("resolveArchiveClassification", () => {
    const claudePayload = JSON.stringify([
        {
            uuid: "b8d77317-fbe0-469a-9286-a6809831c063",
            name: "Distinguer le scope",
            summary: "",
            created_at: "2026-08-01T10:00:00.000000+00:00",
            updated_at: "2026-08-01T10:05:00.000000+00:00",
            account: { uuid: "bcdaf9cc-43c0-4931-933d-d0f7d3f758a1" },
            chat_messages: [],
        },
    ]);

    const chatgptPayload = JSON.stringify([
        {
            conversation_id: "6a16b971-d460-83eb-bab6-87f985c39a5e",
            title: "Sample",
            create_time: 1779874163.063079,
            mapping: {},
        },
    ]);

    const claudeLegacyEntries = {
        "conversations.json": claudePayload,
        "users.json": "[]",
        "projects/6488fba7-316a-468e-b612-e1f872396d3a.json": "{}",
    };

    const chatgptEntries = {
        "chat.html": "<html></html>",
        "conversations.json": chatgptPayload,
        "user.json": "{}",
        "user_settings.json": "{}",
        "export_manifest.json": "{}",
    };

    async function classify(
        files: Record<string, string>,
        forcedProvider?: string
    ) {
        const reader = new MemoryZipReader(files);
        const entries = await reader.listEntries();
        return resolveArchiveClassification(
            reader,
            entries.map((entry) => entry.path),
            forcedProvider
        );
    }

    it("detects a Claude split export shipping conversations.json alone", async () => {
        const classification = await classify({
            "conversations.json": claudePayload,
        });

        expect(classification.supported).toBe(true);
        if (!classification.supported) return;
        expect(classification.provider).toBe("claude");
    });

    it("detects the Claude split export when Claude is forced", async () => {
        const classification = await classify(
            { "conversations.json": claudePayload },
            "claude"
        );

        expect(classification.supported).toBe(true);
        if (!classification.supported) return;
        expect(classification.provider).toBe("claude");
    });

    it("reports a mismatch when the Claude split export is imported as ChatGPT", async () => {
        const classification = await classify(
            { "conversations.json": claudePayload },
            "chatgpt"
        );

        expect(classification.supported).toBe(false);
        if (classification.supported) return;
        expect(classification.reason).toBe("provider-mismatch");
        // Detection knows what it is; the refusal says so instead of leaving
        // the user to guess which provider to try next.
        expect(classification.message).toContain("Claude");
        expect(classification.message).toContain("ChatGPT");
    });

    it("says an unrecognised archive is unrecognised, not the wrong provider", async () => {
        const classification = await classify(
            { "intercom_data/readme.txt": "not an AI export" },
            "claude"
        );

        expect(classification.supported).toBe(false);
        if (classification.supported) return;
        expect(classification.reason).toBe("unsupported-format");
        // Naming a provider here would send the user hunting for a setting
        // that cannot help: this ZIP is no export at all.
        expect(classification.message).not.toContain("Claude");
        expect(classification.message).toContain("supported export format");
    });

    it("ignores archiver noise entries when checking for a solo payload", async () => {
        const classification = await classify({
            "__MACOSX/._conversations.json": "noise",
            ".DS_Store": "noise",
            "conversations.json": claudePayload,
        });

        expect(classification.supported).toBe(true);
        if (!classification.supported) return;
        expect(classification.provider).toBe("claude");
    });

    it("keeps a hand-repacked ChatGPT conversations.json on the ChatGPT path", async () => {
        const classification = await classify({
            "conversations.json": chatgptPayload,
        });

        expect(classification.supported).toBe(true);
        if (!classification.supported) return;
        expect(classification.provider).toBe("chatgpt");
    });

    it("keeps a solo payload of unknown shape on the name-based verdict", async () => {
        const classification = await classify({
            "conversations.json": JSON.stringify({ unexpected: true }),
        });

        expect(classification.supported).toBe(true);
        if (!classification.supported) return;
        expect(classification.provider).toBe("chatgpt");
    });

    it("keeps legacy Claude exports on the Claude path", async () => {
        const classification = await classify(claudeLegacyEntries);

        expect(classification.supported).toBe(true);
        if (!classification.supported) return;
        expect(classification.provider).toBe("claude");
    });

    it("keeps full ChatGPT exports on the ChatGPT path", async () => {
        const classification = await classify(chatgptEntries);

        expect(classification.supported).toBe(true);
        if (!classification.supported) return;
        expect(classification.provider).toBe("chatgpt");
    });

    it("rejects the companion archives of a Claude split export", async () => {
        const lightMetadata = await classify({
            "users.json": "[]",
            "login_history.json": "{}",
        });
        const projects = await classify({
            "projects/6488fba7-316a-468e-b612-e1f872396d3a.json": "{}",
        });
        const memories = await classify({
            "memories/bcdaf9cc-43c0-4931-933d-d0f7d3f758a1.json": "{}",
        });

        expect(lightMetadata.supported).toBe(false);
        expect(projects.supported).toBe(false);
        expect(memories.supported).toBe(false);
    });
});

describe("Grok archives", () => {
    const GROK_PATH = "ttl/30d/export_data/u1/prod-grok-backend.json";
    const grokPayload = {
        conversations: [
            { conversation: { id: "c1" }, responses: [] },
            { conversation: { id: "c2" }, responses: [] },
        ],
        projects: [],
        tasks: [],
        media_posts: [{ id: "p1", original_prompt: "a cat" }],
    };

    function grokReader(payload: unknown = grokPayload): MemoryZipReader {
        return new MemoryZipReader({
            [GROK_PATH]: JSON.stringify(payload),
            "ttl/30d/export_data/u1/prod-mc-asset-server//a1/content": "x",
        });
    }

    function idOf(item: unknown): string {
        const record = item as {
            id?: string;
            conversation?: { id: string };
        };
        return record.conversation?.id ?? record.id ?? "";
    }

    it("is recognized by its nested backend JSON", () => {
        expect(
            classifyArchiveEntries([
                GROK_PATH,
                "ttl/30d/export_data/u1/prod-mc-billing.json",
            ])
        ).toEqual({ supported: true, provider: "grok", reason: "supported" });
    });

    it("is recognized whatever folders it sits in", () => {
        // The nesting carries a retention window that varies between exports.
        for (const path of [
            "prod-grok-backend.json",
            "ttl/7d/export_data/u1/prod-grok-backend.json",
            "ttl/90d/export_data/whatever/deeper/prod-grok-backend.json",
        ]) {
            expect(classifyArchiveEntries([path])).toEqual({
                supported: true,
                provider: "grok",
                reason: "supported",
            });
        }
    });

    it("reads the payload from a differently nested archive", async () => {
        const reader = new MemoryZipReader({
            "ttl/7d/export_data/u9/prod-grok-backend.json":
                JSON.stringify(grokPayload),
        });

        const result = await extractRawConversations(reader);

        expect(result.conversations.map(idOf)).toEqual(["c1", "c2", "p1"]);
    });

    it("is refused, by name, when another provider was expected", () => {
        const result = classifyArchiveEntries([GROK_PATH], "claude");
        expect(result.supported).toBe(false);
        expect(result.reason).toBe("provider-mismatch");
    });

    it("extracts conversations, then Imagine posts", async () => {
        const result = await extractRawConversations(grokReader());

        expect(result.conversations.map(idOf)).toEqual(["c1", "c2", "p1"]);
    });

    it("streams conversations, then Imagine posts", async () => {
        const ids: string[] = [];
        for await (const item of extractConversationsStream(grokReader())) {
            ids.push(idOf(item));
        }

        expect(ids).toEqual(["c1", "c2", "p1"]);
    });

    it("accepts a payload without Imagine posts", async () => {
        const withoutPosts = { ...grokPayload, media_posts: undefined };
        const result = await extractRawConversations(grokReader(withoutPosts));

        expect(result.conversations.map(idOf)).toEqual(["c1", "c2"]);
    });
});

describe("Perplexity data export archives", () => {
    const CONVERSATIONS_FILE = "conversations-20250301_080000-0a1b2c3d.json";
    const payload = {
        conversations: [
            { context_uuid: "ctx-1", entries: [] },
            { context_uuid: "ctx-2", entries: [] },
        ],
    };

    function officialReader(): MemoryZipReader {
        return new MemoryZipReader({
            "user-data-20250301_080000-0a1b2c3d.xlsx": "not read",
            [CONVERSATIONS_FILE]: JSON.stringify(payload),
        });
    }

    function idOf(item: unknown): string {
        return (item as { context_uuid: string }).context_uuid;
    }

    it("is recognized as Perplexity, detected or chosen", () => {
        const names = [
            "user-data-20250301_080000-0a1b2c3d.xlsx",
            CONVERSATIONS_FILE,
        ];
        const supported = {
            supported: true,
            provider: "perplexity",
            reason: "supported",
        };

        expect(classifyArchiveEntries(names)).toEqual(supported);
        expect(classifyArchiveEntries(names, "perplexity")).toEqual(supported);
    });

    it("leaves ChatGPT's numbered conversation files to ChatGPT", () => {
        expect(classifyArchiveEntries(["conversations-000.json"])).toEqual({
            supported: true,
            provider: "chatgpt",
            reason: "supported",
        });
    });

    it("extracts each conversation of the export", async () => {
        const result = await extractRawConversations(officialReader());

        expect(result.conversations.map(idOf)).toEqual(["ctx-1", "ctx-2"]);
    });

    it("streams each conversation of the export", async () => {
        const ids: string[] = [];
        for await (const item of extractConversationsStream(officialReader())) {
            ids.push(idOf(item));
        }

        expect(ids).toEqual(["ctx-1", "ctx-2"]);
    });
});

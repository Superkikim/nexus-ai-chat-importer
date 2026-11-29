import { NexusAiChatImporterError } from "../models/errors";
import { logger } from "../logger";
import { StreamingJsonArrayParser } from "./streaming-json-array-parser";
import { ZipArchiveReader, ZipEntryHandle } from "./zip-loader";
import { t } from "../i18n";

const DEFAULT_LARGE_JSON_THRESHOLD_BYTES = 32 * 1024 * 1024; // 32 MB
const DEFAULT_STREAM_YIELD_EVERY = 25;

export type SupportedArchiveProvider =
    | "chatgpt"
    | "claude"
    | "vibe"
    | "perplexity"
    | "grok"
    | "deepseek";

export type ArchiveClassification =
    | {
          supported: true;
          provider: SupportedArchiveProvider;
          reason: "supported";
          message?: string;
      }
    | {
          supported: false;
          provider?: undefined;
          reason:
              | "empty"
              | "unsupported-format"
              | "provider-mismatch"
              | "nested-zip-container";
          message?: string;
      };

/**
 * Names what the archive actually is, since detection already knows: telling
 * someone their Mistral Vibe export "does not look like a Claude export"
 * hides the one fact that lets them fix it.
 */
export function getArchiveWrongProviderMessage(
    detected: SupportedArchiveProvider,
    expected: SupportedArchiveProvider
): string {
    return t("archive_messages.wrong_provider", {
        detected: t(`archive_messages.provider_names.${detected}`),
        expected: t(`archive_messages.provider_names.${expected}`),
    });
}

export function getArchiveNestedZipMessage(
    provider?: SupportedArchiveProvider
): string {
    if (provider === "perplexity") {
        return t("archive_messages.nested_zip.perplexity");
    }

    return t("archive_messages.nested_zip.generic");
}

export function getArchiveUnsupportedFormatMessage(): string {
    return t("archive_messages.unsupported_format");
}

export function getArchiveEmptyMessage(): string {
    return t("archive_messages.empty");
}

export function findPerplexityJsonFiles(fileNames: string[]): string[] {
    return fileNames.filter((name) => {
        const lower = name.toLowerCase();
        if (!lower.endsWith(".json")) return false;
        const baseName = lower.split("/").pop() ?? lower;
        return baseName.startsWith("perplexity_");
    });
}

/**
 * Perplexity's own data export ("Export my data") ships every conversation in
 * one `conversations-<YYYYMMDD>_<HHMMSS>-<hash>.json`, next to a spreadsheet
 * of account data that is never read. The date-and-hash name keeps it apart
 * from ChatGPT's `conversations-<n>.json`.
 */
export function findPerplexityOfficialJsonFiles(fileNames: string[]): string[] {
    return fileNames.filter((name) =>
        /^conversations-\d{8}_\d{6}-[0-9a-f]+\.json$/i.test(
            name.split("/").pop() ?? name
        )
    );
}

/** Top-level array of a Perplexity data export that holds its conversations. */
const PERPLEXITY_OFFICIAL_ITEM_ARRAY = "conversations";

/**
 * Grok exports nest their single JSON payload under per-user folders
 * (`ttl/30d/export_data/<user>/prod-grok-backend.json`), so it is found by
 * base name.
 */
export function findGrokBackendJsonFiles(fileNames: string[]): string[] {
    return fileNames.filter(
        (name) =>
            (name.split("/").pop() ?? name).toLowerCase() ===
            "prod-grok-backend.json"
    );
}

/**
 * DeepSeek's export: `chat_session_index.json` beside a `chat_sessions/`
 * folder holding one JSON file per conversation. The archive may wrap it in
 * one folder, so files are found by their trailing path.
 */
export function findDeepSeekSessionFiles(fileNames: string[]): string[] {
    const hasIndex = fileNames.some(
        (name) =>
            (name.split("/").pop() ?? name).toLowerCase() ===
            "chat_session_index.json"
    );
    if (!hasIndex) return [];
    // A Finder re-zip adds `__MACOSX/…/._<id>.json` resource forks, which
    // match the pattern but are not JSON.
    return fileNames.filter(
        (name) =>
            !isArchiveNoiseEntry(name) &&
            !(name.split("/").pop() ?? name).startsWith("._") &&
            /(?:^|\/)chat_sessions\/[^/]+\.json$/i.test(name)
    );
}

/** Every DeepSeek session of the archive, one per file. */
async function* streamDeepSeekSessions(
    zip: ZipArchiveReader,
    fileNames: string[]
): AsyncGenerator<unknown> {
    for (const fileName of findDeepSeekSessionFiles(fileNames).sort()) {
        const entry = zip.get(fileName);
        if (!entry) continue;
        yield JSON.parse(await entry.readText());
    }
}

/** Top-level arrays of a Grok payload that hold importable items. */
const GROK_ITEM_ARRAYS = ["conversations", "media_posts"] as const;

function hasNestedZipContainerSignature(fileNames: string[]): boolean {
    const zipEntries = fileNames.filter((name) =>
        name.toLowerCase().endsWith(".zip")
    );
    if (zipEntries.length === 0) return false;

    const hasJsonEntries = fileNames.some((name) =>
        name.toLowerCase().endsWith(".json")
    );
    return !hasJsonEntries;
}

export function classifyArchiveEntries(
    fileNames: string[],
    forcedProvider?: string
): ArchiveClassification {
    if (fileNames.length === 0) {
        return {
            supported: false,
            reason: "empty",
            message: getArchiveEmptyMessage(),
        };
    }

    const hasConversationsJson =
        fileNames.includes("conversations.json") ||
        fileNames.some((name) => /^conversations-\d+\.json$/.test(name));
    const hasUsersJson = fileNames.includes("users.json");
    const hasMistralVibeFiles = fileNames.some((name) =>
        /^chat-[a-f0-9-]+\.json$/.test(name)
    );
    const hasPerplexityFiles =
        findPerplexityJsonFiles(fileNames).length > 0 ||
        findPerplexityOfficialJsonFiles(fileNames).length > 0;
    const hasGrokFiles = findGrokBackendJsonFiles(fileNames).length > 0;
    const hasDeepSeekFiles = findDeepSeekSessionFiles(fileNames).length > 0;
    const nestedZipContainer = hasNestedZipContainerSignature(fileNames);

    const detectedProvider: SupportedArchiveProvider | undefined =
        hasDeepSeekFiles
            ? "deepseek"
            : hasGrokFiles && !hasConversationsJson
            ? "grok"
            : hasMistralVibeFiles && !hasConversationsJson
            ? "vibe"
            : hasPerplexityFiles &&
              !hasConversationsJson &&
              !hasMistralVibeFiles
            ? "perplexity"
            : hasConversationsJson && hasUsersJson
            ? "claude"
            : hasConversationsJson
            ? "chatgpt"
            : undefined;

    if (forcedProvider) {
        const expectedProvider = forcedProvider as SupportedArchiveProvider;

        if (detectedProvider === expectedProvider) {
            return {
                supported: true,
                provider: expectedProvider,
                reason: "supported",
            };
        }

        // Three refusals, three sentences. They used to share one — "this does
        // not look like a Claude export" — which told a user holding a Vibe
        // archive nothing about what they were holding, and told a user
        // holding an unrelated ZIP to go hunting for the right provider.
        if (nestedZipContainer) {
            return {
                supported: false,
                reason: "nested-zip-container",
                message: getArchiveNestedZipMessage(expectedProvider),
            };
        }

        if (detectedProvider) {
            return {
                supported: false,
                reason: "provider-mismatch",
                message: getArchiveWrongProviderMessage(
                    detectedProvider,
                    expectedProvider
                ),
            };
        }

        return {
            supported: false,
            reason: "unsupported-format",
            message: getArchiveUnsupportedFormatMessage(),
        };
    }

    if (!detectedProvider) {
        return {
            supported: false,
            reason: nestedZipContainer
                ? "nested-zip-container"
                : "unsupported-format",
            message: nestedZipContainer
                ? getArchiveNestedZipMessage()
                : getArchiveUnsupportedFormatMessage(),
        };
    }

    return {
        supported: true,
        provider: detectedProvider,
        reason: "supported",
    };
}

const CLAUDE_SOLO_PROBE_CHARS = 64 * 1024;

function isArchiveNoiseEntry(name: string): boolean {
    if (name.endsWith("/")) return true;
    const lower = name.toLowerCase();
    return lower.startsWith("__macosx/") || lower.endsWith(".ds_store");
}

/**
 * Claude's split export ships `conversations.json` as the archive's only
 * entry (`users.json` now lives in a separate ZIP). Every earlier Claude
 * export, and every ChatGPT export, carries additional entries, so this
 * signature is unique to the new layout.
 */
export function isSoloConversationsArchive(fileNames: string[]): boolean {
    const meaningful = fileNames.filter((name) => !isArchiveNoiseEntry(name));
    return meaningful.length === 1 && meaningful[0] === "conversations.json";
}

/**
 * Structural check on the head of a `conversations.json` payload.
 *
 * Both providers store a bare top-level array, so array-ness alone proves
 * nothing; the discriminating signal is `chat_messages` (Claude) versus
 * `mapping` (ChatGPT) on the conversation objects.
 */
export function looksLikeClaudeConversationsPayload(head: string): boolean {
    if (!head.trimStart().startsWith("[")) return false;
    return head.includes('"chat_messages"') && !head.includes('"mapping"');
}

async function readEntryHead(
    entry: ZipEntryHandle,
    maxChars: number
): Promise<string> {
    if (entry.readTextChunks) {
        let head = "";
        for await (const chunk of entry.readTextChunks()) {
            head += chunk;
            if (head.length >= maxChars) break;
        }
        return head.slice(0, maxChars);
    }

    const text = await entry.readText();
    return text.slice(0, maxChars);
}

/**
 * Name-based classification, with a content probe for the one layout names
 * cannot resolve: an archive holding nothing but `conversations.json`.
 *
 * Any archive recognized by {@link classifyArchiveEntries} is returned
 * untouched, so previously supported exports keep their existing verdict.
 */
export async function resolveArchiveClassification(
    zip: ZipArchiveReader,
    fileNames: string[],
    forcedProvider?: string
): Promise<ArchiveClassification> {
    const nameClassification = classifyArchiveEntries(
        fileNames,
        forcedProvider
    );

    if (!isSoloConversationsArchive(fileNames)) {
        return nameClassification;
    }

    const entry = zip.get("conversations.json");
    if (!entry) return nameClassification;

    let head: string;
    try {
        head = await readEntryHead(entry, CLAUDE_SOLO_PROBE_CHARS);
    } catch (error) {
        logger.warn("Failed to probe solo conversations.json archive", {
            error: error instanceof Error ? error.message : String(error),
        });
        return nameClassification;
    }

    if (!looksLikeClaudeConversationsPayload(head)) {
        return nameClassification;
    }

    if (forcedProvider && forcedProvider !== "claude") {
        // The probe just proved it is Claude, so the refusal can say so: a
        // split export carries no users.json and passes for ChatGPT by name
        // alone.
        return {
            supported: false,
            reason: "provider-mismatch",
            message: getArchiveWrongProviderMessage(
                "claude",
                forcedProvider as SupportedArchiveProvider
            ),
        };
    }

    return {
        supported: true,
        provider: "claude",
        reason: "supported",
    };
}

export interface RawConversationExtractionResult {
    conversations: unknown[];
    uncompressedBytes: number;
}

export interface ConversationStreamOptions {
    mobileRuntime?: boolean;
    enforceChunkedForLargeJsonOnMobile?: boolean;
    largeJsonThresholdBytes?: number;
    streamYieldEvery?: number;
}

async function listFileNames(zip: ZipArchiveReader): Promise<string[]> {
    const entries = await zip.listEntries();
    return entries.map((entry) => entry.path);
}

async function collectJsonArrayFromEntry(
    entry: {
        readText(): Promise<string>;
        readTextChunks?: () => AsyncGenerator<string>;
    },
    arrayKey?: string
): Promise<{ items: unknown[]; uncompressedBytes: number }> {
    const items: unknown[] = [];
    let uncompressedBytes = 0;
    const chunkReader = entry.readTextChunks?.bind(entry);

    if (chunkReader) {
        const reader = chunkReader;
        async function* countingChunks(): AsyncGenerator<string> {
            for await (const chunk of reader()) {
                uncompressedBytes += chunk.length;
                yield chunk;
            }
        }

        for await (const value of StreamingJsonArrayParser.streamConversationsFromChunks(
            countingChunks(),
            arrayKey
        )) {
            items.push(value);
        }

        return { items, uncompressedBytes };
    }

    throw new NexusAiChatImporterError(
        "ZIP_TEXT_STREAM_REQUIRED",
        "ZIP entry text streaming is unavailable for this archive reader."
    );
}

async function collectMistralVibeConversationFromEntry(entry: {
    readText(): Promise<string>;
    readTextChunks?: () => AsyncGenerator<string>;
}): Promise<{ messages: unknown[]; uncompressedBytes: number }> {
    const messages: unknown[] = [];
    let uncompressedBytes = 0;
    const chunkReader = entry.readTextChunks?.bind(entry);

    if (chunkReader) {
        const reader = chunkReader;
        async function* countingChunks(): AsyncGenerator<string> {
            for await (const chunk of reader()) {
                uncompressedBytes += chunk.length;
                yield chunk;
            }
        }

        for await (const message of StreamingJsonArrayParser.streamConversationsFromChunks(
            countingChunks()
        )) {
            messages.push(message);
        }
        return { messages, uncompressedBytes };
    }

    throw new NexusAiChatImporterError(
        "ZIP_TEXT_STREAM_REQUIRED",
        "ZIP entry text streaming is unavailable for this archive reader."
    );
}

async function collectJsonObjectFromEntry(entry: {
    readText(): Promise<string>;
}): Promise<{ item: unknown; uncompressedBytes: number }> {
    const text = await entry.readText();
    const uncompressedBytes = text.length;
    const parsed = JSON.parse(text);

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new NexusAiChatImporterError(
            "Invalid Perplexity JSON format",
            "Expected a JSON object for a Perplexity thread export."
        );
    }

    return { item: parsed, uncompressedBytes };
}

/**
 * Every importable item of a Grok payload: its conversations, then its
 * Imagine posts. The file is read once per array; an array the export does
 * not carry is simply empty.
 */
async function* streamGrokItems(
    entry: ZipEntryHandle
): AsyncGenerator<unknown> {
    const chunkReader = entry.readTextChunks?.bind(entry);
    if (!chunkReader) {
        throw new NexusAiChatImporterError(
            "ZIP_TEXT_STREAM_REQUIRED",
            "ZIP entry text streaming is unavailable for this archive reader."
        );
    }

    for (const arrayKey of GROK_ITEM_ARRAYS) {
        try {
            for await (const item of StreamingJsonArrayParser.streamConversationsFromChunks(
                chunkReader(),
                arrayKey
            )) {
                yield item;
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : "";
            if (!message.startsWith(`Could not find ${arrayKey} array`)) {
                throw error;
            }
        }
    }
}

function formatRuntimeMemorySnapshot(): string {
    const perf = window.performance as Performance & {
        memory?: {
            usedJSHeapSize: number;
            totalJSHeapSize: number;
            jsHeapSizeLimit: number;
        };
    };

    const memory = perf?.memory;
    if (!memory || typeof memory.usedJSHeapSize !== "number") {
        return "heap=n/a";
    }

    const usedMb =
        Math.round((memory.usedJSHeapSize / (1024 * 1024)) * 10) / 10;
    const totalMb =
        Math.round((memory.totalJSHeapSize / (1024 * 1024)) * 10) / 10;
    const limitMb =
        Math.round((memory.jsHeapSizeLimit / (1024 * 1024)) * 10) / 10;
    return `heapUsedMB=${usedMb},heapTotalMB=${totalMb},heapLimitMB=${limitMb}`;
}

export async function extractRawConversations(
    zip: ZipArchiveReader
): Promise<RawConversationExtractionResult> {
    const fileNames = await listFileNames(zip);

    const deepseekFiles = findDeepSeekSessionFiles(fileNames);
    if (deepseekFiles.length > 0) {
        const sizes = new Map(
            (await zip.listEntries()).map((e) => [e.path, e.size])
        );
        const conversations: unknown[] = [];
        for await (const item of streamDeepSeekSessions(zip, fileNames)) {
            conversations.push(item);
        }
        const uncompressedBytes = deepseekFiles.reduce(
            (sum, name) => sum + (sizes.get(name) ?? 0),
            0
        );
        return { conversations, uncompressedBytes };
    }

    const grokFiles = findGrokBackendJsonFiles(fileNames).sort();
    if (grokFiles.length > 0) {
        const entrySizes = new Map(
            (await zip.listEntries()).map((e) => [e.path, e.size])
        );
        const conversations: unknown[] = [];
        let uncompressedBytes = 0;

        for (const fileName of grokFiles) {
            const entry = zip.get(fileName);
            if (!entry) continue;
            for await (const item of streamGrokItems(entry)) {
                conversations.push(item);
            }
            uncompressedBytes += entrySizes.get(fileName) ?? 0;
        }

        return { conversations, uncompressedBytes };
    }

    const vibeFiles = fileNames.filter((name) =>
        /^chat-[a-f0-9-]+\.json$/.test(name)
    );
    if (vibeFiles.length > 0) {
        const conversations: unknown[] = [];
        let uncompressedBytes = 0;

        for (const fileName of vibeFiles) {
            const entry = zip.get(fileName);
            if (!entry) continue;
            const { messages, uncompressedBytes: fileBytes } =
                await collectMistralVibeConversationFromEntry(entry);
            uncompressedBytes += fileBytes;
            conversations.push(messages);
        }

        return { conversations, uncompressedBytes };
    }

    const perplexityOfficialFiles =
        findPerplexityOfficialJsonFiles(fileNames).sort();
    const perplexityJsonFiles = findPerplexityJsonFiles(fileNames).sort();
    if (perplexityOfficialFiles.length > 0 || perplexityJsonFiles.length > 0) {
        const conversations: unknown[] = [];
        let uncompressedBytes = 0;

        for (const fileName of perplexityOfficialFiles) {
            const entry = zip.get(fileName);
            if (!entry) continue;
            const { items, uncompressedBytes: fileBytes } =
                await collectJsonArrayFromEntry(
                    entry,
                    PERPLEXITY_OFFICIAL_ITEM_ARRAY
                );
            uncompressedBytes += fileBytes;
            conversations.push(...items);
        }

        for (const fileName of perplexityJsonFiles) {
            const entry = zip.get(fileName);
            if (!entry) continue;
            const { item, uncompressedBytes: fileBytes } =
                await collectJsonObjectFromEntry(entry);
            uncompressedBytes += fileBytes;
            conversations.push(item);
        }

        if (conversations.length === 0) {
            throw new NexusAiChatImporterError(
                "Empty Perplexity export",
                "No thread JSON files found in the Perplexity archive."
            );
        }

        return { conversations, uncompressedBytes };
    }

    const numberedConvFiles = fileNames
        .filter((name) => /^conversations-\d+\.json$/.test(name))
        .sort();
    if (numberedConvFiles.length > 0) {
        const conversations: unknown[] = [];
        let uncompressedBytes = 0;

        for (const fileName of numberedConvFiles) {
            const entry = zip.get(fileName);
            if (!entry) continue;
            const parsed = await collectJsonArrayFromEntry(entry);
            uncompressedBytes += parsed.uncompressedBytes;

            for (const conv of parsed.items) {
                conversations.push(conv);
            }
        }

        if (conversations.length === 0) {
            throw new NexusAiChatImporterError(
                "No conversations found",
                "The numbered conversation files are all empty."
            );
        }

        return { conversations, uncompressedBytes };
    }

    const conversationsFile = zip.get("conversations.json");
    if (!conversationsFile) {
        throw new NexusAiChatImporterError(
            "Missing conversations.json",
            "The ZIP file does not contain a conversations.json file, chat-{uuid}.json files, Perplexity thread JSON files, a Grok prod-grok-backend.json file, or a DeepSeek chat_session_index.json file."
        );
    }

    const { items: conversations, uncompressedBytes } =
        await collectJsonArrayFromEntry(conversationsFile);

    if (conversations.length === 0) {
        throw new NexusAiChatImporterError(
            "No conversations found",
            "The conversations.json file exists but contains no conversations."
        );
    }

    return { conversations, uncompressedBytes };
}

export async function* extractConversationsStream(
    zip: ZipArchiveReader,
    options: ConversationStreamOptions = {}
): AsyncGenerator<unknown> {
    const streamLogger = logger.child("Stream");
    const startedAt = Date.now();
    const largeJsonThresholdBytes =
        options.largeJsonThresholdBytes ?? DEFAULT_LARGE_JSON_THRESHOLD_BYTES;
    const streamYieldEvery = Math.max(
        1,
        options.streamYieldEvery ?? DEFAULT_STREAM_YIELD_EVERY
    );
    const isMobileRuntime = !!options.mobileRuntime;
    const enforceChunkedForLargeJsonOnMobile =
        options.enforceChunkedForLargeJsonOnMobile ?? isMobileRuntime;
    const yieldToEventLoopIfNeeded = async (count: number): Promise<void> => {
        if (!isMobileRuntime) {
            return;
        }
        if (count % streamYieldEvery !== 0) {
            return;
        }
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
    };

    streamLogger.debug("Begin conversation stream extraction");
    const entries = await zip.listEntries();
    const fileNames = entries.map((entry) => entry.path);
    const entrySizeMap = new Map(
        entries.map((entry) => [entry.path, entry.size])
    );
    streamLogger.debug("ZIP entry listing complete for stream extraction", {
        entryCount: fileNames.length,
        durationMs: Date.now() - startedAt,
    });

    if (findDeepSeekSessionFiles(fileNames).length > 0) {
        streamLogger.debug("Using DeepSeek conversation stream");
        let yieldedCount = 0;
        for await (const item of streamDeepSeekSessions(zip, fileNames)) {
            yieldedCount++;
            yield item;
            await yieldToEventLoopIfNeeded(yieldedCount);
        }
        streamLogger.debug("DeepSeek conversation stream complete", {
            yieldedCount,
            durationMs: Date.now() - startedAt,
        });
        return;
    }

    const grokFiles = findGrokBackendJsonFiles(fileNames).sort();
    if (grokFiles.length > 0) {
        streamLogger.debug("Using Grok conversation stream", {
            fileCount: grokFiles.length,
        });
        let yieldedCount = 0;
        for (const fileName of grokFiles) {
            const entry = zip.get(fileName);
            if (!entry) continue;
            for await (const item of streamGrokItems(entry)) {
                yieldedCount++;
                yield item;
                await yieldToEventLoopIfNeeded(yieldedCount);
            }
        }
        streamLogger.debug("Grok conversation stream complete", {
            yieldedCount,
            durationMs: Date.now() - startedAt,
        });
        return;
    }

    const vibeFiles = fileNames.filter((name) =>
        /^chat-[a-f0-9-]+\.json$/.test(name)
    );
    if (vibeFiles.length > 0) {
        streamLogger.debug("Using Mistral Vibe conversation stream", {
            fileCount: vibeFiles.length,
        });
        let yieldedCount = 0;
        for (const fileName of vibeFiles) {
            const entry = zip.get(fileName);
            if (!entry) continue;
            streamLogger.debug("Reading Mistral Vibe conversation file", {
                fileName,
            });
            const { messages, uncompressedBytes } =
                await collectMistralVibeConversationFromEntry(entry);
            streamLogger.debug("Mistral Vibe conversation file read complete", {
                fileName,
                textLength: uncompressedBytes,
            });
            yieldedCount++;
            yield messages;
        }
        streamLogger.debug("Mistral Vibe conversation stream complete", {
            yieldedCount,
            durationMs: Date.now() - startedAt,
        });
        return;
    }

    const perplexityOfficialFiles =
        findPerplexityOfficialJsonFiles(fileNames).sort();
    const perplexityJsonFiles = findPerplexityJsonFiles(fileNames).sort();
    if (perplexityOfficialFiles.length > 0 || perplexityJsonFiles.length > 0) {
        streamLogger.debug("Using Perplexity conversation stream", {
            fileCount:
                perplexityOfficialFiles.length + perplexityJsonFiles.length,
        });
        let yieldedCount = 0;
        for (const fileName of perplexityOfficialFiles) {
            const entry = zip.get(fileName);
            if (!entry) continue;
            const chunkReader = entry.readTextChunks?.bind(entry);
            if (!chunkReader) {
                throw new NexusAiChatImporterError(
                    "ZIP_TEXT_STREAM_REQUIRED",
                    "ZIP entry text streaming is unavailable for this archive reader."
                );
            }
            for await (const item of StreamingJsonArrayParser.streamConversationsFromChunks(
                chunkReader(),
                PERPLEXITY_OFFICIAL_ITEM_ARRAY
            )) {
                yieldedCount++;
                yield item;
                await yieldToEventLoopIfNeeded(yieldedCount);
            }
        }
        for (const fileName of perplexityJsonFiles) {
            const entry = zip.get(fileName);
            if (!entry) continue;
            const { item, uncompressedBytes } =
                await collectJsonObjectFromEntry(entry);
            streamLogger.debug("Perplexity thread file read complete", {
                fileName,
                textLength: uncompressedBytes,
            });
            yieldedCount++;
            yield item;
            await yieldToEventLoopIfNeeded(yieldedCount);
        }
        streamLogger.debug("Perplexity conversation stream complete", {
            yieldedCount,
            durationMs: Date.now() - startedAt,
        });
        return;
    }

    const numberedConvFiles = fileNames
        .filter((name) => /^conversations-\d+\.json$/.test(name))
        .sort();
    if (numberedConvFiles.length > 0) {
        streamLogger.debug("Using numbered conversation stream", {
            fileCount: numberedConvFiles.length,
        });
        let yieldedCount = 0;
        for (const fileName of numberedConvFiles) {
            const entry = zip.get(fileName);
            if (!entry) continue;
            const entrySize = entrySizeMap.get(fileName);
            const fileReadStartedAt = Date.now();
            const isLargeJsonFile =
                typeof entrySize === "number" &&
                entrySize >= largeJsonThresholdBytes;
            const chunkReader = entry.readTextChunks?.bind(entry);
            const canUseChunkedReader = !!chunkReader;
            streamLogger.debug(
                `Reading numbered conversation file (${fileName}) [entrySize=${
                    entrySize ?? "n/a"
                } bytes, ${formatRuntimeMemorySnapshot()}]`
            );
            if (isLargeJsonFile) {
                streamLogger.debug(
                    "Large JSON mode activated for numbered conversation file",
                    {
                        fileName,
                        entrySize,
                        thresholdBytes: largeJsonThresholdBytes,
                        mobileRuntime: isMobileRuntime,
                        chunkedAvailable: canUseChunkedReader,
                    }
                );
            }
            if (chunkReader) {
                streamLogger.debug(
                    "Using chunked numbered conversation reader",
                    {
                        fileName,
                        entrySize: entrySize ?? null,
                    }
                );
                for await (const conv of StreamingJsonArrayParser.streamConversationsFromChunks(
                    chunkReader()
                )) {
                    yieldedCount++;
                    if (yieldedCount <= 3 || yieldedCount % 100 === 0) {
                        streamLogger.debug("Yielding streamed conversation", {
                            source: fileName,
                            yieldedCount,
                        });
                    }
                    yield conv;
                    await yieldToEventLoopIfNeeded(yieldedCount);
                }
                streamLogger.debug(
                    "Chunked numbered conversation file parse complete",
                    {
                        fileName,
                        readDurationMs: Date.now() - fileReadStartedAt,
                        memorySnapshot: formatRuntimeMemorySnapshot(),
                    }
                );
            } else if (
                isMobileRuntime &&
                isLargeJsonFile &&
                enforceChunkedForLargeJsonOnMobile
            ) {
                throw new NexusAiChatImporterError(
                    "MOBILE_LARGE_JSON_STREAM_REQUIRED",
                    {
                        fileName,
                        entrySizeBytes: entrySize ?? null,
                        thresholdBytes: largeJsonThresholdBytes,
                    }
                );
            } else {
                throw new NexusAiChatImporterError("ZIP_TEXT_STREAM_REQUIRED", {
                    fileName,
                    entrySizeBytes: entrySize ?? null,
                });
            }
        }
        streamLogger.debug("Numbered conversation stream complete", {
            yieldedCount,
            durationMs: Date.now() - startedAt,
        });
        return;
    }

    const conversationsFile = zip.get("conversations.json");
    if (!conversationsFile) {
        throw new NexusAiChatImporterError(
            "Missing conversations.json",
            "The ZIP file does not contain a conversations.json file, chat-{uuid}.json files, Perplexity thread JSON files, a Grok prod-grok-backend.json file, or a DeepSeek chat_session_index.json file."
        );
    }

    const conversationEntrySize = entrySizeMap.get("conversations.json");
    const readStartedAt = Date.now();
    const isLargeConversationsJson =
        typeof conversationEntrySize === "number" &&
        conversationEntrySize >= largeJsonThresholdBytes;
    const chunkReader =
        conversationsFile.readTextChunks?.bind(conversationsFile);
    const canUseChunkedReader = !!chunkReader;
    streamLogger.debug(
        `Reading conversations.json for stream extraction [entrySize=${
            conversationEntrySize ?? "n/a"
        } bytes, ${formatRuntimeMemorySnapshot()}]`
    );
    if (isLargeConversationsJson) {
        streamLogger.debug("Large JSON mode activated for conversations.json", {
            entrySize: conversationEntrySize ?? null,
            thresholdBytes: largeJsonThresholdBytes,
            mobileRuntime: isMobileRuntime,
            chunkedAvailable: canUseChunkedReader,
        });
    }
    let yieldedCount = 0;
    if (chunkReader) {
        streamLogger.debug("Using chunked conversations.json reader", {
            entrySize: conversationEntrySize ?? null,
        });
        try {
            for await (const conv of StreamingJsonArrayParser.streamConversationsFromChunks(
                chunkReader()
            )) {
                yieldedCount++;
                if (yieldedCount <= 3 || yieldedCount % 100 === 0) {
                    streamLogger.debug("Yielding streamed conversation", {
                        source: "conversations.json",
                        yieldedCount,
                    });
                }
                yield conv;
                await yieldToEventLoopIfNeeded(yieldedCount);
            }
        } catch (error) {
            streamLogger.error(
                "Failed while chunk-reading conversations.json for stream extraction",
                {
                    durationMs: Date.now() - readStartedAt,
                    memorySnapshot: formatRuntimeMemorySnapshot(),
                    yieldedCount,
                    message:
                        error instanceof Error ? error.message : String(error),
                }
            );
            throw error;
        }
        streamLogger.debug("Conversation stream extraction complete", {
            yieldedCount,
            parseDurationMs: Date.now() - readStartedAt,
            durationMs: Date.now() - startedAt,
            memorySnapshot: formatRuntimeMemorySnapshot(),
            mode: "chunked",
        });
    } else if (
        isMobileRuntime &&
        isLargeConversationsJson &&
        enforceChunkedForLargeJsonOnMobile
    ) {
        throw new NexusAiChatImporterError(
            "MOBILE_LARGE_JSON_STREAM_REQUIRED",
            {
                fileName: "conversations.json",
                entrySizeBytes: conversationEntrySize ?? null,
                thresholdBytes: largeJsonThresholdBytes,
            }
        );
    } else {
        throw new NexusAiChatImporterError("ZIP_TEXT_STREAM_REQUIRED", {
            fileName: "conversations.json",
            entrySizeBytes: conversationEntrySize ?? null,
        });
    }
}

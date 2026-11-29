/**
 * Nexus AI Chat Importer - Obsidian Plugin
 * Copyright (C) 2024 Akim Sissaoui
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

import { Platform } from "obsidian";
import {
    DEFAULT_ITEM_CATEGORY,
    ProviderRegistry,
} from "../providers/provider-adapter";
import { Chat, ChatMessage } from "../providers/chatgpt/chatgpt-types";
import {
    ClaudeConversation,
    ClaudeMessage,
} from "../providers/claude/claude-types";
import { isExportableClaudeMessage } from "../providers/claude/claude-message-filter";
import { MistralVibeConversation } from "../providers/vibe/vibe-types";
import { PerplexityRawConversationFile } from "../providers/perplexity/perplexity-types";
import { ConversationCatalogEntry } from "../types/plugin";
import { isValidMessage, compareTimestampsIgnoringSeconds } from "../utils";
import type NexusAiChatImporterPlugin from "../main";
import { createZipArchiveReader, ZipArchiveReader } from "../utils/zip-loader";
import {
    resolveArchiveClassification,
    extractConversationsStream,
    getArchiveUnsupportedFormatMessage,
    SupportedArchiveProvider,
} from "../utils/zip-content-reader";
import { decideArchiveMode } from "./archive-mode-decider";
import { Logger, ScopedLogger } from "../logger";
import { normalizePerplexityConversationFile } from "../providers/perplexity/perplexity-normalizer";
import { deriveMistralVibeConversationTitle } from "../providers/vibe/vibe-title";

/**
 * What to do with a conversation the vault already has, current: drop it from
 * the selection, offer it so the user can decide, or pull it in to rebuild.
 * "offer" and "rebuild" both keep it; only "rebuild" is a stated intent.
 */
export type UnchangedPolicy = "drop" | "offer" | "rebuild";

export type ConversationExistenceStatus =
    | "new"
    | "updated"
    | "unchanged"
    | "unknown";

export interface AnalysisInfo {
    totalConversationsFound: number;
    uniqueConversationsKept: number;
    duplicatesRemoved: number;
    hasMultipleFiles: boolean;
    conversationsNew: number;
    conversationsUpdated: number;
    /**
     * Every conversation already up to date in the vault, whether or not a
     * rebuild pulled it back in. This is a state, not an outcome: it stays
     * accurate when `reprocess` is on, which is what the selection dialog
     * needs to stop contradicting the "Unchanged" badges in its own list.
     */
    conversationsUnchanged: number;
    /** The subset of the above that was dropped instead of imported. */
    conversationsDroppedUnchanged: number;
    /** The subset of the above pulled back in because a rebuild was requested. */
    conversationsReprocessed: number;
    /**
     * Items the provider declines to import, by category and reason. They
     * are part of `totalConversationsFound` and of nothing after it.
     */
    exclusions?: ExclusionCount[];
    /**
     * The same numbers split by item category, for exports that mix several
     * kinds of item. Absent or single-keyed for every other provider.
     */
    categories?: Record<string, CategoryAnalysis>;
}

export interface ExclusionCount {
    category: string;
    reason: string;
    count: number;
}

export interface CategoryAnalysis {
    found: number;
    excluded: number;
    duplicates: number;
    kept: number;
    droppedUnchanged: number;
}

export interface ConversationMetadata {
    id: string;
    title: string;
    createTime: number;
    updateTime: number;
    messageCount: number;
    provider: string;
    isStarred?: boolean;
    isArchived?: boolean;
    sourceFile?: string;
    sourceFileIndex?: number;
    existenceStatus?: ConversationExistenceStatus;
    existingUpdateTime?: number;
    hasNewerContent?: boolean;
    /** Report category; DEFAULT_ITEM_CATEGORY when absent. */
    category?: string;
    /** Set when the provider declines to import this item. */
    exclusionReason?: string;
}

export interface FileAnalysisStats {
    fileName: string;
    totalConversations: number;
    duplicates: number;
    uniqueContributed: number;
    selectedForImport: number;
    newConversations: number;
    updatedConversations: number;
    unchangedConversations: number;
}

export interface IgnoredArchiveInfo {
    fileName: string;
    reason:
        | "unsupported-format"
        | "provider-mismatch"
        | "empty"
        | "nested-zip-container"
        | "read-error"
        | "attachments-only";
    message: string;
}

export interface MetadataExtractionResult {
    conversations: ConversationMetadata[];
    analysisInfo?: AnalysisInfo;
    fileStats?: Map<string, FileAnalysisStats>;
    supportedFiles: File[];
    ignoredArchives: IgnoredArchiveInfo[];
}

export class ConversationMetadataExtractor {
    private readonly metadataLogger: ScopedLogger;

    constructor(
        private providerRegistry: ProviderRegistry,
        private plugin: NexusAiChatImporterPlugin
    ) {
        const pluginLogger = plugin.logger as Logger & {
            child?: (moduleName: string) => ScopedLogger;
        };
        this.metadataLogger =
            typeof pluginLogger.child === "function"
                ? pluginLogger.child("Metadata")
                : new Logger().child("Metadata");
    }

    async extractMetadataFromZip(
        zip: ZipArchiveReader,
        forcedProvider?: string,
        sourceFileName?: string,
        sourceFileIndex?: number,
        existingConversations?: Map<string, ConversationCatalogEntry>
    ): Promise<ConversationMetadata[]> {
        const startedAt = Date.now();
        const entries = await zip.listEntries();
        const classification = await resolveArchiveClassification(
            zip,
            entries.map((entry) => entry.path),
            forcedProvider
        );

        if (!classification.supported) {
            this.metadataLogger.debug(
                `Archive skipped during single-file metadata extraction`,
                {
                    sourceFileName,
                    reason: classification.reason,
                    message: classification.message,
                    durationMs: Date.now() - startedAt,
                }
            );
            return [];
        }

        const provider = (forcedProvider ||
            classification.provider) as SupportedArchiveProvider;
        let metadata: ConversationMetadata[] = [];

        for await (const rawConversation of extractConversationsStream(zip, {
            mobileRuntime: Platform.isMobile,
            enforceChunkedForLargeJsonOnMobile: Platform.isMobile,
            largeJsonThresholdBytes: 32 * 1024 * 1024,
            streamYieldEvery: 25,
        })) {
            const singleConversationMetadata =
                this.extractSingleMetadataByProvider(rawConversation, provider);
            if (singleConversationMetadata) {
                metadata.push(singleConversationMetadata);
            }
        }

        if (metadata.length === 0) {
            this.metadataLogger.warn(
                `Archive produced no conversations during metadata extraction`,
                {
                    sourceFileName,
                    provider,
                    durationMs: Date.now() - startedAt,
                }
            );
            return [];
        }

        const enhancedMetadata = metadata.map((conv) => {
            const enhanced: ConversationMetadata = {
                ...conv,
                sourceFile: sourceFileName,
                sourceFileIndex,
            };

            if (!existingConversations) {
                enhanced.existenceStatus = "unknown";
                return enhanced;
            }

            const existing = existingConversations.get(conv.id);
            if (!existing) {
                enhanced.existenceStatus = "new";
                enhanced.hasNewerContent = true;
                return enhanced;
            }

            enhanced.existingUpdateTime = existing.updateTime;
            const comparison = compareTimestampsIgnoringSeconds(
                conv.updateTime,
                existing.updateTime
            );
            if (comparison > 0) {
                enhanced.existenceStatus = "updated";
                enhanced.hasNewerContent = true;
            } else {
                enhanced.existenceStatus = "unchanged";
                enhanced.hasNewerContent = false;
            }

            return enhanced;
        });

        this.metadataLogger.debug(`Metadata extracted from archive`, {
            sourceFileName,
            provider,
            entryCount: entries.length,
            conversationCount: enhancedMetadata.length,
            durationMs: Date.now() - startedAt,
        });

        return enhancedMetadata;
    }

    async extractMetadataFromMultipleZips(
        files: File[],
        forcedProvider?: string,
        existingConversations?: Map<string, ConversationCatalogEntry>,
        /**
         * Selective import always offers them: the selection dialog decides.
         * A full import drops them unless a rebuild was requested, since it
         * has no later step where the user could choose.
         */
        unchangedPolicy: UnchangedPolicy = "drop"
    ): Promise<MetadataExtractionResult> {
        const batchStartedAt = Date.now();
        this.metadataLogger.debug(`Begin metadata extraction batch`, {
            fileCount: files.length,
            forcedProvider: forcedProvider || "auto",
        });

        const conversationMap = new Map<string, ConversationMetadata>();
        const allConversationsFound: ConversationMetadata[] = [];
        const fileStatsMap = new Map<string, FileAnalysisStats>();
        const conversationToFileMap = new Map<string, string>();
        const supportedFiles: File[] = [];
        const ignoredArchives: IgnoredArchiveInfo[] = [];
        const excluded: ConversationMetadata[] = [];

        const adapter = forcedProvider
            ? this.providerRegistry.getAdapter(forcedProvider)
            : undefined;
        const entryFilter = adapter?.shouldIncludeZipEntry?.bind(adapter);

        for (let i = 0; i < files.length; i++) {
            const file = files[i];
            const fileStartedAt = Date.now();

            try {
                this.metadataLogger.debug(
                    `Analyze archive [${i + 1}/${files.length}]`,
                    {
                        fileName: file.name,
                        fileSize: file.size,
                    }
                );

                const archiveModeDecision = decideArchiveMode({
                    zipSizeBytes: file.size,
                });
                if (archiveModeDecision.mode === "large-archive") {
                    this.metadataLogger.debug(`Large archive detected`, {
                        fileName: file.name,
                        reason: archiveModeDecision.reason,
                        fileSize: file.size,
                    });
                }

                const zip = await createZipArchiveReader(file, entryFilter);
                const entries = await zip.listEntries();
                const classification = await resolveArchiveClassification(
                    zip,
                    entries.map((entry) => entry.path),
                    forcedProvider
                );

                this.metadataLogger.debug(`Archive classified`, {
                    fileName: file.name,
                    entryCount: entries.length,
                    supported: classification.supported,
                    reason: classification.reason,
                    provider: classification.supported
                        ? classification.provider
                        : undefined,
                    durationMs: Date.now() - fileStartedAt,
                });

                if (!classification.supported) {
                    // A later part of a multipart ChatGPT export holds only
                    // attachments; the import still searches it for them.
                    const attachmentsOnly =
                        forcedProvider === "chatgpt" &&
                        classification.reason === "unsupported-format";
                    ignoredArchives.push(
                        attachmentsOnly
                            ? {
                                  fileName: file.name,
                                  reason: "attachments-only",
                                  message:
                                      "No conversations; only its attachments can be used.",
                              }
                            : {
                                  fileName: file.name,
                                  reason: classification.reason,
                                  message:
                                      classification.message ??
                                      "Unsupported archive format.",
                              }
                    );
                    this.metadataLogger.debug(`Skipping unsupported archive`, {
                        fileName: file.name,
                        reason: classification.reason,
                        message: classification.message,
                        durationMs: Date.now() - fileStartedAt,
                    });
                    continue;
                }

                const metadata = await this.extractMetadataFromZip(
                    zip,
                    classification.provider ?? forcedProvider,
                    file.name,
                    i,
                    undefined
                );

                supportedFiles.push(file);
                allConversationsFound.push(...metadata);

                const importable: ConversationMetadata[] = [];
                for (const conversation of metadata) {
                    if (conversation.exclusionReason) {
                        excluded.push(conversation);
                    } else {
                        importable.push(conversation);
                    }
                }

                this.metadataLogger.debug(
                    `Archive metadata extraction complete`,
                    {
                        fileName: file.name,
                        provider: classification.provider,
                        conversationCount: metadata.length,
                        durationMs: Date.now() - fileStartedAt,
                    }
                );

                let duplicatesInFile = 0;
                let uniqueFromFile = 0;

                for (const conversation of importable) {
                    const existing = conversationMap.get(conversation.id);

                    if (!existing) {
                        uniqueFromFile++;
                        conversationMap.set(conversation.id, conversation);
                        conversationToFileMap.set(conversation.id, file.name);
                        continue;
                    }

                    let shouldReplace = false;
                    const comparison = compareTimestampsIgnoringSeconds(
                        conversation.updateTime,
                        existing.updateTime
                    );

                    if (comparison > 0) {
                        shouldReplace = true;
                    } else if (comparison === 0) {
                        const currentFileIndex =
                            conversation.sourceFileIndex || 0;
                        const existingFileIndex = existing.sourceFileIndex || 0;
                        if (currentFileIndex > existingFileIndex) {
                            shouldReplace = true;
                        }
                    }

                    if (shouldReplace) {
                        const oldFileName = conversationToFileMap.get(
                            conversation.id
                        )!;
                        const oldFileStats = fileStatsMap.get(oldFileName);
                        if (oldFileStats) {
                            oldFileStats.uniqueContributed--;
                            oldFileStats.duplicates++;
                        }

                        uniqueFromFile++;
                        conversationMap.set(conversation.id, conversation);
                        conversationToFileMap.set(conversation.id, file.name);
                    } else {
                        duplicatesInFile++;
                    }
                }

                fileStatsMap.set(file.name, {
                    fileName: file.name,
                    totalConversations: metadata.length,
                    duplicates: duplicatesInFile,
                    uniqueContributed: uniqueFromFile,
                    selectedForImport: 0,
                    newConversations: 0,
                    updatedConversations: 0,
                    unchangedConversations: 0,
                });
            } catch (error) {
                const message =
                    error instanceof Error ? error.message : String(error);
                const ignoredArchive = this.classifyReadFailure(
                    file.name,
                    message
                );
                ignoredArchives.push(ignoredArchive);

                const logDetails = {
                    fileName: file.name,
                    fileSize: file.size,
                    durationMs: Date.now() - fileStartedAt,
                    reason: ignoredArchive.reason,
                    message,
                    userMessage: ignoredArchive.message,
                };
                if (ignoredArchive.reason === "read-error") {
                    this.metadataLogger.error(
                        `Archive analysis failed and was ignored`,
                        logDetails
                    );
                } else {
                    this.metadataLogger.warn(
                        `Archive analysis failed and was ignored`,
                        logDetails
                    );
                }
            }
        }

        const filterResult = this.filterConversationsForSelection(
            Array.from(conversationMap.values()),
            existingConversations,
            unchangedPolicy
        );

        for (const conversation of filterResult.conversations) {
            const fileName = conversation.sourceFile;
            if (!fileName) continue;

            const stats = fileStatsMap.get(fileName);
            if (!stats) continue;

            stats.selectedForImport++;
            if (conversation.existenceStatus === "new") {
                stats.newConversations++;
            } else if (conversation.existenceStatus === "updated") {
                stats.updatedConversations++;
            } else if (conversation.existenceStatus === "unchanged") {
                // Counted here as well as in the ignored loop below: an
                // unchanged conversation lands in one bucket or the other
                // depending on the policy, but it is unchanged either way.
                stats.unchangedConversations++;
            }
        }

        for (const conversation of filterResult.ignoredConversations) {
            const fileName = conversation.sourceFile;
            if (!fileName) continue;

            const stats = fileStatsMap.get(fileName);
            if (stats) {
                stats.unchangedConversations++;
            }
        }

        const result: MetadataExtractionResult = {
            conversations: filterResult.conversations,
            analysisInfo: {
                totalConversationsFound: allConversationsFound.length,
                uniqueConversationsKept: conversationMap.size,
                duplicatesRemoved:
                    allConversationsFound.length -
                    excluded.length -
                    conversationMap.size,
                hasMultipleFiles: files.length > 1,
                conversationsNew: filterResult.newCount,
                conversationsUpdated: filterResult.updatedCount,
                conversationsUnchanged: filterResult.unchangedCount,
                conversationsDroppedUnchanged:
                    filterResult.droppedUnchangedCount,
                conversationsReprocessed: filterResult.reprocessedCount,
                exclusions: countExclusions(excluded),
                categories: analyzeCategories(
                    allConversationsFound,
                    Array.from(conversationMap.values()),
                    filterResult.ignoredConversations
                ),
            },
            fileStats: fileStatsMap,
            supportedFiles,
            ignoredArchives,
        };

        this.metadataLogger.debug(`Metadata extraction batch complete`, {
            fileCount: files.length,
            supportedFileCount: supportedFiles.length,
            ignoredArchiveCount: ignoredArchives.length,
            conversationCount: result.conversations.length,
            totalConversationsFound: allConversationsFound.length,
            durationMs: Date.now() - batchStartedAt,
        });

        return result;
    }

    private classifyReadFailure(
        fileName: string,
        message: string
    ): IgnoredArchiveInfo {
        const normalized = message.toLowerCase();
        const looksUnsupportedArchive =
            normalized.includes("central directory not found") ||
            normalized.includes("not a valid zip") ||
            normalized.includes("zip64") ||
            normalized.includes("object can not be found here") ||
            normalized.includes("notfounderror");

        if (looksUnsupportedArchive) {
            return {
                fileName,
                reason: "unsupported-format",
                // The ZIP itself could not be read, so no provider would
                // have helped: naming one sends the user to a setting that
                // cannot fix a corrupt archive.
                message: getArchiveUnsupportedFormatMessage(),
            };
        }

        return {
            fileName,
            reason: "read-error",
            message,
        };
    }

    private extractSingleMetadataByProvider(
        rawConversation: unknown,
        provider: string
    ): ConversationMetadata | null {
        const metadata = this.extractMetadataByProvider(
            [rawConversation],
            provider
        );
        return metadata.length > 0 ? metadata[0] : null;
    }

    private extractMetadataByProvider(
        rawConversations: unknown[],
        provider: string
    ): ConversationMetadata[] {
        switch (provider) {
            case "chatgpt":
                return this.extractChatGPTMetadata(rawConversations as Chat[]);
            case "claude":
                return this.extractClaudeMetadata(
                    rawConversations as ClaudeConversation[]
                );
            case "vibe":
                return this.extractMistralVibeMetadata(rawConversations);
            case "perplexity":
                return this.extractPerplexityMetadata(rawConversations);
            case "grok":
                return this.extractMetadataThroughAdapter(
                    rawConversations,
                    "grok"
                );
            case "deepseek":
                return this.extractMetadataThroughAdapter(
                    rawConversations,
                    "deepseek"
                );
            default:
                throw new Error(`Unsupported provider: ${provider}`);
        }
    }

    private extractChatGPTMetadata(
        conversations: Chat[]
    ): ConversationMetadata[] {
        return conversations
            .filter((chat) => {
                if (!chat.id || chat.id.trim() === "") {
                    this.plugin.logger.warn(
                        "Skipping ChatGPT conversation with missing ID",
                        chat.title || "Untitled"
                    );
                    return false;
                }
                if (!chat.create_time || !chat.update_time) {
                    this.plugin.logger.warn(
                        "Skipping ChatGPT conversation with missing timestamps",
                        chat.id
                    );
                    return false;
                }
                return true;
            })
            .map((chat) => ({
                id: chat.id,
                title: chat.title || "Untitled",
                createTime: chat.create_time,
                updateTime: chat.update_time,
                messageCount: this.countChatGPTMessages(chat),
                provider: "chatgpt",
                isStarred: chat.is_starred || false,
                isArchived: chat.is_archived || false,
            }))
            .filter((metadata) => metadata.messageCount > 0);
    }

    private extractClaudeMetadata(
        conversations: ClaudeConversation[]
    ): ConversationMetadata[] {
        return conversations
            .filter((chat) => {
                if (!chat.uuid || chat.uuid.trim() === "") {
                    this.plugin.logger.warn(
                        "Skipping Claude conversation with missing UUID",
                        chat.name || "Untitled"
                    );
                    return false;
                }
                if (!chat.created_at || !chat.updated_at) {
                    this.plugin.logger.warn(
                        "Skipping Claude conversation with missing timestamps",
                        chat.uuid
                    );
                    return false;
                }
                return true;
            })
            .map((chat) => ({
                id: chat.uuid,
                title: chat.name || "Untitled",
                createTime: Math.floor(
                    new Date(chat.created_at).getTime() / 1000
                ),
                updateTime: Math.floor(
                    new Date(chat.updated_at).getTime() / 1000
                ),
                messageCount: this.countClaudeMessages(chat),
                provider: "claude",
                isStarred: chat.is_starred || false,
                isArchived: false,
            }))
            .filter((metadata) => metadata.messageCount > 0);
    }

    private extractMistralVibeMetadata(
        conversations: unknown[]
    ): ConversationMetadata[] {
        const vibeConversations = conversations as MistralVibeConversation[];
        return vibeConversations
            .filter((chat) => {
                if (!Array.isArray(chat) || chat.length === 0) {
                    this.plugin.logger.warn(
                        "Skipping invalid Mistral Vibe conversation: not an array or empty"
                    );
                    return false;
                }

                const firstMessage = chat[0];
                if (!firstMessage.chatId || !firstMessage.createdAt) {
                    this.plugin.logger.warn(
                        "Skipping Mistral Vibe conversation with missing chatId or createdAt"
                    );
                    return false;
                }

                return true;
            })
            .map((chat) => {
                const sortedChat = [...chat].sort((a, b) => {
                    const timeA = new Date(a.createdAt).getTime();
                    const timeB = new Date(b.createdAt).getTime();
                    return timeA - timeB;
                });

                const chatId = sortedChat[0].chatId;
                const title = deriveMistralVibeConversationTitle(sortedChat, {
                    assumeSorted: true,
                });

                const timestamps = sortedChat.map(
                    (msg) => new Date(msg.createdAt).getTime() / 1000
                );

                return {
                    id: chatId,
                    title,
                    createTime: Math.floor(Math.min(...timestamps)),
                    updateTime: Math.floor(Math.max(...timestamps)),
                    messageCount: sortedChat.length,
                    provider: "vibe",
                    isStarred: false,
                    isArchived: false,
                };
            })
            .filter((metadata) => metadata.messageCount > 0);
    }

    /**
     * Metadata read through the provider's own adapter, category and
     * exclusion included, so the analysis and the import cannot disagree.
     */
    private extractMetadataThroughAdapter(
        items: unknown[],
        provider: string
    ): ConversationMetadata[] {
        const adapter = this.providerRegistry.getAdapter(provider);
        if (!adapter) {
            throw new Error(`Unsupported provider: ${provider}`);
        }

        const metadata: ConversationMetadata[] = [];
        for (const item of items) {
            const id = adapter.getId(item);
            if (!id) {
                this.plugin.logger.warn(
                    `Skipping ${provider} item without an id`
                );
                continue;
            }
            metadata.push({
                id,
                title: adapter.getTitle(item),
                createTime: adapter.getCreateTime(item),
                updateTime: adapter.getUpdateTime(item),
                messageCount: adapter.getNewMessages(item, []).length,
                provider,
                isStarred: false,
                isArchived: false,
                category: adapter.getItemCategory?.(item),
                exclusionReason:
                    adapter.getExclusionReason?.(item) ?? undefined,
            });
        }
        return metadata;
    }

    private extractPerplexityMetadata(
        conversations: unknown[]
    ): ConversationMetadata[] {
        return conversations
            .filter((chat) => {
                const normalized = normalizePerplexityConversationFile(
                    chat as PerplexityRawConversationFile
                );
                if (!normalized) {
                    this.plugin.logger.warn(
                        "Skipping invalid Perplexity conversation: not an object"
                    );
                    return false;
                }

                if (
                    !normalized.metadata?.thread_id ||
                    !Array.isArray(normalized.conversations)
                ) {
                    this.plugin.logger.warn(
                        "Skipping Perplexity conversation with missing normalized metadata.thread_id or conversations[]"
                    );
                    return false;
                }

                return normalized.conversations.length > 0;
            })
            .map((chat) => {
                const normalized = normalizePerplexityConversationFile(
                    chat as PerplexityRawConversationFile
                )!;
                const turns = [...normalized.conversations].sort((a, b) => {
                    const timeA = new Date(a.timestamp || 0).getTime();
                    const timeB = new Date(b.timestamp || 0).getTime();
                    return timeA - timeB;
                });

                const timestamps = turns
                    .map((turn) => new Date(turn.timestamp || 0).getTime())
                    .filter((ts) => Number.isFinite(ts) && ts > 0);

                const metaCreateMs = new Date(
                    normalized.metadata?.thread_created_at || ""
                ).getTime();
                const metaUpdateMs = new Date(
                    normalized.metadata?.thread_updated_at || ""
                ).getTime();
                const createTime =
                    Number.isFinite(metaCreateMs) && metaCreateMs > 0
                        ? Math.floor(metaCreateMs / 1000)
                        : timestamps.length > 0
                        ? Math.floor(Math.min(...timestamps) / 1000)
                        : 0;
                const updateTime =
                    Number.isFinite(metaUpdateMs) && metaUpdateMs > 0
                        ? Math.floor(metaUpdateMs / 1000)
                        : timestamps.length > 0
                        ? Math.floor(Math.max(...timestamps) / 1000)
                        : 0;
                const messageCount = turns.reduce((count, turn) => {
                    const query =
                        typeof turn.query === "string" ? turn.query.trim() : "";
                    const answer =
                        typeof turn.answer === "string"
                            ? turn.answer.trim()
                            : "";
                    return count + (query ? 1 : 0) + (answer ? 1 : 0);
                }, 0);

                return {
                    id: normalized.metadata.thread_id || "",
                    title:
                        (
                            normalized.metadata.thread_title || "Untitled"
                        ).trim() || "Untitled",
                    createTime,
                    updateTime,
                    messageCount,
                    provider: "perplexity",
                    isStarred: false,
                    isArchived: false,
                };
            })
            .filter((metadata) => metadata.messageCount > 0);
    }

    private countChatGPTMessages(chat: Chat): number {
        if (!chat.mapping) {
            return 0;
        }

        let count = 0;
        for (const messageObj of Object.values(chat.mapping)) {
            const message = messageObj?.message;
            if (message && this.shouldIncludeChatGPTMessage(message)) {
                count++;
            }
        }

        return count;
    }

    private countClaudeMessages(chat: ClaudeConversation): number {
        if (!chat.chat_messages || !Array.isArray(chat.chat_messages)) {
            return 0;
        }

        let count = 0;
        for (const message of chat.chat_messages) {
            if (this.shouldIncludeClaudeMessage(message)) {
                count++;
            }
        }

        return count;
    }

    private shouldIncludeChatGPTMessage(message: ChatMessage): boolean {
        if (!message || !message.author) {
            return false;
        }

        if (
            message.author.role === "system" ||
            message.author.role === "tool"
        ) {
            return false;
        }

        if (message.metadata?.is_visually_hidden_from_conversation === true) {
            return false;
        }

        return isValidMessage(message);
    }

    private shouldIncludeClaudeMessage(message: ClaudeMessage): boolean {
        return isExportableClaudeMessage(message);
    }

    private filterConversationsForSelection(
        bestVersions: ConversationMetadata[],
        existingConversations?: Map<string, ConversationCatalogEntry>,
        unchangedPolicy: UnchangedPolicy = "drop"
    ): {
        conversations: ConversationMetadata[];
        ignoredConversations: ConversationMetadata[];
        newCount: number;
        updatedCount: number;
        unchangedCount: number;
        droppedUnchangedCount: number;
        reprocessedCount: number;
    } {
        const conversationsForSelection: ConversationMetadata[] = [];
        const ignoredConversations: ConversationMetadata[] = [];
        let newCount = 0;
        let updatedCount = 0;
        let unchangedCount = 0;
        let droppedUnchangedCount = 0;
        let reprocessedCount = 0;

        for (const conversation of bestVersions) {
            if (!existingConversations) {
                conversation.existenceStatus = "new";
                conversation.hasNewerContent = true;
                conversationsForSelection.push(conversation);
                newCount++;
                continue;
            }

            const vaultConversation = existingConversations.get(
                conversation.id
            );
            if (!vaultConversation) {
                conversation.existenceStatus = "new";
                conversation.hasNewerContent = true;
                conversationsForSelection.push(conversation);
                newCount++;
                continue;
            }

            conversation.existingUpdateTime = vaultConversation.updateTime;

            const normalizedZipUpdateTime = Math.floor(conversation.updateTime);
            const comparison = compareTimestampsIgnoringSeconds(
                normalizedZipUpdateTime,
                vaultConversation.updateTime
            );

            if (comparison > 0) {
                conversation.existenceStatus = "updated";
                conversation.hasNewerContent = true;
                conversationsForSelection.push(conversation);
                updatedCount++;
            } else {
                // Status stays "unchanged" either way, so the selection dialog
                // keeps telling the truth about what is already in the vault.
                conversation.existenceStatus = "unchanged";
                unchangedCount++;
                if (unchangedPolicy === "drop") {
                    ignoredConversations.push(conversation);
                    droppedUnchangedCount++;
                } else {
                    conversation.hasNewerContent = false;
                    conversationsForSelection.push(conversation);
                    // Only a stated rebuild counts as one. Offering a
                    // conversation for selection is not asking for anything.
                    if (unchangedPolicy === "rebuild") reprocessedCount++;
                }
            }
        }

        return {
            reprocessedCount,
            conversations: conversationsForSelection,
            ignoredConversations,
            newCount,
            updatedCount,
            unchangedCount,
            droppedUnchangedCount,
        };
    }
}

function categoryOf(conversation: ConversationMetadata): string {
    return conversation.category || DEFAULT_ITEM_CATEGORY;
}

export function countExclusions(
    excluded: ConversationMetadata[]
): ExclusionCount[] {
    const counts = new Map<string, ExclusionCount>();
    for (const conversation of excluded) {
        const category = categoryOf(conversation);
        const reason = conversation.exclusionReason ?? "";
        const key = `${category}\u0000${reason}`;
        const entry = counts.get(key) ?? { category, reason, count: 0 };
        entry.count++;
        counts.set(key, entry);
    }
    return Array.from(counts.values());
}

/**
 * Split the analysis numbers by category. Duplicates are what is left once
 * the excluded and the kept are taken out of what was found, so each
 * category balances the same way the totals do.
 */
export function analyzeCategories(
    found: ConversationMetadata[],
    kept: ConversationMetadata[],
    droppedUnchanged: ConversationMetadata[]
): Record<string, CategoryAnalysis> {
    const categories: Record<string, CategoryAnalysis> = {};
    const bucket = (conversation: ConversationMetadata) => {
        const category = categoryOf(conversation);
        categories[category] ??= {
            found: 0,
            excluded: 0,
            duplicates: 0,
            kept: 0,
            droppedUnchanged: 0,
        };
        return categories[category];
    };

    for (const conversation of found) {
        const entry = bucket(conversation);
        entry.found++;
        if (conversation.exclusionReason) entry.excluded++;
    }
    for (const conversation of kept) bucket(conversation).kept++;
    for (const conversation of droppedUnchanged) {
        bucket(conversation).droppedUnchanged++;
    }
    for (const entry of Object.values(categories)) {
        entry.duplicates = entry.found - entry.excluded - entry.kept;
    }
    return categories;
}

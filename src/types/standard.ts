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

import { PROVIDER_URLS } from "../config/constants";

// src/types/standard.ts

/**
 * Attachment processing status
 */
export interface AttachmentStatus {
    processed: boolean;
    found: boolean;
    localPath?: string;
    reason?:
        | "missing_from_export"
        | "not_in_export" // Provider never includes this content type by design
        | "corrupted"
        | "unsupported_format"
        | "extraction_failed";
    note?: string;
}

/**
 * Attachment type enumeration for provider-agnostic classification
 */
export type AttachmentType =
    | "file" // File uploaded by user
    | "generated_image" // Generated image (DALL-E, Midjourney, etc.)
    | "artifact" // Generated code/document (Claude artifacts, etc.)
    | "transcription" // Audio/video transcription
    | "analysis" // Document/image analysis
    | "audio" // Audio files (voice conversations)
    | "link"; // External link

/**
 * Provider-agnostic attachment interface with status tracking
 */
export interface StandardAttachment {
    fileName: string;
    fileSize?: number;
    fileType?: string;
    content?: string; // For text files, code, etc.
    extractedContent?: string; // For processed content (OCR, transcriptions)
    url?: string; // For linked attachments
    fileId?: string; // Provider-specific file ID (for ZIP lookup)

    // Attachment processing status
    status?: AttachmentStatus;

    // Provider-agnostic metadata
    attachmentType?: AttachmentType;
    generationPrompt?: string; // For generated content (images, artifacts, etc.)
    providerMetadata?: Record<string, unknown>; // Provider-specific data
}

/**
 * Provider-agnostic message interface
 */
export interface StandardMessage {
    id: string;
    role: "user" | "assistant";
    content: string;
    timestamp: number; // Unix timestamp
    model?: string; // Optional per-message model label (provider-specific)
    attachments?: StandardAttachment[];
}

/**
 * Provider-agnostic conversation interface
 */
export interface StandardConversation {
    id: string;
    title: string;
    provider: string; // 'chatgpt', 'claude', etc.
    createTime: number; // Unix timestamp
    updateTime: number; // Unix timestamp
    messages: StandardMessage[];
    chatUrl?: string; // Provider-specific URL
    metadata?: Record<string, unknown>; // Provider-specific extra data
    plugin_version?: string; // Version of plugin that created/last modified this conversation
}

/**
 * URL generator interface - providers implement this
 */
export interface UrlGenerator {
    generateChatUrl(conversationId: string): string;
}

/**
 * Built-in URL generators for common providers
 * Uses centralized PROVIDER_URLS from constants
 */
export const URL_GENERATORS: Record<string, UrlGenerator> = {
    chatgpt: {
        generateChatUrl: PROVIDER_URLS.CHATGPT.CHAT,
    },
    claude: {
        generateChatUrl: PROVIDER_URLS.CLAUDE.CHAT,
    },
    perplexity: {
        generateChatUrl: PROVIDER_URLS.PERPLEXITY.CHAT,
    },
    grok: {
        generateChatUrl: PROVIDER_URLS.GROK.CHAT,
    },
    deepseek: {
        generateChatUrl: PROVIDER_URLS.DEEPSEEK.CHAT,
    },
};

/**
 * Provider-specific report naming strategy
 */
/** The provider-specific column shown in import report tables. */
export interface ProviderSpecificColumn {
    header: string;
    getValue: (adapter: unknown, chat: unknown) => number;
    /**
     * Count what actually landed in the note rather than what the raw export
     * declared.
     *
     * A provider whose column is "Attachments" cannot count from the raw chat:
     * files reconciled from outside the conversation payload (such as ChatGPT's
     * generated images in `library_files.json`) are invisible there, and one
     * file described by two entries would be counted twice. Columns with other
     * semantics — Claude artifacts, Perplexity turns — keep using `getValue`.
     */
    countsImportedAttachments?: boolean;
    /**
     * The column counts files the provider generated (Claude's artifacts), so
     * the completion dialog reports them beside the attachments. Left unset, a
     * column is only a figure for the report table — Perplexity's turns are
     * not artifacts.
     */
    countsArtifacts?: boolean;
}

export interface ReportNamingStrategy {
    /**
     * Extract report prefix from archive filename
     * @param zipFileName - Name of the imported ZIP file
     * @returns prefix for report naming (e.g., "2025.04.25")
     */
    extractReportPrefix(zipFileName: string): string;

    /**
     * Get provider name for folder organization
     * @returns provider name (e.g., "chatgpt", "claude")
     */
    getProviderName(): string;

    /**
     * Get provider-specific column info for reports
     * @returns column header and value extractor
     */
    getProviderSpecificColumn(): ProviderSpecificColumn;
}

/**
 * Report generation info returned by providers
 */
export interface ReportGenerationInfo {
    provider: string;
    prefix: string;
    folderPath: string; // e.g., "Reports/chatgpt"
    baseFileName: string; // e.g., "2025.04.25 - import report.md"
}

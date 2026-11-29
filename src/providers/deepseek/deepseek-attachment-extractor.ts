// SPDX-License-Identifier: GPL-3.0-or-later

import { StandardAttachment } from "../../types/standard";
import { ensureFolderExists } from "../../utils";
import { getFileCategory } from "../../utils/file-utils";
import { Logger } from "../../logger";
import type NexusAiChatImporterPlugin from "../../main";
import { ZipArchiveReader, writeZipEntryToVault } from "../../utils/zip-loader";
import { resolveAttachmentTarget } from "../../utils/attachment-target";
import { PROVIDER_URLS } from "../../config/constants";

/**
 * DeepSeek ships uploaded images under `chat_sessions/<session>_files/`,
 * referenced by `export_path` relative to the export root. Documents carry
 * `export_path: null`: DeepSeek only keeps the text it extracted from them.
 * The archive may hold the export at its root or inside one folder.
 */
export class DeepSeekAttachmentExtractor {
    private entryIndex = new WeakMap<ZipArchiveReader, Map<string, string>>();

    constructor(
        private plugin: NexusAiChatImporterPlugin,
        private logger: Logger
    ) {}

    async extractAttachments(
        zip: ZipArchiveReader,
        conversationId: string,
        attachments: StandardAttachment[],
        messageId?: string
    ): Promise<StandardAttachment[]> {
        const processed: StandardAttachment[] = [];
        for (const attachment of attachments) {
            try {
                processed.push(
                    await this.processAttachment(
                        zip,
                        conversationId,
                        attachment,
                        messageId
                    )
                );
            } catch (error) {
                const message =
                    error instanceof Error ? error.message : String(error);
                this.logger.error(
                    `Failed to process DeepSeek attachment: ${attachment.fileName} (conversation: ${conversationId})`,
                    message
                );
                processed.push({
                    ...attachment,
                    status: {
                        processed: false,
                        found: false,
                        reason: "extraction_failed",
                        note: `Processing failed: ${message}`,
                    },
                });
            }
        }
        return processed;
    }

    private async processAttachment(
        zip: ZipArchiveReader,
        conversationId: string,
        attachment: StandardAttachment,
        messageId?: string
    ): Promise<StandardAttachment> {
        const exportPath = attachment.fileId;
        if (!exportPath) {
            // DeepSeek keeps only the text it read from a document, and the
            // export carries neither the file nor that text.
            const url = PROVIDER_URLS.DEEPSEEK.CHAT(conversationId);
            return {
                ...attachment,
                extractedContent: `>>[!nexus_attachment] **${attachment.fileName}**\n>> ⚠️ Attachment not provided by export. [Open original conversation](${url})`,
                status: {
                    processed: true,
                    found: false,
                    reason: "not_in_export",
                },
            };
        }

        const zipPath = (await this.getEntryIndex(zip)).get(exportPath);
        const entry = zipPath ? zip.get(zipPath) : undefined;
        if (!entry) {
            return {
                ...attachment,
                status: {
                    processed: true,
                    found: false,
                    reason: "missing_from_export",
                },
            };
        }

        const deepseekFileId = String(
            attachment.providerMetadata?.deepseekFileId ?? exportPath
        );
        const originalName = attachment.fileName.replace(
            /[\\/:*?"<>|#^[\]]/g,
            "_"
        );
        const baseName = `deepseek_${conversationId.substring(
            0,
            8
        )}_${deepseekFileId.substring(0, 8)}_${originalName}`;

        const writeResult = await writeZipEntryToVault(
            entry,
            async (detection, bytes) => {
                const fileName =
                    /\.[a-z0-9]{2,5}$/i.test(baseName) ||
                    !detection.detectedExtension
                        ? baseName
                        : `${baseName}.${detection.detectedExtension}`;
                const folder = `${
                    this.plugin.settings.attachmentFolder
                }/deepseek/${getFileCategory(
                    fileName,
                    detection.detectedMimeType
                )}`;
                await ensureFolderExists(folder, this.plugin.app.vault);
                return resolveAttachmentTarget(
                    this.plugin.app.vault.adapter,
                    `${folder}/${fileName}`,
                    bytes
                );
            },
            this.plugin.app.vault
        );

        this.logger.debug?.(
            `DeepSeek attachment written for message ${messageId ?? "?"}`
        );

        return {
            ...attachment,
            fileName: writeResult.targetPath.split("/").pop() ?? baseName,
            fileType: writeResult.detectedMimeType ?? attachment.fileType,
            fileSize: writeResult.byteLength,
            url: writeResult.targetPath,
            status: {
                processed: true,
                found: true,
                localPath: writeResult.targetPath,
            },
        };
    }

    /** export_path → actual ZIP entry, tolerating one wrapping folder. */
    private async getEntryIndex(
        zip: ZipArchiveReader
    ): Promise<Map<string, string>> {
        const cached = this.entryIndex.get(zip);
        if (cached) return cached;

        const index = new Map<string, string>();
        for (const entry of await zip.listEntries()) {
            const path = entry.path;
            const at = path.indexOf("chat_sessions/");
            if (at < 0) continue;
            index.set(path.slice(at), path);
        }
        this.entryIndex.set(zip, index);
        return index;
    }
}

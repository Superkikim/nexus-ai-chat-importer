// SPDX-License-Identifier: GPL-3.0-or-later

import { StandardConversation, StandardMessage } from "../../types/standard";
import type NexusAiChatImporterPlugin from "../../main";
import {
    AttachmentExtractor,
    BaseProviderAdapter,
} from "../base/base-provider-adapter";
import { DeepSeekAttachmentExtractor } from "./deepseek-attachment-extractor";
import {
    convertDeepSeekSession,
    deriveDeepSeekTitle,
    toUnixSeconds,
} from "./deepseek-converter";
import { DeepSeekReportNamingStrategy } from "./deepseek-report-naming";
import { DeepSeekSession, isDeepSeekSession } from "./deepseek-types";

export class DeepSeekAdapter extends BaseProviderAdapter<DeepSeekSession> {
    private attachmentExtractor: DeepSeekAttachmentExtractor;
    private reportNamingStrategy = new DeepSeekReportNamingStrategy();
    // The analysis asks for update time, message count and exclusion of the
    // same session: convert it once.
    private converted = new WeakMap<DeepSeekSession, StandardConversation>();

    private convert(chat: DeepSeekSession): StandardConversation {
        let conversation = this.converted.get(chat);
        if (!conversation) {
            conversation = convertDeepSeekSession(chat);
            this.converted.set(chat, conversation);
        }
        return conversation;
    }

    constructor(plugin: NexusAiChatImporterPlugin) {
        super();
        this.attachmentExtractor = new DeepSeekAttachmentExtractor(
            plugin,
            plugin.logger
        );
    }

    detect(rawConversations: unknown[]): boolean {
        return (
            rawConversations.length > 0 &&
            isDeepSeekSession(rawConversations[0])
        );
    }

    getId(chat: DeepSeekSession): string {
        return chat.id || "";
    }

    getTitle(chat: DeepSeekSession): string {
        return deriveDeepSeekTitle(chat);
    }

    getCreateTime(chat: DeepSeekSession): number {
        return toUnixSeconds(chat.inserted_at);
    }

    getUpdateTime(chat: DeepSeekSession): number {
        return this.convert(chat).updateTime;
    }

    convertChat(chat: DeepSeekSession): StandardConversation {
        return convertDeepSeekSession(chat);
    }

    getProviderName(): string {
        return "deepseek";
    }

    getNewMessages(
        chat: DeepSeekSession,
        existingMessageIds: string[]
    ): StandardMessage[] {
        return this.convert(chat).messages.filter(
            (m) => !existingMessageIds.includes(m.id)
        );
    }

    getReportNamingStrategy() {
        return this.reportNamingStrategy;
    }

    getExclusionReason(chat: DeepSeekSession): string | null {
        return this.convert(chat).messages.length === 0 ? "no messages" : null;
    }

    protected getAttachmentExtractor(): AttachmentExtractor {
        return this.attachmentExtractor;
    }
}

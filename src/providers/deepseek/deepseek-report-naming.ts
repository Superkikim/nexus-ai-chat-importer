// SPDX-License-Identifier: GPL-3.0-or-later

import {
    ProviderSpecificColumn,
    ReportNamingStrategy,
} from "../../types/standard";
import { extractReportPrefixFromZip } from "../../utils/report-naming-utils";
import { isDeepSeekSession } from "./deepseek-types";

export class DeepSeekReportNamingStrategy implements ReportNamingStrategy {
    extractReportPrefix(zipFileName: string): string {
        // deepseek_data-<YYYY-MM-DD>.zip
        return extractReportPrefixFromZip(zipFileName, [
            /(\d{4})-(\d{2})-(\d{2})/,
        ]);
    }

    getProviderName(): string {
        return "deepseek";
    }

    getProviderSpecificColumn(): ProviderSpecificColumn {
        return {
            header: "Attachments",
            countsImportedAttachments: true,
            getValue: (_adapter: unknown, chat: unknown) => {
                if (!isDeepSeekSession(chat)) return 0;
                let count = 0;
                for (const m of chat.messages) {
                    for (const f of m.fragments) {
                        if (f.type === "FILE") {
                            count += ((f as { files?: unknown[] }).files ?? [])
                                .length;
                        }
                    }
                }
                return count;
            },
        };
    }
}

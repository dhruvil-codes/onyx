import { BackendChatSession } from "@/app/app/types";
import { PacketType, UserMessage } from "@/app/app/services/streamingModels";
import { UNNAMED_CHAT } from "@/lib/constants";
import { downloadFile } from "@/lib/download";
import type { RecordedMention } from "@/lib/chat/types";
import {
  mentionedAgent,
  mentionResponseParts,
} from "@/lib/timeline/chat/renderers/agent/mentionAnswers";

export type ChatExportFormat = "text" | "markdown";

// Only user/assistant turns carry conversational content worth exporting;
// system, tool-call, and reminder messages are internal plumbing.
const EXPORTABLE_MESSAGE_TYPES = new Set(["user", "assistant"]);

const UNKNOWN_AGENT = "Agent";
const STOPPED_NOTICE = "Stopped before the answer was complete.";

function roleLabel(messageType: string): string {
  if (messageType === "user") return "User";
  if (messageType === "assistant") return "Assistant";
  return messageType;
}

interface TranscriptEntry {
  role: string;
  text: string;
}

// Messages sent while a response ran join it as user_message packets, as the
// chat shows them. They come before its answer, which the last step writes.
// The agents that a question names with `@` answer first, each under its
// own name; the chat's agent continues as the assistant.
function transcriptEntries(session: BackendChatSession): TranscriptEntry[] {
  let responseIndex = 0;
  // Each answer's own question names its agents, also on another branch.
  const mentionsByQuestion = new Map<number, RecordedMention[]>(
    session.messages.flatMap((message) =>
      message.message_type === "user"
        ? [[message.message_id, message.mentions ?? []] as const]
        : []
    )
  );
  return session.messages.flatMap((message) => {
    const entries: TranscriptEntry[] = [];
    if (message.message_type === "assistant") {
      const questionMentions =
        message.parent_message === null
          ? undefined
          : mentionsByQuestion.get(message.parent_message);
      const packets = session.packets[responseIndex] ?? [];
      for (const packet of packets) {
        if (packet.obj.type !== PacketType.USER_MESSAGE) continue;
        // SAFETY: the type check above makes this a user_message packet.
        const text = (packet.obj as UserMessage).message.trim();
        if (text) entries.push({ role: roleLabel("user"), text });
      }
      responseIndex++;
      const parts = mentionResponseParts(packets);
      if (parts) {
        for (const answer of parts.answers) {
          const role =
            mentionedAgent(answer.agentId, questionMentions, [])?.name ||
            UNKNOWN_AGENT;
          // As the chat shows it: a failed or a stopped agent keeps its
          // heading, with a notice under the text that it wrote.
          const notice = answer.failed
            ? `${role} could not finish its answer.`
            : answer.answered
              ? ""
              : STOPPED_NOTICE;
          const text = [answer.text, notice].filter(Boolean).join("\n\n");
          if (text) entries.push({ role, text });
        }
        if (parts.ownText)
          entries.push({ role: roleLabel("assistant"), text: parts.ownText });
        return entries;
      }
    }
    const text = message.message.trim();
    if (EXPORTABLE_MESSAGE_TYPES.has(message.message_type) && text) {
      entries.push({ role: roleLabel(message.message_type), text });
    }
    return entries;
  });
}

function chatSessionToText(session: BackendChatSession, title: string): string {
  const blocks = transcriptEntries(session).map(
    (entry) => `${entry.role}:\n${entry.text}`
  );
  return [title, ...blocks].join("\n\n") + "\n";
}

function chatSessionToMarkdown(
  session: BackendChatSession,
  title: string
): string {
  const blocks = transcriptEntries(session).map(
    (entry) => `## ${entry.role}\n\n${entry.text}`
  );
  return [`# ${title}`, ...blocks].join("\n\n") + "\n";
}

// Collapse anything that isn't filename-safe so the download lands cleanly
// across operating systems.
function sanitizeFilename(name: string): string {
  const trimmed = name.trim() || UNNAMED_CHAT;
  return trimmed
    .replace(/[^a-z0-9-_ ]/gi, "_")
    .replace(/\s+/g, "_")
    .slice(0, 100);
}

/**
 * Fetch a chat session's full message history and trigger a browser download
 * of its transcript as either plain text or markdown.
 */
export async function exportChatSession(
  chatSessionId: string,
  chatName: string,
  format: ChatExportFormat,
  // A reader of a shared chat reads its shared copy.
  shared = false
): Promise<void> {
  const response = await fetch(
    `/api/chat/get-chat-session/${chatSessionId}${shared ? "?is_shared=True" : ""}`
  );
  if (!response.ok) {
    throw new Error(`Failed to fetch chat session: ${response.status}`);
  }
  const session: BackendChatSession = await response.json();

  const title = chatName.trim() || UNNAMED_CHAT;
  const base = sanitizeFilename(chatName);

  if (format === "markdown") {
    downloadFile(`${base}.md`, {
      content: chatSessionToMarkdown(session, title),
      mimeType: "text/markdown",
    });
  } else {
    downloadFile(`${base}.txt`, {
      content: chatSessionToText(session, title),
      mimeType: "text/plain",
    });
  }
}

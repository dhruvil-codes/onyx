"use client";

import { useContext } from "react";
import { useTranslations } from "next-intl";
import { Button, CopyButton, Text } from "@opal/components";
import { Section } from "@opal/layouts";
import { SvgArrowUpRight } from "@opal/icons";
import { StopReason } from "@/app/app/services/streamingModels";
import { useAgents } from "@/lib/agents/hooks";
import { useSpawnedSubagents } from "@/lib/chat/hooks";
import {
  SubagentLinksContext,
  useSubagentNavigation,
} from "@/lib/chat/subagents";
import type { MessageMention } from "@/lib/chat/types";
import type { GroupedPacket } from "@/lib/timeline/chat/hooks/packetProcessor";
import type { FullChatState } from "@/lib/timeline/chat/message/messageComponents/types";
import { RendererComponent } from "@/lib/timeline/chat/message/messageComponents/renderMessageComponent";
import { handleCopy } from "@/lib/timeline/chat/message/copyingUtils";
import {
  mentionAnswerText,
  mentionedAgent,
  readMentionAnswer,
} from "@/lib/timeline/chat/renderers/agent/mentionAnswers";
import AnswerAgentLabel, {
  withLoadableImage,
} from "@/sections/chat/AnswerAgentLabel";

const NO_CALLS: never[] = [];
const DONE = () => {};

interface MentionAnswerBlockProps {
  /** The call that ran the agent, with the agent's steps nested. */
  group: GroupedPacket;
  /** What the question named, which holds each agent's name. */
  mentions: readonly MessageMention[] | undefined;
  /** The root response's id: the agent's path in the chat names it. */
  responseId: number | undefined;
  chatState: FullChatState;
  nodeId: number;
  animate: boolean;
  stopPacketSeen: boolean;
  stopReason?: StopReason;
}

/**
 * The answer of an agent that the question named with `@`, in full, under
 * the agent's name and avatar, as a normal answer shows. A failed agent
 * shows its error under its name. A stopped agent keeps the text it wrote.
 * The agent's other work opens from a small control beside its name.
 */
export default function MentionAnswerBlock({
  group,
  mentions,
  responseId,
  chatState,
  nodeId,
  animate,
  stopPacketSeen,
  stopReason,
}: MentionAnswerBlockProps) {
  const t = useTranslations("chat.messages.mentionAnswer");
  const tStatus = useTranslations("chat.subagents.status");
  const answer = readMentionAnswer(group);
  const { agents } = useAgents();
  const named = mentionedAgent(answer.agentId, mentions, agents);
  const agent = withLoadableImage(
    {
      ...named,
      id: named?.id ?? -1,
      name: named?.name || t("unknownAgent"),
    },
    agents
  );
  const links = useContext(SubagentLinksContext);
  const { open } = useSubagentNavigation();
  const {
    agents: [subagent],
  } = useSpawnedSubagents(
    answer.agentId !== null && responseId !== undefined
      ? [`agent-${answer.agentId}-${responseId}`]
      : []
  );
  const text = mentionAnswerText(answer);
  const ended = answer.complete || stopPacketSeen;

  const actions = (
    <Section
      flexDirection="row"
      justifyContent="start"
      alignItems="center"
      width="fit"
      height="fit"
      gap={0.25}
    >
      {text && ended && (
        <CopyButton
          getCopyText={() => text}
          prominence="tertiary"
          size="sm"
          tooltip={t("copy", { name: agent.name })}
          data-testid="mention-answer-copy"
        />
      )}
      {links && subagent !== undefined && (
        <Button
          icon={SvgArrowUpRight}
          prominence="tertiary"
          size="sm"
          tooltip={t("open", { name: agent.name })}
          aria-label={t("open", { name: agent.name })}
          onClick={() => open(subagent)}
        />
      )}
    </Section>
  );

  return (
    <Section
      alignItems="stretch"
      justifyContent="start"
      gap={0}
      height="fit"
      data-testid="mention-answer"
      data-agent-id={answer.agentId ?? undefined}
    >
      <AnswerAgentLabel agent={agent} actions={actions} />
      {answer.textCalls.map((call) => (
        <div
          key={call.subTurnIndex}
          className="overflow-x-visible focus:outline-hidden select-text cursor-text"
          onCopy={handleCopy}
        >
          <RendererComponent
            packets={call.packets}
            nestedCalls={NO_CALLS}
            chatState={chatState}
            messageNodeId={nodeId}
            onComplete={DONE}
            animate={animate && !call.complete}
            stopPacketSeen={stopPacketSeen || call.complete}
            stopReason={stopReason}
          >
            {(results) => (
              <>
                {results.map((result, index) => (
                  <div key={index}>{result.content}</div>
                ))}
              </>
            )}
          </RendererComponent>
        </div>
      ))}
      {answer.failed ? (
        <Text
          as="p"
          font="secondary-body"
          color="status-error-05"
          data-testid="mention-answer-error"
        >
          {t("failed", { name: agent.name })}
        </Text>
      ) : (
        !text && (
          <Text as="p" font="secondary-body" color="text-03">
            {tStatus(
              !ended
                ? "running"
                : stopReason === StopReason.USER_CANCELLED
                  ? "stopped"
                  : "completed"
            )}
          </Text>
        )
      )}
    </Section>
  );
}

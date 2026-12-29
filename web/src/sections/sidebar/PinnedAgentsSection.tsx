"use client";

import { useEffect, useRef } from "react";
import { useTranslations } from "next-intl";
import {
  DndContext,
  closestCenter,
  type DragEndEvent,
  type SensorDescriptor,
  type SensorOptions,
} from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Button, SidebarTab } from "@opal/components";
import { Hoverable } from "@opal/core";
import { SvgX } from "@opal/icons";
import { SidebarLayouts, toast } from "@opal/layouts";
import { SidebarLoader } from "@opal/loaders";
import useOnMount from "@/hooks/useOnMount";
import {
  resetNewChatChip,
  useActiveAgent,
  useAgentStates,
  usePinnedAgents,
} from "@/lib/agents/hooks";
import { setAgentEnabled } from "@/lib/agents/svc";
import type { MinimalAgent } from "@/lib/agents/types";
import { isFixtureId } from "@/lib/dev/fixtureIds";
import { useAppPosition } from "@/lib/navigation/hooks";
import { noProp } from "@/lib/utils";
import AgentAvatar from "@/refresh-components/avatars/AgentAvatar";

interface PinnedAgentRowProps {
  agent: MinimalAgent;
  /** False for the current agent's row, which shows while its chat is open
   * and is not a pin. */
  pinned: boolean;
  selected: boolean;
  canWritePins: boolean;
  unpin: (agent: MinimalAgent) => void;
}

function PinnedAgentRow({
  agent,
  pinned,
  selected,
  canWritePins,
  unpin,
}: PinnedAgentRowProps) {
  const t = useTranslations("agents.modals");
  const mounted = useOnMount();
  const link = useAppPosition().linkToAgent(agent.id);
  const { attributes, listeners, setNodeRef, transform, isDragging } =
    useSortable({ id: agent.id, disabled: isFixtureId(agent.id) });

  const sortable = mounted && {
    ref: setNodeRef,
    style: {
      transform: CSS.Transform.toString(transform),
      ...(isDragging && { zIndex: 1000, position: "relative" as const }),
    },
    ...attributes,
    ...listeners,
  };

  return (
    <div data-testid="PinnedAgentRow" {...sortable}>
      <Hoverable.Root group="PinnedAgentRow/unpin">
        <SidebarTab
          icon={() => <AgentAvatar agent={agent} />}
          href={link.href}
          onClick={(event) => {
            link.onClick(event);
            // A click on the open agent chat's row starts it again.
            if (event.defaultPrevented) resetNewChatChip();
          }}
          selected={selected}
          rightChildren={
            // Only Pin or a drag pins; the current agent's row is not a pin.
            pinned && (
              <Hoverable.Item group="PinnedAgentRow/unpin">
                <Button
                  icon={SvgX}
                  prominence="internal"
                  size="sm"
                  disabled={!canWritePins || isFixtureId(agent.id)}
                  onClick={noProp(() => unpin(agent))}
                  tooltip={t("agentButton.unpin.tooltip")}
                />
              </Hoverable.Item>
            )
          }
        >
          {agent.name}
        </SidebarTab>
      </Hoverable.Root>
    </div>
  );
}

interface PinnedAgentsSectionProps {
  sensors: SensorDescriptor<SensorOptions>[];
}

/** Whether a pin must turn the agent on first: when it is off, and while
 * its state loads or after that load failed, as it may be off. */
export function needsTurningOn(
  state: { active: boolean } | undefined
): boolean {
  return state?.active !== true;
}

/** Runs `task` after the tasks queued on `queue` before it, so the tasks
 * write in the order they were made. */
export function inOrder(
  queue: { current: Promise<unknown> },
  task: () => Promise<void>
): Promise<void> {
  const run = queue.current.then(task);
  queue.current = run.catch(() => undefined);
  return run;
}

/** The pins of a drag, in its order, from the pins as they are now: a pin
 * removed while the drag's agent was being turned on stays removed, and one
 * added meanwhile stays, last. */
export function pinsAfterDrag(
  dragged: readonly MinimalAgent[],
  current: readonly MinimalAgent[],
  draggedId: number
): MinimalAgent[] {
  const currentIds = new Set(current.map((agent) => agent.id));
  const kept = dragged.filter(
    (agent) => agent.id === draggedId || currentIds.has(agent.id)
  );
  const keptIds = new Set(kept.map((agent) => agent.id));
  return [...kept, ...current.filter((agent) => !keptIds.has(agent.id))];
}

/** The pinned agents, then the current agent when it is not pinned. The
 * Assistant (id 0) never shows. */
export default function PinnedAgentsSection({
  sensors,
}: PinnedAgentsSectionProps) {
  const t = useTranslations();
  const activeAgent = useActiveAgent();
  const appPosition = useAppPosition();
  const {
    pinnedAgents,
    togglePinnedAgent,
    updatePinnedAgents,
    canWritePins,
    isLoading,
  } = usePinnedAgents();
  // A pointer drop fires one click on the link under it; this swallows it.
  const dragged = useRef(false);
  const drags = useRef<Promise<void>>(Promise.resolve());
  // The pins as they are now, for a drag that waits to turn its agent on.
  const latestPins = useRef(pinnedAgents);
  useEffect(() => {
    latestPins.current = pinnedAgents;
  }, [pinnedAgents]);
  const pinFailed = () => toast.error(t("agents.card.pinFailed.message"));

  const { stateOf, refresh: refreshStates } = useAgentStates();
  // The pin list does not turn on an agent the user disabled, so a pin made
  // here adds it first, as the agent's own Pin does. A reorder of agents that
  // are pinned already never turns one on.
  async function addIfOff(agent: MinimalAgent) {
    if (!needsTurningOn(stateOf(agent.id))) return;
    await setAgentEnabled(agent.id, true);
    await refreshStates();
  }

  // The hook queues the writes of every caller in order.
  function unpin(agent: MinimalAgent) {
    togglePinnedAgent(agent, false).catch(pinFailed);
  }

  const isPinned = (id: number) => pinnedAgents.some((a) => a.id === id);
  const unpinnedCurrent =
    activeAgent && !isPinned(activeAgent.id) ? activeAgent : undefined;
  const visibleAgents = [
    ...pinnedAgents,
    ...(unpinnedCurrent ? [unpinnedCurrent] : []),
  ].filter((agent) => agent.id !== 0);
  const ids = visibleAgents.map((agent) => agent.id);

  const highlightable =
    appPosition.isAgent() ||
    appPosition.isNewSession() ||
    appPosition.isChat() ||
    appPosition.isSharedChat();

  function handleDragEnd({ active, over }: DragEndEvent) {
    const from = ids.indexOf(Number(active.id));
    const to = over ? ids.indexOf(Number(over.id)) : -1;
    if (from === -1 || to === -1 || from === to) return;
    // Dragging the unpinned current agent pins it; other drags only reorder.
    const newPins = arrayMove(visibleAgents, from, to).filter(
      (agent) => agent !== unpinnedCurrent || agent.id === active.id
    );
    const pinsCurrent =
      unpinnedCurrent !== undefined && unpinnedCurrent.id === active.id;
    // Drags write one at a time, in order, so a drag that waits to turn its
    // agent on cannot write after a newer reorder.
    void inOrder(drags, async () => {
      if (pinsCurrent) await addIfOff(unpinnedCurrent);
      await updatePinnedAgents(
        pinsAfterDrag(newPins, latestPins.current, Number(active.id))
      );
    }).catch(pinFailed);
  }

  if (!isLoading && visibleAgents.length === 0) return null;

  return (
    <div
      data-testid="AppSidebar/pinned-agents"
      onPointerDownCapture={() => {
        dragged.current = false;
      }}
      onClickCapture={(event) => {
        // A keyboard click (detail 0) never comes from a drop.
        if (!dragged.current || event.detail === 0) return;
        dragged.current = false;
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragStart={() => {
          dragged.current = true;
        }}
        onDragEnd={handleDragEnd}
        onDragCancel={() => {
          dragged.current = false;
        }}
      >
        <SidebarLayouts.Section
          title={t("sidebar.appSidebar.pinnedAgents.title")}
        >
          <SortableContext items={ids} strategy={verticalListSortingStrategy}>
            {isLoading ? (
              <SidebarLoader count={3} />
            ) : (
              visibleAgents.map((agent) => (
                <PinnedAgentRow
                  key={agent.id}
                  agent={agent}
                  pinned={agent !== unpinnedCurrent}
                  selected={highlightable && activeAgent?.id === agent.id}
                  canWritePins={canWritePins}
                  unpin={unpin}
                />
              ))
            )}
          </SortableContext>
        </SidebarLayouts.Section>
      </DndContext>
    </div>
  );
}

// `@` in a new chat picks the chat's agent. `@` in an existing chat names
// agents that run as subagents for one message; the chat's agent stays.
import { test, expect, type Browser } from "@tests/e2e/fixtures/base";
import type { Page } from "@playwright/test";
import { ChatPage } from "@tests/e2e/chat/ChatPage";
import { AppSidebarPage } from "@tests/e2e/pages/AppSidebarPage";
import { ProjectPage } from "@tests/e2e/pages/ProjectPage";
import { sendMessage } from "@tests/e2e/utils/chatActions";
import { OnyxApiClient } from "@tests/e2e/utils/onyxApiClient";

const STARTER = "What is the travel budget?";

interface SentMention {
  type: string;
  persona_id?: number;
}

/** Sends `message` and returns the agents that its request named. With
 * `afterTiles`, the text goes after the tiles already in the input: a fill
 * would remove them. */
async function sentAgents(page: Page, message: string, afterTiles = false) {
  const request = page.waitForRequest(/\/api\/chat\/send-chat-message/);
  if (afterTiles) {
    const chat = new ChatPage(page);
    await chat.inputBar.typeText(` ${message}`);
    await chat.inputBar.sendButton.click();
    await expect(chat.humanMessages.last()).toContainText(message, {
      timeout: 30000,
    });
    await chat.expectLatestReplyComplete();
  } else {
    await sendMessage(page, message);
  }
  const { mentions } = (await request).postDataJSON() as {
    mentions: SentMention[];
  };
  return mentions
    .filter((mention) => mention.type === "agent")
    .map((mention) => mention.persona_id);
}

test.describe("Agent mentions with @", () => {
  let agentId: number;
  const agentName = `E2E Mention ${Date.now()}`;

  test.beforeAll(async ({ browser }: { browser: Browser }) => {
    const context = await browser.newContext({
      storageState: "admin_auth.json",
    });
    agentId = await new OnyxApiClient(context.request).createAgent(
      agentName,
      "Answers mention questions.",
      { starterMessages: [STARTER] }
    );
    await context.close();
  });

  test.afterAll(async ({ browser }: { browser: Browser }) => {
    const context = await browser.newContext({
      storageState: "admin_auth.json",
    });
    await new OnyxApiClient(context.request).deleteAgent(agentId);
    await context.close();
  });

  test("an @ pick in a new chat starts the chat with that agent", async ({
    page,
  }) => {
    const chat = new ChatPage(page);
    await chat.goto();
    await chat.inputBar.pickAgent("e2e", agentId);

    // The greeting names the picked agent, as a bookmark does.
    await expect(chat.agentWelcome).toContainText(agentName);
    await expect(chat.starterPrompt(STARTER)).toBeVisible();
    await chat.inputBar.expectNoText("@e2e");

    const created = page.waitForRequest(/\/api\/chat\/create-chat-session/);
    expect(await sentAgents(page, "first question")).toEqual([]);
    const session = (await created).postDataJSON() as { persona_id: number };
    expect(session.persona_id).toBe(agentId);
    await expect(chat.titleAgent).toContainText(agentName);

    await page.reload();
    await expect(chat.titleAgent).toContainText(agentName);
    await expect(chat.answerAgent(0)).toContainText(agentName);
  });

  test("New Session after an @ pick opens an Onyx chat", async ({ page }) => {
    const chat = new ChatPage(page);
    await chat.goto();
    await chat.inputBar.pickAgent("e2e", agentId);
    await expect(chat.agentWelcome).toContainText(agentName);

    await new AppSidebarPage(page).newSession();
    await expect(chat.onyxWelcome).toBeVisible();
    await expect(chat.agentWelcome).toBeHidden();
  });

  test("/app?agentId=N creates a chat whose agent is N", async ({ page }) => {
    const chat = new ChatPage(page);
    await page.goto(`/app?agentId=${agentId}`);
    await expect(chat.agentWelcome).toContainText(agentName);
    await expect(chat.starterPrompt(STARTER)).toBeVisible();

    const created = page.waitForRequest(/\/api\/chat\/create-chat-session/);
    expect(await sentAgents(page, "bookmark question")).toEqual([]);
    const session = (await created).postDataJSON() as { persona_id: number };
    expect(session.persona_id).toBe(agentId);
    await expect(chat.answerAgent(0)).toContainText(agentName);
  });

  test("@ in an existing chat runs the agent for one message", async ({
    page,
  }) => {
    const chat = new ChatPage(page);
    await chat.goto();
    expect(await sentAgents(page, "question for Onyx")).toEqual([]);
    await expect(chat.aiMessage(0)).toBeVisible();

    await chat.inputBar.pickAgent("e2e", agentId);
    await expect(chat.inputBar.agentMentionTiles).toHaveCount(1);
    await expect(chat.inputBar.agentMentionTiles).toContainText(agentName);
    expect(await sentAgents(page, "what do you think?", true)).toEqual([
      agentId,
    ]);

    await expect(chat.mentionAnswers).toHaveCount(1);
    await expect(chat.mentionAnswers).toContainText(agentName);
    await expect(chat.inputBar.agentMentionTiles).toHaveCount(0);
    // The chat's own agent stays the chat's agent.
    await expect(chat.titleAgent).toBeHidden();
    expect(await sentAgents(page, "and Onyx again")).toEqual([]);

    await page.reload();
    await expect(chat.mentionAnswers).toHaveCount(1);
    await expect(chat.mentionAnswers).toContainText(agentName);
  });

  test("a project chat offers no agents", async ({ page }) => {
    const api = new OnyxApiClient(page.request);
    const projectId = await api.createProject(`E2E Mention ${Date.now()}`);
    try {
      const chat = new ChatPage(page);
      const agentCatalog = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === "/api/persona" && response.ok()
      );
      await new ProjectPage(page).goto(projectId);
      await agentCatalog;
      await chat.inputBar.textbox.click();
      await chat.inputBar.textbox.pressSequentially("@e2e");
      await expect(chat.inputBar.skillPicker).toBeHidden();
    } finally {
      await api.deleteProject(projectId);
    }
  });
});

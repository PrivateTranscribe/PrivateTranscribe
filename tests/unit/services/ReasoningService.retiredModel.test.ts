import { beforeEach, describe, expect, it, vi } from "vitest";
import { localStorageMock } from "../../setup";

vi.mock("../../../src/helpers/contextPipeline", () => ({
  getContext: vi.fn(),
  extractFileContent: vi.fn(),
  isLlmContextEnhancementEnabled: () => false,
  isLlmFileContentEnabled: () => false,
}));
vi.mock("../../../src/utils/logger", () => ({ default: { logReasoning: vi.fn() } }));
import ReasoningService from "../../../src/services/ReasoningService";
import { API_ENDPOINTS } from "../../../src/config/constants";

const OPENAI_BASE = API_ENDPOINTS.OPENAI_BASE;
const PREF_KEY = "openAiEndpointPreference";

function reply(status: number, body: unknown) {
  return { ok: status < 400, status, statusText: "", json: vi.fn().mockResolvedValue(body) };
}

function requests(): Array<{ url: string; body: any }> {
  return vi.mocked(global.fetch).mock.calls.map(([url, init]) => ({
    url: String(url),
    body: JSON.parse(String((init as RequestInit)?.body ?? "{}")),
  }));
}

function storedPreference(): string | undefined {
  return JSON.parse(localStorageMock.getItem(PREF_KEY) ?? "{}")[OPENAI_BASE];
}

beforeEach(() => {
  localStorageMock.clear();
  window.localStorage = localStorageMock;
  (ReasoningService as any).openAiEndpointPreference.clear();
  localStorageMock.setItem("reasoningProvider", "openai");
  window.electronAPI = { getOpenAIKey: vi.fn().mockResolvedValue("sk-openai") } as any;
});

describe("a model OpenAI has shut down", () => {
  it("does not move OpenAI's address to chat completions for good", async () => {
    const notFound = {
      error: {
        message: "The model `gpt-5-mini` does not exist or you do not have access to it.",
        code: "model_not_found",
      },
    };
    global.fetch = vi.fn().mockResolvedValue(reply(404, notFound)) as any;

    await expect(
      ReasoningService.processText("clean this", "gpt-5-mini", null, { maxRetries: 0 })
    ).rejects.toThrow(/does not exist/);

    expect(requests()[0].url).toBe(`${OPENAI_BASE}/responses`);
    expect(storedPreference()).toBeUndefined();
    expect((ReasoningService as any).openAiEndpointPreference.get(OPENAI_BASE)).toBeUndefined();
  });

  it("still remembers chat completions for an address with no Responses API", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(reply(404, { error: { message: "Not found" } }))
      .mockResolvedValueOnce(
        reply(200, { choices: [{ message: { content: "Cleaned." }, finish_reason: "stop" }] })
      ) as any;

    await expect(
      ReasoningService.processText("clean this", "gpt-6-luna", null, { maxRetries: 0 })
    ).resolves.toBe("Cleaned.");
    expect(storedPreference()).toBe("chat");
  });
});

describe("cleanup through chat completions", () => {
  // The e2e specs only reach the Responses API, so this drives the other path.
  it("sends the replacement model with no reasoning effort and no temperature", async () => {
    localStorageMock.setItem(PREF_KEY, JSON.stringify({ [OPENAI_BASE]: "chat" }));
    global.fetch = vi
      .fn()
      .mockResolvedValue(
        reply(200, { choices: [{ message: { content: "Cleaned." }, finish_reason: "stop" }] })
      ) as any;

    await expect(
      ReasoningService.processText("clean this", "gpt-6-luna", null, { maxRetries: 0 })
    ).resolves.toBe("Cleaned.");

    const [first] = requests();
    expect(first.url).toBe(`${OPENAI_BASE}/chat/completions`);
    expect(first.body.model).toBe("gpt-6-luna");
    expect(first.body.reasoning_effort).toBe("none");
    expect(first.body.temperature).toBeUndefined();
    expect(first.body.messages.length).toBeGreaterThan(0);
  });
});

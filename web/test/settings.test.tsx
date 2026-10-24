// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SettingsResponse } from "../../src/shared/api-types";
import { SettingsPage } from "../src/components/SettingsPage";

const SETTINGS: SettingsResponse = {
  version: "v1",
  path: "/b/.board/config.yaml",
  claudeModels: ["claude-opus-5-5", "claude-sonnet-5-5"],
  values: {
    general: { planGate: true, maxTurns: 60, maxUsd: 5, concurrency: 1, verifyRetries: 2 },
    stages: {
      research: { executor: "claude", model: "claude-sonnet-5-5" },
      plan: { executor: "claude", model: "claude-opus-5-5" },
      implement: { executor: "claude", model: "claude-opus-5-5" },
      verify: { executor: "claude", model: "claude-sonnet-5-5" },
    },
    repos: [{ path: "~/src/app", setup: null, test: "npm test", pr: null }],
    opencode: { models: ["opencode/glm-5.3-flash-free"] },
    browser: { headless: false, channel: "chrome" },
    notes: { vault: null },
  },
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** GET returns SETTINGS; PUT answers with `put` (status and body). */
function mockApi(put: { status: number; body: unknown } = { status: 200, body: { message: "Saved to config.yaml.", settings: { ...SETTINGS, version: "v2" } } }) {
  const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
    const res = init?.method === "PUT" ? put : { status: 200, body: SETTINGS };
    return new Response(JSON.stringify(res.body), { status: res.status, headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

const section = (name: string) => screen.getByRole("region", { name });
const putBody = (fetch: ReturnType<typeof mockApi>) => JSON.parse(fetch.mock.calls.find((c) => c[1]?.method === "PUT")![1]!.body as string);

describe("SettingsPage", () => {
  it("saves a section with the version it read", async () => {
    const fetch = mockApi();
    const notify = vi.fn();
    const onSaved = vi.fn();
    render(<SettingsPage notify={notify} onClose={() => {}} onSaved={onSaved} />);
    const general = await screen.findByRole("region", { name: "Gates and budget" });
    const save = within(general).getByRole("button", { name: "Save" });
    expect(save).toHaveProperty("disabled", true);

    fireEvent.change(within(general).getByLabelText("Cards running at once"), { target: { value: "3" } });
    fireEvent.click(save);
    await waitFor(() => expect(notify).toHaveBeenCalledWith("Saved to config.yaml.", "ok"));
    expect(fetch.mock.calls.at(-1)![0]).toBe("/api/settings/general");
    expect(putBody(fetch)).toEqual({ version: "v1", values: { ...SETTINGS.values.general, concurrency: 3 } });
    expect(onSaved).toHaveBeenCalled();
  });

  it("asks before letting agents change a new repo or push from it", async () => {
    const fetch = mockApi();
    render(<SettingsPage notify={() => {}} onClose={() => {}} onSaved={() => {}} />);
    const repos = await screen.findByRole("region", { name: "Repos" });
    fireEvent.click(within(repos).getByLabelText("Allow draft pull requests"));
    fireEvent.click(within(repos).getByRole("button", { name: "Add repo" }));
    const paths = within(repos).getAllByLabelText("Path");
    fireEvent.change(paths[1]!, { target: { value: "~/src/other" } });
    fireEvent.click(within(repos).getByRole("button", { name: "Save" }));

    expect(
      within(repos).getByRole("group", { name: "Save and let agents change ~/src/other, and let Tequio push branches and open pull requests for ~/src/app?" }),
    ).toBeTruthy();
    expect(fetch.mock.calls.some((c) => c[1]?.method === "PUT")).toBe(false);
    fireEvent.click(within(repos).getByRole("button", { name: "Yes, save" }));
    await waitFor(() => expect(fetch.mock.calls.some((c) => c[1]?.method === "PUT")).toBe(true));
    expect(putBody(fetch).values).toEqual([
      { path: "~/src/app", setup: null, test: "npm test", pr: { remote: null, base: null } },
      { path: "~/src/other", setup: null, test: null, pr: null },
    ]);
  });

  it("names a new repo once when it also gets pull requests", async () => {
    mockApi();
    render(<SettingsPage notify={() => {}} onClose={() => {}} onSaved={() => {}} />);
    const repos = await screen.findByRole("region", { name: "Repos" });
    fireEvent.click(within(repos).getByRole("button", { name: "Add repo" }));
    fireEvent.change(within(repos).getAllByLabelText("Path")[1]!, { target: { value: "~/src/new" } });
    fireEvent.click(within(repos).getAllByLabelText("Allow draft pull requests")[1]!);
    fireEvent.click(within(repos).getByRole("button", { name: "Save" }));
    expect(within(repos).getByRole("group", { name: "Save and let agents change ~/src/new (and push branches and open pull requests for it)?" })).toBeTruthy();
  });

  it("asks before allowing a new OpenCode model, and offers only allowed models to OpenCode stages", async () => {
    mockApi();
    render(<SettingsPage notify={() => {}} onClose={() => {}} onSaved={() => {}} />);
    const oc = await screen.findByRole("region", { name: "OpenCode models" });
    fireEvent.change(within(oc).getByLabelText("New OpenCode model"), { target: { value: "opencode/new-free" } });
    fireEvent.click(within(oc).getByRole("button", { name: "Add" }));
    fireEvent.click(within(oc).getByRole("button", { name: "Save" }));
    expect(within(oc).getByRole("group").getAttribute("aria-label")).toMatch(/^Allow opencode\/new-free\?/);

    const stages = section("Stages");
    fireEvent.change(within(stages).getByLabelText("research executor"), { target: { value: "opencode" } });
    const models = within(stages).getByLabelText("research model") as HTMLSelectElement;
    expect([...models.options].map((o) => o.value)).toEqual(["opencode/glm-5.3-flash-free"]);
    expect(models.value).toBe("opencode/glm-5.3-flash-free");
  });

  it("asks before turning the plan gate off", async () => {
    mockApi();
    render(<SettingsPage notify={() => {}} onClose={() => {}} onSaved={() => {}} />);
    const general = await screen.findByRole("region", { name: "Gates and budget" });
    fireEvent.click(within(general).getByLabelText("Pause for plan approval"));
    fireEvent.click(within(general).getByRole("button", { name: "Save" }));
    expect(within(general).getByRole("group").getAttribute("aria-label")).toMatch(/^Turn the plan gate off\?/);
  });

  it("says config.yaml changed and saves nothing on a conflict", async () => {
    mockApi({ status: 409, body: { error: "config.yaml changed on disk since you opened Settings. Reload to see the current values; nothing was saved." } });
    const notify = vi.fn();
    render(<SettingsPage notify={notify} onClose={() => {}} onSaved={() => {}} />);
    const browser = await screen.findByRole("region", { name: "Browser" });
    fireEvent.click(within(browser).getByLabelText("Hide the browser window (headless)"));
    fireEvent.click(within(browser).getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("button", { name: "Reload the current values" })).toBeTruthy();
    expect(notify).toHaveBeenCalledWith(expect.stringMatching(/changed on disk/), "error");
  });

  it("lets a Claude stage use a model that isn't on the list", async () => {
    mockApi();
    render(<SettingsPage notify={() => {}} onClose={() => {}} onSaved={() => {}} />);
    const stages = await screen.findByRole("region", { name: "Stages" });
    fireEvent.change(within(stages).getByLabelText("verify model"), { target: { value: "__other__" } });
    fireEvent.change(within(stages).getByLabelText("verify model name"), { target: { value: "claude-haiku-5-5" } });
    expect(within(stages).getByRole("button", { name: "Revert" })).toHaveProperty("disabled", false);
  });
});

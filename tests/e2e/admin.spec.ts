import { test, expect } from "@playwright/test";
const stamp = Date.now().toString(36);
test("admin registers servers, publishes tools, issues a token and observes execution", async ({
  page,
  request,
}) => {
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push(e.message));
  await page.goto("/admin/servers");
  await expect(
    page.getByRole("heading", { name: "MCPサーバー", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "サーバーを追加", exact: true })
    .click();
  await page.getByLabel("サーバー名", { exact: true }).fill(`Alpha ${stamp}`);
  await page.getByLabel("名前空間").fill(`a_${stamp}`);
  await page.getByLabel("接続先URL").fill("http://localhost:8791/mcp/a");
  await page
    .getByRole("button", { name: "サーバーを追加", exact: true })
    .last()
    .click();
  const row = page.getByRole("row").filter({
    has: page.getByRole("link", { name: `Alpha ${stamp}`, exact: true }),
  });
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "接続テスト", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("接続できました");
  await row.getByRole("button", { name: "再取得", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("更新しました");
  await page.goto("/admin/groups");
  await page
    .getByRole("button", { name: "グループを追加", exact: true })
    .click();
  await page.getByLabel("グループ名", { exact: true }).fill(`Group ${stamp}`);
  await page.getByLabel("URLスラッグ").fill(`g-${stamp}`);
  await page.getByLabel(`Alpha ${stamp}`, { exact: true }).check();
  await page
    .getByRole("button", { name: "所属サーバーの全ツールを選択" })
    .click();
  await page
    .getByRole("button", { name: "グループを追加", exact: true })
    .last()
    .click();
  await expect(
    page.getByRole("link", { name: `Group ${stamp}`, exact: true }),
  ).toBeVisible();
  await page.goto("/admin/tokens");
  await page
    .getByRole("button", { name: "トークンを発行", exact: true })
    .click();
  await page.getByLabel("トークン名").fill(`Token ${stamp}`);
  await page.getByLabel(`Group ${stamp}`, { exact: true }).check();
  await page
    .getByRole("button", { name: "トークンを発行", exact: true })
    .last()
    .click();
  await expect(page.getByRole("dialog")).toBeVisible();
  const token = await page.locator("#issued-token").innerText();
  expect(token).toMatch(/^mcp_/);
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(page.locator("#issued-token")).toBeEmpty();
  const response = await request.post(`/mcp/g-${stamp}`, {
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
    },
    data: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: `a_${stamp}__echo`,
        arguments: { text: "browser-secret-input" },
      },
    },
  });
  expect(response.ok()).toBeTruthy();
  expect(await response.text()).toContain("browser-secret-input");
  await page.goto("/admin/logs");
  await page
    .getByPlaceholder("ツール・サーバー・リクエストID")
    .fill(`a_${stamp}__echo`);
  await page.getByRole("button", { name: "検索", exact: true }).click();
  await expect(
    page
      .getByRole("row")
      .filter({ has: page.getByText(`a_${stamp}__echo`, { exact: true }) })
      .getByRole("cell", { name: "成功", exact: false }),
  ).toBeVisible();
  await expect(page.locator("main")).not.toContainText("browser-secret-input");
  await page.goto("/admin/tools");
  await page
    .getByRole("link", { name: `a_${stamp}__echo`, exact: true })
    .click();
  await page.getByLabel("有効", { exact: true }).uncheck();
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("保存しました");
  const denied = await request.post(`/mcp/g-${stamp}`, {
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
    },
    data: {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: `a_${stamp}__echo`, arguments: { text: "blocked" } },
    },
  });
  expect(await denied.text()).toContain("item_denied");
  await page.goto("/admin/dashboard");
  await expect(page.getByText("最近の実行", { exact: true })).toBeVisible();
  await page.screenshot({
    path: "test-results/dashboard-light.png",
    fullPage: true,
  });
  await page.getByRole("button", { name: "テーマを切り替える" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.screenshot({
    path: "test-results/dashboard-dark.png",
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({
    path: "test-results/dashboard-mobile.png",
    fullPage: true,
  });
  expect(problems).toEqual([]);
});

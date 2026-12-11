/** 从当前侧栏入口打开设置：移动端收在“更多”菜单，桌面保留独立按钮。 */
export async function openSidebarSettings(page, settingsLabel = "Settings") {
  const rail = page.locator(".sidebar-rail");
  await rail.waitFor({ state: "visible" });
  if (await rail.locator('.sidebar-rail-tool[aria-haspopup="menu"]').isVisible()) {
    await rail.locator('.sidebar-rail-tool[aria-haspopup="menu"]').click();
    await page.getByRole("menuitem", { name: settingsLabel, exact: true }).click();
    return;
  }
  await rail.getByRole("button", { name: settingsLabel, exact: true }).click();
}

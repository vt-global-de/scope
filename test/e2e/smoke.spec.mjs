import { expect, test } from "@playwright/test";

test("loads the Scope overview and primary navigation", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveTitle(/Scope/);
  await expect(page.locator("#brand-link")).toBeVisible();
  await expect(page.locator("#overview-nav-link")).toBeVisible();
  await expect(page.locator("#dashboard-nav-link")).toBeVisible();
  await expect(page.locator("#servers-nav-link")).toBeVisible();
  await expect(page.locator("#admin-nav-link")).toBeHidden();
  await expect(page.locator("#theme-toggle .theme-icon")).toHaveCount(2);
  await page.locator("#dashboard-nav-link").click();
  await expect(page.locator(".card .arrow")).toHaveCount(0);
  await expect(page.locator(".service-card-utilities .target-info-button").first()).toBeVisible();
  await page.locator(".service-card-utilities .target-info-button").first().click();
  await expect(page.locator("#target-details-dialog")).toBeVisible();
  await expect(page.locator("#target-details-content .target-check-row")).toHaveCount(1);
  await page.locator("#target-details-close").click();
  await expect(page.locator("#service-inbox-button")).toBeVisible();
  await page.locator("#service-inbox-button").click();
  await expect(page.locator("#service-inbox-dialog")).toBeVisible();
  await expect(page.locator(".service-inbox-provider")).toHaveCount(1, { timeout: 10000 });
  await expect(page.locator(".service-inbox-provider")).toHaveAttribute("data-status", /^(up|down)$/);
  await expect(page.locator("#service-inbox-services-view")).toBeVisible();
  await expect(page.locator("#service-inbox-providers-view")).toBeHidden();
  await page.locator('[data-service-inbox-view="providers"]').click();
  await expect(page.locator("#service-inbox-services-view")).toBeHidden();
  await expect(page.locator("#service-inbox-providers-view")).toBeVisible();
  await expect(page.locator(".service-inbox-provider")).toBeVisible();
  const crowdedProviderLayout = await page.locator("#service-inbox-providers-view").evaluate((view) => {
    const grid = view.querySelector("#service-inbox-providers");
    const card = grid.querySelector(".service-inbox-provider");
    for (let index = 0; index < 80; index += 1) grid.append(card.cloneNode(true));
    return { clientHeight: view.clientHeight, scrollHeight: view.scrollHeight };
  });
  expect(crowdedProviderLayout.clientHeight).toBeGreaterThan(0);
  expect(crowdedProviderLayout.scrollHeight).toBeGreaterThan(crowdedProviderLayout.clientHeight);
  const serviceInboxLayout = await page.locator("#service-inbox-dialog").evaluate((dialog) => ({
    dialogOverflow: getComputedStyle(dialog).overflow,
    bodyOverflow: getComputedStyle(document.body).overflow,
    providerOverflow: getComputedStyle(dialog.querySelector("#service-inbox-providers-view")).overflowY,
    clientWidth: dialog.clientWidth,
    scrollWidth: dialog.scrollWidth
  }));
  expect(serviceInboxLayout.dialogOverflow).toBe("hidden");
  expect(serviceInboxLayout.bodyOverflow).toBe("hidden");
  expect(serviceInboxLayout.providerOverflow).toBe("auto");
  expect(serviceInboxLayout.scrollWidth).toBeLessThanOrEqual(serviceInboxLayout.clientWidth + 1);
  await page.locator('[data-service-inbox-view="services"]').click();
  await expect(page.locator("#service-inbox-services-view")).toBeVisible();
  const serviceViewHeight = await page.locator("#service-inbox-services-view").evaluate((view) => view.clientHeight);
  expect(serviceViewHeight).toBeGreaterThan(0);
  await page.mouse.click(1, 1);
  await expect(page.locator("#service-inbox-dialog")).toBeVisible();
  await page.locator("#proposal-list").evaluate((list) => {
    const editor = document.createElement("div");
    editor.className = "proposal-editor";
    list.append(editor);
  });
  await page.locator("#service-inbox-refresh").click();
  await expect(page.locator("#service-inbox-refresh")).toBeEnabled({ timeout: 10000 });
  await expect(page.locator("#proposal-list > .proposal-editor")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(page.locator("#service-inbox-dialog")).toBeVisible();
  await page.locator("#service-inbox-close").click();
  await expect(page.locator("#service-inbox-dialog")).toBeHidden();
  await expect(page.locator("#config-error")).toHaveCount(0);
});

test("offers protocol-specific remote controls without overflowing the session", async ({ page }) => {
  await page.goto("/");
  await page.locator("#session-view").evaluate((session) => {
    session.hidden = false;
    session.dataset.protocol = "ssh";
    session.dataset.connectionState = "connected";
  });

  await expect(page.locator('[data-hotkey="ctrl-c"]')).toBeVisible();
  await expect(page.locator('[data-hotkey="ctrl-alt-delete"]')).toBeHidden();
  await expect(page.locator("#rdp-quality-control")).toBeHidden();

  await page.locator("#session-view").evaluate((session) => { session.dataset.protocol = "rdp"; });
  await page.locator("#rdp-quality-control").evaluate((control) => { control.hidden = false; });
  await expect(page.locator('[data-hotkey="ctrl-alt-delete"]')).toBeVisible();
  await expect(page.locator('[data-hotkey="ctrl-c"]')).toBeHidden();
  await expect(page.locator("#rdp-quality")).toHaveValue("performance");

  const dimensions = await page.locator("#session-view").evaluate((session) => ({
    clientWidth: session.clientWidth,
    scrollWidth: session.scrollWidth
  }));
  expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.clientWidth + 1);
});

for (const device of [
  { name: "smartphone", width: 390, height: 844, mobile: true },
  { name: "tablet", width: 820, height: 1180, mobile: false }
]) {
  test(`keeps the dashboard usable on a ${device.name} viewport`, async ({ page }) => {
    await page.setViewportSize({ width: device.width, height: device.height });
    await page.goto("/");
    await page.locator("#dashboard-nav-link").click();
    await expect(page.locator("#dashboard-view")).toBeVisible();
    await expect(page.locator(".card").first()).toBeVisible();

    const layout = await page.evaluate((mobile) => {
      const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
      const overlaps = (left, right) => !(
        left.right <= right.left || right.right <= left.left || left.bottom <= right.top || right.bottom <= left.top
      );
      const sidebar = rect("#app-sidebar");
      const topbar = rect(".topbar");
      const context = rect(".view-context");
      const actions = rect(".header-actions");
      const title = document.querySelector("#view-title");
      const card = rect(".card");
      const cardParent = document.querySelector(".card").closest(".grid").getBoundingClientRect();
      return {
        viewportWidth: window.innerWidth,
        documentScrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
        rootFontSize: Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
        sidebarPosition: getComputedStyle(document.querySelector("#app-sidebar")).position,
        sidebarBottom: sidebar.bottom,
        sidebarHeight: sidebar.height,
        brandDisplay: getComputedStyle(document.querySelector("#brand-link")).display,
        topbarHeight: topbar.height,
        headerOverlap: overlaps(context, actions),
        titleClientWidth: title.clientWidth,
        titleScrollWidth: title.scrollWidth,
        titleWhiteSpace: getComputedStyle(title).whiteSpace,
        cardWidth: card.width,
        cardParentWidth: cardParent.width,
        bodyPaddingBottom: Number.parseFloat(getComputedStyle(document.body).paddingBottom),
        mobile
      };
    }, device.mobile);

    expect(layout.documentScrollWidth).toBeLessThanOrEqual(layout.viewportWidth + 1);
    expect(layout.bodyScrollWidth).toBeLessThanOrEqual(layout.viewportWidth + 1);
    expect(layout.headerOverlap).toBe(false);
    expect(layout.cardWidth).toBeLessThanOrEqual(layout.cardParentWidth + 1);
    expect(layout.topbarHeight).toBeLessThanOrEqual(74);

    if (device.mobile) {
      expect(layout.rootFontSize).toBe(16);
      expect(layout.sidebarPosition).toBe("fixed");
      expect(layout.sidebarBottom).toBeCloseTo(device.height, 0);
      expect(layout.sidebarHeight).toBeGreaterThanOrEqual(60);
      expect(layout.brandDisplay).toBe("none");
      expect(layout.bodyPaddingBottom).toBeGreaterThanOrEqual(60);
      expect(layout.titleScrollWidth).toBeLessThanOrEqual(layout.titleClientWidth + 1);
      expect(layout.titleWhiteSpace).toBe("normal");
    } else {
      expect(layout.rootFontSize).toBe(20);
      expect(layout.sidebarPosition).toBe("static");
      expect(layout.sidebarHeight).toBeLessThanOrEqual(74);
      expect(layout.brandDisplay).not.toBe("none");
    }

    await page.locator("#service-inbox-button").click();
    await expect(page.locator("#service-inbox-dialog")).toBeVisible();
    const dialog = await page.locator("#service-inbox-dialog").evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      return {
        left: bounds.left,
        top: bounds.top,
        right: bounds.right,
        bottom: bounds.bottom,
        clientWidth: element.clientWidth,
        scrollWidth: element.scrollWidth
      };
    });
    expect(dialog.left).toBeGreaterThanOrEqual(-1);
    expect(dialog.top).toBeGreaterThanOrEqual(-1);
    expect(dialog.right).toBeLessThanOrEqual(device.width + 1);
    expect(dialog.bottom).toBeLessThanOrEqual(device.height + 1);
    expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth + 1);
    await page.locator("#service-inbox-close").click();
  });
}

test("keeps card utilities separated and only divides stacked server statistics", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const sizes = [
      ["xsmall", 260], ["small", 340], ["medium", 520], ["large", 760], ["full", 1100]
    ];
    const overlaps = (left, right) => !(
      left.right <= right.left || right.right <= left.left || left.bottom <= right.top || right.bottom <= left.top
    );
    const output = [];

    for (const [name, width] of sizes) {
      const service = document.createElement("div");
      service.className = "layout-card-shell service-card-shell";
      service.dataset.cardWidth = name;
      service.style.width = `${width}px`;
      service.innerHTML = `
        <div class="service-card-surface">
          <a class="card">
            <span class="card-top">
              <span class="icon">SC</span>
              <span class="card-top-meta"><span class="card-state"><i class="status-indicator"></i></span></span>
            </span>
            <span class="card-content"><strong>A deliberately long service name</strong></span>
          </a>
          <div class="service-card-utilities">
            <button class="target-info-button">i</button>
            <button class="favorite-button">★</button>
          </div>
        </div>
        <div class="card-layout-controls" style="display:block;height:60px"></div>`;
      document.body.append(service);
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const utilities = [
        service.querySelector(".card-state"),
        ...service.querySelectorAll(".service-card-utilities > *")
      ].map((element) => element.getBoundingClientRect());
      const bounds = service.querySelector(".service-card-surface").getBoundingClientRect();
      output.push({
        name,
        serviceOverlap: utilities.some((left, index) => utilities.slice(index + 1).some((right) => overlaps(left, right))),
        serviceOverflow: utilities.some((item) => item.left < bounds.left || item.right > bounds.right)
      });
      service.remove();
    }

    for (const { width, cardWidth } of [
      { width: 260, cardWidth: "xsmall" },
      { width: 340, cardWidth: "small" },
      { width: 520, cardWidth: "medium" },
      { width: 760, cardWidth: "large" },
      { width: 1100, cardWidth: "medium" },
      { width: 1100, cardWidth: "full" }
    ]) {
      const server = document.createElement("div");
      server.className = "layout-card-shell monitoring-card-shell";
      server.dataset.cardWidth = cardWidth;
      server.style.width = `${width}px`;
      server.innerHTML = `
        <article class="monitoring-card" data-status="down">
          <div class="monitoring-card-header">
            <div><h3>A deliberately long server name</h3></div>
            <div class="remote-card-meta">
              <span class="target-summary-state" data-status="up"><i class="status-indicator"></i></span>
              <button class="target-info-button" data-status="down">i</button>
              <button class="favorite-button">★</button>
            </div>
          </div>
          <section class="monitoring-stat-section"><h4>Host stats</h4></section>
          <section class="monitoring-stat-section"><h4>Docker stats</h4></section>
          <div class="monitoring-card-secondary">
            <div class="server-actions">
              <button class="server-remote-button"><i class="status-indicator"></i><span>Open SSH session</span></button>
            </div>
          </div>
        </article>`;
      document.body.append(server);
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const utilities = [...server.querySelector(".remote-card-meta").children].map((element) => element.getBoundingClientRect());
      const bounds = server.getBoundingClientRect();
      const secondaryBounds = server.querySelector(".monitoring-card-secondary").getBoundingClientRect();
      const actionBounds = server.querySelector(".server-remote-button").getBoundingClientRect();
      const lastStatBounds = server.querySelectorAll(".monitoring-stat-section")[1].getBoundingClientRect();
      const dockerStats = getComputedStyle(server.querySelectorAll(".monitoring-stat-section")[1]);
      const upReference = document.createElement("i");
      upReference.className = "legend-dot up";
      const downReference = document.createElement("i");
      downReference.className = "legend-dot down";
      document.body.append(upReference, downReference);
      output.push({
        name: `server-${width}-${cardWidth}`,
        serverOverlap: utilities.some((left, index) => utilities.slice(index + 1).some((right) => overlaps(left, right))),
        serverOverflow: utilities.some((item) => item.left < bounds.left || item.right > bounds.right),
        actionOverflow: actionBounds.left < bounds.left || actionBounds.right > bounds.right || actionBounds.bottom > bounds.bottom,
        actionWidth: actionBounds.width,
        actionRight: actionBounds.right,
        actionTop: actionBounds.top,
        lastStatBottom: lastStatBounds.bottom,
        secondaryRight: secondaryBounds.right,
        secondaryWidth: secondaryBounds.width,
        serverTitleWidth: server.querySelector("h3").getBoundingClientRect().width,
        nestedStatusColor: getComputedStyle(server.querySelector(".target-summary-state .status-indicator")).backgroundColor,
        expectedUpColor: getComputedStyle(upReference).backgroundColor,
        problemInfoColor: getComputedStyle(server.querySelector(".target-info-button")).color,
        expectedDownColor: getComputedStyle(downReference).backgroundColor,
        dividerTop: dockerStats.borderTopWidth,
        dividerLeft: dockerStats.borderLeftWidth
      });
      upReference.remove();
      downReference.remove();
      server.remove();
    }
    return output;
  });

  for (const size of result.filter((item) => !item.name.startsWith("server-"))) {
    expect(size.serviceOverlap, size.name).toBe(false);
    expect(size.serviceOverflow, size.name).toBe(false);
  }
  for (const size of result.filter((item) => item.name.startsWith("server-"))) {
    expect(size.serverOverlap, size.name).toBe(false);
    expect(size.serverOverflow, size.name).toBe(false);
    expect(size.actionOverflow, size.name).toBe(false);
    expect(size.actionTop - size.lastStatBottom, size.name).toBeGreaterThanOrEqual(8);
    if (Number(size.name.split("-")[1]) < 560) {
      expect(Math.abs(size.actionWidth - size.secondaryWidth), size.name).toBeLessThanOrEqual(2);
    } else {
      expect(size.actionWidth, size.name).toBeLessThanOrEqual(size.secondaryWidth + 1);
      expect(Math.abs(size.actionRight - size.secondaryRight), size.name).toBeLessThanOrEqual(2);
    }
    expect(size.serverTitleWidth, size.name).toBeGreaterThan(80);
    expect(size.nestedStatusColor, size.name).toBe(size.expectedUpColor);
    expect(size.problemInfoColor, size.name).toBe(size.expectedDownColor);
  }
  expect(result.find((item) => item.name === "server-760-large").dividerTop).not.toBe("0px");
  expect(result.find((item) => item.name === "server-1100-medium").dividerTop).not.toBe("0px");
  expect(result.find((item) => item.name === "server-1100-full").dividerTop).toBe("0px");
  expect(result.find((item) => item.name === "server-1100-full").dividerLeft).toBe("0px");
});

test("exposes healthy liveness and readiness endpoints", async ({ request }) => {
  await expect((await request.get("/livez")).status()).toBe(200);
  await expect((await request.get("/readyz")).status()).toBe(200);
});

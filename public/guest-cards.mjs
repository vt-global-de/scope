import { createServiceCard } from "/service-card.mjs";
import { updateCardGridColumns } from "/card-layout-ui.mjs";

const observers = new WeakMap();

export function renderGuestAreaNavigation(nav, areas, activeIndex, selectArea) {
  const buttons = areas.map(({ name, count, services }, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = name;
    const badge = document.createElement("span");
    badge.textContent = String(count ?? services.length);
    badge.setAttribute("aria-hidden", "true");
    button.append(badge);
    button.addEventListener("click", () => {
      selectArea(index);
      selectButton(index);
    });
    return button;
  });
  function selectButton(index) {
    buttons.forEach((button, position) => button.setAttribute("aria-pressed", String(position === index)));
  }
  selectButton(activeIndex);
  nav.replaceChildren(...buttons);
  nav.hidden = !areas.length;
}

export function updateGuestGrid(list) {
  const cards = [...list.children];
  list.dataset.itemCount = cards.length;
  list.dataset.cardWidthsCustomized = String(cards.some((card) => card.dataset.cardWidth !== "small"));
  updateCardGridColumns(list);
}

export function renderGuestCards(list, services, { preview = false, decorate } = {}) {
  const rows = services.map((service, index) => {
    const url = service.url ? new URL(service.url) : undefined;
    const { shell } = createServiceCard(service, { url, preview, shellTag: "li" });
    shell.classList.add("layout-card-shell");
    shell.dataset.cardWidth = service.size ?? "small";
    decorate?.(shell, service, index);
    return shell;
  });
  list.replaceChildren(...rows);
  list.hidden = services.length === 0;
  updateGuestGrid(list);
  if (!observers.has(list)) {
    const observer = new ResizeObserver(() => updateCardGridColumns(list));
    observer.observe(list);
    observers.set(list, observer);
  }
}

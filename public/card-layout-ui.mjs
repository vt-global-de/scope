export const CARD_WIDTHS = ["xsmall", "small", "medium", "large", "full"];
export const MAX_PANEL_COLUMNS = 6;

export function normalizedCardWidth(width) {
  return CARD_WIDTHS.includes(width) ? width : "full";
}

export function updateCardGridColumns(grid) {
  const configuredItemCount = Number(grid.dataset.itemCount) || 1;
  const editing = grid.closest("[data-layout-editing]")?.dataset.layoutEditing === "true";
  const cards = [...grid.querySelectorAll(":scope > .layout-card-shell")];
  const visibleItemCount = cards.filter((card) => card.dataset.cardHidden !== "true").length;
  const itemCount = editing ? configuredItemCount : Math.max(visibleItemCount, 1);
  const minimumWidth = document.documentElement.dataset.density === "compact"
    ? Number(grid.dataset.compactMinimumWidth) || 150 : Number(grid.dataset.minimumWidth) || 190;
  const gap = Number.parseFloat(getComputedStyle(grid).columnGap) || 0;
  const fittingColumns = Math.max(1, Math.floor((grid.clientWidth + gap) / (minimumWidth + gap)));
  const customized = grid.dataset.cardWidthsCustomized === "true";
  const columns = customized ? 12 : Math.min(itemCount, MAX_PANEL_COLUMNS, fittingColumns);
  grid.style.setProperty("--panel-columns", columns);
  const spans = customized
    ? { xsmall: 3, small: 4, medium: 6, large: 8, full: columns }
    : { xsmall: 1, small: 1, medium: 2, large: 3, full: columns };
  cards.forEach((card) => {
    const span = spans[normalizedCardWidth(card.dataset.cardWidth)] ?? 1;
    card.style.gridColumn = `span ${Math.min(columns, span)}`;
  });
}

export function createCardControls(t, { width, name, hidden, move, resize, visibility, dragStart, dragEnd }) {
  const controls = document.createElement("div");
  controls.className = "card-layout-controls";
  const label = (key) => name ? `${t(key)}: ${name}` : t(key);
  function button(text, key) {
    const element = document.createElement("button");
    element.type = "button";
    element.textContent = text;
    element.title = t(key);
    element.setAttribute("aria-label", label(key));
    return element;
  }
  const dragHandle = button("⠿", "moveCard");
  dragHandle.className = "card-drag-handle";
  dragHandle.draggable = true;
  dragHandle.addEventListener("dragstart", dragStart);
  dragHandle.addEventListener("dragend", dragEnd);
  const previous = button("←", "moveCardPrevious");
  previous.dataset.cardMove = "previous";
  previous.addEventListener("click", () => move(-1));
  const next = button("→", "moveCardNext");
  next.dataset.cardMove = "next";
  next.addEventListener("click", () => move(1));
  controls.append(dragHandle, previous, next);
  if (visibility) {
    const toggle = button(hidden ? "○" : "◉", hidden ? "showCard" : "hideCard");
    toggle.dataset.cardAction = "visibility";
    toggle.addEventListener("click", visibility);
    controls.append(toggle);
  }
  const sizeLabel = document.createElement("span");
  sizeLabel.textContent = t("cardSize");
  const sizes = document.createElement("span");
  sizes.className = "card-size-options";
  const labels = {
    xsmall: ["XS", "cardSizeXSmall"], small: ["S", "cardSizeSmall"], medium: ["M", "cardSizeMedium"],
    large: ["L", "cardSizeLarge"], full: ["↔", "cardSizeFull"]
  };
  for (const size of CARD_WIDTHS) {
    const option = button(...labels[size]);
    option.className = "card-size-button";
    option.dataset.width = size;
    option.setAttribute("aria-pressed", String(width === size));
    option.addEventListener("click", () => resize(size));
    sizes.append(option);
  }
  controls.append(sizeLabel, sizes);
  return controls;
}

import { renderGuestAreaNavigation, renderGuestCards, updateGuestGrid } from "/guest-cards.mjs";
import { createCardControls } from "/card-layout-ui.mjs";

export function bindGuestLayoutEditor(t, { canOpen, getAreas, getActiveArea, onChange }) {
  const personal = document.querySelector("#personal-layout-button");
  const guest = document.querySelector("#guest-layout-button");
  const section = document.querySelector("#guest-layout-editor");
  const canvas = document.querySelector("#guest-layout-canvas");
  const message = document.querySelector("#guest-layout-message");
  const empty = document.querySelector("#guest-layout-empty");
  const filters = document.querySelector("#guest-layout-filters");
  const nav = document.querySelector("#guest-layout-areas");
  const search = document.querySelector("#guest-layout-search");
  const previewButton = document.querySelector("#guest-layout-preview-toggle");
  const save = document.querySelector("#guest-layout-save");
  const confirmation = document.querySelector("#guest-layout-confirm");
  const reset = document.querySelector("#guest-layout-reset");
  const endpoint = "/api/admin/guest-layout";
  let draft = [];
  let defaultOrder = [];
  let selectedArea;
  let generation = 0;
  let active = false;
  let dirty = false;
  let saving = false;
  let previewing = false;
  let loaded = false;
  let resetRequested = false;
  let dragging = "";

  function syncControls() {
    save.disabled = saving || !dirty;
    reset.disabled = saving || !draft.length;
    previewButton.disabled = saving || !draft.length;
    previewButton.setAttribute("aria-pressed", String(previewing));
    previewButton.textContent = t(previewing ? "guestLayoutBackToEdit" : "guestLayoutPreview");
    filters.hidden = previewing;
    canvas.inert = saving;
    nav.inert = saving;
  }

  function markDirty() {
    dirty = true;
    resetRequested = false;
    message.textContent = t("guestLayoutUnsaved");
    syncControls();
  }

  function moveCard(from, to, visible) {
    const reordered = [...visible];
    reordered.splice(to, 0, reordered.splice(from, 1)[0]);
    // Keep hidden cards in their slots when reordering a filtered view.
    const shownIds = new Set(visible.map(({ id }) => id));
    let index = 0;
    draft = draft.map((card) => shownIds.has(card.id) ? reordered[index++] : card);
    markDirty();
    return render()[to];
  }

  function decorateCard(row, card, visible, index) {
    const controls = createCardControls(t, {
      width: card.size,
      name: card.name,
      move(step) {
        const to = index + step;
        if (to < 0 || to >= visible.length) return;
        moveCard(index, to, visible)?.querySelector(".card-drag-handle")?.focus({ preventScroll: true });
      },
      resize(width) {
        card.size = width;
        row.dataset.cardWidth = width;
        controls.querySelectorAll(".card-size-button").forEach((button) => {
          button.setAttribute("aria-pressed", String(button.dataset.width === width));
        });
        updateGuestGrid(canvas);
        markDirty();
      },
      dragStart(event) {
        dragging = card.id;
        row.classList.add("card-dragging");
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", card.id);
      },
      dragEnd() {
        dragging = "";
        row.classList.remove("card-dragging");
        canvas.querySelectorAll(".card-drop-before, .card-drop-after").forEach(clearDrop);
      }
    });
    controls.querySelector('[data-card-move="previous"]').disabled = index === 0;
    controls.querySelector('[data-card-move="next"]').disabled = index === visible.length - 1;
    row.append(controls);

    function clearDrop(target) {
      target.classList.remove("card-drop-before", "card-drop-after");
      delete target.dataset.dropAxis;
    }

    row.addEventListener("dragover", (event) => {
      const from = visible.findIndex(({ id }) => id === dragging);
      if (from < 0 || from === index) return;
      event.preventDefault();
      const rect = row.getBoundingClientRect();
      const source = canvas.children[from].getBoundingClientRect();
      const sameRow = Math.abs(rect.top - source.top) < Math.min(rect.height, source.height) / 2;
      const after = sameRow ? event.clientX > rect.left + rect.width / 2 : event.clientY > rect.top + rect.height / 2;
      row.dataset.dropAxis = sameRow ? "horizontal" : "vertical";
      row.classList.toggle("card-drop-before", !after);
      row.classList.toggle("card-drop-after", after);
    });
    row.addEventListener("dragleave", (event) => {
      if (!row.contains(event.relatedTarget)) clearDrop(row);
    });
    row.addEventListener("drop", (event) => {
      const from = visible.findIndex(({ id }) => id === dragging);
      if (from < 0 || from === index) return;
      event.preventDefault();
      const to = index + Number(row.classList.contains("card-drop-after")) - Number(from < index);
      dragging = "";
      clearDrop(row);
      row.parentElement?.querySelector(".card-dragging")?.classList.remove("card-dragging");
      if (from !== to) moveCard(from, to, visible);
    });
  }
  function render() {
    const query = search.value.trim().toLocaleLowerCase();
    canvas.dataset.layoutEditing = String(!previewing);
    const areaCards = draft.filter((card) => card.areaId === selectedArea);
    const visible = previewing ? areaCards : areaCards.filter((card) => card.name.toLocaleLowerCase().includes(query));
    renderGuestCards(canvas, visible, {
      preview: true,
      decorate: previewing ? undefined : (row, card, index) => decorateCard(row, card, visible, index)
    });
    empty.hidden = !loaded || visible.length > 0;
    empty.textContent = t(areaCards.length ? "guestLayoutNoMatches"
      : selectedArea ? "guestLayoutAreaEmpty" : "guestServicesEmpty");
    syncControls();
    return canvas.children;
  }

  function renderAreas() {
    const counts = new Map();
    for (const { areaId } of draft) counts.set(areaId, (counts.get(areaId) ?? 0) + 1);
    const areas = getAreas().map(({ id, name }) => ({ id, name, count: counts.get(id) ?? 0 }))
      .filter(({ count }) => !previewing || count > 0);
    const selected = Math.max(0, areas.findIndex(({ id }) => id === selectedArea));
    selectedArea = areas[selected]?.id;
    nav.setAttribute("aria-label", t("guestLayoutAreaNavigation"));
    renderGuestAreaNavigation(nav, areas, selected, (index) => {
      selectedArea = areas[index].id;
      render();
    });
    render();
  }

  function accept({ cards, defaultOrder: order }) {
    draft = cards;
    defaultOrder = order;
    dirty = false;
    resetRequested = false;
    renderAreas();
  }

  async function enter() {
    if (active || !canOpen()) return;
    const request = ++generation;
    active = true;
    loaded = false;
    previewing = false;
    selectedArea = getActiveArea();
    search.value = "";
    accept({ cards: [], defaultOrder: [] });
    message.textContent = t("guestLoading");
    onChange();
    try {
      const response = await fetch(endpoint, { cache: "no-store" });
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (!active || request !== generation) return;
      loaded = true;
      accept(data);
      message.textContent = "";
    } catch {
      if (active && request === generation) message.textContent = t("guestServicesUnavailable");
    }
  }

  function leave() {
    if (!active) return true;
    if (saving || (dirty && !window.confirm(t("guestLayoutDiscard")))) return false;
    active = false;
    generation++;
    onChange();
    return true;
  }

  guest.addEventListener("click", enter);
  personal.addEventListener("click", leave);
  search.addEventListener("input", render);
  previewButton.addEventListener("click", () => {
    previewing = !previewing;
    renderAreas();
  });
  reset.addEventListener("click", () => {
    const cards = new Map(draft.map((card) => [card.id, card]));
    draft = defaultOrder.filter((id) => cards.has(id)).map((id) => ({ ...cards.get(id), size: "small" }));
    markDirty();
    resetRequested = true;
    render();
  });

  save.addEventListener("click", () => {
    if (!dirty || saving) return;
    confirmation.returnValue = "";
    confirmation.showModal();
  });

  confirmation.addEventListener("close", async () => {
    if (confirmation.returnValue !== "publish" || !active || !dirty || saving || !canOpen()) return;
    saving = true;
    syncControls();
    try {
      const cards = resetRequested ? [] : draft.map(({ id, size }) => ({ id, size }));
      const response = await fetch(endpoint, {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cards })
      });
      if (!response.ok) throw new Error();
      accept(await response.json());
      message.textContent = t("guestLayoutSaved");
    } catch {
      message.textContent = t("guestLayoutSaveFailed");
    } finally {
      saving = false;
      syncControls();
    }
  });

  return {
    get active() { return active; },
    leave,
    sync() {
      section.hidden = !active;
      nav.hidden = !active || !nav.childElementCount;
      personal.setAttribute("aria-pressed", String(!active));
      guest.setAttribute("aria-pressed", String(active));
    }
  };
}

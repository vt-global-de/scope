import { translate } from "/i18n.mjs";
import { renderGuestAreaNavigation, renderGuestCards } from "/guest-cards.mjs";

const t = (key) => translate(document.documentElement.lang, key);
const message = document.querySelector("#guest-message");
const list = document.querySelector("#guest-services");
const areaPanel = document.querySelector("#guest-area-panel");
const nav = document.querySelector("#guest-area-nav");
nav.setAttribute("aria-label", t("guestLayoutAreaNavigation"));

document.title = `Scope · ${t("guestView")}`;
for (const element of document.querySelectorAll("[data-i18n]")) {
  element.textContent = t(element.dataset.i18n);
}

async function updateServices() {
  try {
    const response = await fetch("/api/guest/services", { cache: "no-store" });
    if (!response.ok) throw new Error();
    const { areas } = await response.json();
    if (!areas.length) {
      list.replaceChildren();
      list.hidden = true;
      message.textContent = t("guestServicesEmpty");
      message.hidden = false;
      return;
    }
    const show = (index) => renderGuestCards(list, areas[index].services);
    renderGuestAreaNavigation(nav, areas, 0, show);
    areaPanel.hidden = false;
    show(0);
    message.hidden = true;
  } catch {
    areaPanel.hidden = true;
    list.replaceChildren();
    list.hidden = true;
    message.textContent = t("guestServicesUnavailable");
    message.hidden = false;
  }
}

await updateServices();

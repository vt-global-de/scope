import { iconFallback, iconSource } from "/icons.mjs";

export function createServiceIcon(value, name, iconBaseUrl) {
  const container = document.createElement("span");
  container.className = "icon";
  container.setAttribute("aria-hidden", "true");
  const fallback = iconFallback(value, name);
  const source = iconSource(value, iconBaseUrl);
  if (!source) {
    container.textContent = fallback;
    return container;
  }
  const image = document.createElement("img");
  image.src = source;
  image.alt = "";
  image.loading = "lazy";
  image.decoding = "async";
  image.referrerPolicy = "no-referrer";
  image.addEventListener("error", () => container.replaceChildren(document.createTextNode(fallback)), { once: true });
  container.append(image);
  return container;
}

export function createServiceCard(item, { url, iconBaseUrl, topMeta, tags, utilities, preview = false, shellTag = "div" } = {}) {
  const card = document.createElement(url && !preview ? "a" : "article");
  card.className = `card${url ? "" : " card-disabled"}`;
  if (url && !preview) {
    card.href = url.href;
    card.target = "_blank";
    card.rel = "noopener noreferrer";
  }
  const top = document.createElement("span");
  top.className = "card-top";
  top.append(createServiceIcon(item.icon, item.name, iconBaseUrl));
  if (topMeta) top.append(topMeta);
  const content = document.createElement("span");
  content.className = "card-content";
  const name = document.createElement("strong");
  name.textContent = item.name;
  name.title = item.name;
  content.append(name);
  if (item.description) {
    const description = document.createElement("span");
    description.className = "card-description";
    description.textContent = item.description;
    description.title = item.description;
    content.append(description);
  }
  if (tags) content.append(tags);
  card.append(top, content);
  if (url) {
    const footer = document.createElement("span");
    footer.className = "card-footer";
    const hostname = document.createElement("span");
    hostname.className = "card-host";
    hostname.textContent = url.host;
    footer.append(hostname);
    card.append(footer);
  }
  const shell = document.createElement(shellTag);
  shell.className = "service-card-shell";
  const surface = document.createElement("div");
  surface.className = "service-card-surface";
  surface.append(card);
  if (utilities) surface.append(utilities);
  shell.append(surface);
  return { shell, card };
}

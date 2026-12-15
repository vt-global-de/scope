import { createHash } from "node:crypto";

function shareableUrl(value) {
  try {
    const url = new URL(value);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch { /* No shareable URL. */ }
}

export function validateGuestSettings(guest, authenticate) {
  if (guest === undefined) return;
  if (!guest || typeof guest !== "object" || Array.isArray(guest)) throw new Error("guest muss ein Objekt sein.");
  if (Object.hasOwn(guest, "services")) {
    throw new Error("guest.services wurde ersetzt. Freigaben gehören als guest: true an Services oder in deren defaults.");
  }
  for (const key of Object.keys(guest)) {
    if (!["enabled", "share-link"].includes(key)) throw new Error(`guest.${key} ist unbekannt.`);
    if (typeof guest[key] !== "boolean") throw new Error(`guest.${key} muss true oder false sein.`);
  }
  if (guest.enabled === true && authenticate !== true) throw new Error("guest.enabled benötigt authenticate: true.");
}

export function validateGuestServiceSetting(value, path) {
  if (value === undefined || typeof value === "boolean") return;
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).length !== 1 || typeof value["share-link"] !== "boolean") {
    throw new Error(`${path} muss true, false oder ein Objekt mit share-link: true/false sein.`);
  }
}

export function guestViewEnabled(inventory) {
  return inventory.authenticate === true && inventory.guest?.enabled === true;
}

export function projectGuestServices(inventory, entries) {
  const occurrences = new Map();
  return guestViewEnabled(inventory) ? entries.flatMap((entry) => {
    const { group, categoryId, service } = entry;
    if (!service.guest) return [];
    const shareLink = service.guest["share-link"] ?? (inventory.guest["share-link"] === true);
    const url = shareLink ? shareableUrl(service.url) : undefined;
    const identity = JSON.stringify([group.id, categoryId, service.id ?? service.url ?? service.name]);
    const occurrence = occurrences.get(identity) ?? 0;
    occurrences.set(identity, occurrence + 1);
    const layoutId = createHash("sha256").update(identity).update(`:${occurrence}`).digest("hex");
    const icon = service.icon?.trim();
    const shareIcon = icon && (icon === "/favicon.svg" || /^(?:[a-z0-9]+(?:-[a-z0-9]+)*|[A-Z0-9<>/+._-]{1,4})$/.test(icon));
    return [{ id: layoutId, name: service.name, areaId: group.id, areaName: group.name,
      ...(service.description ? { description: service.description } : {}),
      ...(shareIcon ? { icon } : {}), ...(url ? { url } : {}) }];
  }) : [];
}

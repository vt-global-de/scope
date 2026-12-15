const sizes = new Set(["xsmall", "small", "medium", "large", "full"]);

export function validateGuestLayout(body, services) {
  const allowed = new Set(services.map(({ id }) => id));
  if (!body || Object.keys(body).length !== 1 || !Array.isArray(body.cards) || body.cards.length > allowed.size) {
    throw new Error("Ein Gastlayout benötigt eine Liste freigegebener Karten.");
  }
  const seen = new Set();
  for (const card of body.cards) {
    if (!card || Object.keys(card).length !== 2 || !allowed.has(card.id) || !sizes.has(card.size) || seen.has(card.id)) {
      throw new Error("Das Gastlayout enthält ungültige oder nicht mehr freigegebene Karten.");
    }
    seen.add(card.id);
  }
  return body.cards.map(({ id, size }) => ({ id, size }));
}

function* orderedGuestCards(services, layout) {
  const remaining = new Map(services.map((service) => [service.id, service]));
  for (const entry of Array.isArray(layout) ? layout : []) {
    const service = remaining.get(entry?.id);
    if (!service) continue;
    remaining.delete(entry.id);
    yield { service, size: entry.size === "wide" ? "medium" : sizes.has(entry.size) ? entry.size : "small" };
  }
  for (const service of remaining.values()) yield { service, size: "small" };
}

function publicCard({ name, description, icon, url }, size) {
  return { name, ...(description ? { description } : {}), ...(icon ? { icon } : {}),
    ...(url ? { url } : {}), ...(size !== "small" ? { size } : {}) };
}

export function applyGuestLayout(services, layout, { includeIds = false } = {}) {
  return Array.from(orderedGuestCards(services, layout), ({ service, size }) => {
    const { id, areaId, areaName } = service;
    const card = publicCard(service, size);
    return includeIds ? { id, ...card, ...(areaId ? { areaId, areaName } : {}), size } : card;
  });
}

export function guestAreas(services, layout) {
  const areas = new Map();
  // Keep the Inventory's area order, even after the guest card order is customized.
  for (const { areaId, areaName } of services) {
    if (!areas.has(areaId)) areas.set(areaId, { name: areaName, services: [] });
  }
  for (const { service, size } of orderedGuestCards(services, layout)) {
    areas.get(service.areaId).services.push(publicCard(service, size));
  }
  return [...areas.values()];
}

export function createGuestLayoutReader(load, { now = Date.now, ttlMs = 5000 } = {}) {
  let cached;
  let pending;
  function publish(layout) {
    pending = null;
    cached = { layout, until: now() + ttlMs };
    return layout;
  }
  return {
    publish,
    async read() {
      if (cached?.until > now()) return cached.layout;
      if (!pending) {
        const request = Promise.resolve().then(load).catch(() => cached?.layout ?? []).then((layout) =>
          pending === request ? publish(layout) : cached.layout);
        pending = request;
      }
      return pending;
    }
  };
}

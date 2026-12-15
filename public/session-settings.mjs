export function bindSessionSettings(t, dialog) {
  const section = document.querySelector("#settings-sessions");
  const items = document.querySelector("#settings-session-list");
  const status = document.querySelector("#settings-session-status");
  const path = "/api/account/sessions";
  let generation = 0;
  let lastSessions = [];
  let busy = false;

  function setStatus(key) {
    if (key) status.dataset.i18n = key;
    else delete status.dataset.i18n;
    status.textContent = key ? t(key) : "";
  }
  function render() {
    const format = new Intl.DateTimeFormat(document.documentElement.lang, { dateStyle: "medium", timeStyle: "short" });
    items.replaceChildren(...lastSessions.map((session) => {
      const row = document.createElement("li");
      const detail = document.createElement("div");
      const label = document.createElement("strong");
      label.textContent = t(session.current ? "currentSession" : "otherSession");
      const seen = document.createElement("small");
      seen.textContent = t("sessionLastSeen", { date: format.format(new Date(session.lastSeenAt)) });
      detail.append(label, seen);
      row.append(detail);
      if (!session.current) {
        const revoke = document.createElement("button");
        revoke.type = "button";
        revoke.textContent = t("revokeSession");
        revoke.disabled = busy;
        revoke.addEventListener("click", () => remove(session.id));
        row.append(revoke);
      }
      return row;
    }));
  }
  async function load(account = true, successKey) {
    const request = ++generation;
    lastSessions = [];
    items.replaceChildren();
    section.hidden = !account;
    if (!account) return;
    setStatus("sessionsLoading");
    try {
      const response = await fetch(path, { cache: "no-store" });
      if (!response.ok) throw new Error();
      const { sessions } = await response.json();
      if (request !== generation) return;
      lastSessions = sessions;
      render();
      setStatus(successKey);
    } catch {
      if (request === generation) setStatus("sessionsFailed");
    }
  }
  async function remove(id) {
    if (busy || !window.confirm(t("revokeSessionConfirm"))) return;
    const request = generation;
    busy = true;
    render();
    try {
      const response = await fetch(`${path}/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (!response.ok) throw new Error();
      busy = false;
      if (request === generation) await load(true, "sessionRevoked");
    } catch {
      if (request === generation) setStatus("sessionsFailed");
    } finally {
      busy = false;
      if (dialog.open) render();
    }
  }
  dialog.addEventListener("close", () => { generation++; items.replaceChildren(); lastSessions = []; });
  return { load, render };
}

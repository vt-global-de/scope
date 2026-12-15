export function bindMfaSettings(t, dialog) {
  const get = (id) => document.getElementById(id);
  const section = get("settings-mfa");
  const state = get("mfa-state");
  const fields = get("mfa-settings-fields");
  const password = get("mfa-password");
  const start = get("mfa-start");
  const setup = get("mfa-setup");
  const secret = get("mfa-secret");
  const qr = get("mfa-qr");
  const manual = get("mfa-manual-setup");
  const codeField = get("mfa-code-field");
  const code = get("mfa-code");
  const submit = get("mfa-submit");
  const recovery = get("mfa-recovery");
  const recoveryCodes = get("mfa-recovery-codes");
  const status = get("mfa-status");
  const endpoint = "/api/account/mfa";
  let token, generation = 0, busy = false, enabled = false;

  function signIn() { window.location.replace("/login"); }
  function clearDraft() {
    token = undefined;
    password.value = secret.value = code.value = "";
    qr.removeAttribute("src");
    qr.hidden = true;
    manual.open = false;
    setup.hidden = true;
  }
  function controls() {
    start.hidden = enabled || Boolean(token);
    codeField.hidden = submit.hidden = !enabled && !token;
    submit.dataset.i18n = enabled ? "mfaDisable" : "mfaEnable";
    submit.textContent = t(submit.dataset.i18n);
    start.disabled = submit.disabled = password.disabled = code.disabled = busy;
  }
  function setText(element, key) {
    element.dataset.i18n = key;
    element.textContent = t(key);
  }
  function clearStatus() {
    delete status.dataset.i18n;
    status.textContent = "";
  }

  async function load(account) {
    const request = ++generation;
    clearDraft();
    clearStatus();
    fields.hidden = true;
    section.hidden = !account || account.authMethod !== "local";
    if (section.hidden) return;
    setText(state, "mfaLoading");
    try {
      const response = await fetch(endpoint, { cache: "no-store" });
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (request !== generation) return;
      enabled = data.enabled;
      fields.hidden = !data.available;
      setText(state, !data.available ? (enabled ? "mfaUnavailableEnabled" : "mfaUnavailable")
        : enabled ? "mfaOn" : "mfaOff");
      controls();
    } catch {
      if (request === generation) setText(state, "mfaRequestFailed");
    }
  }

  async function update(preparing) {
    if (busy) return;
    if (!password.value) { password.focus(); return; }
    if (!preparing && !code.value.trim()) { code.focus(); return; }
    if (!preparing && enabled && !window.confirm(t("mfaConfirmDisable"))) return;
    clearStatus();
    busy = true;
    controls();
    try {
      const response = await fetch(preparing ? `${endpoint}/setup` : endpoint, {
        method: preparing ? "POST" : enabled ? "DELETE" : "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: password.value, ...(preparing ? {} : { code: code.value.trim(), token }) })
      });
      if (!response.ok) {
        setText(status, response.status === 429 ? "loginRateLimited"
          : response.status === 401 ? "mfaVerificationFailed" : "mfaRequestFailed");
        return;
      }
      const data = await response.json();
      if (preparing) {
        token = data.token;
        secret.value = data.secret;
        if (typeof data.qrCode === "string" && data.qrCode.startsWith("data:image/gif;base64,")) {
          qr.src = data.qrCode;
          qr.hidden = false;
        } else manual.open = true;
        setup.hidden = false;
        controls();
      } else {
        clearDraft();
        if (!data.enabled) { signIn(); return; }
        fields.hidden = true;
        setText(state, "mfaOn");
        recoveryCodes.textContent = data.recoveryCodes.join("\n");
        recovery.hidden = false;
        get("mfa-finish").focus();
      }
    } catch {
      setText(status, "mfaRequestFailed");
    } finally {
      busy = false;
      controls();
      if (preparing && token) code.focus();
    }
  }
  start.addEventListener("click", () => update(true));
  submit.addEventListener("click", () => update(false));
  get("mfa-finish").addEventListener("click", signIn);
  for (const event of ["cancel", "submit"]) dialog.addEventListener(event, (e) => { if (busy) e.preventDefault(); });
  dialog.addEventListener("close", () => {
    generation++;
    clearDraft();
    if (!recovery.hidden) {
      recoveryCodes.textContent = "";
      recovery.hidden = true;
      signIn();
    }
  });
  return { load, get busy() { return busy; } };
}

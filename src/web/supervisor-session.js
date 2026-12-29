import { byId, describeLock, request, setText } from "/shared.js";

const never = () => new Promise(() => {});

/** Like request, but asks for the PIN when the server wants it entered again, and then repeats the request. */
export async function supervisorRequest(path, body) {
  for (;;) {
    try {
      return await request(path, body);
    } catch (error) {
      if (error.code === "session_required" || error.code === "supervisor_required") {
        // The server answers with the sign-in page, which leads back here.
        location.reload();
        return never();
      }
      if (error.code !== "pin_required") throw error;
      if (!(await askPin())) throw new Error("No se ingresó el PIN");
    }
  }
}

function element(tag, properties = {}, ...children) {
  const node = Object.assign(document.createElement(tag), properties);
  node.append(...children);
  return node;
}

let pendingPin = null;

/** Resolves to whether the PIN was accepted. Several requests waiting for it share one dialog. */
function askPin() {
  pendingPin ??= showPinDialog().finally(() => {
    pendingPin = null;
  });
  return pendingPin;
}

function showPinDialog() {
  const input = element("input", {
    type: "password",
    id: "confirm-pin",
    inputMode: "numeric",
    autocomplete: "off",
    maxLength: 6,
    required: true,
  });
  const feedback = element("p", { className: "dialog-feedback" });
  feedback.setAttribute("role", "alert");
  const cancel = element("button", { type: "button", textContent: "Cancelar" });
  const submit = element("button", { type: "submit", className: "strong", textContent: "Continuar" });
  const form = element(
    "form",
    { noValidate: true },
    element("h2", { id: "pin-dialog-title", textContent: "Ingresar el PIN nuevamente" }),
    element("p", { textContent: "Pasaron más de 10 minutos desde el último ingreso. Lo escrito se conserva." }),
    element("div", { className: "field" }, element("label", { htmlFor: "confirm-pin", textContent: "PIN de 6 dígitos" }), input),
    feedback,
    element("div", { className: "actions" }, submit, cancel),
  );
  const dialog = element("dialog", { className: "pin-dialog" }, form);
  dialog.setAttribute("aria-labelledby", "pin-dialog-title");

  return new Promise((resolve) => {
    let isAccepted = false;
    let isChecking = false;
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (isChecking) return;
      if (!/^[0-9]{6}$/.test(input.value)) {
        setText(feedback, "El PIN debe tener 6 dígitos.");
        input.focus();
        return;
      }
      isChecking = true;
      setText(feedback, "");
      const body = { pin: input.value };
      input.value = "";
      try {
        await request("/api/sessions/current/pin", body);
        isAccepted = true;
        dialog.close();
      } catch (error) {
        if (error.code === "session_required" || error.code === "supervisor_required") location.reload();
        setText(feedback, error.status === 429 ? describeLock(error.retryAfterSeconds) : `${error.message}.`);
        input.focus();
      } finally {
        body.pin = "";
        isChecking = false;
      }
    });
    cancel.addEventListener("click", () => dialog.close());
    // Also fired by Escape. The browser returns the focus to where it was.
    dialog.addEventListener("close", () => {
      input.value = "";
      dialog.remove();
      resolve(isAccepted);
    });
    document.body.append(dialog);
    dialog.showModal();
    input.focus();
  });
}

async function showAccount() {
  const signOut = element("button", { type: "button", textContent: "Cerrar sesión" });
  const name = element("span");
  byId("account").append(name, signOut);
  signOut.addEventListener("click", async () => {
    try {
      await request("/api/sessions/current", undefined, { method: "DELETE" });
      location.replace("/supervisor");
    } catch (error) {
      setText(name, `No fue posible cerrar la sesión: ${error.message}.`);
    }
  });
  try {
    setText(name, (await supervisorRequest("/api/supervisors/me")).name);
  } catch (error) {
    console.error(error);
  }
}

addEventListener("pageshow", (event) => {
  if (event.persisted) location.reload();
});
showAccount();

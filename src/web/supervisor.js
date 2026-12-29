import { byId, describeLock, request, setFeedback, setText, syncChildren } from "/shared.js";

const pin = byId("pin");
const feedback = byId("feedback");
let isSigningIn = false;

byId("sign-in").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (isSigningIn) return;
  const supervisorId = byId("supervisor").value;
  if (supervisorId === "" || !/^[0-9]{6}$/.test(pin.value)) {
    setFeedback(feedback, supervisorId === "" ? "Seleccionar un supervisor." : "El PIN debe tener 6 dígitos.", "error");
    byId(supervisorId === "" ? "supervisor" : "pin").focus();
    return;
  }
  isSigningIn = true;
  setFeedback(feedback, "");
  const body = { supervisorId, pin: pin.value };
  pin.value = "";
  try {
    await request("/api/sessions", body);
    // With the session open, the server leads from here to the page that was asked for.
    location.reload();
  } catch (error) {
    const message = error.code === "wrong_pin" ? "PIN incorrecto. Volver a intentar." : `${error.message}.`;
    setFeedback(feedback, error.status === 429 ? describeLock(error.retryAfterSeconds) : message, "error");
    pin.focus();
  } finally {
    body.pin = "";
    isSigningIn = false;
  }
});

async function loadSupervisors() {
  try {
    const supervisors = await request("/api/supervisors");
    syncChildren(byId("supervisor"), "supervisor-template", supervisors, (item) => item.id, (option, item) => {
      option.value = item.id;
      setText(option, item.name);
    });
    if (supervisors.length === 0) {
      setFeedback(feedback, "No hay supervisores registrados. Se agregan desde el servidor.", "error");
    }
  } catch (error) {
    setFeedback(feedback, `No fue posible cargar la lista: ${error.message}.`, "error");
  }
}

addEventListener("pagehide", () => {
  pin.value = "";
});
loadSupervisors();

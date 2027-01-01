import { TREES, EQUIPMENT } from "/diagnostic-tree.js";

const $ = (id) => document.getElementById(id);
const screens = ["home", "services", "check", "result", "book", "done"];
function show(name) {
  for (const s of screens) $("screen-" + s).classList.toggle("hidden", s !== name);
  window.scrollTo(0, 0);
}
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

const state = {
  equipment: null, nodeId: null, history: [], answers: [],
  classification: "", outcome: "", dropoff_pickup: "dropoff",
  preferred_window: "Any", urgency: "Whenever", service_type: "", booking_mode: "repair",
};

// Tabs: diagnostic vs other services
$("tab-diagnostic").addEventListener("click", () => {
  $("tab-diagnostic").classList.add("selected"); $("tab-services").classList.remove("selected"); show("home");
});
$("tab-services").addEventListener("click", () => {
  $("tab-services").classList.add("selected"); $("tab-diagnostic").classList.remove("selected"); show("services");
});
const SERVICES = [
  { type: "Lawn Mowing", icon: "🌿", spec: "Yard size, gate width, how often, trimming/edging?" },
  { type: "Snow Removal", icon: "❄️", spec: "Driveway/walkway size, one-time or every snowfall?" },
  { type: "Dog Sitting", icon: "🐕", spec: "Dates, dog breed/age, feeding & walk routine?" },
  { type: "House Check-up", icon: "🏠", spec: "Dates away, mail/plants/pets, anything to watch?" },
  { type: "Yard Cleanup", icon: "🍂", spec: "Leaves, branches, hauling? Yard size?" },
  { type: "Other", icon: "🔧", spec: "Describe the job and what you need done." },
];
function setBookingForm(mode, svc = null) {
  const form = $("book-form");
  const isService = mode === "service";
  state.booking_mode = mode;
  $("equipment-label").classList.toggle("hidden", isService);
  $("brand-model-row").classList.toggle("hidden", isService);
  $("handoff-fieldset").classList.toggle("hidden", isService);
  form.elements.namedItem("equipment_type").disabled = isService;
  form.elements.namedItem("brand").disabled = isService;
  form.elements.namedItem("model").disabled = isService;
  const symptom = form.elements.namedItem("symptom");
  const address = form.elements.namedItem("address");
  if (isService) {
    state.service_type = svc.type;
    state.equipment = "other_service";
    state.answers = []; state.classification = ""; state.outcome = "";
    form.elements.namedItem("brand").value = "";
    form.elements.namedItem("model").value = "";
    symptom.value = "";
    symptom.placeholder = svc.spec;
    symptom.required = true;
    $("symptom-label").textContent = "Job specifications *";
    $("address-label").classList.remove("hidden");
    $("address-label-text").textContent = svc.type === "Other" ? "Service address (if applicable)" : "Service address *";
    address.required = svc.type !== "Other";
    $("book-title").textContent = "Book: " + svc.type;
    $("book-back-top").textContent = "← Return to Other Services";
    $("book-back").textContent = "← Return to Other Services";
    $("book-lede").textContent = "Takes about a minute. No payment today — Carter will call or text to confirm the details and price. Cash or check.";
    $("book-summary").classList.add("hidden");
  } else {
    state.service_type = "";
    if (!EQUIPMENT.some((eq) => eq.id === state.equipment)) state.equipment = "push_mower";
    $("book-equipment").value = state.equipment;
    symptom.placeholder = "e.g. Sat all winter, turns over but won't run";
    symptom.required = false;
    $("symptom-label").textContent = "What's it doing?";
    $("address-label-text").textContent = "Pickup address *";
    address.required = state.dropoff_pickup === "pickup";
    $("address-label").classList.toggle("hidden", state.dropoff_pickup !== "pickup");
    $("book-title").textContent = "Book a repair";
    const backLabel = state.answers.length ? "← Back to diagnostic result" : "← Return to diagnostic";
    $("book-back-top").textContent = backLabel;
    $("book-back").textContent = backLabel;
    $("book-lede").textContent = "Takes about a minute. No payment today — cash or check at pickup. Carter will call or text to confirm.";
  }
}

const serviceGrid = $("service-grid");
for (const svc of SERVICES) {
  const btn = document.createElement("button");
  btn.className = "equipment-btn"; btn.type = "button";
  btn.innerHTML = `<span class="icon" aria-hidden="true">${svc.icon}</span><span>${esc(svc.type)}</span>`;
  btn.addEventListener("click", () => {
    setBookingForm("service", svc);
    show("book");
  });
  serviceGrid.appendChild(btn);
}

// Equipment picker
const ICONS = { push_mower: "🌱", riding_mower: "🚜", snow_blower: "❄️", trimmer_blower: "🍃", generator: "⚡" };
const grid = $("equipment-grid");
EQUIPMENT.forEach((eq, i) => {
  const btn = document.createElement("button");
  btn.className = "equipment-btn" + (i === EQUIPMENT.length - 1 && EQUIPMENT.length % 2 === 1 ? " wide" : "");
  btn.type = "button";
  btn.innerHTML = `<span class="icon" aria-hidden="true">${esc(ICONS[eq.id] || "🔧")}</span><span>${esc(eq.label)}</span>`;
  btn.addEventListener("click", () => startDiagnostic(eq.id));
  grid.appendChild(btn);
});
const bookEquipment = $("book-equipment");
{ const opt = document.createElement("option"); opt.value = "other_service"; opt.textContent = "Other service"; bookEquipment.appendChild(opt); }
for (const eq of EQUIPMENT) {
  const opt = document.createElement("option");
  opt.value = eq.id; opt.textContent = eq.label;
  bookEquipment.appendChild(opt);
}

function equipmentLabel(id) {
  const eq = EQUIPMENT.find((e) => e.id === id);
  return eq ? eq.label : id;
}

function startDiagnostic(equipmentId) {
  state.equipment = equipmentId;
  state.answers = []; state.history = [];
  state.classification = ""; state.outcome = "";
  const tree = TREES[equipmentId];
  goNode(tree.start);
}

function goNode(nodeId) {
  const tree = TREES[state.equipment];
  const node = tree.nodes[nodeId];
  if (!node) { showResult({ outcome: "book", title: "Let's get it looked at", message: "Something didn't line up in the checks. Book a repair and Carter will sort it out.", classification: "unknown" }); return; }
  state.nodeId = nodeId;
  if (node.type === "result") { showResult(node); return; }
  $("check-equipment").textContent = equipmentLabel(state.equipment) + " · won't start check";
  $("check-question").textContent = node.question;
  $("check-help").textContent = node.help || "";
  const total = Object.values(tree.nodes).filter((n) => n.type === "check").length;
  $("progress-bar").style.width = Math.min(95, 8 + (state.answers.length / Math.max(total, 1)) * 87) + "%";
  const box = $("check-options");
  box.innerHTML = "";
  for (const opt of node.options) {
    const btn = document.createElement("button");
    btn.className = "option-btn"; btn.type = "button"; btn.textContent = opt.label;
    btn.addEventListener("click", () => {
      state.history.push({ nodeId, answersLength: state.answers.length });
      state.answers.push({ question: node.question, answer: opt.label });
      try { localStorage.setItem("ff_diag", JSON.stringify({ equipment: state.equipment, answers: state.answers })); } catch (_) {}
      goNode(opt.next);
    });
    box.appendChild(btn);
  }
  show("check");
}

$("check-back").addEventListener("click", () => {
  const prev = state.history.pop();
  if (!prev) { show("home"); return; }
  state.answers.length = prev.answersLength;
  goNode(prev.nodeId);
});
$("check-book").addEventListener("click", () => openBooking());

function summaryHtml() {
  if (!state.answers.length) return "";
  const items = state.answers.map((a) => `<li>${esc(a.question)} — <strong>${esc(a.answer)}</strong></li>`).join("");
  return `<strong>${esc(equipmentLabel(state.equipment))} check summary</strong><ul>${items}</ul>`;
}

function showResult(node) {
  state.outcome = node.outcome;
  state.classification = node.classification || "";
  const card = $("result-card");
  card.className = "result-card" + (node.outcome === "stop_book" ? " stop" : node.outcome === "resolved" ? " resolved" : "");
  $("result-title").textContent = node.title;
  $("result-message").textContent = node.message;
  const summary = $("result-summary");
  summary.innerHTML = summaryHtml();
  summary.classList.toggle("hidden", !state.answers.length);
  const bookBtn = $("result-book");
  if (node.outcome === "try_this" && node.next) {
    bookBtn.textContent = "I tried it — check again";
    bookBtn.onclick = () => goNode(node.next);
  } else {
    bookBtn.textContent = node.outcome === "resolved" ? "Book a tune-up instead" : "Book Now";
    bookBtn.onclick = () => openBooking();
  }
  show("result");
}
// result-book click handler is set per-result in showResult()
$("result-restart").addEventListener("click", () => show("home"));
$("skip-to-book").addEventListener("click", () => openBooking());

function openBooking() {
  setBookingForm("repair");
  const summary = $("book-summary");
  summary.innerHTML = summaryHtml();
  summary.classList.toggle("hidden", !state.answers.length);
  show("book");
}
function goBackFromBooking() {
  show(state.booking_mode === "service" ? "services" : state.answers.length ? "result" : "home");
}
$("book-back").addEventListener("click", goBackFromBooking);
$("book-back-top").addEventListener("click", goBackFromBooking);

// Choice rows
function wireChoices(id, key, onChange) {
  const box = $(id);
  box.querySelectorAll(".choice").forEach((btn) => {
    btn.addEventListener("click", () => {
      box.querySelectorAll(".choice").forEach((b) => b.classList.remove("selected"));
      btn.classList.add("selected");
      state[key] = btn.dataset.value;
      if (onChange) onChange(btn.dataset.value);
    });
  });
}
wireChoices("dropoff-choice", "dropoff_pickup", (v) => {
  $("address-label").classList.toggle("hidden", v !== "pickup");
  $("book-form").elements.namedItem("address").required = v === "pickup";
});
wireChoices("window-choice", "preferred_window");
wireChoices("urgency-choice", "urgency");

// Turnstile (only if a site key is configured in the page meta by deploy step)
const turnstileKey = document.querySelector('meta[name="turnstile-site-key"]')?.content;
let turnstileToken = "";
if (turnstileKey) {
  const script = document.createElement("script");
  script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
  script.onload = () => window.turnstile.render("#turnstile-box", { sitekey: turnstileKey, callback: (t) => { turnstileToken = t; } });
  document.head.appendChild(script);
}

$("book-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  const data = Object.fromEntries(new FormData(form).entries());
  const errorBox = $("book-error");
  errorBox.classList.add("hidden");
  const isService = state.booking_mode === "service";
  const payload = {
    customer_name: data.customer_name, phone: data.phone, email: data.email, town: data.town,
    equipment_type: isService ? "other_service" : data.equipment_type,
    brand: isService ? "" : data.brand, model: isService ? "" : data.model,
    symptom: data.symptom, classification: isService ? "" : state.classification,
    service_type: isService ? state.service_type : undefined,
    dropoff_pickup: isService ? "service" : state.dropoff_pickup, address: data.address,
    preferred_window: state.preferred_window, urgency: state.urgency,
    referred_by: data.referred_by, customer_notes: data.customer_notes,
    consent: form.elements.namedItem("consent").checked, website: data.website,
    diagnostic: isService ? [] : state.answers, turnstile_token: turnstileToken,
  };
  const submit = $("book-submit");
  submit.disabled = true; submit.textContent = "Sending…";
  try {
    const res = await fetch("/api/bookings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
    const out = await res.json();
    if (!res.ok || !out.ok) throw new Error(out.error || "Something went wrong. Please call Carter.");
    try { localStorage.removeItem("ff_diag"); } catch (_) {}
    $("done-job").textContent = "#" + out.job_number;
    $("done-detail").textContent = isService
      ? "Carter will call or text you to confirm the details. Cash or check."
      : "Carter will call or text you to confirm a drop-off time. Cash or check at pickup.";
    $("done-message").textContent = out.duplicate
      ? `Thanks, ${String(data.customer_name).split(" ")[0]} — looks like you already sent this one, so Carter has it.`
      : `Thanks, ${String(data.customer_name).split(" ")[0]}. Your booking request is in.`;
    show("done");
  } catch (err) {
    errorBox.textContent = err.message;
    errorBox.classList.remove("hidden");
    if (window.turnstile) { try { window.turnstile.reset(); turnstileToken = ""; } catch (_) {} }
  } finally {
    submit.disabled = false; submit.textContent = "Request Booking";
  }
});

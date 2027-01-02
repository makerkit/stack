const el = (id) => document.getElementById(id);
let current;
let busy = false;
const node = (tag, text, classes) => {
  const item = document.createElement(tag);
  if (text !== undefined) item.textContent = String(text);
  if (classes) item.className = classes;
  return item;
};
function button(label, action, subjectId) {
  const item = node("button", label);
  item.dataset.action = action;
  item.dataset.id = subjectId;
  return item;
}
function outcome(row) {
  if (row.exclusion === "HOLDOUT") return "Excluded · Holdout";
  if (row.exclusion === "OPT_OUT") return "Excluded · Opted out at review";
  if (row.delivery === "queued")
    return row.allowed ? "Selected" : "Selected · Opted out after review";
  if (row.delivery === "skipped") return "Skipped · Opted out after review";
  if (row.delivery === "sent") return "Accepted";
  if (row.delivery === "delivered") return "Delivered";
  return row.delivery ? "Delivery " + row.delivery : null;
}
function redraw() {
  const { rows, series, campaign, outstanding, conversions, attributed, workflowRuns, volume } =
    current;
  el("bars").replaceChildren(
    ...series.map((n, i) => {
      const bar = node("div", undefined, "bar");
      const column = node("i");
      column.style.height = String(n * 8) + "px";
      bar.append(node("b", n), column, node("span", i + 1));
      bar.setAttribute("aria-label", "Issue " + (i + 1) + ", " + n + " opens");
      return bar;
    }),
  );
  el("notes").textContent =
    volume +
    " events · " +
    workflowRuns +
    (workflowRuns === 1 ? " queued workflow run" : " queued workflow runs") +
    " · UTC";
  const study = el("experiment");
  const results = current.experiment;
  study.hidden = !results.exposures;
  if (!study.hidden) {
    const decision =
      results.decision === "running"
        ? "Observation window open"
        : results.decision.replaceAll("_", " ");
    study.replaceChildren(
      node("strong", "Issue 13 experiment"),
      node(
        "span",
        results.exposures +
          " enrolled · " +
          results.holdouts +
          " in holdout · " +
          results.conversions +
          " conversions",
      ),
      node("span", decision + (results.winner ? " · Winner " + results.winner : " · No winner")),
    );
  }
  const sample = el("sample");
  sample.hidden = true;
  const metrics = [
    ["Accepted", campaign?.accepted ?? 0],
    ["Delivered", campaign?.delivered ?? 0],
    ["Trial conversions", conversions],
    ["Attributed to email", attributed],
  ];
  el("metrics").replaceChildren(
    ...metrics.map(([name, value]) => {
      const item = node("div", name);
      item.append(node("strong", value));
      return item;
    }),
  );
  const engaged = rows.filter((r) => r.group === "Engaged");
  const included = engaged.filter((r) => r.variant !== "holdout" && r.allowed);
  const next = el("next");
  next.hidden = false;
  next.disabled = false;
  if (!campaign) {
    el("headline").textContent = engaged.length + " engaged readers";
    el("detail").textContent =
      included.length +
      " eligible for delivery. Reviewing freezes the audience, holdouts and content revision.";
    next.textContent = "Review audience";
    next.dataset.action = "review";
    next.disabled = !included.length;
  } else if (campaign.status === "review") {
    el("headline").textContent = campaign.total + " selected · " + campaign.excluded + " excluded";
    const selected = rows.filter((row) => row.delivery === "queued");
    const eligible = selected.filter((row) => row.allowed);
    el("detail").textContent =
      eligible.length +
      " currently eligible. New opt-outs stop delivery. Review each reader’s copy below.";
    const example = eligible[0] ?? selected[0];
    if (example?.preview) {
      sample.textContent = "“" + example.preview + "”";
      sample.hidden = false;
    }
    next.textContent = "Confirm local send";
    next.dataset.action = "confirm";
  } else if (outstanding) {
    el("headline").textContent = outstanding + " awaiting receipts";
    el("detail").textContent =
      "The sender accepted these messages. Import simulated delivery receipts, clicks and trial conversions to update the report.";
    next.textContent = "Import receipts";
    next.dataset.action = "receipts";
  } else {
    el("headline").textContent = campaign.delivered + " deliveries confirmed";
    el("detail").textContent =
      campaign.skipped +
      " skipped · " +
      campaign.unknown +
      " uncertain · " +
      campaign.failed +
      " failed. Inspect each reader’s preview below.";
    next.hidden = true;
  }
  const subset = rows.filter((r) => el("filter").value === "All" || el("filter").value === r.group);
  el("total").textContent = "(" + subset.length + ")";
  const list = subset.map((row) => {
    const item = node("div", undefined, "row");
    const count = (title, n) => {
      const c = node("span", n);
      c.append(node("small", " " + title));
      return c;
    };
    const record = button("Open + click", "interaction", row.id);
    record.disabled = !!campaign || row.opens >= 12;
    record.setAttribute("aria-label", "Record an open and click for " + row.name);
    const preference = button(
      row.allowed ? "Unsubscribe" : "Resubscribe",
      row.allowed ? "unsubscribe" : "subscribe",
      row.id,
    );
    preference.setAttribute("aria-label", preference.textContent + " " + row.name);
    item.append(
      node("strong", row.name),
      node("span", row.group, "tag " + row.group),
      count("opens", row.opens),
      count("clicks", row.clicks),
      node("span", row.variant),
      record,
      preference,
    );
    const status = outcome(row);
    if (status) {
      const detail = node("div", undefined, "preview");
      detail.append(node("b", status));
      const copy = row.message ?? row.preview;
      if (copy) detail.append(node("span", copy));
      item.append(detail);
    }
    return item;
  });
  el("rows").replaceChildren(
    ...(list.length
      ? list
      : [node("p", "No readers in this segment. Choose All to show everyone.", "row")]),
  );
}
function approve(label, question) {
  const dialog = el("confirm");
  el("prompt").textContent = label;
  el("question").textContent = question;
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((resolve) =>
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "yes"), { once: true }),
  );
}
async function update(action, subjectId) {
  if (busy) return;
  const before = current?.rows.find((row) => row.id === subjectId);
  const who = before?.name;
  const revision = current?.campaign?.revision;
  const consentRevision = before?.consentRevision;
  const questions = {
    reset: [
      "Reset the local demo?",
      "Discard this simulated campaign and restore the original twelve subscribers.",
    ],
    unsubscribe: [
      "Unsubscribe " + who + "?",
      before?.message
        ? "Paper Studio will skip this reader on future issues. The sender already accepted issue 13 and cannot recall it."
        : "Paper Studio will skip this reader, including on a previously reviewed issue.",
    ],
    subscribe: [
      "Resubscribe " + who + "?",
      "Record new permission for the weekly email. Previously excluded readers stay out of the frozen audience.",
    ],
    confirm: [
      "Send issue 13 locally?",
      "The controlled sender will recheck consent and record the result for each selected reader. There is no external email delivery.",
    ],
  };
  if (questions[action] && !(await approve(...questions[action]))) return;
  busy = true;
  const reset = el("reset");
  reset.disabled = true;
  const message = el("message");
  if (action) message.textContent = "Updating…";
  try {
    const response = await fetch(
      "/api",
      action
        ? {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action, subjectId, revision, consentRevision }),
          }
        : {},
    );
    if (response.status === 409 && action === "subscribe") {
      const latest = await fetch("/api");
      if (latest.ok) {
        current = await latest.json();
        redraw();
        message.textContent =
          "This preference changed. Review the current choice before resubscribing.";
        return;
      }
    }
    if (!response.ok) throw Error("Refresh to load the latest audience.");
    current = await response.json();
    if (action === "reset") el("filter").value = "All";
    redraw();
    const row = current.rows.find((person) => person.id === subjectId);
    const changed = row && before.group !== row.group;
    message.textContent = action
      ? "Updated" + (who ? " " + who : "") + (changed ? " · Moved to " + row.group : "") + "."
      : "";
    if (subjectId)
      document
        .querySelector('button[data-id="' + subjectId + '"]:not(:disabled)')
        ?.focus({ preventScroll: true });
  } catch {
    message.textContent = "Could not complete that action. Refresh to load the latest audience.";
  } finally {
    busy = false;
    reset.disabled = false;
  }
}
el("filter").addEventListener("change", () => {
  if (current) redraw();
});
el("reset").dataset.action = "reset";
document.addEventListener("click", (event) => {
  const target = event.target.closest("button[data-action]");
  if (target) void update(target.dataset.action, target.dataset.id);
});
void update();

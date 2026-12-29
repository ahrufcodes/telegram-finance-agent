// Local examples only. These six sample rows match the April chart in the guide.
const rows = [
  ["Music", "Subscriptions", 64],
  ["Train", "Transport", 160],
  ["Dinner", "Food", 115],
  ["Market", "Groceries", 96],
  ["Dinner", "Food", 170],
  ["Lunch", "Food", 35],
];
const messages = document.querySelector("#messages");
const choices = document.querySelectorAll("[data-scene]");
const money = n => n.toFixed(2) + " SAR";
let lunch = true;

function show(scene, detail) {
  const active = lunch ? rows : rows.slice(0, -1);
  const total = active.reduce((sum, [, , amount]) => sum + amount, 0);
  const totals = {};
  for (const [, name, amount] of active) totals[name] = (totals[name] ?? 0) + amount;
  const groups = Object.entries(totals).sort((a, b) => b[1] - a[1]);
  for (const button of choices) button.setAttribute("aria-pressed", String(button.dataset.scene === scene));

  const out = text => '<div class="message out">' + text + '<span class="checks" aria-hidden="true">✓✓</span></div>';
  const answer = text => '<div class="message">' + text + '</div>';
  const actions = (...pairs) => '<div class="reply">' + pairs.map(([key, label]) =>
    '<button data-action="' + key + '">' + label + '</button>').join("") + '</div>';
  let html;
  if (scene === "add") {
    html = out("Lunch was 35 SAR by card.") +
      (lunch ? answer("Saved lunch — <strong>35.00 SAR</strong> · Card.") +
        actions(["undo", "Undo"], ["report", "View total"])
        : answer("Lunch removed. April spending is now <strong>" + money(total) + "</strong>.") +
        actions(["save", "Log lunch again"], ["report", "View total"]));
  } else if (scene === "rent") {
    html = out("Remind me to pay rent on May 1 at 9 AM.") +
      answer("<strong>Reminder · Rent</strong><br>Tap Done when you’re finished, or I can remind you in an hour.") +
      (detail ? answer(detail === "done" ? "Done · Rent." : "I’ll remind you about Rent at 10:00 Kigali.") +
        actions(["again", "Try again"]) : actions(["done", "Done"], ["later", "In 1 hour"]));
  } else if (detail === "rows") {
    html = out("Show my expenses for April.") + answer("<strong>April · " + money(total) + "</strong><br>" +
      active.map(([label,,amount]) => label + " · " + money(amount)).join("<br>")) + actions(["report", "Show chart"]);
  } else {
    const bars = groups.map(([name, amount]) =>
      '<div class="stats"><span>' + name + '</span><span>' + amount + ' SAR</span></div>' +
      '<progress aria-label="' + name + ' spending in SAR" max="' + total + '" value="' + amount + '"></progress>').join("");
    html = out("How much have I spent this month? Show me a chart in SAR.") +
      '<div class="message report"><div class="report-top"><b>' + money(total) + '</b><span>April 2026</span></div>' +
      '<div class="bars">' + bars + '</div></div>' + actions(["rows", "See expenses"]);
  }
  // Content above comes only from the fixed examples and numeric calculations.
  messages.innerHTML = html;
}
for (const button of choices) button.addEventListener("click", () => {
  if (button.dataset.scene === "add") lunch = true;
  show(button.dataset.scene);
});
messages.addEventListener("click", event => {
  const action = event.target.closest("button")?.dataset.action;
  if (!action) return;
  if (action === "undo" || action === "save") {
    lunch = action === "save";
    show("add");
  } else if (action === "rows" || action === "report") show("chart", action);
  else show("rent", action === "again" ? undefined : action);
  messages.querySelector("button")?.focus({ preventScroll: true });
});
document.querySelector("#reset").addEventListener("click", () => {
  lunch = true;
  show("chart");
});
show("chart");

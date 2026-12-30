// The full list remains readable without JavaScript. No account data is collected.
const steps = document.querySelector("#steps");
const panels = [...steps.children];
const progressLabel = document.createElement("div");
progressLabel.className = "step-count";
progressLabel.setAttribute("aria-live", "polite");
const progressBar = document.createElement("progress");
progressBar.max = panels.length;
progressBar.setAttribute("aria-label", "Setup progress");
steps.before(progressLabel, progressBar);

function button(text, handler) {
  const element = document.createElement("button");
  element.type = "button";
  element.textContent = text;
  element.addEventListener("click", handler);
  return element;
}

let current = 0;
const controls = document.createElement("div");
controls.className = "guide-actions";
const back = button("Back", () => showStep(current - 1));
const next = button("Next step →", () => showStep((current + 1) % panels.length));
next.className = "primary";
controls.append(back, next);
steps.after(controls);

function showStep(index, focus = true) {
  current = index;
  panels.forEach((panel, i) => { panel.hidden = i !== current; });
  progressLabel.textContent = `Step ${current + 1} of ${panels.length}`;
  progressBar.value = current + 1;
  back.disabled = current === 0;
  next.textContent = current === panels.length - 1 ? "Start over" : "Next step →";
  if (focus) {
    panels[index].querySelector("h3").focus({ preventScroll: true });
    steps.parentElement.scrollIntoView({ block: "nearest" });
  }
}

steps.querySelectorAll("a").forEach(link => {
  link.target = "_blank";
  link.rel = "noopener noreferrer";
});
if (navigator.clipboard?.writeText) {
  for (const block of steps.querySelectorAll("pre")) {
    const copy = button("Copy commands", async () => {
      try {
        await navigator.clipboard.writeText(block.textContent);
        copy.textContent = "Copied";
      } catch {
        copy.textContent = "Select the text to copy manually";
      }
      setTimeout(() => { copy.textContent = "Copy commands"; }, 2500);
    });
    copy.className = "copy";
    copy.setAttribute("aria-live", "polite");
    block.after(copy);
  }
}
showStep(0, false);

const transcript = document.querySelector("#transcript");
function openTranscript() {
  if (location.hash === "#transcript") transcript.open = true;
}
window.addEventListener("hashchange", openTranscript);
openTranscript();

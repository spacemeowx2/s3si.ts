const picture = document.querySelector("#screen");
const screenLink = picture.closest("a");
const controls = [...document.querySelectorAll("[data-screen]")];
for (const [index, tab] of controls.entries()) {
  tab.addEventListener("click", () => {
    for (const item of controls) item.setAttribute("aria-pressed", String(item === tab));
    const path = "assets/" + tab.dataset.screen + ".webp";
    picture.src = path;
    picture.alt = tab.dataset.alt;
    screenLink.href = path;
    screenLink.setAttribute("aria-label", "放大" + tab.textContent + "截图");
  });
  tab.addEventListener("keydown", event => {
    const direction = {ArrowLeft: -1, ArrowRight: 1}[event.key];
    if (!direction) return;
    event.preventDefault();
    const next = controls[(index + direction + controls.length) % controls.length];
    next.focus();
    next.click();
  });
}
const zoom = document.querySelector("#zoom");
const image = zoom.querySelector("img");
if (typeof zoom.showModal === "function") {
  for (const link of document.querySelectorAll("[data-zoom]")) {
    link.addEventListener("click", event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      image.src = link.href;
      image.alt = link.dataset.alt || link.querySelector("img").alt;
      zoom.showModal();
    });
  }
  zoom.addEventListener("click", event => {
    if (event.target === zoom) zoom.close();
  });
}

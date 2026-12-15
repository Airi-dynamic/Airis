/** Only the first camera owns a progress indicator. Later cameras keep their
 * completed native regions visible while the missing regions arrive. */
export function createMinimapPreparation(host: HTMLElement) {
  const panel = document.createElement("div"),
    fill = document.createElement("i");
  let completed = false,
    progress = 0;
  panel.className = "minimap-preparation";
  panel.hidden = true;
  panel.setAttribute("role", "progressbar");
  panel.setAttribute("aria-label", "地图首次加载");
  panel.setAttribute("aria-valuemin", "0");
  panel.setAttribute("aria-valuemax", "100");
  fill.setAttribute("aria-hidden", "true");
  panel.append(fill);
  host.append(panel);
  return {
    update(covered: number, total: number, complete: boolean) {
      if (completed) return;
      completed = complete;
      panel.hidden = complete;
      progress = complete ? 1 : Math.max(progress, total > 0 ? Math.min(1, covered / total) : 0);
      fill.style.transform = `scaleY(${progress})`;
      panel.setAttribute("aria-valuenow", String(Math.round(progress * 100)));
      if (complete) host.removeAttribute("aria-busy");
      else host.setAttribute("aria-busy", "true");
    },
    hide() {
      panel.hidden = true;
      host.removeAttribute("aria-busy");
    },
    dispose() {
      panel.remove();
      host.removeAttribute("aria-busy");
    },
  };
}

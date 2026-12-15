type ContactPosition = Pick<Touch, "clientX" | "clientY" | "screenX" | "screenY">;

function sharedTravel(screen: number, client: number) {
  if (!Number.isFinite(screen) || !Number.isFinite(client)) return 0;
  if (Math.abs(screen - client) <= 1) return screen;
  return Math.sign(screen) === Math.sign(client)
    ? Math.sign(screen) * Math.min(Math.abs(screen), Math.abs(client))
    : 0;
}

export function fixedControlContact(start: ContactPosition) {
  const scale = window.visualViewport?.scale ?? 1;
  let x = start.clientX,
    y = start.clientY,
    last = start;
  return (next: ContactPosition) => {
    // A change of origin in either coordinate stream must not become scroll displacement.
    x += sharedTravel((next.screenX - last.screenX) / scale, next.clientX - last.clientX);
    y += sharedTravel((next.screenY - last.screenY) / scale, next.clientY - last.clientY);
    last = next;
    return { x, y };
  };
}

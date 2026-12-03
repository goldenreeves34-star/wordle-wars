// Every push shows a notification (iPhone drops sites whose pushes show nothing). Pushes carry no payload (classic Web Push),
// so this asks the server (pushNote) whether a note waits for this phone: a join request, say. No note means the 8 PM
// "today's word isn't done" push, which also puts a red 1 on the app icon; the page clears it once today's word is played.
const DAILY = "Today's word isn't done yet. Play or log it before midnight.";
async function noteFor() {
  try {
    const sub = await self.registration.pushManager.getSubscription();
    if (!sub) return null;
    const r = await Promise.race([
      fetch("/api/pushNote", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ args: [sub.endpoint] }) }),
      new Promise((_, no) => setTimeout(no, 4000)),
    ]);
    return (await r.json()).note || null;
  } catch (e) { return null; }
}
self.addEventListener("push", e => {
  e.waitUntil(noteFor().then(note => {
    if (!note && navigator.setAppBadge) navigator.setAppBadge(1).catch(() => {});
    return self.registration.showNotification("Wordle Wars", { body: note || DAILY, icon: "apple-touch-icon.png", tag: note ? "ww-note" : "ww-daily" });
  }));
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: "window" }).then(list => list[0] ? list[0].focus() : clients.openWindow("/")));
});

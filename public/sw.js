// Every push shows a notification (iPhone drops sites whose pushes show nothing). Pushes carry no payload (classic Web Push),
// so this asks the server (pushNote) whether a note waits for this phone: a join request, say. No note means the 8 PM
// "today's word isn't done" push. The red badge on the app icon counts today's word (1 while it's owed) plus unread chat
// messages: the page keeps the count in the "ww-badge" cache ({n, daily}) and this adds to it when a chat or 8 PM push lands.
const DAILY = "Today's word isn't done yet. Play or log it before midnight.";
async function noteFor() {
  try {
    const sub = await self.registration.pushManager.getSubscription();
    if (!sub) return null;
    const r = await Promise.race([
      fetch("/api/pushNote", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ args: [sub.endpoint] }) }),
      new Promise((_, no) => setTimeout(no, 4000)),
    ]);
    return await r.json();
  } catch (e) { return null; }
}
async function bump(daily) {
  let b = { n: 0, daily: 0 };
  try {
    const c = await caches.open("ww-badge"), r = await c.match("/badge");
    if (r) b = await r.json();
    if (!daily) b.n++; else if (!b.daily) { b.n++; b.daily = 1; }
    await c.put("/badge", new Response(JSON.stringify(b)));
  } catch (e) {}
  if (navigator.setAppBadge) await navigator.setAppBadge(b.n || 1).catch(() => {});
}
self.addEventListener("push", e => {
  e.waitUntil(noteFor().then(async r => {
    const note = r && r.note;
    if (!note) await bump(true); else if (r.kind === "chat") await bump(false);
    return self.registration.showNotification("Wordle Wars", { body: note || DAILY, icon: "apple-touch-icon.png", tag: note ? "ww-note" : "ww-daily" });
  }));
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: "window" }).then(list => list[0] ? list[0].focus() : clients.openWindow("/")));
});

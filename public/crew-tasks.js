/* Crew tasks on the crew page (3 Dec 2026). The board shows only when Jill or
   the office has given this person a task. From here they tick it done,
   reply, tick the checklist and add a photo of the finished work; and they set
   this phone up to get a notification when a new task comes in. */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]; }); };
  var TZ = "America/Chicago";
  var state = { tasks: null, done: [], push: null, busy: {}, timer: null };

  var ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  var standalone = window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
  var canPush = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  var installEvt = null;
  window.addEventListener("beforeinstallprompt", function (e) { e.preventDefault(); installEvt = e; draw(); });

  function api(method, path, body, raw) {
    return fetch(path, { method: method, credentials: "same-origin",
      headers: raw ? { "content-type": raw.type || "image/jpeg" } : body ? { "content-type": "application/json" } : {},
      body: raw || (body ? JSON.stringify(body) : undefined) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(j.error || "That did not work"); return j; }); });
  }
  function when(t) {
    if (!t.due) return "";
    var d = new Date(t.due_at), today = new Date().toLocaleDateString("en-CA", { timeZone: TZ });
    var late = t.due < today || (t.due === today && t.due_has_time && d < new Date());
    var label = t.due === today ? "Today" : new Date(t.due + "T12:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" });
    if (t.due_has_time) label += " " + d.toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" }).replace(":00", "");
    return '<span class="ct-due' + (late ? " late" : t.due === today ? " today" : "") + '">' + (late ? "Late: due " : "Due ") + esc(label) + "</span>";
  }
  function ago(iso) {
    var m = Math.round((Date.now() - new Date(iso)) / 60000);
    return m < 1 ? "just now" : m < 60 ? m + " min ago" : m < 1440 ? Math.round(m / 60) + " h ago" : new Date(iso).toLocaleDateString("en-US", { timeZone: TZ, month: "short", day: "numeric" });
  }

  /* ------------------------------------------------- the phone set-up */
  function setupCard() {
    var p = state.push;
    if (!p) return "";
    if (p.devices > 0 && canPush && Notification.permission === "granted")
      return '<div class="ct-setup ok"><b>Notifications are on on this phone.</b> <button class="ct-link" data-ct="test">Send a test</button></div>';
    var steps = "";
    if (ios && !standalone) {
      steps = '<div class="ct-step"><b>1.</b> Tap the <b>Share</b> button at the bottom of Safari (the square with an arrow up), then <b>Add to Home Screen</b>, then <b>Add</b>.</div>' +
        '<div class="ct-step"><b>2.</b> Close Safari and open <b>Immediate Movers</b> from your home screen. Sign in, and this box shows the last step.</div>';
    } else if (!canPush) {
      steps = '<div class="ct-step">This browser cannot show notifications. Open this page in Chrome (Android) or add it to the home screen from Safari (iPhone).</div>';
    } else if (Notification.permission === "denied") {
      steps = '<div class="ct-step">Notifications are blocked for this page. Turn them on in the phone\'s Settings for <b>Immediate Movers</b>, then come back.</div>';
    } else {
      steps = (!standalone && installEvt ? '<div class="ct-step"><b>1.</b> <button class="ct-btn ghost" data-ct="install">Add to home screen</button></div>' : "") +
        '<div class="ct-step"><b>' + (!standalone && installEvt ? "2." : "") + '</b> <button class="ct-btn" data-ct="push">Turn on notifications</button></div>';
    }
    return '<div class="ct-setup"><b>Get a notification when the office gives you a task</b>' + steps + "</div>";
  }

  /* ------------------------------------------------------- the board */
  function card(t) {
    var open = t.status !== "done";
    return '<article class="ct-card" id="task-' + t.id + '"><div class="ct-top"><h3>' + esc(t.title) + "</h3>" + when(t) + "</div>" +
      '<div class="ct-meta">From ' + esc(t.from) + (t.others.length ? " · with " + esc(t.others.join(", ")) : "") + (t.parent ? " · part of " + esc(t.parent) : "") +
        (t.status === "in_progress" ? ' · <span class="ct-st">Started</span>' : t.status === "waiting" ? ' · <span class="ct-st">Waiting</span>' : "") + "</div>" +
      (t.description ? '<p class="ct-desc">' + esc(t.description).replace(/\n/g, "<br>") + "</p>" : "") +
      (t.checklist.length ? '<div class="ct-check">' + t.checklist.map(function (c) {
        return '<label><input type="checkbox" data-ct="check" data-id="' + t.id + '" data-item="' + c.id + '"' + (c.done ? " checked" : "") + "><span>" + esc(c.text) + "</span></label>"; }).join("") + "</div>" : "") +
      (t.files.length ? '<div class="ct-files">' + t.files.map(function (f) {
        return /^image\//.test(f.mime) ? '<a href="/api/me/task-files/' + f.id + '" target="_blank" rel="noopener"><img src="/api/me/task-files/' + f.id + '" alt="" loading="lazy"></a>'
          : '<a class="ct-pdf" href="/api/me/task-files/' + f.id + '" target="_blank" rel="noopener">' + esc(f.name) + "</a>"; }).join("") + "</div>" : "") +
      (t.comments.length ? '<div class="ct-thread">' + t.comments.map(function (c) {
        return '<div class="ct-msg"><b>' + esc(c.who) + "</b> " + esc(c.body) + ' <i>' + esc(ago(c.at)) + "</i></div>"; }).join("") + "</div>" : "") +
      (open ? '<div class="ct-reply"><textarea id="ctr' + t.id + '" rows="2" placeholder="Reply to the office: a question, or what you did"></textarea>' +
        '<div class="ct-actions"><button class="ct-btn ghost" data-ct="reply" data-id="' + t.id + '">Send reply</button>' +
        '<label class="ct-btn ghost">Add photo<input type="file" accept="image/*" capture="environment" data-ct="photo" data-id="' + t.id + '" hidden></label>' +
        (t.status === "todo" ? '<button class="ct-btn ghost" data-ct="start" data-id="' + t.id + '">Started</button>' : "") +
        '<button class="ct-btn" data-ct="done" data-id="' + t.id + '"' + (state.busy[t.id] ? " disabled" : "") + ">Mark done</button></div></div>" : "") +
      "</article>";
  }
  function draw() {
    var box = $("tasksBoard"); if (!box) return;
    var tasks = state.tasks || [];
    if (!tasks.length && !state.done.length) { box.hidden = true; box.innerHTML = ""; return; }
    box.hidden = false;
    box.innerHTML = '<div class="ct-head"><h2>Your tasks</h2><span>' + (tasks.length ? tasks.length + " to do" : "All done") + "</span></div>" + setupCard() +
      tasks.map(card).join("") +
      (state.done.length ? '<div class="ct-donelist"><b>Done this week</b>' + state.done.map(function (d) { return "<div>&#10003; " + esc(d.title) + "</div>"; }).join("") + "</div>" : "");
    if (location.hash && /^#task-\d+$/.test(location.hash)) {
      var el = document.querySelector(location.hash);
      if (el && !el.dataset.seen) { el.dataset.seen = "1"; el.classList.add("ct-flash"); el.scrollIntoView({ behavior: "smooth", block: "start" }); }
    }
  }
  function load() {
    return Promise.all([api("GET", "/api/me/tasks"), state.push ? null : api("GET", "/api/me/push").catch(function () { return null; })]).then(function (r) {
      state.tasks = r[0].tasks || []; state.done = r[0].done || [];
      if (r[1]) state.push = r[1];
      draw();
    }).catch(function () { /* not signed in, or tasks not connected: no board */ });
  }

  /* --------------------------------------------------------- actions */
  function toast(msg) {
    var t = $("ctToast"); if (!t) { t = document.createElement("div"); t.id = "ctToast"; t.className = "ct-toast"; document.body.appendChild(t); }
    t.textContent = msg; t.classList.add("on"); clearTimeout(t._h); t._h = setTimeout(function () { t.classList.remove("on"); }, 3200);
  }
  function b64(s) { var p = "=".repeat((4 - s.length % 4) % 4), raw = atob((s + p).replace(/-/g, "+").replace(/_/g, "/")), a = new Uint8Array(raw.length); for (var i = 0; i < raw.length; i++) a[i] = raw.charCodeAt(i); return a; }
  function turnOn() {
    if (!state.push || !state.push.key) return toast("Notifications are not ready yet. Try again later.");
    Notification.requestPermission().then(function (perm) {
      if (perm !== "granted") { toast("Notifications were not allowed."); draw(); return; }
      return navigator.serviceWorker.register("/sw.js").then(function () { return navigator.serviceWorker.ready; })
        .then(function (reg) { return reg.pushManager.getSubscription().then(function (s) { return s || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(state.push.key) }); }); })
        .then(function (sub) { return api("POST", "/api/me/push", { subscription: sub.toJSON() }); })
        .then(function () { state.push.devices = (state.push.devices || 0) + 1; draw(); return api("POST", "/api/me/push/test", {}); })
        .then(function () { toast("Done. You should get a test notification now."); });
    }).catch(function (e) { toast(e.message || "That did not work"); });
  }
  document.addEventListener("click", function (e) {
    var b = e.target.closest && e.target.closest("[data-ct]"); if (!b || b.tagName === "INPUT") return;
    var a = b.getAttribute("data-ct"), id = b.getAttribute("data-id");
    if (a === "push") return turnOn();
    if (a === "install" && installEvt) { installEvt.prompt(); installEvt = null; return; }
    if (a === "test") return api("POST", "/api/me/push/test", {}).then(function () { toast("Test sent"); }).catch(function (err) { toast(err.message); });
    if (a === "done" || a === "start") {
      if (a === "done" && !confirm("Mark this task done? The office is told.")) return;
      state.busy[id] = true; draw();
      return api("POST", "/api/me/tasks/" + id, { action: "status", status: a === "done" ? "done" : "in_progress" })
        .then(function () { toast(a === "done" ? "Done. Thank you!" : "Marked started"); return load(); })
        .catch(function (err) { toast(err.message); }).then(function () { delete state.busy[id]; draw(); });
    }
    if (a === "reply") {
      var ta = $("ctr" + id), text = ta ? ta.value.trim() : "";
      if (!text) return toast("Write your reply first");
      b.disabled = true;
      return api("POST", "/api/me/tasks/" + id, { action: "comment", body: text }).then(function () { toast("Sent to the office"); return load(); })
        .catch(function (err) { toast(err.message); b.disabled = false; });
    }
  });
  document.addEventListener("change", function (e) {
    var el = e.target.closest && e.target.closest("[data-ct]"); if (!el) return;
    var a = el.getAttribute("data-ct"), id = el.getAttribute("data-id");
    if (a === "check") return api("POST", "/api/me/tasks/" + id, { action: "check", item: el.getAttribute("data-item"), done: el.checked }).catch(function (err) { toast(err.message); el.checked = !el.checked; });
    if (a === "photo" && el.files && el.files[0]) {
      var f = el.files[0];
      if (f.size > 25 * 1024 * 1024) return toast("That photo is too big");
      toast("Sending the photo…");
      return api("POST", "/api/me/tasks/" + id + "/photo?name=" + encodeURIComponent(f.name || "photo.jpg"), null, f)
        .then(function () { toast("Photo added"); return load(); }).catch(function (err) { toast(err.message); });
    }
  });
  window.addEventListener("hashchange", draw);
  document.addEventListener("visibilitychange", function () { if (!document.hidden && state.tasks) load(); });

  /* started by the page once the person is signed in */
  window.CrewTasks = { start: function () { if (state.tasks) return; load(); clearInterval(state.timer); state.timer = setInterval(function () { if (!document.hidden) load(); }, 60000); } };
})();

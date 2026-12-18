/* Crew tasks on the crew page (3 Dec 2026). The board shows only when Jill or
   the office has given this person a task. From here they tick it done,
   reply, tick the checklist and add a photo of the finished work; and they set
   this phone up to get a notification when a new task comes in.

   Replies (3 Dec, Khizar): a chat thread with a composer like Discord's. The
   send button shows once something is typed; Enter sends on a computer,
   Shift+Enter is a new line. On a phone Enter is a new line and the button
   sends. What someone is typing survives the board refreshing every minute. */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]; }); };
  var TZ = "America/Chicago";
  var state = { tasks: null, done: [], push: null, busy: {}, timer: null, drafts: {}, sig: "", arm: null };

  var ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  var touch = navigator.maxTouchPoints > 0 || "ontouchstart" in window;
  var standalone = window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
  var canPush = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  var installEvt = null;
  window.addEventListener("beforeinstallprompt", function (e) { e.preventDefault(); installEvt = e; draw(true); });

  var ICON = {
    send: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M3.4 20.4 21 12 3.4 3.6 3.4 10l12.6 2-12.6 2z"/></svg>',
    cam: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" d="M4 8h3l2-2.5h6L17 8h3v11H4z"/><circle cx="12" cy="13.5" r="3.6" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>',
    bell: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20.5a2 2 0 0 0 4 0"/></svg>',
    check: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" d="m5 12.5 4.5 4.5L19 7.5"/></svg>'
  };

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
    if (t.due_has_time) label += ", " + d.toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" }).replace(":00", "");
    return '<span class="ct-chip' + (late ? " late" : t.due === today ? " today" : "") + '">' + (late ? "Late · " : "Due ") + esc(label) + "</span>";
  }
  function ago(iso) {
    var m = Math.round((Date.now() - new Date(iso)) / 60000);
    return m < 1 ? "just now" : m < 60 ? m + " min ago" : m < 1440 ? Math.round(m / 60) + " h ago" : new Date(iso).toLocaleDateString("en-US", { timeZone: TZ, month: "short", day: "numeric" });
  }
  function initials(n) { return String(n || "?").split(/\s+/).map(function (w) { return w[0] || ""; }).join("").slice(0, 2).toUpperCase(); }

  /* ------------------------------------------------- the phone set-up */
  function setupCard() {
    var p = state.push;
    if (!p) return "";
    if (p.devices > 0 && canPush && Notification.permission === "granted")
      return '<div class="ct-setup ok"><span class="ct-ico">' + ICON.bell + '</span><span>Notifications are on for this phone.</span><button class="ct-link" data-ct="test">Send a test</button></div>';
    var steps = "";
    if (ios && !standalone) {
      steps = '<ol class="ct-steps"><li>Tap <b>Share</b> at the bottom of Safari (the square with an arrow), then <b>Add to Home Screen</b>, then <b>Add</b>.</li>' +
        '<li>Open <b>Immediate Movers</b> from your home screen and sign in. The last step shows here.</li></ol>';
    } else if (!canPush) {
      steps = '<p class="ct-note">This browser can\'t show notifications. Open this page in Chrome (Android), or add it to the home screen from Safari (iPhone).</p>';
    } else if (Notification.permission === "denied") {
      steps = '<p class="ct-note">Notifications are blocked for this page. Turn them on in your phone\'s Settings for <b>Immediate Movers</b>, then come back.</p>';
    } else {
      steps = '<div class="ct-row">' + (!standalone && installEvt ? '<button class="ct-btn ghost sm" data-ct="install">Add to home screen</button>' : "") +
        '<button class="ct-btn sm" data-ct="push">Turn on notifications</button></div>';
    }
    return '<div class="ct-setup"><div class="ct-setup-h"><span class="ct-ico">' + ICON.bell + '</span><b>Get a notification when a job is done (to ask for the review) or the office gives you a task</b></div>' + steps + "</div>";
  }

  /* ------------------------------------------------------- the board */
  function thread(t) {
    if (!t.comments.length) return "";
    return '<div class="ct-thread">' + t.comments.map(function (c) {
      var me = c.who === "You";
      return '<div class="ct-msg' + (me ? " me" : "") + '">' + (me ? "" : '<span class="ct-av">' + esc(initials(c.who)) + "</span>") +
        '<div class="ct-bub"><div class="ct-by">' + esc(c.who) + ' <i>' + esc(ago(c.at)) + '</i></div><div class="ct-body">' + esc(c.body).replace(/\n/g, "<br>") + "</div></div></div>";
    }).join("") + "</div>";
  }
  function card(t) {
    var open = t.status !== "done", busy = !!state.busy[t.id];
    var doneN = t.checklist.filter(function (c) { return c.done; }).length;
    var draft = state.drafts[t.id] || "";
    var pri = t.priority === "urgent" || t.priority === "high" ? t.priority : "";
    return '<article class="ct-card' + (pri ? " p-" + pri : "") + '" id="task-' + t.id + '">' +
      '<div class="ct-top"><h3>' + esc(t.title) + "</h3>" +
        '<div class="ct-chips">' + when(t) + (pri ? '<span class="ct-chip pri">' + (pri === "urgent" ? "Urgent" : "High") + "</span>" : "") +
        (t.status === "in_progress" ? '<span class="ct-chip st">Started</span>' : t.status === "waiting" ? '<span class="ct-chip st">Waiting</span>' : "") + "</div></div>" +
      '<div class="ct-meta">From <b>' + esc(t.from) + "</b>" + (t.others.length ? " · with " + esc(t.others.join(", ")) : "") + (t.parent ? " · part of " + esc(t.parent) : "") + "</div>" +
      (t.description ? '<p class="ct-desc">' + esc(t.description).replace(/\n/g, "<br>") + "</p>" : "") +
      (t.checklist.length ? '<div class="ct-check"><div class="ct-sec">Checklist <span>' + doneN + "/" + t.checklist.length + '</span></div>' +
        '<div class="ct-bar"><i data-w="' + Math.round(100 * doneN / t.checklist.length) + '"></i></div>' + t.checklist.map(function (c) {
        return '<label class="ct-item' + (c.done ? " on" : "") + '"><input type="checkbox" data-ct="check" data-id="' + t.id + '" data-item="' + c.id + '"' + (c.done ? " checked" : "") + "><span>" + esc(c.text) + "</span></label>"; }).join("") + "</div>" : "") +
      (t.files.length ? '<div class="ct-files">' + t.files.map(function (f) {
        return /^image\//.test(f.mime) ? '<a href="/api/me/task-files/' + f.id + '" target="_blank" rel="noopener"><img src="/api/me/task-files/' + f.id + '" alt="" loading="lazy"></a>'
          : '<a class="ct-pdf" href="/api/me/task-files/' + f.id + '" target="_blank" rel="noopener">' + esc(f.name) + "</a>"; }).join("") + "</div>" : "") +
      thread(t) +
      (open ? '<div class="ct-compose' + (draft.trim() ? " has" : "") + '" data-for="' + t.id + '">' +
          '<label class="ct-iconbtn" title="Add a photo">' + ICON.cam + '<input type="file" accept="image/*" data-ct="photo" data-id="' + t.id + '" hidden></label>' +
          '<textarea id="ctr' + t.id + '" data-ct="draft" data-id="' + t.id + '" rows="1" placeholder="Message the office" enterkeyhint="' + (touch ? "enter" : "send") + '">' + esc(draft) + "</textarea>" +
          '<button class="ct-send" data-ct="reply" data-id="' + t.id + '" aria-label="Send">' + ICON.send + "</button></div>" +
        '<div class="ct-actions">' + (t.status === "todo" ? '<button class="ct-btn ghost" data-ct="start" data-id="' + t.id + '"' + (busy ? " disabled" : "") + ">I've started</button>" : "") +
          '<button class="ct-btn' + (state.arm === String(t.id) ? " arm" : "") + '" data-ct="done" data-id="' + t.id + '"' + (busy ? " disabled" : "") + ">" + ICON.check +
          (state.arm === String(t.id) ? " Tap again to confirm" : " Mark done") + "</button></div>" : "") +
      "</article>";
  }
  function grow(ta) { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 160) + "px"; }
  function paint(box) {
    box.querySelectorAll(".ct-bar i[data-w]").forEach(function (i) { i.style.width = i.getAttribute("data-w") + "%"; });
    box.querySelectorAll("textarea[data-ct=draft]").forEach(grow);
  }
  /* 18 Dec: the count on the Tasks tab and the orange banner on Home */
  function signal() {
    var n = (state.tasks || []).length, b = $("taskBadge"), nu = $("taskNudge"), em = $("tasksEmpty");
    if (b) { b.hidden = !n; b.textContent = n > 9 ? "9+" : String(n); b.classList.toggle("pulse", n > 0); }
    if (nu) { nu.hidden = !n; if (n) { $("taskNudgeN").textContent = n > 9 ? "9+" : String(n); $("taskNudgeT").textContent = n === 1 ? "You have a task" : "You have " + n + " tasks"; } }
    if (em) em.hidden = !!n || !!state.done.length;
  }
  function draw(force) {
    var box = $("tasksBoard"); if (!box) return;
    signal();
    var tasks = state.tasks || [];
    if (!tasks.length && !state.done.length) { box.hidden = true; box.innerHTML = ""; state.sig = ""; return; }
    if (state.view) {
      /* "View as" (#142): what they see, read only */
      box.hidden = false;
      box.innerHTML = '<div class="ct-head"><h2>Their tasks</h2><span class="ct-count">' + (tasks.length ? tasks.length + " to do" : "All done") + "</span></div>" +
        '<p class="ct-note" style="margin:0 0 10px">Viewing as this person. Read only.</p>' + tasks.map(card).join("");
      paint(box);
      Array.prototype.forEach.call(box.querySelectorAll("button, textarea, input, select"), function (x) { x.disabled = true; });
      return;
    }
    /* redraw only when something changed, so a refresh never jumps the page */
    var sig = JSON.stringify([tasks, state.done, state.push, state.busy, state.arm, !!installEvt]);
    if (!force && sig === state.sig) return;
    state.sig = sig;
    var a = document.activeElement, keep = a && a.getAttribute && a.getAttribute("data-ct") === "draft" ? { id: a.id, s: a.selectionStart, e: a.selectionEnd } : null;
    box.hidden = false;
    box.innerHTML = '<div class="ct-head"><h2>Your tasks</h2><span class="ct-count">' + (tasks.length ? tasks.length + " to do" : "All done") + "</span></div>" + setupCard() +
      tasks.map(card).join("") +
      (state.done.length ? '<details class="ct-donelist"><summary>Done this week (' + state.done.length + ")</summary>" + state.done.map(function (d) { return '<div><span class="ct-tick">' + ICON.check + "</span>" + esc(d.title) + "</div>"; }).join("") + "</details>" : "");
    paint(box);
    if (keep && $(keep.id)) { var t = $(keep.id); t.focus(); try { t.setSelectionRange(keep.s, keep.e); } catch (e) {} }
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
      if (perm !== "granted") { toast("Notifications were not allowed."); draw(true); return; }
      return navigator.serviceWorker.register("/sw.js").then(function () { return navigator.serviceWorker.ready; })
        .then(function (reg) { return reg.pushManager.getSubscription().then(function (s) { return s || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(state.push.key) }); }); })
        .then(function (sub) { return api("POST", "/api/me/push", { subscription: sub.toJSON() }); })
        .then(function () { state.push.devices = (state.push.devices || 0) + 1; draw(true); return api("POST", "/api/me/push/test", {}); })
        .then(function () { toast("Done. You should get a test notification now."); });
    }).catch(function (e) { toast(e.message || "That did not work"); });
  }
  function send(id) {
    var ta = $("ctr" + id), text = ta ? ta.value.trim() : "";
    if (!text || state.busy["r" + id]) return;
    state.busy["r" + id] = true;
    /* show it straight away, like a chat; the refresh confirms it */
    var t = (state.tasks || []).filter(function (x) { return String(x.id) === String(id); })[0];
    if (t) t.comments = t.comments.concat([{ who: "You", body: text, at: new Date().toISOString() }]);
    delete state.drafts[id];
    draw(true);
    var again = $("ctr" + id); if (again && !touch) again.focus();
    api("POST", "/api/me/tasks/" + id, { action: "comment", body: text })
      .then(function () { delete state.busy["r" + id]; return load(); })
      .catch(function (err) {
        delete state.busy["r" + id];
        if (t) t.comments = t.comments.filter(function (c) { return !(c.who === "You" && c.body === text); });
        state.drafts[id] = text; draw(true); toast(err.message || "Not sent. Try again.");
      });
  }
  document.addEventListener("click", function (e) {
    var b = e.target.closest && e.target.closest("[data-ct]"); if (!b || b.tagName === "INPUT" || b.tagName === "TEXTAREA") return;
    var a = b.getAttribute("data-ct"), id = b.getAttribute("data-id");
    if (a === "push") return turnOn();
    if (a === "install" && installEvt) { installEvt.prompt(); installEvt = null; return draw(true); }
    if (a === "test") return api("POST", "/api/me/push/test", {}).then(function () { toast("Test sent"); }).catch(function (err) { toast(err.message); });
    if (a === "reply") return send(id);
    if (a === "done" && state.arm !== id) {
      /* two taps instead of a pop-up: the first arms the button for 4 seconds */
      state.arm = id; draw(true);
      clearTimeout(state.armT); state.armT = setTimeout(function () { if (state.arm === id) { state.arm = null; draw(true); } }, 4000);
      return;
    }
    if (a === "done" || a === "start") {
      state.arm = null; state.busy[id] = true; draw(true);
      return api("POST", "/api/me/tasks/" + id, { action: "status", status: a === "done" ? "done" : "in_progress" })
        .then(function () { toast(a === "done" ? "Done. Thank you!" : "The office can see you've started"); return load(); })
        .catch(function (err) { toast(err.message); }).then(function () { delete state.busy[id]; draw(true); });
    }
  });
  document.addEventListener("input", function (e) {
    var ta = e.target; if (!ta.getAttribute || ta.getAttribute("data-ct") !== "draft") return;
    var id = ta.getAttribute("data-id");
    state.drafts[id] = ta.value;
    grow(ta);
    var box = ta.closest(".ct-compose"); if (box) box.classList.toggle("has", !!ta.value.trim());
  });
  document.addEventListener("keydown", function (e) {
    var ta = e.target; if (!ta.getAttribute || ta.getAttribute("data-ct") !== "draft") return;
    if (e.key === "Enter" && !e.shiftKey && !touch && !e.isComposing) { e.preventDefault(); send(ta.getAttribute("data-id")); }
  });
  document.addEventListener("change", function (e) {
    var el = e.target.closest && e.target.closest("[data-ct]"); if (!el) return;
    var a = el.getAttribute("data-ct"), id = el.getAttribute("data-id");
    if (a === "check") {
      var item = el.closest(".ct-item"); if (item) item.classList.toggle("on", el.checked);
      return api("POST", "/api/me/tasks/" + id, { action: "check", item: el.getAttribute("data-item"), done: el.checked }).then(load)
        .catch(function (err) { toast(err.message); el.checked = !el.checked; if (item) item.classList.toggle("on", el.checked); });
    }
    if (a === "photo" && el.files && el.files[0]) {
      var f = el.files[0];
      if (f.size > 25 * 1024 * 1024) return toast("That photo is too big");
      toast("Sending the photo…");
      return api("POST", "/api/me/tasks/" + id + "/photo?name=" + encodeURIComponent(f.name || "photo.jpg"), null, f)
        .then(function () { toast("Photo added"); return load(); }).catch(function (err) { toast(err.message); });
    }
  });
  /* fresh tasks whenever the page could be out of date: a notification came
     in while it was open, a notification was tapped, or the person came back
     to the app (3 Dec: a new task only showed after a manual refresh) */
  function refresh() { if (state.tasks) load().then(function () { draw(true); }); }
  if ("serviceWorker" in navigator) navigator.serviceWorker.addEventListener("message", function (e) { if (e.data && e.data.type === "crew-tasks-changed") refresh(); });
  window.addEventListener("hashchange", refresh);
  window.addEventListener("focus", refresh);
  window.addEventListener("pageshow", function (e) { if (e.persisted) refresh(); });
  document.addEventListener("visibilitychange", function () { if (!document.hidden) refresh(); });

  /* started by the page once the person is signed in */
  /* pick up a newer notification worker on a phone that already has one */
  if ("serviceWorker" in navigator) navigator.serviceWorker.getRegistration("/").then(function (r) { if (r) r.update().catch(function () {}); }).catch(function () {});
  /* "View as" (#142): an admin's look at someone's tasks */
  function viewAs(id) {
    state.view = id; state.tasks = null; state.done = [];
    clearInterval(state.timer);
    api("GET", "/api/me/tasks?employee=" + encodeURIComponent(id)).then(function (j) {
      if (state.view !== id) return;
      state.tasks = j.tasks || []; state.done = j.done || []; state.sig = ""; draw(true);
    }).catch(function () { state.tasks = []; state.done = []; draw(true); });
  }
  window.CrewTasks = { view: viewAs, start: function () { if (state.tasks) return; load(); clearInterval(state.timer); state.timer = setInterval(function () { if (!document.hidden) load(); }, 60000); } };
})();

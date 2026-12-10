/* Write-ups to read and sign, on the crew's own page (Matthew, 10 Dec 2026).

   Shown only when Matthew has sent this person a write-up. It sits at the top
   of the page until they sign it. They read it (a summary here, the whole
   document one tap away), can add their own comment, tick that they have read
   it, and type their name. Signing says they received it, not that they agree,
   and the page says so in plain words. Signed ones stay for 30 days with a
   button to download their copy. */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]; }); };
  var TZ = "America/Chicago";
  var MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  var state = { list: null, open: {}, busy: {}, drafts: {} };

  function day(v) {
    if (!v) return "";
    var s = String(v);
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) { var p = s.split("-"); return MON[Number(p[1]) - 1] + " " + Number(p[2]); }
    return new Date(s).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: TZ });
  }
  function api(method, path, body) {
    return fetch(path, { method: method, credentials: "same-origin",
      headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(j.error || "That did not work"); return j; }); });
  }
  function para(t) { return esc(t).replace(/\n/g, "<br>"); }

  function card(w) {
    var title = w.level_name.charAt(0).toUpperCase() + w.level_name.slice(1);
    if (w.signed_at || w.refused_at) {
      return '<div class="wu-card done"><div class="wu-top"><span class="wu-tag ok">' + (w.signed_at ? "Signed" : "Closed") + '</span>'
        + '<b>' + esc(title) + '</b><span class="wu-when">' + esc(day(w.signed_at || w.refused_at)) + '</span></div>'
        + (w.signed_at ? '<p class="wu-p">You signed this on ' + esc(day(w.signed_at)) + '. Keep a copy if you want one.</p>'
          + '<div class="wu-acts"><a class="wu-btn" href="/api/me/writeups/' + w.id + '/pdf">Download your copy</a></div>'
          : '<p class="wu-p">The office closed this one on ' + esc(day(w.refused_at)) + '. Ask Matthew if you have questions.</p>')
        + '</div>';
    }
    var open = !!state.open[w.id], d = state.drafts[w.id] || {};
    var lost = Math.abs(Number(w.lost) || 0);
    var inc = (w.incidents || []).map(function (i) {
      return '<li><span class="wu-d">' + esc(day(i.date)) + '</span><span class="wu-r">' + esc(i.reason || "") + '</span><span class="wu-n">' + esc(String(i.delta)) + '</span></li>';
    }).join("");
    var box = function (label, text) { return text ? '<div class="wu-box"><div class="wu-k">' + esc(label) + '</div><p>' + para(text) + '</p></div>' : ""; };
    var h = '<div class="wu-card" data-wu="' + w.id + '">'
      + '<div class="wu-top"><span class="wu-tag">To sign</span><b>' + esc(title) + '</b><span class="wu-when">sent ' + esc(day(w.sent_at)) + '</span></div>'
      + '<p class="wu-p">' + esc(w.supervisor) + ' has sent you a write-up. Please read it and sign it here. '
      + 'Signing says you have received it. It does not mean you agree, and you can add your side below.</p>';
    if (!open) return h + '<div class="wu-acts"><button class="wu-btn go" data-wu-open="' + w.id + '">Read and sign</button></div></div>';
    h += '<div class="wu-sum"><div><span class="wu-k">Points lost</span><b class="num">' + lost + '</b></div>'
      + '<div><span class="wu-k">Covers</span><b>' + esc(day(w.window_from)) + ' to ' + esc(day(w.window_to)) + '</b></div></div>'
      + (inc ? '<ul class="wu-inc">' + inc + '</ul>' : "")
      + box("Previous discussions or warnings", w.prior) + box("What must change", w.required) + box("Comments from " + w.supervisor, w.comments)
      + '<div class="wu-acts"><a class="wu-btn" href="/api/me/writeups/' + w.id + '/document" target="_blank" rel="noopener">Read the whole write-up</a></div>'
      + '<label class="wu-l" for="wuc' + w.id + '">Your comments (optional)</label>'
      + '<textarea id="wuc' + w.id + '" class="wu-in" maxlength="1200" rows="3" placeholder="Anything you want on the record">' + esc(d.comments || "") + '</textarea>'
      + '<p class="wu-legal">I acknowledge that my supervisor has given me this warning notice and I have a right to respond in writing '
      + 'to the issues outlined in it. I have read and understand this warning and acknowledge that I have received a copy of it. '
      + 'I understand that I remain an employee-at-will.</p>'
      + '<label class="wu-chk"><input type="checkbox" id="wur' + w.id + '"' + (d.read ? " checked" : "") + '> I have read this write-up</label>'
      + '<label class="wu-l" for="wun' + w.id + '">Type your full name to sign</label>'
      + '<input id="wun' + w.id + '" class="wu-in" autocomplete="name" placeholder="' + esc(w.full_name) + '" value="' + esc(d.name || "") + '">'
      + '<div class="wu-acts"><button class="wu-btn go" data-wu-sign="' + w.id + '"' + (state.busy[w.id] ? " disabled" : "") + '>'
      + (state.busy[w.id] ? "Signing…" : "Sign") + '</button></div>'
      + '<div class="wu-err" id="wue' + w.id + '"></div>'
      + '</div>';
    return h;
  }

  function draw() {
    var el = $("wuBoard"); if (!el) return;
    var list = state.list || [];
    if (!list.length) { el.hidden = true; el.innerHTML = ""; return; }
    var waiting = list.filter(function (w) { return !w.signed_at && !w.refused_at; }).length;
    el.innerHTML = '<div class="wu-head">' + (waiting ? "Write-up to sign" : "Write-ups") + '</div>' + list.map(card).join("");
    el.hidden = false;
  }
  function keep(id) {
    var c = $("wuc" + id), r = $("wur" + id), n = $("wun" + id);
    if (!c) return;
    state.drafts[id] = { comments: c.value, read: r.checked, name: n.value };
  }

  function load() {
    return api("GET", "/api/me/writeups").then(function (j) { state.list = j.writeups || []; draw(); }).catch(function () {});
  }

  document.addEventListener("click", function (e) {
    var b = e.target.closest && e.target.closest("[data-wu-open],[data-wu-sign]");
    if (!b) return;
    var id = b.getAttribute("data-wu-open");
    if (id) {
      state.open[id] = true; draw();
      api("POST", "/api/me/writeups/" + id + "/seen").catch(function () {});
      return;
    }
    id = b.getAttribute("data-wu-sign");
    keep(id);
    var d = state.drafts[id] || {}, err = $("wue" + id);
    if (!d.read) { err.textContent = "Tick the box to say you have read it."; return; }
    if (!String(d.name || "").trim()) { err.textContent = "Type your full name to sign."; return; }
    state.busy[id] = true; draw();
    api("POST", "/api/me/writeups/" + id + "/sign", { read: true, name: d.name, comments: d.comments })
      .then(function () { delete state.drafts[id]; delete state.open[id]; return load(); })
      .catch(function (x) { state.busy[id] = false; draw(); var e2 = $("wue" + id); if (e2) e2.textContent = x.message; })
      .then(function () { state.busy[id] = false; });
  });
  document.addEventListener("input", function (e) {
    var m = e.target && e.target.id && /^wu[crn](\d+)$/.exec(e.target.id);
    if (m) keep(m[1]);
  });
  document.addEventListener("change", function (e) {
    var m = e.target && e.target.id && /^wur(\d+)$/.exec(e.target.id);
    if (m) keep(m[1]);
  });

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", load); else load();
  /* back on the page after reading the whole write-up in another tab */
  document.addEventListener("visibilitychange", function () { if (!document.hidden && !Object.keys(state.busy).some(function (k) { return state.busy[k]; })) {
    Object.keys(state.open).forEach(keep); load();
  } });
})();

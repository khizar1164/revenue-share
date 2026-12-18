/* Help our posts (18 Dec 2026). The company's posts of the last week, on the crew's
   Home page: open them on Facebook or Instagram, then like, comment and share. Their
   Facebook name and Instagram username, given once here, let the brain spot their
   comments; "I liked it" and "I shared it" are their own word (Facebook and Instagram
   do not say who liked or shared). Andrew sees the week's list in the brain. */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]; }); };
  var st = { data: null, editing: false, more: false, busy: false, view: null };
  var CHECK = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" d="m5 12.5 4.5 4.5L19 7.5"/></svg>';

  function api(method, path, body) {
    return fetch(path, { method: method, credentials: "same-origin", headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(j.error || "That did not work"); return j; }); });
  }
  function has(p, a) { return (p.done || []).indexOf(a) >= 0; }
  function seen(p) {
    var out = [];
    if (has(p, "ig_comment") || has(p, "fb_comment")) out.push("Comment seen");
    if (has(p, "fb_share")) out.push("Share seen");
    if (has(p, "fb_reaction")) out.push("Reaction seen");
    return out.length ? '<div class="soc-seen">' + CHECK + " " + out.join(" · ") + "</div>" : "";
  }
  function buttons(p) {
    var b = "";
    if (p.fb) b += '<a class="soc-btn fb" href="' + esc(p.fb) + '" target="_blank" rel="noopener" data-soc="opened_fb" data-id="' + p.id + '">' + (has(p, "opened_fb") ? CHECK + " " : "") + "Facebook</a>";
    if (p.ig) b += '<a class="soc-btn ig" href="' + esc(p.ig) + '" target="_blank" rel="noopener" data-soc="opened_ig" data-id="' + p.id + '">' + (has(p, "opened_ig") ? CHECK + " " : "") + "Instagram</a>";
    b += '<button type="button" class="soc-btn soft' + (has(p, "said_liked") ? " on" : "") + '" data-soc="said_liked" data-id="' + p.id + '"' + (has(p, "said_liked") || st.view ? " disabled" : "") + ">" + (has(p, "said_liked") ? CHECK + " Liked" : "I liked it") + "</button>";
    b += '<button type="button" class="soc-btn soft' + (has(p, "said_shared") ? " on" : "") + '" data-soc="said_shared" data-id="' + p.id + '"' + (has(p, "said_shared") || st.view ? " disabled" : "") + ">" + (has(p, "said_shared") ? CHECK + " Shared" : "I shared it") + "</button>";
    return '<div class="soc-btns">' + b + "</div>";
  }
  function handlesForm(h) {
    return '<div class="soc-names"><p>So the office can see your comments, tell us your names on each app:</p>' +
      '<label>Your name on Facebook<input id="socFb" maxlength="80" autocomplete="off" placeholder="As it shows on your profile" value="' + esc(h.fb_name || "") + '"></label>' +
      '<label>Your Instagram username<input id="socIg" maxlength="40" autocomplete="off" autocapitalize="none" placeholder="@yourname" value="' + esc(h.ig_username ? "@" + h.ig_username : "") + '"></label>' +
      '<button type="button" class="soc-save" data-socsave="1">Save</button>' + (h.fb_name || h.ig_username ? '<button type="button" class="soc-link" data-socedit="0">Cancel</button>' : "") + "</div>";
  }
  function draw() {
    var box = $("socialCard");
    if (!box) return;
    var d = st.data;
    if (!d || !d.posts || !d.posts.length) { box.hidden = true; box.innerHTML = ""; return; }
    var h = d.handles || {}, p0 = d.posts[0], rest = d.posts.slice(1), w = d.week || {};
    var named = h.fb_name || h.ig_username;
    box.hidden = false;
    box.innerHTML =
      '<div class="soc-head"><b>Help our posts</b><span>' + (w.score ? "This week: " + w.score + " pts" + (w.rank ? " · #" + w.rank + " of " + w.people : "") : "Like, comment, share") + "</span></div>" +
      /* names first, until given; then the form goes away (a small Change link stays at the end) */
      (st.view ? (named ? "" : '<div class="soc-me soc-top">No Facebook or Instagram name given yet</div>') :
       !named || st.editing ? handlesForm(h) : "") +
      '<div class="soc-post">' + (p0.cover ? '<img class="soc-cover" src="' + esc(p0.cover) + '" alt="" loading="lazy">' : "") +
        '<div class="soc-body"><div class="soc-day">' + (p0.kind === "reel" ? "Reel" : "Post") + " · " + esc(p0.day) + '</div><div class="soc-cap">' + esc(p0.caption) + "</div>" + seen(p0) + "</div></div>" +
      buttons(p0) +
      '<div class="soc-tip">A comment counts most. Do it in the first hour after it goes up.</div>' +
      (rest.length ? '<button type="button" class="soc-link" data-socmore="1">' + (st.more ? "Hide" : "Earlier this week (" + rest.length + ")") + "</button>" +
        (st.more ? rest.map(function (p) {
          return '<div class="soc-row">' + (p.cover ? '<img src="' + esc(p.cover) + '" alt="" loading="lazy">' : "") + '<div><div class="soc-day">' + (p.kind === "reel" ? "Reel" : "Post") + " · " + esc(p.day) + "</div>" + seen(p) + buttons(p) + "</div></div>";
        }).join("") : "") : "") +
      (!named || st.editing ? "" : '<div class="soc-me">' + (h.fb_name ? "Facebook: " + esc(h.fb_name) : "") + (h.fb_name && h.ig_username ? " · " : "") + (h.ig_username ? "Instagram: @" + esc(h.ig_username) : "") +
        (st.view ? "" : ' <button type="button" class="soc-link" data-socedit="1">Change</button>') + "</div>");
  }
  function load() { return api("GET", "/api/me/social" + (st.view ? "?employee=" + encodeURIComponent(st.view) : "")).then(function (j) { st.data = j; draw(); }).catch(function () { /* the card just stays hidden */ }); }

  document.addEventListener("click", function (e) {
    var t = e.target.closest && e.target.closest("[data-soc],[data-socsave],[data-socedit],[data-socmore]");
    if (!t || !$("socialCard") || !$("socialCard").contains(t)) return;
    if (st.view && !t.hasAttribute("data-socmore")) return; /* viewing someone's page: look only (links still open) */
    if (t.hasAttribute("data-socmore")) { st.more = !st.more; return draw(); }
    if (t.hasAttribute("data-socedit")) { st.editing = t.getAttribute("data-socedit") === "1"; return draw(); }
    if (t.hasAttribute("data-socsave")) {
      if (st.busy) return;
      st.busy = true; t.disabled = true;
      return api("POST", "/api/me/social/handles", { fb_name: ($("socFb") || {}).value, ig_username: ($("socIg") || {}).value })
        .then(function (h) { st.data.handles = h; st.editing = false; draw(); })
        .catch(function (err) { alert(err.message); t.disabled = false; })
        .then(function () { st.busy = false; });
    }
    var act = t.getAttribute("data-soc"), id = Number(t.getAttribute("data-id"));
    var p = (st.data.posts || []).filter(function (x) { return x.id === id; })[0];
    if (!p) return;
    /* the links still open the post; the tap is noted on the side */
    if (!has(p, act)) {
      p.done = (p.done || []).concat(act);
      if (t.tagName === "BUTTON") draw(); else setTimeout(draw, 300);
      api("POST", "/api/me/social/" + id + "/act", { act: act }).then(function () { if (act === "said_liked" || act === "said_shared") load(); })
        .catch(function () { p.done = p.done.filter(function (a) { return a !== act; }); draw(); });
    }
  });
  function view(id) { st.view = id; st.data = null; st.more = false; st.editing = false; draw(); load(); }
  window.CrewSocial = { view: view, start: function () { if (st.started) return; st.started = true; load(); setInterval(load, 10 * 60000); } };
})();

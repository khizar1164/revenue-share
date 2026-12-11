/* The Operations Hub side menu (8 Dec). One file so every admin page shows the
   same menu, marks the page you are on, and carries the same red counts. It
   only links and counts; nothing here changes any data. */
(function () {
  document.documentElement.classList.add("rail-on");

  var I = {
    home: '<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
    cal: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M3 10h18M8 3v4M16 3v4"/>',
    star: '<path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z"/>',
    cam: '<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>',
    doc: '<path d="M6 3h9l4 4v14H6z"/><path d="M14 3v5h5M9 13h7M9 17h5"/>',
    rule: '<path d="M4 6h16M4 12h10M4 18h7"/><circle cx="18" cy="16" r="3"/>',
    form: '<path d="M7 3h10a2 2 0 0 1 2 2v16H5V5a2 2 0 0 1 2-2z"/><path d="M9 8h6M9 12h6M9 16h3"/><path d="m14 17 1.5 1.5L18 16"/>',
    tv: '<rect x="3" y="5" width="18" height="12" rx="2"/><path d="M8 21h8M12 17v4"/>'
  };
  var MAIN = [
    ["/admin", "Overview", "home"],
    ["/admin/schedule", "Schedule", "cal"],
    ["/admin/reviews", "Reviews", "star", "railRv"],
    ["/admin/photos", "Photos", "cam"],
    ["/admin/writeups", "Write-ups", "doc", "railWu"],
    ["/admin/forms", "Forms", "form"]
  ];
  var SETUP = [
    ["/admin/rules", "Point rules", "rule"]
  ];

  function link(x, here) {
    return '<a class="nv' + (x[0] === here ? " on" : "") + '" href="' + x[0] + '"'
      + (x[0] === here ? ' aria-current="page"' : "") + ">"
      + '<svg viewBox="0 0 24 24" aria-hidden="true">' + I[x[2]] + "</svg><span>" + x[1] + "</span>"
      + (x[3] ? '<b class="bd" id="' + x[3] + '" hidden></b>' : "") + "</a>";
  }

  function build() {
    if (document.getElementById("hubRail")) return;
    var here = location.pathname.replace(/\/+$/, "") || "/admin";
    var rail = document.createElement("aside");
    rail.className = "rail";
    rail.id = "hubRail";
    rail.setAttribute("aria-label", "Operations Hub");
    rail.innerHTML =
      '<a class="rail-brand" href="/admin"><img class="lg" src="/static/logo-160.webp" alt="Immediate Movers"><span class="t">Operations<br>Hub</span></a>'
      + '<nav class="rail-nav">' + MAIN.map(function (x) { return link(x, here); }).join("")
      + '<div class="rail-sec">Setup</div>'
      + SETUP.map(function (x) { return link(x, here); }).join("")
      + '<a class="nv" id="railTv" href="#" target="_blank" rel="noopener" hidden>'
      + '<svg viewBox="0 0 24 24" aria-hidden="true">' + I.tv + "</svg><span>Break-room board</span></a>"
      + "</nav>";
    document.body.insertBefore(rail, document.body.firstChild);
    counts();
  }

  function get(path) {
    return fetch(path, { credentials: "same-origin" }).then(function (r) {
      if (!r.ok) throw new Error(r.status);
      return r.json();
    });
  }
  function badge(id, n) {
    var b = document.getElementById(id);
    if (!b) return;
    b.hidden = !(n > 0);
    b.textContent = n > 0 ? n : "";
  }
  /* the same two counts the old header buttons showed */
  function counts() {
    get("/api/admin/notices/alerts").then(function (a) { badge("railWu", a.pending); }).catch(function () {});
    get("/api/admin/reviews-log/badge").then(function (b) { badge("railRv", b.needs); }).catch(function () {});
    get("/api/admin/tv-link").then(function (t) {
      var a = document.getElementById("railTv");
      if (a && t && t.path) { a.href = t.path; a.hidden = false; }
    }).catch(function () {});
  }
  /* the overview page calls this after its sign-in box clears */
  window.hubRailRefresh = counts;

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", build);
  else build();
})();

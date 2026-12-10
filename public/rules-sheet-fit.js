/* The one-screen rules sheet (10 Dec 2026): scale the 1920x1080 sheet to fit.
   On the admin page it fits the page width under the toolbar. On the TV
   (data-screen) it fills the whole screen, centred, and reloads every ten
   minutes so a rule changed on the Hub reaches the wall by itself. */
(function () {
  var me = document.currentScript, screen = me && me.getAttribute("data-screen") === "1";
  var sheet = document.getElementById("sheet"), wrap = document.getElementById("wrap");
  function fit() {
    if (screen) {
      var w = window.innerWidth, h = window.innerHeight, k = Math.min(w / 1920, h / 1080);
      sheet.style.transform = "translate(" + Math.round((w - 1920 * k) / 2) + "px," + Math.round((h - 1080 * k) / 2) + "px) scale(" + k + ")";
      return;
    }
    var k2 = Math.min(1, (wrap.clientWidth - 32) / 1920);
    sheet.style.transform = "scale(" + k2 + ")";
    wrap.style.height = (1080 * k2 + 32) + "px";
  }
  window.addEventListener("resize", fit);
  fit();
  if (screen) {
    /* reload only when the server answers, so a deploy or a dropped connection never leaves an error page on the wall */
    setInterval(function () {
      fetch(location.href, { cache: "no-store" }).then(function (r) { if (r.ok) location.reload(); }).catch(function () {});
    }, 10 * 60 * 1000);
    return;
  }
  /* the admin page: the TV address, for OptiSigns */
  fetch("/api/admin/tv-link").then(function (r) { return r.ok ? r.json() : null; }).then(function (t) {
    var a = document.getElementById("tvRules");
    if (a && t && t.rules) { a.href = t.rules; a.hidden = false; }
  }).catch(function () {});
})();

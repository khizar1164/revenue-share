/* The one-screen rules sheet (10 Dec 2026): scale the 1920x1080 sheet to fit the window. */
(function () {
  var sheet = document.getElementById("sheet"), wrap = document.getElementById("wrap");
  function fit() {
    var k = Math.min(1, (wrap.clientWidth - 32) / 1920);
    sheet.style.transform = "scale(" + k + ")";
    wrap.style.height = (1080 * k + 32) + "px";
  }
  window.addEventListener("resize", fit);
  fit();
})();

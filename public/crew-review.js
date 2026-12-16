/* Ask for a review, on the crew's own page (15 Dec 2026 meeting).

   Today's job card has an Ask for a review button. Tapping it gets the job's
   own review link from the company brain and shows it on the phone: a code
   for the customer to scan when the brain sends one, a Text it button that
   opens the phone's messages with the link filled in, and Copy link. The
   customer lands on our review page with Google, Facebook and BBB. */
(function () {
  "use strict";
  var esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]; }); };

  var css = document.createElement("style");
  css.textContent =
    ".rvask{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;margin-top:12px;padding:12px 14px;border:0;border-radius:14px;" +
      "background:var(--brand,#FF5500);color:#fff;font:800 15px/1.1 var(--sans,'DM Sans',sans-serif);cursor:pointer}" +
    ".rvask:active{transform:translateY(1px)}" +
    ".rv-back{position:fixed;inset:0;z-index:90;background:rgba(0,0,0,.72);display:flex;align-items:flex-end;justify-content:center}" +
    ".rv-sheet{width:100%;max-width:480px;background:#fff;color:#000;border-radius:22px 22px 0 0;padding:22px 20px calc(22px + env(safe-area-inset-bottom));text-align:center}" +
    ".rv-sheet h3{margin:0 0 4px;font:800 21px/1.2 Montserrat,sans-serif}" +
    ".rv-sheet p{margin:0 0 14px;color:#787576;font-size:14.5px}" +
    ".rv-qr{width:230px;height:230px;margin:4px auto 14px;background:#fff}.rv-qr svg{width:100%;height:100%;display:block}" +
    ".rv-link{word-break:break-all;font:700 15px/1.35 'DM Sans',sans-serif;background:#f6f4f2;border-radius:12px;padding:12px;margin:0 0 14px;color:#000}" +
    ".rv-acts{display:flex;flex-direction:column;gap:10px}" +
    ".rv-b{display:block;padding:14px;border-radius:14px;border:1.5px solid #e4dfda;background:#fff;color:#000;font:800 16px/1 'DM Sans',sans-serif;text-decoration:none;cursor:pointer}" +
    ".rv-b.go{background:#FF5500;border-color:#FF5500;color:#fff}" +
    ".rv-st{font-size:13.5px;color:#1a7f37;margin:0 0 12px;font-weight:700}" +
    ".rv-err{color:#b42318;font-weight:700}";
  document.head.appendChild(css);

  function close() { var b = document.querySelector(".rv-back"); if (b) b.remove(); }
  function sheet(inner) {
    close();
    var b = document.createElement("div");
    b.className = "rv-back";
    b.innerHTML = '<div class="rv-sheet" role="dialog" aria-modal="true" aria-label="Ask for a review">' + inner + "</div>";
    b.addEventListener("click", function (e) { if (e.target === b || e.target.closest("[data-rv-close]")) close(); });
    document.body.appendChild(b);
  }
  function show(d) {
    var msg = "Thanks for moving with Immediate Movers! A quick review would mean a lot to our crew: " + d.url;
    var status = d.clicked ? "They opened it and tapped " + (d.clicked === "bbb" ? "BBB" : d.clicked.charAt(0).toUpperCase() + d.clicked.slice(1)) + ". Thank you!"
      : d.opened ? "They opened the link." : "";
    sheet("<h3>Ask for a review</h3>" +
      "<p>" + (d.qr ? "Have " + esc(d.customer || "the customer") + " scan this with their phone camera." : "Text the link to " + esc(d.customer || "the customer") + ", or show them this screen.") + "</p>" +
      (status ? '<div class="rv-st">' + esc(status) + "</div>" : "") +
      (d.qr ? '<div class="rv-qr">' + d.qr + "</div>" : '<div class="rv-link">' + esc(d.url) + "</div>") +
      '<div class="rv-acts">' +
        '<a class="rv-b go" href="sms:?&body=' + encodeURIComponent(msg) + '">Text it to the customer</a>' +
        '<button type="button" class="rv-b" data-rv-copy="' + esc(d.url) + '">Copy link</button>' +
        '<button type="button" class="rv-b" data-rv-close>Done</button>' +
      "</div>");
  }

  document.addEventListener("click", function (e) {
    var cp = e.target.closest("[data-rv-copy]");
    if (cp) {
      var u = cp.getAttribute("data-rv-copy");
      (navigator.clipboard ? navigator.clipboard.writeText(u) : Promise.reject()).then(function () { cp.textContent = "Copied"; }, function () { cp.textContent = u; });
      return;
    }
    var b = e.target.closest("[data-rvask]");
    if (!b || b.disabled) return;
    b.disabled = true;
    var was = b.textContent;
    b.textContent = "Getting the link…";
    fetch("/api/me/review-ask", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" },
      body: JSON.stringify({ job: b.getAttribute("data-rvask"),
        employee: (location.pathname.match(/\/me\/([0-9a-f-]{36})/i) || [])[1] || undefined }) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(j.error || "That did not work. Try again."); return j; }); })
      .then(show)
      .catch(function (err) { sheet('<h3>Ask for a review</h3><p class="rv-err">' + esc(err.message) + '</p><div class="rv-acts"><button type="button" class="rv-b" data-rv-close>Close</button></div>'); })
      .then(function () { b.disabled = false; b.textContent = was; });
  });
})();

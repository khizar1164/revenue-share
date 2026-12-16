/* Ask for a review, on the crew's own page (15 Dec 2026 meeting).

   Today's job card has an Ask for a review button. Tapping it gets the job's
   own review link from the company brain and shows it on the phone: a code
   for the customer to scan, Text it to the customer, and Copy link. The
   customer lands on our review page with Google, Facebook and BBB.

   17 Dec (Andrew): Text it to the customer has the brain send the link from
   our number by text and email (not from the crew's own phone), and jobs from
   the last 3 days have a Send the review link button, for when the crew forgot
   or the customer was not there. Once per job. */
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
  function when(iso) {
    var t = new Date(iso);
    return t.toLocaleDateString("en-US", { timeZone: "America/Chicago", weekday: "short" }) + " " +
      t.toLocaleTimeString("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "2-digit" }).toLowerCase().replace(" ", "");
  }
  function sentLine(d) {
    var who = d.customer || "the customer";
    if (/^sent/.test(d.sent || "")) {
      var by = (d.sent.split(":")[1] || "").split("+");
      return { ok: true, text: "Sent to " + who + " by " + (by.length > 1 ? "text and email" : by[0] || "text") + " from our number. Thank you!" };
    }
    if (d.sent === "queued") return { ok: true, text: "It goes out to " + who + " at 10 am, from our number." };
    if (d.sent === "already") return { ok: true, text: "Already sent to " + who + (d.sent_at ? " (" + when(d.sent_at) + ")" : "") + "." };
    if (d.sent === "not_sent") return { ok: false, text: "Not sent: " + (d.why || "something went wrong") + ". Ask the office." };
    return null;
  }
  function show(d, job) {
    var status = d.clicked ? "They opened it and tapped " + (d.clicked === "bbb" ? "BBB" : d.clicked.charAt(0).toUpperCase() + d.clicked.slice(1)) + ". Thank you!"
      : d.opened ? "They opened the link." : "";
    var s = sentLine(d), done = s && s.ok;
    var qr = d.qr && !d.past;
    sheet("<h3>" + (d.past ? "Send the review link" : "Ask for a review") + "</h3>" +
      (done ? "" : "<p>" + (d.past ? "Tap below and we text and email " + esc(d.customer || "the customer") + " the link from our company number."
                : qr ? "Have " + esc(d.customer || "the customer") + " scan this with their phone camera, or send it to them."
                : "Show " + esc(d.customer || "the customer") + " this link, or send it to them.") + "</p>") +
      (status ? '<div class="rv-st">' + esc(status) + "</div>" : "") +
      (s ? '<div class="rv-st' + (s.ok ? "" : " rv-err") + '">' + esc(s.text) + "</div>" : "") +
      (qr ? '<div class="rv-qr">' + d.qr + "</div>" : '<div class="rv-link">' + esc(d.url) + "</div>") +
      '<div class="rv-acts">' +
        (done ? "" : '<button type="button" class="rv-b go" data-rv-send="' + esc(job) + '">Text it to the customer</button>') +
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
    var snd = e.target.closest("[data-rv-send]");
    var b = snd || e.target.closest("[data-rvask]");
    if (!b || b.disabled) return;
    var job = b.getAttribute(snd ? "data-rv-send" : "data-rvask");
    b.disabled = true;
    var was = b.textContent;
    b.textContent = snd ? "Sending…" : "Getting the link…";
    fetch("/api/me/review-ask", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" },
      body: JSON.stringify({ job: job, send: !!snd,
        employee: (location.pathname.match(/\/me\/([0-9a-f-]{36})/i) || [])[1] || undefined }) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(j.error || "That did not work. Try again."); return j; }); })
      .then(function (d) { show(d, job); })
      .catch(function (err) { sheet('<h3>Ask for a review</h3><p class="rv-err">' + esc(err.message) + '</p><div class="rv-acts"><button type="button" class="rv-b" data-rv-close>Close</button></div>'); })
      .then(function () { b.disabled = false; b.textContent = was; });
  });
})();

// Страница оплаты.
// Основной путь — платёж создаётся на сервере через Т-Банк (Т-Касса) и мы
// открываем ссылку на оплату. Резерв — статичные ссылки СБП из pay-config.js,
// затем — письмо на e-mail. Ключи Т-Банка живут только на сервере.
(function () {
  "use strict";

  var cfg = window.PAY_CONFIG || {};
  var API = (window.APP_CONFIG && window.APP_CONFIG.API_URL) || "";
  var PLANS = {
    pro: { label: "PRO", amount: 299, days: 30, limit: "100 генераций в неделю" },
    pro_plus: { label: "PRO+", amount: 499, days: 30, limit: "300 генераций в неделю" },
  };

  var params = new URLSearchParams(location.search);
  var plan = params.get("plan") === "pro_plus" ? "pro_plus" : "pro";
  var tbankCache = {}; // план -> { url, test }

  function $(id) { return document.getElementById(id); }
  function money(n) { return n.toLocaleString("ru-RU") + " ₽"; }
  function token() { return localStorage.getItem("ac_token") || ""; }

  function linkFor(p) {
    return String((cfg.links && cfg.links[p]) || "").trim();
  }
  function qrImageFor(p) {
    return String((cfg.qrImages && cfg.qrImages[p]) || "").trim();
  }

  // Создаёт платёж в Т-Банке через наш сервер. Возвращает { url, test } | null.
  async function initTbank(p) {
    if (tbankCache[p]) return tbankCache[p];
    var t = token();
    if (!t || !API) return null;
    try {
      var r = await fetch(API + "/api/pay/tbank/init", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + t },
        body: JSON.stringify({ plan: p }),
      });
      if (!r.ok) return null;
      var d = await r.json();
      if (d && d.payment_url) {
        tbankCache[p] = { url: d.payment_url, test: !!d.test };
        return tbankCache[p];
      }
    } catch (e) {}
    return null;
  }

  function showBanner(kind, text) {
    var box = $("payBanner");
    if (!box) return;
    var styles = {
      success: "border-emerald-500/30 bg-emerald-500/10 text-emerald-100",
      warn: "border-amber-500/30 bg-amber-500/10 text-amber-100",
    };
    box.className = "mt-6 rounded-xl border p-4 text-sm " + (styles[kind] || styles.warn);
    box.textContent = text;
  }

  async function checkReturn() {
    var pay = params.get("pay");
    var order = params.get("order");
    if (!pay || !order || !token() || !API) return;
    try {
      var r = await fetch(API + "/api/pay/tbank/check", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + token() },
        body: JSON.stringify({ order_id: order }),
      });
      var d = await r.json();
      if (d && d.status === "active") {
        showBanner("success", "Оплата прошла! Тариф " +
          (d.plan === "pro_plus" ? "PRO+" : "PRO") + " активирован. Перенаправляем в кабинет…");
        tbankCache = {};
        setTimeout(function () { location.href = "dashboard.html"; }, 2500);
      } else if (pay === "fail") {
        showBanner("warn", "Оплата не завершена. Попробуйте ещё раз.");
      } else {
        showBanner("warn", "Платёж обрабатывается. Если тариф не появился в течение 15 минут — напишите нам.");
      }
    } catch (e) {}
  }

  function renderQr(link, imageUrl) {
    var box = $("payQr");
    var err = $("qrError");
    box.innerHTML = "";
    err.classList.add("hidden");

    if (imageUrl) {
      var img = document.createElement("img");
      img.alt = "QR-код для оплаты";
      img.className = "h-56 w-56";
      img.onerror = function () {
        img.remove();
        err.classList.remove("hidden");
      };
      img.src = imageUrl;
      box.appendChild(img);
      return;
    }

    if (!window.QRCode) {
      err.classList.remove("hidden");
      return;
    }
    try {
      new window.QRCode(box, {
        text: link,
        width: 224,
        height: 224,
        colorDark: "#000000",
        colorLight: "#ffffff",
        correctLevel: window.QRCode.CorrectLevel.M,
      });
    } catch (e) {
      err.classList.remove("hidden");
    }
  }

  function selectPlanCard() {
    document.querySelectorAll("[data-plan]").forEach(function (el) {
      var active = el.getAttribute("data-plan") === plan;
      el.setAttribute("aria-pressed", active ? "true" : "false");
      el.classList.toggle("border-indigo-500/60", active);
      el.classList.toggle("bg-indigo-500/10", active);
      el.classList.toggle("border-white/10", !active);
      el.classList.toggle("bg-slate-900/60", !active);
    });
  }

  async function render() {
    var p = PLANS[plan];
    selectPlanCard();

    $("payAmount").textContent = money(p.amount);
    $("payPlanLabel").textContent = p.label + " · " + p.days + " дней · " + p.limit;

    var isTest = false;
    var link = "";

    // 1) Оплата через Т-Банк (создаёт сервер).
    if (token()) {
      var pay = await initTbank(plan);
      if (pay && pay.url) {
        link = pay.url;
        isTest = !!pay.test;
      }
    }
    // 2) Резерв — статичная ссылка СБП из конфига.
    if (!link) link = linkFor(plan);

    var ready = !!link;
    $("payReady").classList.toggle("hidden", !ready);
    $("payNotReady").classList.toggle("hidden", ready);

    var note = $("payTestNote");
    if (note) note.classList.toggle("hidden", !isTest);

    if (ready) {
      var open = $("payOpen");
      open.href = link;
      var isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
      if (isMobile) {
        open.removeAttribute("target");
      } else {
        open.target = "_blank";
        open.rel = "noopener";
      }

      renderQr(link, qrImageFor(plan));

      var phone = String(cfg.fallbackPhone || "").trim();
      var phoneBox = $("phoneFallback");
      if (phone) {
        $("phoneNumber").textContent = phone;
        $("phoneAmount").textContent = money(p.amount);
        phoneBox.classList.remove("hidden");
      } else {
        phoneBox.classList.add("hidden");
      }
    } else {
      var email = cfg.email || "savolovins@gmail.com";
      var subject = "Оплата тарифа " + p.label + " — AI Контент";
      var body =
        "Здравствуйте!\n\n" +
        "Хочу оплатить тариф " + p.label + " (" + money(p.amount) + ", " + p.days + " дней).\n" +
        "E-mail аккаунта: " + (localStorage.getItem("ac_email") || "") + "\n\n" +
        "Пришлите, пожалуйста, ссылку СБП на оплату.";
      $("payMail").href = "mailto:" + email +
        "?subject=" + encodeURIComponent(subject) +
        "&body=" + encodeURIComponent(body);
    }
  }

  // Показываем e-mail аккаунта, если пользователь вошёл
  var accountEmail = localStorage.getItem("ac_email");
  if (accountEmail) {
    $("payUserLine").classList.remove("hidden");
    $("payUserEmail").textContent = accountEmail;
  }

  document.querySelectorAll("[data-plan]").forEach(function (el) {
    el.addEventListener("click", function () {
      plan = el.getAttribute("data-plan") === "pro_plus" ? "pro_plus" : "pro";
      history.replaceState(null, "", "?plan=" + plan);
      render();
    });
  });

  $("copyLink").addEventListener("click", function () {
    var link = tbankCache[plan] ? tbankCache[plan].url : linkFor(plan);
    if (!link) return;
    copyText(link, $("copyHint"));
  });

  $("copyPhone").addEventListener("click", function () {
    var phone = String(cfg.fallbackPhone || "").trim();
    if (phone) copyText(phone, $("copyPhone"));
  });

  function copyText(text, feedbackEl) {
    function done(ok) {
      var old = feedbackEl.textContent;
      if (feedbackEl.id === "copyHint") {
        feedbackEl.textContent = ok ? "Скопировано" : "Не удалось скопировать";
        setTimeout(function () { feedbackEl.textContent = ""; }, 2500);
      } else {
        feedbackEl.textContent = ok ? "Скопировано" : "Не удалось";
        setTimeout(function () { feedbackEl.textContent = old; }, 2000);
      }
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(false); });
    } else {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand("copy"); } catch (e) {}
      document.body.removeChild(ta);
      done(ok);
    }
  }

  checkReturn();
  render();
})();

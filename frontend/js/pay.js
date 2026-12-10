// Страница оплаты.
// Платёж создаётся на сервере через Т-Банк (Т-Касса), затем мы открываем ссылку
// на оплату. Ключи терминала живут только на сервере и на фронтенд не попадают.
(function () {
  "use strict";

  var API = (window.APP_CONFIG && window.APP_CONFIG.API_URL) ||
    "https://yapnxwamxmyobnffdhvu.supabase.co/functions/v1/api";
  var PLANS = {
    pro: { label: "PRO", amount: 299 },
    pro_plus: { label: "PRO+", amount: 499 },
  };

  var params = new URLSearchParams(location.search);
  var plan = params.get("plan") === "pro_plus" ? "pro_plus" : "pro";
  var cache = {}; // план -> { url, test }

  function $(id) { return document.getElementById(id); }
  function money(n) { return n.toLocaleString("ru-RU") + " ₽"; }
  function token() { return localStorage.getItem("ac_token") || ""; }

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

  function showError(msg) {
    var e = $("payError");
    if (!e) return;
    if (!msg) { e.classList.add("hidden"); e.textContent = ""; return; }
    e.textContent = msg;
    e.classList.remove("hidden");
  }

  // Создаёт платёж в Т-Банке через наш сервер. Возвращает { url, test } | { error } | null.
  async function initTbank(p) {
    if (cache[p]) return cache[p];
    var t = token();
    if (!t || !API) return null;
    try {
      var r = await fetch(API + "/api/pay/tbank/init", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + t },
        body: JSON.stringify({ plan: p }),
      });
      var d = await r.json().catch(function () { return {}; });
      if (r.ok && d && d.payment_url) {
        cache[p] = { url: d.payment_url, test: !!d.test };
        return cache[p];
      }
      return { error: (d && (d.error || d.message)) || ("Ошибка " + r.status) };
    } catch (e) {
      return { error: "Не удалось связаться с сервером оплаты: " + ((e && e.message) || e) };
    }
  }

  async function pay() {
    var btn = $("payBtn");
    showError("");
    if (!token()) {
      showError("Чтобы оплатить, войдите в аккаунт. Открываем кабинет…");
      setTimeout(function () { location.href = "dashboard.html"; }, 1500);
      return;
    }
    var old = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Готовим оплату…";
    var res = await initTbank(plan);
    btn.disabled = false;
    btn.textContent = old;
    if (res && res.url) {
      location.href = res.url;
    } else {
      showError((res && res.error) ||
        "Не удалось создать платёж. Попробуйте позже или напишите на savolovins@gmail.com.");
    }
  }

  // Пауза между попытками опроса статуса платежа.
  function sleep(ms) { return new Promise(function (res) { setTimeout(res, ms); }); }

  async function checkReturn() {
    var pay = params.get("pay");
    var order = params.get("order");
    if (!pay || !order || !token() || !API) return;
    if (pay === "fail") {
      showBanner("warn", "Оплата не завершена. Попробуйте ещё раз.");
      return;
    }
    // Возврат с успешной оплаты. Банк может подтвердить платёж на пару секунд
    // позже редиректа, поэтому опрашиваем статус, пока он не станет "active".
    // Так подписка включается сразу после оплаты, без захода в кабинет.
    showBanner("warn", "Проверяем оплату… Это займёт несколько секунд.");
    var deadline = Date.now() + 120000; // максимум ~2 минуты
    while (Date.now() < deadline) {
      try {
        var r = await fetch(API + "/api/pay/tbank/check", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Authorization": "Bearer " + token() },
          body: JSON.stringify({ order_id: order }),
        });
        var d = await r.json().catch(function () { return {}; });
        if (d && d.status === "active") {
          showBanner("success", "Оплата прошла! Тариф " +
            (d.plan === "pro_plus" ? "PRO+" : "PRO") + " активирован. Перенаправляем в кабинет…");
          setTimeout(function () { location.href = "dashboard.html"; }, 2000);
          return;
        }
      } catch (e) {}
      await sleep(5000);
    }
    showBanner("warn", "Платёж ещё обрабатывается. Если тариф не появился в течение 15 минут — напишите нам.");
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

  function updatePage() {
    selectPlanCard();
    var p = PLANS[plan];
    var btn = $("payBtn");
    if (btn) btn.textContent = "Оплатить " + money(p.amount);
  }

  document.querySelectorAll("[data-plan]").forEach(function (el) {
    el.addEventListener("click", function () {
      plan = el.getAttribute("data-plan") === "pro_plus" ? "pro_plus" : "pro";
      history.replaceState(null, "", "?plan=" + plan);
      showError("");
      updatePage();
    });
  });

  var btn = $("payBtn");
  if (btn) btn.addEventListener("click", pay);

  // Показываем e-mail аккаунта и тестовый режим, если пользователь вошёл.
  var accountEmail = localStorage.getItem("ac_email");
  if (accountEmail) {
    var line = $("payUserLine");
    if (line) line.classList.remove("hidden");
    var em = $("payUserEmail");
    if (em) em.textContent = accountEmail;
  }

  // Раньше здесь платёж создавался автоматически при открытии страницы (чтобы
  // показать пометку «тестовый режим»). На боевом терминале это плодило лишние
  // заказы на каждый заход. Теперь платёж создаётся только по кнопке «Оплатить».

  checkReturn();
  updatePage();
})();

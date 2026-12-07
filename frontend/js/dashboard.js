// Логика личного кабинета: генерация, лимиты, история, апгрейд.

const TYPE_NAMES = { post: "Пост", article: "Статья", product: "Описание товара", image: "Картинка" };

const $ = (id) => document.getElementById(id);

function fmtDate(iso) {
  try {
    return new Date(iso).toLocaleString("ru-RU", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
  } catch (e) {
    return iso || "";
  }
}

function requireAuth() {
  if (!localStorage.getItem("ac_token")) {
    location.href = "index.html";
    return false;
  }
  return true;
}

function renderUsage(u) {
  const badge = $("planBadge");
  badge.textContent = u.plan === "pro_plus" ? "PRO+" : u.plan === "pro" ? "PRO" : "FREE";
  badge.className =
    u.plan === "pro_plus"
      ? "rounded-full bg-violet-500/20 px-2.5 py-0.5 text-xs font-semibold text-violet-300"
      : u.plan === "pro"
        ? "rounded-full bg-indigo-500/20 px-2.5 py-0.5 text-xs font-semibold text-indigo-300"
        : "rounded-full bg-slate-700 px-2.5 py-0.5 text-xs font-semibold text-slate-300";

  $("planName").textContent = u.plan === "pro_plus" ? "Тариф PRO+" : u.plan === "pro" ? "Тариф PRO" : "Бесплатный тариф";

  const used = (u.used_week != null ? u.used_week : u.used_today) || 0;
  const pct = u.limit ? Math.min(100, Math.round((used / u.limit) * 100)) : 0;
  const bar = $("usageBar");
  bar.style.width = pct + "%";
  bar.className = "h-2 rounded-full transition-all " + (pct >= 100 ? "bg-rose-500" : "bg-indigo-500");

  $("usageText").textContent = `На этой неделе: ${used} из ${u.limit} генераций (осталось ${u.remaining})`;
  $("usageTotal").textContent = `Всего создано материалов: ${u.total_generated}`;

  $("upgradeCard").classList.toggle("hidden", u.plan !== "free");
}

async function loadUsage() {
  try {
    const u = await api("/api/usage");
    renderUsage(u);
    try { localStorage.setItem("ac_usage", JSON.stringify(u)); } catch (e) {}
  } catch (err) {
    const cached = localStorage.getItem("ac_usage");
    if (!cached) {
      if (document.body.dataset.page === "dashboard" && !localStorage.getItem("ac_token")) return;
      toast(err.message, "error");
      return;
    }
    try { renderUsage(JSON.parse(cached)); } catch (e) {}
  }
}

function showResultImage(url, fallbackUrl) {
  const img = $("resultImage");
  const link = $("resultImageLink");
  if (!img || !link) return;
  if (!url) {
    img.removeAttribute("src");
    img.classList.add("hidden");
    link.classList.add("hidden");
    return;
  }
  let usedFallback = false;
  // Если основная картинка не отдалась (лимит/нет Pollen) — пробуем резервную,
  // и только если и она не вышла, прячем картинку.
  img.onerror = () => {
    if (!usedFallback && fallbackUrl) {
      usedFallback = true;
      img.src = fallbackUrl;
      link.href = fallbackUrl;
      return;
    }
    img.classList.add("hidden");
    link.classList.add("hidden");
  };
  img.src = url;
  img.classList.remove("hidden");
  link.href = url;
  link.classList.remove("hidden");
}

function renderHistory(items) {
  const list = $("historyList");
  list.innerHTML = "";
  if (!items.length) {
    const p = document.createElement("p");
    p.className = "text-sm text-slate-400";
    p.textContent = "Пока нет материалов. Сгенерируйте первый слева.";
    list.appendChild(p);
    return;
  }
  for (const it of items) {
    const d = document.createElement("details");
    d.className = "rounded-lg border border-white/10 bg-slate-950/60 p-3";

    const s = document.createElement("summary");
    s.className = "text-sm font-medium";
    s.textContent = `${TYPE_NAMES[it.content_type] || it.content_type} — ${it.topic}`;

    const meta = document.createElement("p");
    meta.className = "mt-1 text-xs text-slate-500";
    meta.textContent = fmtDate(it.created_at) + (it.model ? " · " + it.model : "");

    const pre = document.createElement("pre");
    pre.className = "mt-2 whitespace-pre-wrap font-sans text-sm leading-relaxed text-slate-300";
    pre.textContent = it.result || "";

    d.append(s, meta, pre);
    if (!it.result) pre.remove();
    if (it.image_url) {
      const img = document.createElement("img");
      img.className = "mt-3 w-full max-w-xs rounded-lg border border-white/10";
      img.loading = "lazy";
      img.alt = "Изображение к материалу";
      img.src = it.image_url;
      d.appendChild(img);
    }
    list.appendChild(d);
  }
}

async function loadHistory() {
  try {
    const data = await api("/api/history?limit=20");
    renderHistory(data.items);
    try { localStorage.setItem("ac_history", JSON.stringify(data)); } catch (e) {}
  } catch (err) {
    const cached = localStorage.getItem("ac_history");
    if (!cached) {
      toast(err.message, "error");
      return;
    }
    try { renderHistory(JSON.parse(cached).items || []); } catch (e) {}
  }
}

// --- Генерация без сервера (прямо в браузере) -----------------------------
// Если backend недоступен или вернул ошибку, текст и картинка создаются прямо
// в браузере через бесплатные эндпоинты Pollinations БЕЗ ключа (см. config.js).
// Ключ Pollinations больше не используется. Так генерация работает даже когда
// API-сервер выключен. Лимиты тарифа в этом режиме не считаются, результат
// сохраняется в истории браузера.
const POLLI = (window.APP_CONFIG && window.APP_CONFIG.POLLINATIONS) || {};

const GEN_TASKS = {
  post: "Напиши вовлекающий пост для социальных сетей на тему: «{topic}». Объём 150–250 слов. Первый абзац должен цеплять внимание. В конце добавь призыв к действию и 3–5 хештегов.",
  article: "Напиши статью для корпоративного блога на тему: «{topic}». Объём 500–800 слов. Структура: цепляющий заголовок, вступление, 3–4 смысловых блока с подзаголовками, практические советы, короткий вывод.",
  product: "Напиши продающее описание товара для интернет-магазина: «{topic}». Объём 150–300 слов. Структура: цепляющий заголовок, 3–5 ключевых выгод списком, краткое описание, призыв к действию.",
};

function buildPrompt(topic, contentType, tone, language) {
  const task = (GEN_TASKS[contentType] || GEN_TASKS.post).replace("{topic}", topic);
  const toneLine = tone ? "Тон текста: " + tone + "." : "";
  const langLine = language === "ru" ? "русском" : language === "en" ? "английском" : language;
  return (
    "Ты — профессиональный коммерческий копирайтер с опытом 10 лет.\n" +
    "Задача: " + task + "\n" +
    toneLine + "\n" +
    "Напиши текст на " + langLine + " языке.\n" +
    "В ответе выведи только готовый текст, без пояснений и служебных пометок.\n" +
    "Не используй Markdown-разметку (звёздочки, решётки, подчёркивания) — только чистый текст."
  );
}

// Готовит адрес картинки по теме — бесплатный эндпоинт Pollinations без ключа
// (с водяным знаком pollinations.ai). Ключ Pollinations больше не используется.
function buildImageUrls(topic, contentType, promptOverride) {
  const style = contentType === "product"
    ? "professional product photo on a clean bright background, studio lighting, high detail, centered"
    : "professional realistic photo, bright, clean, high detail, modern";
  const override = (promptOverride || "").trim();
  const base = override ? override : topic + ". " + style;
  const prompt = encodeURIComponent(base + ", no text, no letters, no watermark");
  const seed = Math.floor(Math.random() * 1000000000);
  const q = "?width=1024&height=1024&seed=" + seed;
  const fallback = POLLI.IMAGE_FALLBACK ? POLLI.IMAGE_FALLBACK + prompt + q : null;
  return { primary: fallback, fallback: null };
}

// Один запрос к OpenAI-совместимому эндпоинту. Бросает исключение при ошибке.
async function llmRequest(url, headers, model, prompt, maxTokens) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 90000);
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: Object.assign({ "Content-Type": "application/json" }, headers || {}),
      body: JSON.stringify({
        model: model,
        messages: [{ role: "user", content: prompt }],
        max_tokens: maxTokens,
        temperature: 0.8,
      }),
      signal: ctrl.signal,
    });
    if (!resp.ok) throw new Error("HTTP " + resp.status);
    let data = null;
    try { data = await resp.json(); } catch (e) { data = null; }
    const text = (((data || {}).choices || [{}])[0].message || {}).content || "";
    if (!text.trim()) throw new Error("empty");
    return text.trim();
  } finally {
    clearTimeout(timer);
  }
}

async function generateOffline(topic, contentType, tone, language) {
  const prompt = buildPrompt(topic, contentType, tone, language);
  const attempts = [];
  if (POLLI.CLASSIC) {
    attempts.push({ url: POLLI.CLASSIC, headers: {}, model: "openai", label: "free:openai-fast" });
  }
  if (!attempts.length) {
    throw new Error("ИИ временно недоступен. Попробуйте позже.");
  }
  for (const a of attempts) {
    try {
      const text = await llmRequest(a.url, a.headers, a.model, prompt, 2048);
      return { content: text, model: "browser:" + a.label };
    } catch (e) {
      // Модель недоступна — пробуем следующую.
    }
  }
  throw new Error("ИИ немного перегружен. Подождите минуту и нажмите «Сгенерировать» ещё раз.");
}

function saveLocalGeneration(topic, contentType, model, content) {
  try {
    const cached = JSON.parse(localStorage.getItem("ac_history") || "{}");
    const items = cached.items || [];
    items.unshift({
      id: "local-" + Date.now(),
      topic: topic,
      content_type: contentType,
      result: content,
      model: model,
      created_at: new Date().toISOString(),
    });
    const trimmed = items.slice(0, 20);
    localStorage.setItem("ac_history", JSON.stringify({ items: trimmed }));
    renderHistory(trimmed);
  } catch (e) {}
}

async function generate(e) {
  e.preventDefault();
  const topic = $("topic").value.trim();
  if (topic.length < 3) {
    toast("Опишите тему подробнее: минимум 3 символа.", "error");
    return;
  }
  const contentType = $("contentType").value;
  const tone = $("tone").value;
  const language = $("language").value;
  // Если человек заполнил «Описание» в генераторе картинок — картинку к посту
  // рисуем по нему; если нет — по теме и смыслу самого поста.
  const imagePromptField = ($("imagePrompt") && $("imagePrompt").value || "").trim();

  const btn = $("genBtn");
  const original = btn.textContent;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span>Генерируем… до минуты';

  try {
    const imgs = buildImageUrls(topic, contentType, imagePromptField);
    let content, model, serverImage = null, remaining = null, offline = false;
    try {
      const data = await api("/api/generate", {
        method: "POST",
        body: { topic, content_type: contentType, tone, language, image_prompt: imagePromptField },
      });
      content = data.content;
      model = data.model;
      serverImage = data.image_url || null;
      remaining = data.remaining;
    } catch (err) {
      // Сервер недоступен или упал — генерируем прямо в браузере через Pollinations.
      const code = err && err.code;
      if (code !== "offline" && code !== "timeout" && code !== "server") throw err;
      const local = await generateOffline(topic, contentType, tone, language);
      content = local.content;
      model = local.model;
      offline = true;
    }

    $("resultCard").classList.remove("hidden");
    $("resultText").textContent = content;
    // Основная картинка — серверная (Agnes → Cloudflare), она по теме текста.
    // Pollinations — только резерв, если сервер картинку не вернул.
    showResultImage(serverImage || imgs.primary, serverImage ? imgs.primary : imgs.fallback);
    $("resultCard").scrollIntoView({ behavior: "smooth", block: "nearest" });

    if (offline) {
      saveLocalGeneration(topic, contentType, model, content);
      toast("Готово! Текст и картинка созданы прямо в браузере.", "success");
    } else {
      toast("Готово! Осталось генераций на этой неделе: " + remaining, "success");
      loadUsage();
      loadHistory();
    }
  } catch (err) {
    toast((err && err.message) || "Не удалось сгенерировать текст.", "error");
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
}

// --- Генератор картинок (промт → изображение) -----------------------------
// Пользуется серверным эндпоинтом /api/image (Cloudflare FLUX с резервом
// Pollinations). Если сервер недоступен — рисуем прямо в браузере через
// бесплатный Pollinations без ключа (см. config.js).
const IMAGE_ASPECT = { square: [1024, 1024], portrait: [832, 1216], landscape: [1216, 832] };

function buildImageFallbackUrl(prompt, aspect) {
  const base = POLLI.IMAGE_FALLBACK;
  if (!base) return null;
  const size = IMAGE_ASPECT[aspect] || IMAGE_ASPECT.square;
  const q = "?width=" + size[0] + "&height=" + size[1] + "&seed=" + Math.floor(Math.random() * 1000000000);
  return base + encodeURIComponent(prompt) + q;
}

async function generateImage(e) {
  e.preventDefault();
  const prompt = ($("imagePrompt").value || "").trim();
  if (prompt.length < 3) {
    toast("Опишите картинку подробнее: минимум 3 символа.", "error");
    return;
  }
  const aspect = $("imageAspect").value;
  const btn = $("imageBtn");
  const original = btn.textContent;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span>Рисуем… до минуты';

  try {
    let url = null, remaining = null, offline = false;
    try {
      const data = await api("/api/image", { method: "POST", body: { prompt: prompt, aspect: aspect } });
      url = data.image_url || null;
      remaining = data.remaining;
    } catch (err) {
      // Сервер недоступен/упал — рисуем прямо в браузере через Pollinations.
      const code = err && err.code;
      if (code !== "offline" && code !== "timeout" && code !== "server") throw err;
      const fb = buildImageFallbackUrl(prompt, aspect);
      if (!fb) throw err;
      url = fb;
      offline = true;
    }
    if (!url) throw new Error("Не удалось создать изображение. Попробуйте ещё раз.");

    const box = $("imageResult"), img = $("imageResultImg"), link = $("imageResultLink");
    img.src = url;
    link.href = url;
    box.classList.remove("hidden");
    box.scrollIntoView({ behavior: "smooth", block: "nearest" });

    if (offline) {
      toast("Готово! Картинка нарисована прямо в браузере.", "success");
    } else {
      toast("Готово! Осталось генераций на этой неделе: " + remaining, "success");
      loadUsage();
      loadHistory();
    }
  } catch (err) {
    toast((err && err.message) || "Не удалось создать изображение.", "error");
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
}

// --- Оплата: отдельная страница pay.html (защищённая страница Т-Банка: карта или СБП) ---
function openPay(plan) {
  const p = plan === "pro_plus" ? "pro_plus" : "pro";
  location.href = "pay.html?plan=" + p;
}

// --- Профиль: имя и аватар ---
let currentAvatar = null;
let pendingAvatar; // undefined — не трогали, null — удалить, строка — новый data URL

function renderHeaderProfile(name, avatar) {
  $("profileName").textContent = name || "";
  $("profileName").classList.toggle("hidden", !name);
  if (avatar) {
    $("avatarImg").src = avatar;
    $("avatarImg").classList.remove("hidden");
    $("avatarFallback").classList.add("hidden");
  } else {
    $("avatarImg").removeAttribute("src");
    $("avatarImg").classList.add("hidden");
    $("avatarFallback").classList.remove("hidden");
  }
}

function applyProfilePreview() {
  const shown = pendingAvatar === undefined ? currentAvatar : pendingAvatar;
  if (shown) {
    $("pfAvatarPreview").src = shown;
    $("pfAvatarPreview").classList.remove("hidden");
    $("pfAvatarFallback").classList.add("hidden");
  } else {
    $("pfAvatarPreview").classList.add("hidden");
    $("pfAvatarFallback").classList.remove("hidden");
  }
  $("pfAvatarRemove").classList.toggle("hidden", !shown);
}

async function loadProfile() {
  const cachedName = localStorage.getItem("ac_name");
  const cachedAvatar = localStorage.getItem("ac_avatar");
  if (cachedName || cachedAvatar) {
    currentAvatar = cachedAvatar || null;
    renderHeaderProfile(cachedName, cachedAvatar);
  }
  try {
    const p = await api("/api/auth/profile");
    currentAvatar = p.avatar || null;
    renderHeaderProfile(p.name, p.avatar);
    localStorage.setItem("ac_name", p.name || "");
    localStorage.setItem("ac_avatar", p.avatar || "");
  } catch (err) {
    // Профиль — некритичная часть шапки, не мешаем тостами
  }
}

function openProfile() {
  $("pfName").value = $("profileName").textContent || "";
  pendingAvatar = undefined;
  $("profileError").classList.add("hidden");
  applyProfilePreview();
  $("profileModal").classList.remove("hidden");
  $("profileModal").classList.add("flex");
}

function closeProfile() {
  $("profileModal").classList.add("hidden");
  $("profileModal").classList.remove("flex");
}

function shrinkImage(file, done) {
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => {
      const SIZE = 128; // прокси Modal режет тела больше ~10 КБ — держим аватар компактным
      const canvas = document.createElement("canvas");
      canvas.width = SIZE;
      canvas.height = SIZE;
      const ctx = canvas.getContext("2d");
      const scale = Math.max(SIZE / img.width, SIZE / img.height);
      const w = img.width * scale;
      const h = img.height * scale;
      ctx.drawImage(img, (SIZE - w) / 2, (SIZE - h) / 2, w, h);
      let q = 0.8;
      let dataUrl = canvas.toDataURL("image/jpeg", q);
      while (dataUrl.length > 8000 && q > 0.35) {
        q -= 0.15;
        dataUrl = canvas.toDataURL("image/jpeg", q);
      }
      if (dataUrl.length > 10000) {
        toast("Это фото не удалось сжать до допустимого размера. Попробуйте другое.", "error");
        return;
      }
      done(dataUrl);
    };
    img.onerror = () => toast("Не удалось прочитать изображение.", "error");
    img.src = reader.result;
  };
  reader.onerror = () => toast("Не удалось прочитать файл.", "error");
  reader.readAsDataURL(file);
}

function onAvatarFile() {
  const input = $("pfAvatarInput");
  const file = input.files && input.files[0];
  input.value = "";
  if (!file) return;
  if (!/^image\/(png|jpe?g|webp)$/.test(file.type)) {
    toast("Поддерживаются PNG, JPEG и WebP.", "error");
    return;
  }
  toast("Обрабатываем фото…");
  setTimeout(() => shrinkImage(file, (dataUrl) => {
    pendingAvatar = dataUrl;
    applyProfilePreview();
    toast("Фото готово. Нажмите «Сохранить».", "success");
  }), 50);
}

function removeAvatar() {
  pendingAvatar = null;
  applyProfilePreview();
}

async function saveProfile(e) {
  e.preventDefault();
  const errEl = $("profileError");
  errEl.classList.add("hidden");
  const body = { name: $("pfName").value.trim() };
  if (pendingAvatar !== undefined) body.avatar = pendingAvatar === null ? "" : pendingAvatar;

  const btn = $("pfSaveBtn");
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span>Сохраняем…';
  try {
    const p = await api("/api/auth/profile", { method: "PATCH", body });
    if (!p || !("avatar" in p)) throw new Error("Сервер не подтвердил сохранение. Проверьте интернет и попробуйте ещё раз через минуту.");
    currentAvatar = p.avatar || null;
    pendingAvatar = undefined;
    renderHeaderProfile(p.name, p.avatar);
    localStorage.setItem("ac_name", p.name || "");
    localStorage.setItem("ac_avatar", p.avatar || "");
    closeProfile();
    toast("Профиль сохранён", "success");
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove("hidden");
  } finally {
    btn.disabled = false;
    btn.textContent = "Сохранить";
  }
}

// --- Инициализация ---
(function init() {
  if (!requireAuth()) return;

  warmBackend();

  $("userEmail").textContent = localStorage.getItem("ac_email") || "";

  $("genForm").addEventListener("submit", generate);
  if ($("imageForm")) $("imageForm").addEventListener("submit", generateImage);
  $("logoutBtn").addEventListener("click", () => {
    localStorage.removeItem("ac_token");
    localStorage.removeItem("ac_email");
    localStorage.removeItem("ac_name");
    localStorage.removeItem("ac_avatar");
    localStorage.removeItem("ac_usage");
    localStorage.removeItem("ac_history");
    location.href = "index.html";
  });
  $("profileBtn").addEventListener("click", openProfile);
  $("pfClose").addEventListener("click", closeProfile);
  $("profileModal").addEventListener("click", (e) => { if (e.target === $("profileModal")) closeProfile(); });
  $("pfAvatarPick").addEventListener("click", () => $("pfAvatarInput").click());
  $("pfAvatarInput").addEventListener("change", onAvatarFile);
  $("pfAvatarRemove").addEventListener("click", removeAvatar);
  $("pfForm").addEventListener("submit", saveProfile);
  $("copyBtn").addEventListener("click", async () => {
    const ok = await copyText($("resultText").textContent);
    toast(ok ? "Скопировано в буфер обмена" : "Не удалось скопировать", ok ? "success" : "error");
  });
  $("upgradeBtn").addEventListener("click", () => openPay("pro"));
  $("upgradeBtnPlus").addEventListener("click", () => openPay("pro_plus"));

  const cachedUsage = localStorage.getItem("ac_usage");
  if (cachedUsage) {
    try { renderUsage(JSON.parse(cachedUsage)); } catch (e) {}
  }
  const cachedHistory = localStorage.getItem("ac_history");
  if (cachedHistory) {
    try { renderHistory(JSON.parse(cachedHistory).items || []); } catch (e) {}
  }

  loadUsage();
  loadHistory();
  loadProfile();

  // Переход к оплате по прямой ссылке dashboard.html#upgrade (с лендинга)
  if (location.hash === "#upgrade") {
    openPay("pro");
  }
})();

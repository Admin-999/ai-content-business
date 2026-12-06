// ============================================================================
// Тесты ИИ-ботов ВКонтакте (Callback API).
//
// Две группы проверок:
//   1) Ядро VK API для ботов (vkConfirmationCode / vkCallbackServers /
//      vkRegisterCallback / vkUnregisterCallback / vkSendMessage) —
//      вырезается из index.ts по маркерам VK-CORE и импортируется как
//      отдельный модуль с подменённым fetch. Живой VK не нужен.
//   2) «Проводка» в edge-функции: маршруты /api/bots/vk и
//      /api/bots/vk-webhook/:id, ленивая миграция колонок бота, активация
//      (регистрация Callback-сервера), пауза/удаление (снятие сервера).
//
// Запуск:
//   deno test --allow-read tests/vk_bots_test.ts
// ============================================================================

const INDEX_URL = new URL("../supabase/functions/api/index.ts", import.meta.url);
const SRC = await Deno.readTextFile(INDEX_URL);

// --- Минимальные утверждения (без внешних зависимостей и сети) --------------
function fail(msg: string): never {
  throw new Error("ОШИБКА: " + msg);
}
function assert(cond: unknown, msg: string): void {
  if (!cond) fail(msg);
}
function assertEquals(actual: unknown, expected: unknown, msg = ""): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    fail(`${msg} (получено ${JSON.stringify(actual)}, ожидалось ${JSON.stringify(expected)})`);
  }
}
function assertIncludes(haystack: string, needle: string, msg = ""): void {
  if (!haystack.includes(needle)) fail(`${msg} (строка не содержит «${needle}»)`.trim());
}
async function assertRejects(fn: () => Promise<unknown>, needle: string): Promise<void> {
  let got: string | null = null;
  try {
    await fn();
  } catch (e) {
    got = String((e as Error)?.message ?? e);
  }
  if (got === null) fail("ожидалась ошибка, но её не было");
  assertIncludes(got!, needle, "текст ошибки");
}

// --- Извлекаем ядро VK из index.ts и импортируем как модуль ------------------
function sliceVkCore(src: string): string {
  const a = src.indexOf("// >>> VK-CORE-START");
  const b = src.indexOf("// <<< VK-CORE-END");
  if (a < 0 || b < 0 || b <= a) fail("в index.ts не найдены маркеры VK-CORE-START / VK-CORE-END");
  return src.slice(a, b);
}

const CORE = sliceVkCore(SRC);
const coreModuleSrc = CORE +
  "\nexport { vkApi, vkConfirmationCode, vkCallbackServers, vkRegisterCallback, vkUnregisterCallback, vkSendMessage, vkSetCommunitySettings, VkError, VK_VERSION };";
const vk: any = await import("data:text/typescript," + encodeURIComponent(coreModuleSrc));

// --- Мок fetch --------------------------------------------------------------
type Call = { url: string; method: string; body: any };
let calls: Call[] = [];

function installFetch(handler: (url: string, init: any) => Response | Promise<Response>): void {
  calls = [];
  (globalThis as any).fetch = (input: any, init: any = {}) => {
    const url = typeof input === "string" ? input : (input && input.url) || String(input);
    calls.push({ url, method: init.method || "GET", body: init.body });
    return Promise.resolve(handler(url, init));
  };
}

function json(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
}

function parseForm(body: any): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(String(body || "")).entries()) out[k] = v;
  return out;
}

const OPTS = { sanitizeOps: false, sanitizeResources: false };

// ============================================================================
// 1. vkConfirmationCode
// ============================================================================
Deno.test("vkConfirmationCode: возвращает код из ответа VK", OPTS, async () => {
  installFetch((url) => {
    assertIncludes(url, "groups.getCallbackConfirmationCode", "метод");
    return json({ response: { code: "a1b2c3" } });
  });
  const code = await vk.vkConfirmationCode("t", "123");
  assertEquals(code, "a1b2c3", "код");
  assertEquals(parseForm(calls[0].body).group_id, "123", "group_id");
});

Deno.test("vkConfirmationCode: нет кода -> пустая строка", OPTS, async () => {
  installFetch(() => json({ response: {} }));
  assertEquals(await vk.vkConfirmationCode("t", "123"), "", "пустая строка");
});

// ============================================================================
// 2. vkCallbackServers
// ============================================================================
Deno.test("vkCallbackServers: возвращает массив серверов", OPTS, async () => {
  installFetch(() => json({ response: { items: [{ server_id: 1, url: "https://x/a" }, { server_id: 2, url: "https://x/b" }] } }));
  const items = await vk.vkCallbackServers("t", "9");
  assertEquals(items.length, 2, "число серверов");
  assertEquals(items[1], { server_id: 2, url: "https://x/b" }, "второй сервер");
});

Deno.test("vkCallbackServers: пустой ответ -> []", OPTS, async () => {
  installFetch(() => json({ response: {} }));
  assertEquals(await vk.vkCallbackServers("t", "9"), [], "пустой массив");
});

// ============================================================================
// 3. vkRegisterCallback
// ============================================================================
Deno.test("vkRegisterCallback: удаляет старый сервер с тем же адресом и добавляет новый", OPTS, async () => {
  const url = "https://api.example/api/bots/vk-webhook/bot-1";
  installFetch((u) => {
    if (u.includes("groups.getCallbackServers")) {
      return json({ response: { items: [{ server_id: 55, url }, { server_id: 56, url: "https://other" }] } });
    }
    if (u.includes("groups.deleteCallbackServer")) return json({ response: 1 });
    if (u.includes("groups.addCallbackServer")) return json({ response: { server_id: 77 } });
    if (u.includes("groups.setCallbackSettings")) return json({ response: 1 });
    return json({ error: { error_msg: "unexpected " + u } }, 404);
  });
  const id = await vk.vkRegisterCallback("t", "123", url, "secret-xyz");
  assertEquals(id, "77", "новый server_id");

  // Старый сервер (server_id 55) удалён, «чужой» (56) — нет.
  const del = calls.filter((c) => c.url.includes("groups.deleteCallbackServer"));
  assertEquals(del.length, 1, "удалён только один сервер");
  assertEquals(parseForm(del[0].body).server_id, "55", "удалён именно старый");

  // Сервер добавлен с нашим url и секретом.
  const addCall = calls.find((c) => c.url.includes("groups.addCallbackServer"))!;
  const addForm = parseForm(addCall.body);
  assertEquals(addForm.url, url, "url сервера");
  assertEquals(addForm.secret_key, "secret-xyz", "секрет");
  assertEquals(addForm.group_id, "123", "group_id");

  // Включено событие message_new.
  const setCall = calls.find((c) => c.url.includes("groups.setCallbackSettings"))!;
  const setForm = parseForm(setCall.body);
  assertEquals(setForm.message_new, "1", "событие message_new включено");
  assertEquals(setForm.server_id, "77", "server_id в настройках");
});

Deno.test("vkRegisterCallback: нет server_id в ответе -> ошибка", OPTS, async () => {
  installFetch((u) => {
    if (u.includes("groups.getCallbackServers")) return json({ response: { items: [] } });
    if (u.includes("groups.addCallbackServer")) return json({ response: {} });
    return json({ response: {} });
  });
  await assertRejects(() => vk.vkRegisterCallback("t", "1", "https://x", "s"), "не вернул id Callback-сервера");
});

// ============================================================================
// 4. vkUnregisterCallback
// ============================================================================
Deno.test("vkUnregisterCallback: снимает сервер с нашим адресом", OPTS, async () => {
  const url = "https://api.example/api/bots/vk-webhook/bot-1";
  installFetch((u) => {
    if (u.includes("groups.getCallbackServers")) {
      return json({ response: { items: [{ server_id: 5, url }, { server_id: 6, url: "https://other" }] } });
    }
    if (u.includes("groups.deleteCallbackServer")) return json({ response: 1 });
    return json({ response: {} });
  });
  await vk.vkUnregisterCallback("t", "123", url);
  const del = calls.filter((c) => c.url.includes("groups.deleteCallbackServer"));
  assertEquals(del.length, 1, "удалён один сервер");
  assertEquals(parseForm(del[0].body).server_id, "5", "удалён нужный сервер");
});

Deno.test("vkUnregisterCallback: ошибка VK не пробрасывается (не критично)", OPTS, async () => {
  installFetch(() => json({ error: { error_code: 100, error_msg: "One of the parameters specified was missing" } }));
  await vk.vkUnregisterCallback("t", "123", "https://x"); // не должно бросить
});

// ============================================================================
// 5. vkSendMessage
// ============================================================================
Deno.test("vkSendMessage: шлёт peer_id и message с random_id", OPTS, async () => {
  installFetch((url) => {
    assertIncludes(url, "messages.send", "метод");
    return json({ response: 1 });
  });
  await vk.vkSendMessage("t", "999", "Здравствуйте!");
  const form = parseForm(calls[0].body);
  assertEquals(form.peer_id, "999", "peer_id");
  assertEquals(form.message, "Здравствуйте!", "текст сообщения");
  assert(Number(form.random_id) > 0, "random_id положительный");
});

Deno.test("vkSendMessage: явный random_id используется как есть", OPTS, async () => {
  installFetch(() => json({ response: 1 }));
  await vk.vkSendMessage("t", "1", "txt", 424242);
  assertEquals(parseForm(calls[0].body).random_id, "424242", "random_id из аргумента");
});

// ============================================================================
// 5b. vkSetCommunitySettings (включаем «Сообщения сообщества» и «Возможности ботов»)
// ============================================================================
Deno.test("vkSetCommunitySettings: включает сообщения и возможности ботов", OPTS, async () => {
  installFetch((url) => {
    assertIncludes(url, "groups.setSettings", "метод");
    return json({ response: 1 });
  });
  await vk.vkSetCommunitySettings("t", "123");
  const form = parseForm(calls[0].body);
  assertEquals(form.group_id, "123", "group_id");
  assertEquals(form.messages, "1", "«Сообщения сообщества» включены");
  assertEquals(form.bots_capabilities, "1", "«Возможности ботов» включены");
});

Deno.test("vkSetCommunitySettings: ошибка VK пробрасывается (её ловит вызывающий)", OPTS, async () => {
  installFetch(() => json({ error: { error_code: 15, error_msg: "Access denied" } }));
  await assertRejects(() => vk.vkSetCommunitySettings("t", "123"), "Access denied");
});

// ============================================================================
// 6. «Проводка» в edge-функции (регрессия: не потерять при будущих правках)
// ============================================================================
Deno.test("index.ts: есть маршрут создания ВК-бота", OPTS, () => {
  assertIncludes(SRC, 'route("POST", /^\\/api\\/bots\\/vk$/', "маршрут /api/bots/vk");
  assertIncludes(SRC, "INSERT INTO bots", "вставка бота");
  assertIncludes(SRC, "'vk'", "платформа vk");
});

Deno.test("index.ts: ВК-бот активируется регистрацией Callback-сервера", OPTS, () => {
  assertIncludes(SRC, "vkConfirmationCode(", "получение кода подтверждения");
  assertIncludes(SRC, "vkRegisterCallback(", "регистрация Callback-сервера");
  assertIncludes(SRC, "/api/bots/vk-webhook/", "адрес вебхука");
});

Deno.test("index.ts: при запуске бота включаем сообщения и возможности ботов", OPTS, () => {
  assertIncludes(SRC, "vkSetCommunitySettings(", "вызов включения настроек");
  assertIncludes(SRC, "groups.setSettings", "метод установки настроек сообщества");
  // Вызывается на активации — до регистрации Callback-сервера.
  const setIdx = SRC.indexOf("vkSetCommunitySettings(r.bot_token");
  const regIdx = SRC.indexOf("vkRegisterCallback(r.bot_token");
  assert(setIdx > 0 && regIdx > 0 && setIdx < regIdx, "настройки включаются до регистрации Callback");
});

Deno.test("index.ts: есть вебхук ВКонтакте и ответ на confirmation", OPTS, () => {
  assertIncludes(SRC, 'route("POST", /^\\/api\\/bots\\/vk-webhook\\/([^/]+)$/', "маршрут вебхука");
  assertIncludes(SRC, 'type === "confirmation"', "обработка подтверждения адреса");
  assertIncludes(SRC, 'type !== "message_new"', "фильтр события «новое сообщение»");
  assertIncludes(SRC, "vkSendMessage(", "отправка ответа клиенту");
  assertIncludes(SRC, 'payload.secret !== bot.webhook_secret', "проверка секрета вебхука");
});

Deno.test("index.ts: пауза/удаление снимают Callback-сервер", OPTS, () => {
  const n = (SRC.match(/vkUnregisterCallback\(/g) || []).length;
  assert(n >= 2, `vkUnregisterCallback должен вызываться при паузе и удалении (найдено ${n})`);
});

Deno.test("index.ts: ленивая миграция ВК-колонок бота", OPTS, () => {
  assertIncludes(SRC, "ALTER TABLE bots ADD COLUMN IF NOT EXISTS vk_group_id", "колонка vk_group_id");
  assertIncludes(SRC, "ALTER TABLE bots ADD COLUMN IF NOT EXISTS vk_confirm_code", "колонка vk_confirm_code");
  assertIncludes(SRC, "ensureBotVkColumns()", "вызов миграции");
});

Deno.test("index.ts: ВК-колонки бота выбираются в списке", OPTS, () => {
  assertIncludes(SRC, "vk_group_id, vk_confirm_code", "колонки в SELECT ботов");
});

Deno.test("index.ts: вебхук ВК подтверждает приём сразу, генерация — в фоне", OPTS, () => {
  assertIncludes(SRC, "EdgeRuntime", "использование EdgeRuntime.waitUntil");
  assertIncludes(SRC, "waitUntil(process)", "ответ клиенту считается в фоне");
});

// ============================================================================
// Тесты входа через ВКонтакте (OAuth).
//
// Две группы проверок:
//   1) Ядро VK API для OAuth (vkExchangeCode / vkAdminCommunities) —
//      вырезается из index.ts по маркерам VK-CORE и импортируется как
//      отдельный модуль с подменённым fetch. Живой ВКонтакте не нужен.
//   2) «Проводка»: маршруты /api/vk/oauth и /api/vk/oauth/exchange,
//      секреты VK_APP_ID/VK_APP_SECRET, кнопка в кабинете и страница
//      frontend/vk-oauth.html.
//
// Запуск:
//   deno test --allow-read tests/vk_oauth_test.ts
// ============================================================================

const INDEX_URL = new URL("../supabase/functions/api/index.ts", import.meta.url);
const SRC = await Deno.readTextFile(INDEX_URL);
const DASHBOARD = await Deno.readTextFile(new URL("../frontend/dashboard.html", import.meta.url));
const AUTOMATION = await Deno.readTextFile(new URL("../frontend/js/automation.js", import.meta.url));
const OAUTH_PAGE = await Deno.readTextFile(new URL("../frontend/vk-oauth.html", import.meta.url));

// --- Минимальные утверждения -------------------------------------------------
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
  "\nexport { vkExchangeCode, vkAdminCommunities, VkError };";
const vk: any = await import("data:text/typescript," + encodeURIComponent(coreModuleSrc));

// --- Мок fetch --------------------------------------------------------------
type Call = { url: string; body: any };
let calls: Call[] = [];

function installFetch(handler: (url: string) => Response | Promise<Response>): void {
  calls = [];
  (globalThis as any).fetch = (input: any, init: any = {}) => {
    const url = typeof input === "string" ? input : (input && input.url) || String(input);
    calls.push({ url, body: init.body });
    return Promise.resolve(handler(url));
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
// 1. vkExchangeCode
// ============================================================================
Deno.test("vkExchangeCode: обменивает код на токен и шлёт параметры", OPTS, async () => {
  installFetch((url) => {
    assertIncludes(url, "oauth.vk.com/access_token", "адрес обмена");
    assertIncludes(url, "client_id=12345", "client_id");
    assertIncludes(url, "client_secret=SECRET", "client_secret");
    assertIncludes(url, "code=the-code", "code");
    return json({ access_token: "vk1.a.USERTOKEN", user_id: 777, expires_in: 0 });
  });
  const r = await vk.vkExchangeCode("the-code", "12345", "SECRET", "https://ai-kontet.ru/vk-oauth.html");
  assertEquals(r.access_token, "vk1.a.USERTOKEN", "токен");
  assertEquals(r.user_id, "777", "user_id строкой");
  assertEquals(r.expires_in, 0, "expires_in");
});

Deno.test("vkExchangeCode: ошибка с описанием -> VkError с текстом", OPTS, async () => {
  installFetch(() => json({ error: "invalid_grant", error_description: "Code is invalid or expired" }));
  await assertRejects(
    () => vk.vkExchangeCode("bad", "1", "s", "https://x"),
    "Code is invalid or expired",
  );
});

Deno.test("vkExchangeCode: ошибка без описания -> VkError с кодом", OPTS, async () => {
  installFetch(() => json({ error: "invalid_request" }));
  await assertRejects(() => vk.vkExchangeCode("bad", "1", "s", "https://x"), "код invalid_request");
});

Deno.test("vkExchangeCode: пустой ответ -> VkError", OPTS, async () => {
  installFetch(() => json({}));
  await assertRejects(() => vk.vkExchangeCode("bad", "1", "s", "https://x"), "не удалось войти");
});

// ============================================================================
// 2. vkAdminCommunities
// ============================================================================
Deno.test("vkAdminCommunities: запрашивает сообщества-админа и разбирает список", OPTS, async () => {
  installFetch((url) => {
    assertIncludes(url, "groups.get", "метод");
    return json({ response: { count: 2, items: [
      { id: 111, name: "Пекарня", screen_name: "pekar", photo_100: "https://x/1.jpg" },
      { id: 222, name: "Магазин", screen_name: "", photo_100: "" },
    ] } });
  });
  const items = await vk.vkAdminCommunities("vk1.a.TOKEN");
  assertEquals(items.length, 2, "число сообществ");
  assertEquals(items[0], { id: "111", name: "Пекарня", screen_name: "pekar", photo: "https://x/1.jpg" }, "первое");
  assertEquals(items[1].id, "222", "id второго");
  // В запросе действительно запрошены сообщества-админа.
  assertEquals(parseForm(calls[0].body).filter, "admin", "filter=admin");
  assertEquals(parseForm(calls[0].body).extended, "1", "extended=1");
});

Deno.test("vkAdminCommunities: пустой ответ -> []", OPTS, async () => {
  installFetch(() => json({ response: {} }));
  assertEquals(await vk.vkAdminCommunities("t"), [], "пустой массив");
});

// ============================================================================
// 3. «Проводка» в edge-функции
// ============================================================================
Deno.test("index.ts: есть маршруты OAuth ВКонтакте", OPTS, () => {
  assertIncludes(SRC, 'route("GET", /^\\/api\\/vk\\/oauth$/', "маршрут настройки");
  assertIncludes(SRC, 'route("POST", /^\\/api\\/vk\\/oauth\\/exchange$/', "маршрут обмена кода");
});

Deno.test("index.ts: OAuth включается только при наличии секретов", OPTS, () => {
  assertIncludes(SRC, "VK_APP_ID", "секрет VK_APP_ID");
  assertIncludes(SRC, "VK_APP_SECRET", "секрет VK_APP_SECRET");
  assertIncludes(SRC, "VK_OAUTH_ENABLED = !!(VK_APP_ID && VK_APP_SECRET)", "условие включения");
  assertIncludes(SRC, "vkExchangeCode(", "обмен кода");
  assertIncludes(SRC, "vkAdminCommunities(", "список сообществ");
});

Deno.test("index.ts: ядро VK содержит функции OAuth", OPTS, () => {
  assertIncludes(CORE, "function vkExchangeCode", "vkExchangeCode в ядре");
  assertIncludes(CORE, "function vkAdminCommunities", "vkAdminCommunities в ядре");
});

// ============================================================================
// 4. Фронтенд
// ============================================================================
Deno.test("dashboard.html: есть кнопка входа через ВКонтакте", OPTS, () => {
  assertIncludes(DASHBOARD, 'id="chVkLogin"', "кнопка входа");
  assertIncludes(DASHBOARD, 'id="vkOauthBox"', "блок OAuth");
  assertIncludes(DASHBOARD, "Войти через ВКонтакте", "текст кнопки");
});

Deno.test("automation.js: запускает OAuth-поток и возвращается в кабинет", OPTS, () => {
  assertIncludes(AUTOMATION, "/api/vk/oauth", "чтение настроек");
  assertIncludes(AUTOMATION, "oauth.vk.com/authorize", "адрес авторизации");
  assertIncludes(AUTOMATION, "vk_draft", "черновик формы для возврата");
  assertIncludes(AUTOMATION, 'get("vk") === "connected"', "обработка возврата");
});

Deno.test("vk-oauth.html: обменивает код и создаёт канал", OPTS, () => {
  assertIncludes(OAUTH_PAGE, "/api/vk/oauth/exchange", "обмен кода");
  assertIncludes(OAUTH_PAGE, "/api/channels/vk", "создание канала");
  assertIncludes(OAUTH_PAGE, "vk=connected", "возврат в кабинет");
});

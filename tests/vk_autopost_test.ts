// ============================================================================
// Тесты автопостинга ВКонтакте.
//
// Две группы проверок:
//   1) Ядро VK API (vkApi / vkCommunity / vkUploadPhoto / vkPostToWall /
//      normalizeVkGroup) — вырезается из index.ts по маркерам VK-CORE и
//      импортируется как отдельный модуль с подменённым fetch. Живой VK не нужен.
//   2) «Проводка» в edge-функции: наличие маршрута /api/channels/vk, обработки
//      платформы "vk", миграции колонки vk_group_id и публикации в стену.
//
// Запуск:
//   deno test --allow-read tests/vk_autopost_test.ts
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
// Добавляем экспорт, чтобы получить функции из data:-модуля (сам index.ts остаётся без export).
const coreModuleSrc = CORE +
  "\nexport { vkApi, vkCommunity, vkUploadPhoto, vkPostToWall, normalizeVkGroup, VkError, VK_API, VK_VERSION };";
const vk: any = await import("data:text/typescript," + encodeURIComponent(coreModuleSrc));

// --- Мок fetch --------------------------------------------------------------
type Call = { url: string; method: string; body: any };
let calls: Call[] = [];
let route: (url: string, init: any) => Response | Promise<Response>;

function installFetch(handler: (url: string, init: any) => Response | Promise<Response>): void {
  calls = [];
  route = handler;
  (globalThis as any).fetch = (input: any, init: any = {}) => {
    const url = typeof input === "string" ? input : (input && input.url) || String(input);
    calls.push({ url, method: init.method || "GET", body: init.body });
    return Promise.resolve(route(url, init));
  };
}

function json(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
}

// Разбирает application/x-www-form-urlencoded тело на объект.
function parseForm(body: any): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(String(body || "")).entries()) out[k] = v;
  return out;
}

const OPTS = { sanitizeOps: false, sanitizeResources: false };

// ============================================================================
// 1. normalizeVkGroup
// ============================================================================
Deno.test("normalizeVkGroup: разбирает адреса и id сообществ", OPTS, () => {
  const n = vk.normalizeVkGroup;
  assertEquals(n("https://vk.com/my_shop"), "my_shop", "URL");
  assertEquals(n("vk.com/my_shop"), "my_shop", "без схемы");
  assertEquals(n("m.vk.com/my_shop"), "my_shop", "мобильный домен");
  assertEquals(n("https://vk.com/club123456"), "123456", "club");
  assertEquals(n("public987654"), "987654", "public");
  assertEquals(n("publiclab"), "publiclab", "короткое имя на public не режем");
  assertEquals(n("@my_shop"), "my_shop", "с собачкой");
  assertEquals(n("-123456"), "123456", "минус-owner");
  assertEquals(n("123456"), "123456", "число");
  assertEquals(n("https://vk.com/my_shop?w=wall-1"), "my_shop", "с параметрами");
  assertEquals(n(""), "", "пусто");
  assertEquals(n("   "), "", "пробелы");
});

// ============================================================================
// 2. vkApi
// ============================================================================
Deno.test("vkApi: шлёт POST с токеном и версией и возвращает response", OPTS, async () => {
  installFetch(() => json({ response: { ok: true } }));
  const res = await vk.vkApi("wall.post", { owner_id: "-1", message: "Привет" }, "vk1.a.TOKEN");
  assertEquals(res, { ok: true }, "ответ");
  const c = calls[0];
  assertIncludes(c.url, "/method/wall.post", "адрес метода");
  assertEquals(c.method, "POST", "метод HTTP");
  const form = parseForm(c.body);
  assertEquals(form.access_token, "vk1.a.TOKEN", "токен в теле");
  assertEquals(form.v, vk.VK_VERSION, "версия API");
  assertEquals(form.owner_id, "-1", "owner_id");
  assertEquals(form.message, "Привет", "message");
});

Deno.test("vkApi: пропускает пустые параметры", OPTS, async () => {
  installFetch(() => json({ response: {} }));
  await vk.vkApi("m", { a: "", b: null, c: undefined, d: 0, e: "x" }, "t");
  const form = parseForm(calls[0].body);
  assert(!("a" in form), "пустая строка не должна попадать");
  assert(!("b" in form) && !("c" in form), "null/undefined не должны попадать");
  assertEquals(form.d, "0", "ноль сохраняется");
  assertEquals(form.e, "x", "значение сохраняется");
});

Deno.test("vkApi: бросает VkError с текстом ошибки VK", OPTS, async () => {
  installFetch(() => json({ error: { error_code: 5, error_msg: "User authorization failed" } }));
  await assertRejects(() => vk.vkApi("wall.post", {}, "bad"), "User authorization failed");
});

Deno.test("vkApi: ошибка сети -> VkError «недоступен»", OPTS, async () => {
  installFetch(() => { throw new Error("network down"); });
  await assertRejects(() => vk.vkApi("wall.post", {}, "t"), "недоступен");
});

Deno.test("vkApi: без токена -> VkError", OPTS, async () => {
  installFetch(() => json({ response: {} }));
  await assertRejects(() => vk.vkApi("wall.post", {}, ""), "Не задан токен");
});

// ============================================================================
// 3. vkCommunity
// ============================================================================
Deno.test("vkCommunity: разбирает массив-ответ groups.getById", OPTS, async () => {
  installFetch((url) => {
    assertIncludes(url, "groups.getById", "метод");
    return json({ response: [{ id: 123456, name: "Тёплый хлеб", screen_name: "teply_hleb" }] });
  });
  const c = await vk.vkCommunity("t", "https://vk.com/teply_hleb");
  assertEquals(c, { id: "123456", name: "Тёплый хлеб", screen_name: "teply_hleb" }, "сообщество");
  assertEquals(parseForm(calls[0].body).group_id, "teply_hleb", "group_id передан");
});

Deno.test("vkCommunity: разбирает вариант {groups:[...]}", OPTS, async () => {
  installFetch(() => json({ response: { groups: [{ id: 7, name: "Группа", screen_name: "grp" }] } }));
  const c = await vk.vkCommunity("t");
  assertEquals(c.id, "7", "id");
  assertEquals(c.screen_name, "grp", "screen_name");
});

Deno.test("vkCommunity: пустой ответ -> ошибка", OPTS, async () => {
  installFetch(() => json({ response: [] }));
  await assertRejects(() => vk.vkCommunity("t", "nope"), "Не удалось определить сообщество");
});

// ============================================================================
// 4. vkUploadPhoto
// ============================================================================
function imageResponse(): Response {
  const buf = new ArrayBuffer(400);
  new Uint8Array(buf).fill(7);
  return new Response(buf, { status: 200, headers: { "content-type": "image/jpeg" } });
}

Deno.test("vkUploadPhoto: полный цикл загрузки -> вложение photo-123_456", OPTS, async () => {
  installFetch((url) => {
    if (url.includes("photos.getWallUploadServer")) {
      return json({ response: { upload_url: "https://upload.vk.com/abc" } });
    }
    if (url === "https://cdn.example/img.jpg") {
      return imageResponse();
    }
    if (url === "https://upload.vk.com/abc") {
      return json({ photo: "[]", server: 456, hash: "h" });
    }
    if (url.includes("photos.saveWallPhoto")) {
      return json({ response: [{ owner_id: -123, id: 456 }] });
    }
    return json({ error: { error_msg: "unexpected " + url } }, 404);
  });
  const att = await vk.vkUploadPhoto("t", "123", "https://cdn.example/img.jpg");
  assertEquals(att, "photo-123_456", "строка вложения");
  // saveWallPhoto должен получить server/photo/hash
  const saveCall = calls.find((c) => c.url.includes("photos.saveWallPhoto"))!;
  const form = parseForm(saveCall.body);
  assertEquals(form.server, "456", "server");
  assertEquals(form.photo, "[]", "photo");
  assertEquals(form.hash, "h", "hash");
});

Deno.test("vkUploadPhoto: нет upload_url -> null (пост уйдёт текстом)", OPTS, async () => {
  installFetch(() => json({ response: {} }));
  const att = await vk.vkUploadPhoto("t", "123", "https://cdn.example/img.jpg");
  assertEquals(att, null, "ожидается null");
});

Deno.test("vkUploadPhoto: сервер загрузки вернул мусор -> null", OPTS, async () => {
  installFetch((url) => {
    if (url.includes("photos.getWallUploadServer")) return json({ response: { upload_url: "https://upload.vk.com/abc" } });
    if (url === "https://cdn.example/img.jpg") return imageResponse();
    return json({}); // upload вернул пустой объект
  });
  const att = await vk.vkUploadPhoto("t", "123", "https://cdn.example/img.jpg");
  assertEquals(att, null, "ожидается null");
});

// ============================================================================
// 5. vkPostToWall
// ============================================================================
Deno.test("vkPostToWall: публикует с owner_id, from_group и вложением", OPTS, async () => {
  installFetch(() => json({ response: { post_id: 777 } }));
  const r = await vk.vkPostToWall("t", "-123", "Текст поста", "photo-123_456");
  assertEquals(r, { postId: "777" }, "post_id");
  const form = parseForm(calls[0].body);
  assertEquals(form.owner_id, "-123", "owner_id");
  assertEquals(form.from_group, "1", "from_group");
  assertEquals(form.message, "Текст поста", "message");
  assertEquals(form.attachments, "photo-123_456", "attachments");
});

Deno.test("vkPostToWall: без вложения attachments не отправляется", OPTS, async () => {
  installFetch(() => json({ response: { post_id: 1 } }));
  await vk.vkPostToWall("t", "-123", "t", null);
  const form = parseForm(calls[0].body);
  assert(!("attachments" in form), "attachments не должен присутствовать");
});

Deno.test("vkPostToWall: нет post_id -> ошибка", OPTS, async () => {
  installFetch(() => json({ response: {} }));
  await assertRejects(() => vk.vkPostToWall("t", "-1", "x"), "не подтвердил публикацию");
});

// ============================================================================
// 6. «Проводка» в edge-функции (регрессия: не потерять при будущих правках)
// ============================================================================
Deno.test("index.ts: есть маршрут подключения ВКонтакте", OPTS, () => {
  assertIncludes(SRC, 'route("POST", /^\\/api\\/channels\\/vk$/', "маршрут /api/channels/vk");
  assertIncludes(SRC, "INSERT INTO channels", "вставка канала");
  assertIncludes(SRC, "'vk'", "платформа vk");
});

Deno.test("index.ts: публикация ВК идёт через стену сообщества", OPTS, () => {
  assertIncludes(SRC, 'platform === "vk"', "ветка платформы vk");
  assertIncludes(SRC, "vkPostToWall(ch.access_token!", "вызов публикации в стену");
  assertIncludes(SRC, "vkUploadPhoto(ch.access_token!", "загрузка картинки");
});

Deno.test("index.ts: миграция колонки vk_group_id и её выборка", OPTS, () => {
  assertIncludes(SRC, "ADD COLUMN IF NOT EXISTS vk_group_id", "миграция колонки");
  assertIncludes(SRC, "ensureVkColumns()", "вызов миграции");
  const count = (SRC.match(/vk_group_id/g) || []).length;
  assert(count >= 6, `колонка vk_group_id должна использоваться минимум в 6 местах (найдено ${count})`);
});

Deno.test("index.ts: ядро VK самодостаточно (есть маркеры и нужные функции)", OPTS, () => {
  for (const fn of ["vkApi", "vkCommunity", "vkUploadPhoto", "vkPostToWall", "normalizeVkGroup"]) {
    assertIncludes(CORE, "function " + fn, "функция " + fn);
  }
  assertIncludes(CORE, "api.vk.com/method", "адрес API VK");
});

// ============================================================================
// AI Контент — API на Supabase Edge Functions.
//
// Заменяет Python-backend (FastAPI) для личного кабинета: вход/регистрация,
// лимиты тарифа, серверная история, генерация текста, управление каналами
// (Telegram + Instagram + ВКонтакте, в т.ч. вход через ВК по OAuth), карточками
// маркетплейсов (Wildberries, Ozon, AliExpress, Яндекс Маркет) и ИИ-ботами
// (Telegram + Instagram Direct + ВКонтакте).
//
// Работает в той же базе Supabase (таблицы users/generations/channels/...),
// поэтому Python-backend и эта функция полностью совместимы.
//
// Разворачивается через Supabase Management API (см. scripts/deploy_edge_api.ps1).
// Имя функции: api.  Публичный адрес:
//   https://<project-ref>.supabase.co/functions/v1/api
// ============================================================================

import postgres from "npm:postgres@3";
import bcrypt from "npm:bcryptjs@2";
import satori from "npm:satori@0.10.13";
import { initWasm, Resvg } from "npm:@resvg/resvg-wasm@2.6.2";
import jpeg from "npm:jpeg-js@0.4.4";
import UPNG from "npm:upng-js@2.1.0";
import md5 from "npm:blueimp-md5@2.19.0";

// --- Конфигурация из переменных окружения функции ---------------------------
const DB_URL = Deno.env.get("SUPABASE_DB_URL") || "";
const SECRET_KEY = Deno.env.get("SECRET_KEY") || "dev-secret-change-me";
const TELEGRAM_BOT_TOKEN = (Deno.env.get("TELEGRAM_BOT_TOKEN") || "").trim();
const CRON_SECRET = (Deno.env.get("CRON_SECRET") || "").trim();
const LLM_BASE = (Deno.env.get("OPENAI_COMPAT_BASE_URL") || "").replace(/\/$/, "");
const LLM_KEY = Deno.env.get("OPENAI_COMPAT_API_KEY") || "";
const LLM_MODEL = Deno.env.get("OPENAI_COMPAT_MODEL") || "";
// Vision (анализ фото товара). Работает любой из бесплатных провайдеров с ключом:
//   * Google Gemini           — GEMINI_API_KEY (модель GEMINI_MODEL)
//   * Groq                    — GROQ_API_KEY (модель GROQ_VISION_MODEL)
//   * OpenAI-совместимый      — VISION_BASE_URL / VISION_API_KEY / VISION_MODEL
const GEMINI_API_KEY = (Deno.env.get("GEMINI_API_KEY") || "").trim();
const GEMINI_MODEL = (Deno.env.get("GEMINI_MODEL") || "gemini-2.0-flash").trim();
const GROQ_API_KEY = (Deno.env.get("GROQ_API_KEY") || "").trim();
const GROQ_VISION_MODEL = (Deno.env.get("GROQ_VISION_MODEL") || "meta-llama/llama-4-scout-17b-16e-instruct").trim();
const VISION_BASE = (Deno.env.get("VISION_BASE_URL") || "").replace(/\/$/, "");
const VISION_KEY = Deno.env.get("VISION_API_KEY") || "";
const VISION_MODEL = (Deno.env.get("VISION_MODEL") || "").trim();

// Резервные бесплатные провайдеры текста. Если основной недоступен (лимит 429,
// оплата 402, сеть), генерация идёт через следующего — сайт не падает.
// Последний рубеж — Pollinations без ключа, он работает всегда.
const GROQ_TEXT_MODEL = (Deno.env.get("GROQ_TEXT_MODEL") || "llama-3.3-70b-versatile").trim();
const OPENROUTER_KEY = (Deno.env.get("OPENROUTER_API_KEY") || "").trim();
const OPENROUTER_MODEL = (Deno.env.get("OPENROUTER_MODEL") || "meta-llama/llama-3.3-70b-instruct:free").trim();
// DeepSeek — официальный API (OpenAI-совместимый), доступ по ключу. Провайдер
// спит, пока не задан DEEPSEEK_API_KEY, поэтому без ключа ничего не меняется.
const DEEPSEEK_KEY = (Deno.env.get("DEEPSEEK_API_KEY") || "").trim();
const DEEPSEEK_MODEL = (Deno.env.get("DEEPSEEK_MODEL") || "deepseek-chat").trim();
const DEEPSEEK_BASE = (Deno.env.get("DEEPSEEK_BASE_URL") || "https://api.deepseek.com").replace(/\/$/, "");
// Agnes AI — официальный OpenAI-совместимый шлюз (текст, картинки, vision), доступ по
// ключу. Поддерживается НЕСКОЛЬКО ключей: AGNES_API_KEY, AGNES_API_KEY_2, AGNES_API_KEY_3
// (либо список AGNES_API_KEYS через запятую/пробел). Ключи пробуются по порядку: если
// первый упёрся в лимит/оплату/сеть — идёт следующий, а после всех ключей Agnes цепочка
// переходит на Cloudflare и Pollinations. Провайдер спит, пока не задан ни один ключ.
function readAgnesKeys(): string[] {
  const raw = [
    Deno.env.get("AGNES_API_KEY") || "",
    Deno.env.get("AGNES_API_KEY_2") || "",
    Deno.env.get("AGNES_API_KEY_3") || "",
    ...(Deno.env.get("AGNES_API_KEYS") || "").split(/[\s,;]+/),
  ];
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const k of raw) {
    const v = k.trim();
    if (v && !seen.has(v)) { seen.add(v); keys.push(v); }
  }
  return keys;
}
const AGNES_KEYS = readAgnesKeys();
const AGNES_KEY = AGNES_KEYS[0] || ""; // первый ключ — для обратной совместимости и диагностики
const AGNES_BASE = (Deno.env.get("AGNES_BASE_URL") || "https://apihub.agnes-ai.com/v1").replace(/\/$/, "");
// Внимание: agnes-2.5-flash выведена из эксплуатации 30.11.2026. Актуальная модель —
// Agnes 3.0 Flash: она же читает изображения (vision) и используется для фото товара.
const AGNES_TEXT_MODEL = (Deno.env.get("AGNES_TEXT_MODEL") || "agnes-3.0-flash").trim();
const AGNES_VISION_MODEL = (Deno.env.get("AGNES_VISION_MODEL") || AGNES_TEXT_MODEL).trim();
const AGNES_IMAGE_MODEL = (Deno.env.get("AGNES_IMAGE_MODEL") || "agnes-image-2.1-flash").trim();
// Картинки: ключ Pollinations (Pollen) убирает водяной знак и повышает лимит.
const IMAGE_KEY = (Deno.env.get("IMAGE_API_KEY") || "").trim();
// Бесплатные провайдеры без VPN: Cloudflare Workers AI и Hugging Face.
const CF_ACCOUNT = (Deno.env.get("CF_ACCOUNT_ID") || "").trim();
const CF_TOKEN = (Deno.env.get("CF_API_TOKEN") || "").trim();
const CF_MODEL = (Deno.env.get("CF_MODEL") || "@cf/meta/llama-3.3-70b-instruct-fp8-fast").trim();
// Распознавание изображений на Cloudflare (запасной провайдер после Agnes).
const CF_VISION_MODEL = (Deno.env.get("CF_VISION_MODEL") || "@cf/meta/llama-3.2-11b-vision-instruct").trim();
const HF_TOKEN = (Deno.env.get("HF_TOKEN") || "").trim();
const HF_MODEL = (Deno.env.get("HF_MODEL") || "meta-llama/Llama-3.3-70B-Instruct").trim();

const SUPABASE_URL = (Deno.env.get("SUPABASE_URL") || "").replace(/\/$/, "");
const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
// Публичный адрес этой же функции: по нему Telegram шлёт обновления ИИ-ботов,
// а Instagram скачивает картинки-карточки постов (Instagram API v23).
const BACKEND_URL = `${SUPABASE_URL}/functions/v1/api`;

const TOKEN_TTL_DAYS = 7;
const LIMITS: Record<string, number> = { free: 5, pro: 100, pro_plus: 300 };
const PRO_PRICE_RUB = 299;
const PRO_PLUS_PRICE_RUB = 499;
const PRO_PERIOD_DAYS = 30;
const BOT_DAILY_REPLY_LIMIT = 200;

// --- Оплата: Т-Банк (Т-Касса, интернет-эквайринг) ---------------------------
// Тестовый терминал подключается только через секреты Supabase
// (TBANK_TERMINAL_KEY / TBANK_PASSWORD). Ключи НЕ хранятся в репозитории и
// НЕ попадают на фронтенд — всю работу с API делает сервер.
const TBANK_TERMINAL_KEY = (Deno.env.get("TBANK_TERMINAL_KEY") || "").trim();
const TBANK_PASSWORD = (Deno.env.get("TBANK_PASSWORD") || "").trim();
const TBANK_API_URL = (Deno.env.get("TBANK_API_URL") || "https://securepay.tinkoff.ru/v2").replace(/\/+$/, "");
const SITE_URL = (Deno.env.get("SITE_URL") || "https://ai-kontet.ru").replace(/\/+$/, "");

// --- ВКонтакте: OAuth («Войти через ВКонтакте») ------------------------------
// Позволяет пользователю подключить своё сообщество в пару кликов, не копируя
// ключ вручную. Требуется один раз создать приложение ВКонтакте и задать его
// id и защищённый ключ как секреты функции: VK_APP_ID и VK_APP_SECRET.
// Пока они не заданы, вход через ВК выключен и работает ручной ввод ключа.
const VK_APP_ID = (Deno.env.get("VK_APP_ID") || "").trim();
const VK_APP_SECRET = (Deno.env.get("VK_APP_SECRET") || "").trim();
const VK_OAUTH_REDIRECT = (Deno.env.get("VK_OAUTH_REDIRECT") || `${SITE_URL}/vk-oauth.html`).trim();
const VK_OAUTH_SCOPE = (Deno.env.get("VK_OAUTH_SCOPE") || "wall,groups,photos,offline").trim();
const VK_OAUTH_ENABLED = !!(VK_APP_ID && VK_APP_SECRET);
const TBANK_ENABLED = !!(TBANK_TERMINAL_KEY && TBANK_PASSWORD);

// API Т-Банка подписан российским УЦ («Russian Trusted Root/Sub CA»), которого
// нет в стандартном хранилище среды. Это ПУБЛИЧНЫЕ сертификаты (только открытые
// ключи, не секреты) — добавляем их как доверенные для запросов к Т-Банку.
const TBANK_CA_ROOT = `-----BEGIN CERTIFICATE-----
MIIFwjCCA6qgAwIBAgICEAAwDQYJKoZIhvcNAQELBQAwcDELMAkGA1UEBhMCUlUx
PzA9BgNVBAoMNlRoZSBNaW5pc3RyeSBvZiBEaWdpdGFsIERldmVsb3BtZW50IGFu
ZCBDb21tdW5pY2F0aW9uczEgMB4GA1UEAwwXUnVzc2lhbiBUcnVzdGVkIFJvb3Qg
Q0EwHhcNMjIwMzAxMjEwNDE1WhcNMzIwMjI3MjEwNDE1WjBwMQswCQYDVQQGEwJS
VTE/MD0GA1UECgw2VGhlIE1pbmlzdHJ5IG9mIERpZ2l0YWwgRGV2ZWxvcG1lbnQg
YW5kIENvbW11bmljYXRpb25zMSAwHgYDVQQDDBdSdXNzaWFuIFRydXN0ZWQgUm9v
dCBDQTCCAiIwDQYJKoZIhvcNAQEBBQADggIPADCCAgoCggIBAMfFOZ8pUAL3+r2n
qqE0Zp52selXsKGFYoG0GM5bwz1bSFtCt+AZQMhkWQheI3poZAToYJu69pHLKS6Q
XBiwBC1cvzYmUYKMYZC7jE5YhEU2bSL0mX7NaMxMDmH2/NwuOVRj8OImVa5s1F4U
zn4Kv3PFlDBjjSjXKVY9kmjUBsXQrIHeaqmUIsPIlNWUnimXS0I0abExqkbdrXbX
YwCOXhOO2pDUx3ckmJlCMUGacUTnylyQW2VsJIyIGA8V0xzdaeUXg0VZ6ZmNUr5Y
Ber/EAOLPb8NYpsAhJe2mXjMB/J9HNsoFMBFJ0lLOT/+dQvjbdRZoOT8eqJpWnVD
U+QL/qEZnz57N88OWM3rabJkRNdU/Z7x5SFIM9FrqtN8xewsiBWBI0K6XFuOBOTD
4V08o4TzJ8+Ccq5XlCUW2L48pZNCYuBDfBh7FxkB7qDgGDiaftEkZZfApRg2E+M9
G8wkNKTPLDc4wH0FDTijhgxR3Y4PiS1HL2Zhw7bD3CbslmEGgfnnZojNkJtcLeBH
BLa52/dSwNU4WWLubaYSiAmA9IUMX1/RpfpxOxd4Ykmhz97oFbUaDJFipIggx5sX
ePAlkTdWnv+RWBxlJwMQ25oEHmRguNYf4Zr/Rxr9cS93Y+mdXIZaBEE0KS2iLRqa
OiWBki9IMQU4phqPOBAaG7A+eP8PAgMBAAGjZjBkMB0GA1UdDgQWBBTh0YHlzlpf
BKrS6badZrHF+qwshzAfBgNVHSMEGDAWgBTh0YHlzlpfBKrS6badZrHF+qwshzAS
BgNVHRMBAf8ECDAGAQH/AgEEMA4GA1UdDwEB/wQEAwIBhjANBgkqhkiG9w0BAQsF
AAOCAgEAALIY1wkilt/urfEVM5vKzr6utOeDWCUczmWX/RX4ljpRdgF+5fAIS4vH
tmXkqpSCOVeWUrJV9QvZn6L227ZwuE15cWi8DCDal3Ue90WgAJJZMfTshN4OI8cq
W9E4EG9wglbEtMnObHlms8F3CHmrw3k6KmUkWGoa+/ENmcVl68u/cMRl1JbW2bM+
/3A+SAg2c6iPDlehczKx2oa95QW0SkPPWGuNA/CE8CpyANIhu9XFrj3RQ3EqeRcS
AQQod1RNuHpfETLU/A2gMmvn/w/sx7TB3W5BPs6rprOA37tutPq9u6FTZOcG1Oqj
C/B7yTqgI7rbyvox7DEXoX7rIiEqyNNUguTk/u3SZ4VXE2kmxdmSh3TQvybfbnXV
4JbCZVaqiZraqc7oZMnRoWrXRG3ztbnbes/9qhRGI7PqXqeKJBztxRTEVj8ONs1d
WN5szTwaPIvhkhO3CO5ErU2rVdUr89wKpNXbBODFKRtgxUT70YpmJ46VVaqdAhOZ
D9EUUn4YaeLaS8AjSF/h7UkjOibNc4qVDiPP+rkehFWM66PVnP1Msh93tc+taIfC
EYVMxjh8zNbFuoc7fzvvrFILLe7ifvEIUqSVIC/AzplM/Jxw7buXFeGP1qVCBEHq
391d/9RAfaZ12zkwFsl+IKwE/OZxW8AHa9i1p4GO0YSNuczzEm4=
-----END CERTIFICATE-----`;
const TBANK_CA_SUB = `-----BEGIN CERTIFICATE-----
MIIG6DCCBNCgAwIBAgICEAUwDQYJKoZIhvcNAQELBQAwcDELMAkGA1UEBhMCUlUx
PzA9BgNVBAoMNlRoZSBNaW5pc3RyeSBvZiBEaWdpdGFsIERldmVsb3BtZW50IGFu
ZCBDb21tdW5pY2F0aW9uczEgMB4GA1UEAwwXUnVzc2lhbiBUcnVzdGVkIFJvb3Qg
Q0EwHhcNMjQwNzE1MTI1MDQxWhcNMjkwNzE5MTI1MDQxWjBvMQswCQYDVQQGEwJS
VTE/MD0GA1UECgw2VGhlIE1pbmlzdHJ5IG9mIERpZ2l0YWwgRGV2ZWxvcG1lbnQg
YW5kIENvbW11bmljYXRpb25zMR8wHQYDVQQDDBZSdXNzaWFuIFRydXN0ZWQgU3Vi
IENBMIICIjANBgkqhkiG9w0BAQEFAAOCAg8AMIICCgKCAgEA1j0rkZECOt1S8o7I
JY+4YKAxuEa5xaHKHXT2EpkuC/0krqMOjUy2oPIRNgR5g8X0Jl6jamxeGLc4Q1tf
ju6or9oSRYThIUhRsFDQNBiBBEXoBgWxTfiKB2eyT97+pz5TBtBiRCPaLGRHYLRb
9Jz2HkJlxbtNPjtDrF5DPHym+mZ1M1z3hIQYAqJwLpsEBnsw/VxWMlxqHoeewd0h
uJMd71KQ5vOKlz7KrIZ6EobNNa6wItuvsfj3kYCK7O78uLHGXXFxdr8Hae9lMUmC
8F7AFwa+bO1LRlTlqW7rE3rLf+jj70N01N8T3o22v14YBaFBWQWncAVYD2JuL3tH
252+kdNOERf1fLbLRigJAbd+hOhWYlNf963TFDgnNPliHNIW72SygVBnI2V3JwO1
dp1hVKpK/zt8ziGdHW4gmOLTsH50YKdR4jNqUgQv4wASlKn9OpN6zHYc5G8h86fY
BM+zxE5ikGI+I/vIqBuI0eaDU92AWN/YjFLpu8tMu9kLRSCf1vug6FIfDPWVo7iP
ac/SI2v8jnnpaW7ph/Pz3WkzaG7ZZJsfFs+8dploWc6LOoDtbFBhMdGMxu024msC
0PSjZb5ODXPIaO2NsA7fMiAtZcoK6anTUJh4zOP/stA9qsJGNxdrEmiPXSmBZY/N
Y0wkZgZ6JTDhw7038bPvctkblJkCAwEAAaOCAYswggGHMB0GA1UdDgQWBBR3Pdk5
r0K93FvKduru/c4+YSkwXzAfBgNVHSMEGDAWgBTh0YHlzlpfBKrS6badZrHF+qws
hzAOBgNVHQ8BAf8EBAMCAYYwEgYDVR0TAQH/BAgwBgEB/wIBADCBmAYIKwYBBQUH
AQEEgYswgYgwQAYIKwYBBQUHMAKGNGh0dHA6Ly9udWMtY2RwLnZvc2tob2QucnUv
Y2RwL3Jvb3RjYV9zc2xfcnNhMjAyMi5jcnQwRAYIKwYBBQUHMAKGOGh0dHA6Ly9u
dWMtY2RwLmRpZ2l0YWwuZ292LnJ1L2NkcC9yb290Y2Ffc3NsX3JzYTIwMjIuY3J0
MIGFBgNVHR8EfjB8MDqgOKA2hjRodHRwOi8vbnVjLWNkcC52b3NraG9kLnJ1L2Nk
cC9yb290Y2Ffc3NsX3JzYTIwMjIuY3JsMD6gPKA6hjhodHRwOi8vbnVjLWNkcC5k
aWdpdGFsLmdvdi5ydS9jZHAvcm9vdGNhX3NzbF9yc2EyMDIyLmNybDANBgkqhkiG
9w0BAQsFAAOCAgEAmsINXtQ7wwUWvIeOr80MdJS/5G4xhyZOVEmeUorThquT672y
cCg3XCxc4fwbiZqSSbBqntQ7RtiTAKMYMvBageKoVHbzz+R4jX01tKcTx8cDePrz
dJ73bLNUorE7RU9QsW4KyiUeRmjMDV23AUlEvuQFTwgkHXvbac1BBdPn9CrssQuF
5EGohZKcQPFiAAc4SHbRNhlr7uAwgpc/erzI9EAcvA6BVAXcVKoeGpV01uexUgZ6
St5RP9UmDWNA7T4yVXWJ233N0Q8bl+6AswINQ3PosPu6yQQHQjr65YS06epK+AeI
6j+oGR4xI7EhTQhQvaobnGmX/8QQ7XDRYCP2HXYxiffnn/CfZ/BVyKLYeY1ZipjE
nzqdQIC2+Q3WtY8jsVRQMP38WFRmtsIt5snehnPTs5bKGVIcYzj3o3Ex/K7agEz0
zAJ0JR5ivXZOvNkT0g9x1v+S1IkU3e/nX1a+tpRquMtnHX0L2lXArNHUbaOO9EJt
d57WaIpofV5cVhhwShOgAuBc9UMJF3/n4t4RKiPxtsK8P67gcmphMhslj7AMYrYM
ej2NvQZY4m3ub3CPC/PrTjDONvb+8g5xrKtxBjYqC74HSB4dg9G3WimSDUuP2Su6
G2y2TUeyJuCvCLz289VoO0vg7cNdMobE3KCqAiiNhN2VBFxHAUKmUoRcRdw=
-----END CERTIFICATE-----`;

// Кэшированный HTTP-клиент с добавленными УЦ (только для запросов к Т-Банку).
let tbankClient: any = null;
function tbankHttpClient(): any {
  if (tbankClient) return tbankClient;
  try {
    const d = Deno as any;
    if (typeof d.createHttpClient === "function") {
      tbankClient = d.createHttpClient({ caCerts: [TBANK_CA_SUB, TBANK_CA_ROOT] });
    }
  } catch (_e) {
    tbankClient = null;
  }
  return tbankClient;
}

// Маркетплейсы
const WB_CONTENT_API = "https://content-api.wildberries.ru";
const CMP_UPLOAD_URL = "https://cmp.wildberries.ru/cmp/uploadApiPhoto";
const OZON_API = "https://api-seller.ozon.ru";
const YM_API = "https://api.partner.market.yandex.ru";
const ALIEXPRESS_GATEWAY = "https://api-sg.aliexpress.com/sync";
const PHOTO_MIME: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const PHOTO_MAX = 8 * 1024 * 1024;
const OZON_TREE_TTL = 7 * 24 * 3600 * 1000;

const sql = postgres(DB_URL, {
  ssl: "require",
  prepare: false,
  max: 2,
  idle_timeout: 20,
  connect_timeout: 15,
});

// --- CORS -------------------------------------------------------------------
const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, content-type, x-cron-secret, x-telegram-bot-api-secret-token, apikey",
  "Access-Control-Max-Age": "86400",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS },
  });
}

function fail(status: number, detail: string): Response {
  return json({ detail }, status);
}

// --- Утилиты ----------------------------------------------------------------
const enc = new TextEncoder();

function uuid(): string {
  return crypto.randomUUID();
}

function now(): Date {
  return new Date();
}

function iso(value: unknown): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return isNaN(d.getTime()) ? null : d.toISOString();
}

function dayStartUtc(): Date {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

// Начало текущей недели (понедельник, 00:00 UTC) — период обновления лимитов тарифов.
function weekStartUtc(): Date {
  const d = new Date();
  const dow = (d.getUTCDay() + 6) % 7; // 0 = понедельник
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - dow));
}

function toHex(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(str: string): Uint8Array {
  const s = str.replace(/-/g, "+").replace(/_/g, "/");
  const pad = s.length % 4 ? "=".repeat(4 - (s.length % 4)) : "";
  const bin = atob(s + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function hmacKey(): Promise<CryptoKey> {
  return await crypto.subtle.importKey(
    "raw",
    enc.encode(SECRET_KEY),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

async function createToken(userId: string): Promise<string> {
  const iat = Math.floor(Date.now() / 1000);
  const header = b64url(enc.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const payload = b64url(enc.encode(JSON.stringify({
    sub: userId,
    iat,
    exp: iat + TOKEN_TTL_DAYS * 86400,
  })));
  const data = `${header}.${payload}`;
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(), enc.encode(data)));
  return `${data}.${b64url(sig)}`;
}

async function decodeToken(token: string): Promise<string> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("bad token");
  const data = `${parts[0]}.${parts[1]}`;
  const ok = await crypto.subtle.verify("HMAC", await hmacKey(), b64urlDecode(parts[2]), enc.encode(data));
  if (!ok) throw new Error("bad signature");
  const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
  if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) throw new Error("expired");
  return payload.sub;
}

// --- Пользователи -----------------------------------------------------------
type UserRow = {
  id: string;
  email: string;
  password_hash: string;
  plan: string;
  plan_expires_at: Date | null;
  created_at: Date | null;
};

async function ensureActivePlan(user: UserRow): Promise<UserRow> {
  if (user.plan !== "free" && user.plan_expires_at) {
    const exp = user.plan_expires_at instanceof Date ? user.plan_expires_at : new Date(user.plan_expires_at);
    if (exp.getTime() < Date.now()) {
      await sql`UPDATE users SET plan = 'free', plan_expires_at = NULL WHERE id = ${user.id}`;
      return { ...user, plan: "free", plan_expires_at: null };
    }
  }
  return user;
}

async function currentUser(req: Request): Promise<UserRow | null> {
  const h = req.headers.get("authorization") || "";
  if (!h.toLowerCase().startsWith("bearer ")) return null;
  let uid: string;
  try {
    uid = await decodeToken(h.slice(7).trim());
  } catch {
    return null;
  }
  if (!uid) return null;
  const rows = await sql<UserRow[]>`
    SELECT id, email, password_hash, plan, plan_expires_at, created_at
    FROM users WHERE id = ${uid} LIMIT 1`;
  if (!rows.length) return null;
  return await ensureActivePlan(rows[0]);
}

async function usedThisWeek(userId: string): Promise<number> {
  const rows = await sql<{ n: number }[]>`
    SELECT COUNT(*)::int AS n FROM generations
    WHERE user_id = ${userId} AND created_at >= ${weekStartUtc()}`;
  return rows.length ? Number(rows[0].n) : 0;
}

function weeklyLimit(plan: string): number {
  return LIMITS[plan] ?? LIMITS.free;
}

// Защита от пиков: не чаще одного AI-запроса в 10 секунд на пользователя.
// Решение принимает один атомарный INSERT ... ON CONFLICT, поэтому параллельные
// запросы не обходят лимит. Если таблица или база недоступны, запрос пропускаем:
// ограничитель не должен ломать генерацию.
let aiRateReady: Promise<unknown> | null = null;

async function aiRateWait(userId: string): Promise<number> {
  try {
    aiRateReady ??= sql`CREATE TABLE IF NOT EXISTS ai_rate_limits (
      user_id text PRIMARY KEY, last_at timestamptz NOT NULL)`;
    await aiRateReady;
    const taken = await sql<{ user_id: string }[]>`
      INSERT INTO ai_rate_limits (user_id, last_at) VALUES (${userId}, now())
      ON CONFLICT (user_id) DO UPDATE SET last_at = now()
        WHERE ai_rate_limits.last_at <= now() - interval '10 seconds'
      RETURNING user_id`;
    if (taken.length) return 0;
    const left = await sql<{ wait: number }[]>`
      SELECT GREATEST(1, CEIL(EXTRACT(EPOCH FROM (last_at + interval '10 seconds' - now()))))::int AS wait
      FROM ai_rate_limits WHERE user_id = ${userId}`;
    return left.length ? Number(left[0].wait) : 10;
  } catch (e) {
    console.error("ai rate limit skipped:", e);
    aiRateReady = null;
    return 0;
  }
}

// --- AI: генерация текста ---------------------------------------------------
const GEN_TASKS: Record<string, string> = {
  post: "Напиши вовлекающий пост для социальных сетей на тему: «{topic}». " +
    "Объём 150–250 слов. Первый абзац должен цеплять внимание. " +
    "В конце добавь призыв к действию и 3–5 хештегов.",
  article: "Напиши статью для корпоративного блога на тему: «{topic}». " +
    "Объём 500–800 слов. Структура: цепляющий заголовок, вступление, " +
    "3–4 смысловых блока с подзаголовками, практические советы, короткий вывод.",
  product: "Напиши продающее описание товара для интернет-магазина: «{topic}». " +
    "Объём 150–300 слов. Структура: цепляющий заголовок, 3–5 ключевых выгод " +
    "списком, краткое описание, призыв к действию.",
};

// Приёмы для разнообразия: чтобы повторные генерации не были похожи друг на друга.
const CREATIVE_ANGLES = [
  "начни с неожиданного вопроса к читателю",
  "начни с яркого сравнения или метафоры",
  "начни с конкретного числа или факта",
  "построй текст на контрасте «как обычно» и «как лучше»",
  "вплети короткую историю от первого лица",
  "разбей текст на короткие энергичные фразы",
  "сначала назови типичную ошибку, потом объясни, как правильно",
  "сделай акцент на конкретной выгоде именно для читателя",
];

function buildPrompt(topic: string, contentType: string, tone: string, language: string, variant = 0): string {
  const task = (GEN_TASKS[contentType] || GEN_TASKS.post).replace("{topic}", topic);
  const toneLine = tone ? `Тон текста: ${tone}.` : "";
  const langLine = language === "ru" ? "русском" : language === "en" ? "английском" : language;
  const angle = CREATIVE_ANGLES[Math.abs(variant) % CREATIVE_ANGLES.length];
  return "Ты — профессиональный коммерческий копирайтер с опытом 10 лет.\n" +
    `Задача: ${task}\n` +
    `${toneLine}\n` +
    `Приём подачи (обязательно соблюдай): ${angle}.\n` +
    `Напиши текст на ${langLine} языке.\n` +
    "В ответе выведи только готовый текст, без пояснений и служебных пометок.\n" +
    "Не используй Markdown-разметку (звёздочки, решётки, подчёркивания) — только чистый текст.";
}

// Один запрос к OpenAI-совместимому провайдеру. Бросает исключение при ошибке.
async function compatChat(
  base: string,
  key: string,
  model: string,
  prompt: string,
  temperature: number,
  maxTokens: number,
  timeoutMs = 25000,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (key) headers.Authorization = "Bearer " + key;
  const resp = await fetch(base + "/chat/completions", {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: prompt }],
      temperature,
      max_tokens: maxTokens,
      ...extra,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) {
    throw new Error(resp.status === 429 ? "превышен лимит запросов" : "HTTP " + resp.status);
  }
  const data = await resp.json().catch(() => null);
  return String(data?.choices?.[0]?.message?.content || "").trim();
}

// Запрос к Gemini в его родном формате (отличается от OpenAI).
async function geminiChat(prompt: string, temperature: number, maxTokens: number): Promise<string> {
  const url = "https://generativelanguage.googleapis.com/v1beta/models/" + GEMINI_MODEL + ":generateContent";
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature, maxOutputTokens: maxTokens },
    }),
    signal: AbortSignal.timeout(30000),
  });
  if (!resp.ok) throw new Error("HTTP " + resp.status);
  return geminiText(await resp.json().catch(() => null));
}

// Цепочка бесплатных провайдеров: пробуем по очереди, возвращаем первый ответ.
// Последний в списке работает без ключа, поэтому генерация не встанет никогда.
async function llmComplete(prompt: string, temperature = 0.8, maxTokens = 4096): Promise<[string, string]> {
  const attempts: any[] = [];

  // Порядок задан владельцем: Agnes (1) → Cloudflare (2) → Pollinations (3).
  // Ниже — прочие бесплатные резервы (спят, пока не заданы их ключи).

  // 1) Agnes AI — основной провайдер текста (официальный API, OpenAI-совместимый).
  //    Ключей может быть несколько: перебираем по порядку, пока какой-нибудь не ответит.
  AGNES_KEYS.forEach((key, i) => {
    const label = "agnes" + (AGNES_KEYS.length > 1 ? "-" + (i + 1) : "") + ":" + AGNES_TEXT_MODEL;
    attempts.push([label, () =>
      compatChat(AGNES_BASE, key, AGNES_TEXT_MODEL, prompt, temperature, Math.min(maxTokens, 4096), 40000)]);
  });

  // 2) Cloudflare Workers AI — запасной провайдер текста.
  if (CF_ACCOUNT && CF_TOKEN) {
    attempts.push(["cloudflare:" + CF_MODEL, () =>
      compatChat("https://api.cloudflare.com/client/v4/accounts/" + CF_ACCOUNT + "/ai/v1", CF_TOKEN, CF_MODEL, prompt, temperature, Math.min(maxTokens, 2048), 30000)]);
  }

  // 3) Pollinations без ключа — третий запасной, работает всегда.
  attempts.push(["pollinations:openai", () =>
    compatChat("https://text.pollinations.ai/openai", "", "openai", prompt, temperature, Math.min(maxTokens, 2048), 40000)]);

  // Прочие бесплатные резервы подключаются, только если заданы их ключи.
  if (DEEPSEEK_KEY) {
    attempts.push(["deepseek:" + DEEPSEEK_MODEL, () =>
      compatChat(DEEPSEEK_BASE, DEEPSEEK_KEY, DEEPSEEK_MODEL, prompt, temperature, Math.min(maxTokens, 4096), 40000)]);
  }
  if (GROQ_API_KEY) {
    attempts.push(["groq:" + GROQ_TEXT_MODEL, () =>
      compatChat("https://api.groq.com/openai/v1", GROQ_API_KEY, GROQ_TEXT_MODEL, prompt, temperature, Math.min(maxTokens, 2048), 25000)]);
  }
  if (GEMINI_API_KEY) {
    attempts.push(["gemini:" + GEMINI_MODEL, () => geminiChat(prompt, temperature, Math.min(maxTokens, 2048))]);
  }
  if (OPENROUTER_KEY) {
    attempts.push(["openrouter:" + OPENROUTER_MODEL, () =>
      compatChat("https://openrouter.ai/api/v1", OPENROUTER_KEY, OPENROUTER_MODEL, prompt, temperature, Math.min(maxTokens, 2048), 25000)]);
  }
  if (HF_TOKEN) {
    attempts.push(["huggingface:" + HF_MODEL, () =>
      compatChat("https://router.huggingface.co/v1", HF_TOKEN, HF_MODEL, prompt, temperature, Math.min(maxTokens, 2048), 40000)]);
  }
  // Последний рубеж: то, что настроено в секретах (общий бесплатный прокси).
  // Иногда отвечает не по теме, поэтому пробуем его только после Pollinations.
  if (LLM_BASE && LLM_MODEL) {
    attempts.push(["compat:" + LLM_MODEL, () =>
      compatChat(LLM_BASE, LLM_KEY, LLM_MODEL, prompt, temperature, maxTokens, 35000, {
        reasoning_effort: "low",
      })]);
  }

  const errors: string[] = [];
  for (const [label, call] of attempts) {
    try {
      const text = await call();
      if (text) return [text, label];
      errors.push(label + ": пустой ответ");
    } catch (e) {
      errors.push(label + ": " + (e instanceof Error ? e.message : String(e)));
    }
  }
  throw new Error("Все бесплатные AI-провайдеры недоступны (" + errors.join("; ") + ")");
}

async function runPrompt(prompt: string): Promise<[string, string]> {
  return await llmComplete(prompt);
}

async function chatText(system: string, user: string): Promise<[string, string]> {
  return await runPrompt(`${system}\n\nСообщение клиента: ${user}`);
}

async function generateContent(
  topic: string,
  contentType: string,
  tone: string,
  language: string,
): Promise<[string, string]> {
  // Случайный приём подачи, чтобы повторные генерации не были похожи.
  const variant = Math.floor(Math.random() * 1000);
  return await llmComplete(buildPrompt(topic, contentType, tone, language, variant));
}

// Распознавание фото товара (vision). Пробует провайдеров по очереди и
// возвращает [описание, метка_модели] либо null, если ни один не настроен/не
// ответил. Карточка при этом всё равно строится — по названию и цене.
function geminiText(data: any): string {
  const candidates = data?.candidates || [];
  const parts = candidates.length ? (candidates[0]?.content?.parts || []) : [];
  return parts.map((p: any) => String(p?.text || "")).join("").trim();
}

// Запрос с изображением к OpenAI-совместимому провайдеру (vision).
// imageRef — либо публичный URL картинки, либо base64 (тогда оборачиваем в data URI).
async function compatVision(
  base: string,
  key: string,
  model: string,
  prompt: string,
  mime: string,
  imageRef: string,
  timeoutMs = 60000,
): Promise<string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (key) headers.Authorization = "Bearer " + key;
  const url = imageRef.startsWith("http") ? imageRef : `data:${mime};base64,${imageRef}`;
  const resp = await fetch(base + "/chat/completions", {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: [
        { type: "text", text: prompt },
        { type: "image_url", image_url: { url } },
      ] }],
      temperature: 0.4,
      max_tokens: 2048,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) throw new Error("HTTP " + resp.status);
  const data = await resp.json().catch(() => null);
  return String(data?.choices?.[0]?.message?.content || "").trim();
}

// Распознавание изображения на Cloudflare Workers AI (родной формат: массив байт).
// Модель требует однократного принятия лицензии (Meta Llama 3.2 Community License):
// Cloudflare принимает его запросом с prompt "agree" — делаем это автоматически.
async function cfVision(prompt: string, bytes: Uint8Array): Promise<string> {
  const url = "https://api.cloudflare.com/client/v4/accounts/" + CF_ACCOUNT + "/ai/run/" + CF_VISION_MODEL;
  const headers = { "Authorization": "Bearer " + CF_TOKEN, "Content-Type": "application/json" };
  const call = (body: Record<string, unknown>) =>
    fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(90000) });
  const image = Array.from(bytes);
  let resp = await call({ prompt, image });
  if (!resp.ok) {
    const errText = await resp.text();
    if (/Model Agreement/i.test(errText)) {
      try { await call({ prompt: "agree" }); } catch { /* игнорируем — ниже повтор запроса */ }
      resp = await call({ prompt, image });
    } else {
      throw new Error("HTTP " + resp.status);
    }
  }
  if (!resp.ok) throw new Error("HTTP " + resp.status);
  const data: any = await resp.json().catch(() => null);
  return String(data?.result?.response || data?.result?.description || "").trim();
}

async function describeImage(
  imageBytes: Uint8Array,
  mime: string,
  prompt: string,
  imageUrl?: string,
): Promise<[string, string] | null> {
  const b64 = bytesToBase64(imageBytes);
  const attempts: Array<[string, () => Promise<string>]> = [];

  // Порядок задан владельцем: Agnes (1) → Cloudflare (2) → Pollinations (3).
  // Ниже — прочие бесплатные резервы (Gemini, Groq, свой прокси), они спят без ключей.

  // 1) Agnes AI — основной провайдер распознавания (Agnes 3.0 Flash, vision).
  //    Ключей может быть несколько: перебираем по порядку.
  AGNES_KEYS.forEach((key, i) => {
    const label = "agnes" + (AGNES_KEYS.length > 1 ? "-" + (i + 1) : "") + `:${AGNES_VISION_MODEL}`;
    attempts.push([label, () =>
      compatVision(AGNES_BASE, key, AGNES_VISION_MODEL, prompt, mime, imageUrl || b64, 60000)]);
  });

  // 2) Cloudflare Workers AI — запасной провайдер распознавания.
  if (CF_ACCOUNT && CF_TOKEN) {
    attempts.push([`cloudflare:${CF_VISION_MODEL}`, () => cfVision(prompt, imageBytes)]);
  }

  // 3) Pollinations без ключа — третий запасной.
  attempts.push(["pollinations:openai", () =>
    compatVision("https://text.pollinations.ai/openai", "", "openai", prompt, mime, b64, 60000)]);

  if (GEMINI_API_KEY) {
    attempts.push([`gemini:${GEMINI_MODEL}`, async () => {
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
          body: JSON.stringify({
            contents: [{ parts: [
              { text: prompt },
              { inline_data: { mime_type: mime, data: b64 } },
            ] }],
            generationConfig: { temperature: 0.4, maxOutputTokens: 2048 },
          }),
        },
      );
      if (!resp.ok) throw new Error(`Gemini ${resp.status}`);
      const data = await resp.json().catch(() => null);
      return geminiText(data);
    }]);
  }

  if (GROQ_API_KEY) {
    attempts.push([`groq:${GROQ_VISION_MODEL}`, async () => {
      const resp = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${GROQ_API_KEY}` },
        body: JSON.stringify({
          model: GROQ_VISION_MODEL,
          messages: [{ role: "user", content: [
            { type: "text", text: prompt },
            { type: "image_url", image_url: { url: `data:${mime};base64,${b64}` } },
          ] }],
          temperature: 0.4,
          max_tokens: 2048,
        }),
      });
      if (!resp.ok) throw new Error(`Groq ${resp.status}`);
      const data = await resp.json().catch(() => null);
      return String(data?.choices?.[0]?.message?.content || "").trim();
    }]);
  }

  if (VISION_BASE && VISION_MODEL) {
    attempts.push([`vision:${VISION_MODEL}`, async () => {
      const resp = await fetch(`${VISION_BASE}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${VISION_KEY}` },
        body: JSON.stringify({
          model: VISION_MODEL,
          messages: [{ role: "user", content: [
            { type: "text", text: prompt },
            { type: "image_url", image_url: { url: `data:${mime};base64,${b64}` } },
          ] }],
          temperature: 0.4,
          max_tokens: 2048,
        }),
      });
      if (!resp.ok) throw new Error(`Vision ${resp.status}`);
      const data = await resp.json().catch(() => null);
      return String(data?.choices?.[0]?.message?.content || "").trim();
    }]);
  }

  for (const [label, call] of attempts) {
    try {
      const text = await call();
      if (text) return [text, label];
    } catch {
      // провайдер недоступен — пробуем следующего
    }
  }
  return null;
}

// --- Генерация картинок (бесплатный Pollinations, ключ не нужен) -------------
// Собирает промпт для картинки строго по теме поста. Тему даём первому, чтобы
// она доминировала; при наличии текста поста добавляем короткий смысловой
// ориентир, чтобы картинка была именно про этот пост, а не «в общем».
function imagePrompt(topic: string, contentType: string, text?: string): string {
  const style = contentType === "product"
    ? "professional product photo, clean bright background, studio lighting, high detail, centered"
    : "bright modern illustration, high quality, detailed";
  let subject = topic.trim();
  if (text) {
    // Берём первое осмысленное предложение текста как уточнение сюжета.
    const firstSentence = text.replace(/\s+/g, " ").split(/(?<=[.!?])\s/)[0] || "";
    const clean = firstSentence.replace(/[«»"'#*_]/g, "").trim().slice(0, 140);
    if (clean.length >= 12 && clean.length <= 140) subject = `${topic}. ${clean}`;
  }
  return `Main subject: ${subject}. ${style}, single clear scene about the topic, no watermark, no text, no letters`;
}

// Генерирует картинку по тексту и сохраняет её в хранилище. Возвращает байты,
// mime и публичный URL — либо null, если генератор недоступен (не роняем запрос).
// Картинки через Agnes AI (официальный API, OpenAI-совместимый).
// Возвращает байты изображения либо null. Бросает исключение при ошибке сети/лимита.
async function agnesImageBytes(key: string, prompt: string, width: number, height: number): Promise<Uint8Array | null> {
  const ratio = width === height ? "1:1" : height > width ? "2:3" : "3:2";
  const resp = await fetch(AGNES_BASE + "/images/generations", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": "Bearer " + key },
    body: JSON.stringify({
      model: AGNES_IMAGE_MODEL,
      prompt,
      size: "1K",
      ratio,
      extra_body: { response_format: "url" },
    }),
    signal: AbortSignal.timeout(120000),
  });
  if (!resp.ok) throw new Error("HTTP " + resp.status);
  const data: any = await resp.json().catch(() => null);
  const item = data && data.data && data.data[0];
  if (!item) return null;
  if (item.b64_json) return b64urlDecode(String(item.b64_json));
  if (item.url) {
    const img = await fetch(String(item.url), { signal: AbortSignal.timeout(60000) });
    if (!img.ok) return null;
    return new Uint8Array(await img.arrayBuffer());
  }
  return null;
}

// --- Низкоуровневые генераторы картинок (возвращают байты) -------------------
// Cloudflare Workers AI (FLUX) — бесплатный дневной лимит, обычно без знака.
async function cfImageBytes(prompt: string): Promise<Uint8Array | null> {
  if (!(CF_ACCOUNT && CF_TOKEN)) return null;
  const resp = await fetch(
    "https://api.cloudflare.com/client/v4/accounts/" + CF_ACCOUNT + "/ai/run/@cf/black-forest-labs/flux-1-schnell",
    {
      method: "POST",
      headers: { "Authorization": "Bearer " + CF_TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: prompt, steps: 4 }),
      signal: AbortSignal.timeout(90000),
    },
  );
  if (!resp.ok) return null;
  const data: any = await resp.json().catch(() => null);
  const b64 = data && data.result && data.result.image;
  if (!b64) return null;
  const bytes = b64urlDecode(b64);
  return bytes.length > 1024 ? bytes : null;
}

// Pollinations: с ключом IMAGE_API_KEY — без водяного знака, иначе без ключа.
async function pollinationsImageBytes(prompt: string, width: number, height: number): Promise<Uint8Array | null> {
  const seed = Math.floor(Math.random() * 1000000000);
  const q = "?width=" + width + "&height=" + height + "&seed=" + seed;
  const encoded = encodeURIComponent(prompt);
  const urls: string[] = [];
  // С ключом Pollen картинка без водяного знака и с более высоким лимитом.
  if (IMAGE_KEY) {
    urls.push("https://gen.pollinations.ai/image/" + encoded + q + "&nologo=true&model=z-image-turbo&key=" + encodeURIComponent(IMAGE_KEY));
  }
  // Бесплатный вариант: без nologo, с ним сервер отвечает 402.
  urls.push("https://image.pollinations.ai/prompt/" + encoded + q);
  for (const url of urls) {
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(90000) });
      if (!resp.ok) continue;
      const bytes = new Uint8Array(await resp.arrayBuffer());
      if (bytes.length >= 1024) return bytes;
    } catch {
      // пробуем следующий источник
    }
  }
  return null;
}

// Складывает байты в хранилище и возвращает публичный URL (или null).
async function saveImageUrl(bytes: Uint8Array | null): Promise<string | null> {
  if (bytes && bytes.length > 1024) return await savePhoto(bytes, "image/jpeg");
  return null;
}

async function generateImageBytes(
  prompt: string,
  width = 1024,
  height = 1024,
): Promise<{ bytes: Uint8Array; mime: string; url: string } | null> {
  // 0) Agnes AI — основной провайдер картинок (официальный API). Спит без ключа.
  //    Ключей может быть несколько: перебираем по порядку.
  for (const key of AGNES_KEYS) {
    try {
      const bytes = await agnesImageBytes(key, prompt, width, height);
      if (bytes && bytes.length > 1024) {
        const stored = await savePhoto(bytes, "image/jpeg");
        return { bytes, mime: "image/jpeg", url: stored };
      }
    } catch {
      // ключ не сработал — пробуем следующий, затем Cloudflare и Pollinations
    }
  }

  // 1) Cloudflare Workers AI (FLUX).
  try {
    const bytes = await cfImageBytes(prompt);
    if (bytes && bytes.length > 1024) {
      return { bytes, mime: "image/jpeg", url: await savePhoto(bytes, "image/jpeg") };
    }
  } catch {
    // CF недоступен — пробуем Pollinations ниже
  }

  // 2) Pollinations.
  try {
    const bytes = await pollinationsImageBytes(prompt, width, height);
    if (bytes && bytes.length > 1024) {
      return { bytes, mime: "image/jpeg", url: await savePhoto(bytes, "image/jpeg") };
    }
  } catch {
    // ничего не осталось
  }
  return null;
}

async function generateImage(prompt: string, width = 1024, height = 1024): Promise<string | null> {
  const res = await generateImageBytes(prompt, width, height);
  return res ? res.url : null;
}

// --- Парная генерация: текст + картинка ОДНИМ провайдером -------------------
// И текст, и картинку создаёт один и тот же провайдер (один ключ Agnes), затем
// при неудаче — следующий ключ, затем Cloudflare и Pollinations. Так модели не
// смешиваются, а картинка строится по смыслу только что написанного текста.
// Если ни одна пара не дала картинку, но текст получился — возвращаем текст без
// картинки. Используется и в кабинете, и в автопостинге каналов.
type GenPair = {
  label: string;
  text: () => Promise<string>;
  image: (text: string) => Promise<string | null>;
};

// Общее ядро парной генерации. Если wantImage = false, картинки не создаются —
// только текст (не тратим лишние попытки у провайдеров).
async function generatePaired(
  pairs: GenPair[],
  fallbackPrompt: string,
  wantImage = true,
  temperature = 0.8,
): Promise<{ text: string; model: string; imageUrl: string | null }> {
  const errors: string[] = [];
  let firstText = "";
  let firstModel = "";
  for (const p of pairs) {
    let text = "";
    try {
      text = await p.text();
    } catch (e) {
      errors.push(p.label + ": " + (e instanceof Error ? e.message : String(e)));
      continue;
    }
    if (!text) {
      errors.push(p.label + ": пустой текст");
      continue;
    }
    // Картинка не нужна — сразу отдаём текст первого ответившего провайдера.
    if (!wantImage) return { text, model: p.label, imageUrl: null };
    if (!firstText) { firstText = text; firstModel = p.label; }
    let url: string | null = null;
    try {
      url = await p.image(text);
    } catch {
      url = null;
    }
    if (url) return { text, model: p.label, imageUrl: url };
    errors.push(p.label + ": не удалось создать картинку");
  }

  // Текст получился, а картинку ни один провайдер не дал — отдаём текст.
  if (firstText) return { text: firstText, model: firstModel, imageUrl: null };

  // Последний рубеж по тексту: прочие бесплатные резервы (DeepSeek/Groq/Gemini/…).
  try {
    const [t, m] = await llmComplete(fallbackPrompt, temperature);
    if (t) return { text: t, model: m, imageUrl: null };
  } catch (e) {
    errors.push("резервы: " + (e instanceof Error ? e.message : String(e)));
  }

  throw new Error("Все бесплатные AI-провайдеры недоступны (" + errors.join("; ") + ")");
}

// Провайдеры пары «текст + картинка» в заданном владельцем порядке: Agnes по
// ключам, затем Cloudflare, затем Pollinations. imagePromptText строит промпт
// картинки уже по готовому тексту — так картинка соответствует смыслу поста.
function buildGenPairs(
  textPrompt: string,
  imagePromptText: (text: string) => string,
  temperature: number,
): GenPair[] {
  const pairs: GenPair[] = [];

  // 1) Agnes — по ключам; текст и картинка строго одним ключом.
  AGNES_KEYS.forEach((key, i) => {
    const label = "agnes" + (AGNES_KEYS.length > 1 ? "-" + (i + 1) : "") + ":" + AGNES_TEXT_MODEL;
    pairs.push({
      label,
      text: () => compatChat(AGNES_BASE, key, AGNES_TEXT_MODEL, textPrompt, temperature, 4096, 40000),
      image: async (t) => saveImageUrl(await agnesImageBytes(key, imagePromptText(t), 1024, 1024)),
    });
  });

  // 2) Cloudflare — текст и картинка (FLUX) с одного аккаунта.
  if (CF_ACCOUNT && CF_TOKEN) {
    pairs.push({
      label: "cloudflare:" + CF_MODEL,
      text: () => compatChat("https://api.cloudflare.com/client/v4/accounts/" + CF_ACCOUNT + "/ai/v1", CF_TOKEN, CF_MODEL, textPrompt, temperature, 2048, 30000),
      image: async (t) => saveImageUrl(await cfImageBytes(imagePromptText(t))),
    });
  }

  // 3) Pollinations — текст и картинка без ключа, последний рубеж.
  pairs.push({
    label: "pollinations:openai",
    text: () => compatChat("https://text.pollinations.ai/openai", "", "openai", textPrompt, temperature, 2048, 40000),
    image: async (t) => saveImageUrl(await pollinationsImageBytes(imagePromptText(t), 1024, 1024)),
  });

  return pairs;
}

async function generateTextAndImage(
  topic: string,
  contentType: string,
  tone: string,
  language: string,
  imagePromptOverride = "",
): Promise<{ text: string; model: string; imageUrl: string | null }> {
  const variant = Math.floor(Math.random() * 1000);
  const textPrompt = buildPrompt(topic, contentType, tone, language, variant);
  const override = imagePromptOverride.trim();
  // Если человек задал промт в «генераторе картинок» — рисуем по нему, а если нет —
  // строим картинку по теме и смыслу готового поста.
  const imagePromptText = override
    ? () => override
    : (t: string) => imagePrompt(topic, contentType, t);
  const pairs = buildGenPairs(textPrompt, imagePromptText, 0.8);
  return await generatePaired(pairs, textPrompt, true, 0.8);
}

// Парная генерация для автопостинга канала: текст по промпту канала и, если
// уместно, картинка тем же провайдером/ключом — по смыслу готового поста.
async function generateChannelPost(
  textPrompt: string,
  wantImage: boolean,
  imagePromptText: (text: string) => string,
): Promise<{ text: string; model: string; imageUrl: string | null }> {
  const pairs = buildGenPairs(textPrompt, imagePromptText, 0.9);
  return await generatePaired(pairs, textPrompt, wantImage, 0.9);
}

// --- Supabase Storage (media) -------------------------------------------------------
async function storageUpload(path: string, bytes: Uint8Array, contentType: string): Promise<string> {
  const resp = await fetch(`${SUPABASE_URL}/storage/v1/object/media/${path}`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${SERVICE_ROLE}`,
      "Content-Type": contentType,
      "x-upsert": "true",
      "cache-control": "3600",
    },
    body: bytes,
  });
  if (!resp.ok) {
    throw new Error(`Не удалось сохранить файл в хранилище (${resp.status}).`);
  }
  return `${SUPABASE_URL}/storage/v1/object/public/media/${path}`;
}

// --- Telegram ---------------------------------------------------------------
class TelegramError extends Error {}

async function tgApi(token: string, method: string, payload: Record<string, unknown> = {}): Promise<any> {
  if (!token) throw new TelegramError("Не задан токен бота.");
  const resp = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload || {}),
  });
  const data = await resp.json().catch(() => null);
  if (!data || !data.ok) {
    throw new TelegramError(`Telegram: ${data?.description || `ошибка ${resp.status}`}`);
  }
  return data.result;
}

async function tgCall(method: string, payload: Record<string, unknown>): Promise<any> {
  if (!TELEGRAM_BOT_TOKEN) throw new TelegramError("Бот сервиса не настроен.");
  return await tgApi(TELEGRAM_BOT_TOKEN, method, payload);
}

function normChannel(name: string): string {
  let s = (name || "").trim();
  if (s.startsWith("https://t.me/")) s = s.slice("https://t.me/".length);
  if (s.startsWith("@")) s = s.slice(1);
  return s.split("/")[0].trim();
}

// --- Instagram Graph API (Instagram API with Instagram Login) ---------------
const IG_BASE = "https://graph.instagram.com";
const IG_VERSION = "v23.0";
const IG_MEDIA_WAIT_TRIES = 15;
const IG_MEDIA_WAIT_STEP = 2000;

class InstagramError extends Error {}

async function igRequest(
  method: string,
  url: string,
  opts: { params?: Record<string, string>; data?: Record<string, string>; body?: unknown; headers?: Record<string, string> } = {},
): Promise<any> {
  const u = new URL(url);
  if (opts.params) for (const [k, v] of Object.entries(opts.params)) u.searchParams.set(k, v);
  const headers: Record<string, string> = { ...(opts.headers || {}) };
  let body: BodyInit | undefined;
  if (opts.data) {
    body = new URLSearchParams(opts.data);
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers["Content-Type"] = "application/json";
  }
  let resp: Response;
  try {
    resp = await fetch(u.toString(), { method, headers, body });
  } catch (e) {
    throw new InstagramError(`Instagram недоступен: ${e}`);
  }
  const text = await resp.text();
  if (resp.status !== 200) {
    let msg = text.slice(0, 200);
    let code: number | undefined;
    try {
      const err = JSON.parse(text).error || {};
      msg = err.message || msg;
      code = err.code;
    } catch { /* not json */ }
    if (code === 190) {
      msg += " Токен истёк — сгенерируйте новый в кабинете Meta и подключите аккаунт заново.";
    }
    throw new InstagramError(`Instagram: ${msg}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new InstagramError("Instagram вернул нечитаемый ответ");
  }
}

async function igExchangeToken(shortToken: string, clientSecret: string): Promise<[string, number]> {
  const data = await igRequest("GET", `${IG_BASE}/access_token`, {
    params: { grant_type: "ig_exchange_token", client_secret: clientSecret, access_token: shortToken },
  });
  return [data.access_token || "", parseInt(data.expires_in || "0", 10) || 0];
}

async function igRefreshToken(longToken: string): Promise<[string, number]> {
  const data = await igRequest("GET", `${IG_BASE}/refresh_access_token`, {
    params: { grant_type: "ig_refresh_token", access_token: longToken },
  });
  return [data.access_token || "", parseInt(data.expires_in || "0", 10) || 0];
}

async function igGetProfile(token: string): Promise<{ user_id: string; username: string }> {
  const data = await igRequest("GET", `${IG_BASE}/${IG_VERSION}/me`, {
    params: { fields: "user_id,username", access_token: token },
  });
  return { user_id: String(data.user_id || ""), username: (data.username || "").trim() };
}

async function igCreateMedia(token: string, igUserId: string, imageUrl: string, caption: string): Promise<string> {
  const data = await igRequest("POST", `${IG_BASE}/${IG_VERSION}/${igUserId}/media`, {
    data: { image_url: imageUrl, caption: caption.slice(0, 2200), access_token: token },
  });
  return data.id || "";
}

async function igMediaStatus(token: string, mediaId: string): Promise<string> {
  const data = await igRequest("GET", `${IG_BASE}/${IG_VERSION}/${mediaId}`, {
    params: { fields: "status_code", access_token: token },
  });
  return String(data.status_code || "").toUpperCase();
}

async function igPublishMedia(token: string, igUserId: string, creationId: string): Promise<string> {
  const data = await igRequest("POST", `${IG_BASE}/${IG_VERSION}/${igUserId}/media_publish`, {
    data: { creation_id: creationId, access_token: token },
  });
  return data.id || "";
}

async function igPublishImage(token: string, igUserId: string, imageUrl: string, caption: string): Promise<string> {
  const creationId = await igCreateMedia(token, igUserId, imageUrl, caption);
  for (let i = 0; i < IG_MEDIA_WAIT_TRIES; i++) {
    const status = await igMediaStatus(token, creationId);
    if (status === "FINISHED") return await igPublishMedia(token, igUserId, creationId);
    if (status === "ERROR" || status === "EXPIRED") {
      throw new InstagramError(`Instagram не принял картинку (${status}).`);
    }
    await new Promise((r) => setTimeout(r, IG_MEDIA_WAIT_STEP));
  }
  throw new InstagramError("Instagram слишком долго обрабатывал картинку — попробуем в следующий запуск.");
}

async function igSendMessage(token: string, igUserId: string, recipientId: string, text: string): Promise<any> {
  return await igRequest("POST", `${IG_BASE}/${IG_VERSION}/${igUserId}/messages`, {
    headers: { Authorization: `Bearer ${token}` },
    body: { recipient: { id: recipientId }, message: { text: text.slice(0, 1000) } },
  });
}

async function igConfigureAppWebhook(appId: string, appSecret: string, callbackUrl: string, verifyToken: string): Promise<any> {
  return await igRequest("POST", `https://graph.facebook.com/${IG_VERSION}/${appId}/subscriptions`, {
    params: { access_token: `${appId}|${appSecret}` },
    data: { object: "instagram", callback_url: callbackUrl, fields: "messages", verify_token: verifyToken },
  });
}

// --- Карточки Instagram (satori -> resvg -> UPNG -> JPEG) -------------------
const CARD_SIZE = 1080;
const CARD_PADDING = 96;
const PALETTES: Array<[number[], number[]]> = [
  [[79, 70, 229], [30, 27, 75]],
  [[139, 92, 246], [76, 29, 149]],
  [[14, 165, 233], [12, 74, 110]],
  [[16, 185, 129], [6, 78, 59]],
  [[244, 63, 94], [136, 19, 55]],
];

function rgb(c: number[]): string {
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

let resvgReady = false;
async function ensureResvg(): Promise<void> {
  if (resvgReady) return;
  const wasm = await fetch("https://cdn.jsdelivr.net/npm/@resvg/resvg-wasm@2.6.2/index_bg.wasm");
  if (!wasm.ok) throw new Error(`Не удалось загрузить движок картинок (${wasm.status}).`);
  await initWasm(await wasm.arrayBuffer());
  resvgReady = true;
}

let fontCache: { regular: ArrayBuffer; bold: ArrayBuffer } | null = null;
async function loadCardFonts(): Promise<{ regular: ArrayBuffer; bold: ArrayBuffer }> {
  if (fontCache) return fontCache;
  const [a, b] = await Promise.all([
    fetch("https://cdn.jsdelivr.net/npm/dejavu-fonts-ttf@2.37.3/ttf/DejaVuSans.ttf"),
    fetch("https://cdn.jsdelivr.net/npm/dejavu-fonts-ttf@2.37.3/ttf/DejaVuSans-Bold.ttf"),
  ]);
  if (!a.ok || !b.ok) throw new Error("Не удалось загрузить шрифты для картинок.");
  fontCache = { regular: await a.arrayBuffer(), bold: await b.arrayBuffer() };
  return fontCache;
}

function cardTeaser(text: string, limit = 200): string {
  const lines = (text || "").split("\n").map((ln) => ln.trim()).filter((ln) => ln && !ln.startsWith("#"));
  const cleaned = lines.join(" ");
  if (cleaned.length <= limit) return cleaned;
  const cut = cleaned.slice(0, limit).replace(/\s+\S*$/, "").replace(/[ ,.!?:;—-]+$/, "");
  return cut + "…";
}

async function makeCardJpeg(title: string, postText: string, footer = "AI Контент"): Promise<Uint8Array> {
  await ensureResvg();
  const fonts = await loadCardFonts();
  const seed = Array.from(title || "x").reduce((acc, ch) => acc + ch.codePointAt(0)!, 0);
  const [top, bottom] = PALETTES[seed % PALETTES.length];

  const circles = [
    { top: -120, right: -120, size: 460, alpha: 0.10 },
    { bottom: -200, left: -150, size: 600, alpha: 0.08 },
    { top: 820, right: 200, size: 180, alpha: 0.09 },
  ].map((c) => ({
    type: "div",
    props: {
      style: {
        position: "absolute",
        ...(("top" in c) ? { top: c.top } : {}),
        ...(("bottom" in c) ? { bottom: c.bottom } : {}),
        ...(("right" in c) ? { right: c.right } : {}),
        ...(("left" in c) ? { left: c.left } : {}),
        width: c.size,
        height: c.size,
        borderRadius: c.size / 2,
        border: `3px solid rgba(255,255,255,${c.alpha})`,
        display: "flex",
      },
    },
  }));

  const element = {
    type: "div",
    props: {
      style: {
        display: "flex",
        flexDirection: "column",
        width: CARD_SIZE,
        height: CARD_SIZE,
        backgroundImage: `linear-gradient(180deg, ${rgb(top)} 0%, ${rgb(bottom)} 100%)`,
        padding: CARD_PADDING,
        fontFamily: "DejaVu",
        position: "relative",
      },
      children: [
        ...circles,
        {
          type: "div",
          props: {
            style: {
              display: "flex",
              fontSize: 88,
              fontWeight: 700,
              color: "#f5f5fa",
              lineHeight: 1.22,
              maxHeight: 330,
              overflow: "hidden",
            },
            children: (title || "").trim(),
          },
        },
        {
          type: "div",
          props: {
            style: {
              display: "flex",
              width: 120,
              height: 10,
              backgroundColor: "#ffffff",
              borderRadius: 5,
              marginTop: 26,
              marginBottom: 44,
            },
          },
        },
        {
          type: "div",
          props: {
            style: {
              display: "flex",
              fontSize: 46,
              color: "#f5f5fa",
              lineHeight: 1.26,
              maxHeight: 470,
              overflow: "hidden",
            },
            children: cardTeaser(postText),
          },
        },
        {
          type: "div",
          props: {
            style: { display: "flex", marginTop: "auto", fontSize: 34, color: "#d2d2e4" },
            children: footer,
          },
        },
      ],
    },
  };

  const svg = await satori(element as any, {
    width: CARD_SIZE,
    height: CARD_SIZE,
    fonts: [
      { name: "DejaVu", data: fonts.regular, weight: 400, style: "normal" },
      { name: "DejaVu", data: fonts.bold, weight: 700, style: "normal" },
    ],
  });
  const png = new Resvg(svg, { fitTo: { mode: "width", value: CARD_SIZE } }).render().asPng();
  const img = UPNG.decode(png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength) as ArrayBuffer);
  const rgba = UPNG.toRGBA8(img)[0];
  const out = jpeg.encode({ data: new Uint8Array(rgba), width: img.width, height: img.height }, 90);
  return out.data as Uint8Array;
}

// ============================================================================
// Маркетплейсы: логика
// ============================================================================
const MARKETPLACES: Record<string, { name: string; persona: string; description: string; characters: string; keywords: string }> = {
  wb: {
    name: "Wildberries",
    persona: "Ты — специалист по карточкам товаров Wildberries с опытом 10 лет.",
    description: "продающее описание 500–800 символов, без указания цены",
    characters: "6–10 шт.",
    keywords: "10–15 поисковых слов через запятую",
  },
  ozon: {
    name: "Ozon",
    persona: "Ты — специалист по карточкам товаров Ozon с опытом 10 лет.",
    description: "продающее описание 500–1000 символов с выгодами для покупателя, без указания цены",
    characters: "6–10 шт.",
    keywords: "10–15 поисковых слов через запятую",
  },
  aliexpress: {
    name: "AliExpress",
    persona: "Ты — специалист по карточкам товаров AliExpress с опытом 10 лет.",
    description: "простое продающее описание 300–600 символов короткими фразами, без указания цены",
    characters: "6–10 шт.",
    keywords: "10–15 поисковых слов через запятую: русские и 3–5 английских",
  },
  yamarket: {
    name: "Яндекс Маркет",
    persona: "Ты — специалист по карточкам товаров Яндекс Маркета с опытом 10 лет.",
    description: "фактическое описание 500–800 символов: факты и преимущества без воды, без указания цены",
    characters: "8–12 шт.",
    keywords: "10–15 поисковых слов через запятую",
  },
};

class MarketplaceError extends Error {}

const STOP_WORDS = new Set(["и", "в", "для", "на", "с", "из", "по", "от", "без", "the", "a"]);

function mpWords(text: string): Set<string> {
  const parts = (text || "").toLowerCase().split(/[^0-9a-zа-яё]+/).filter(Boolean);
  return new Set(parts.filter((w) => !STOP_WORDS.has(w)));
}

function mpStems(words: Set<string>): Set<string> {
  const out = new Set<string>();
  for (const w of words) {
    if (w.length >= 5) out.add(w.slice(0, 5));
    else if (w.length >= 3) out.add(w);
  }
  return out;
}

function pickCategory(categories: Array<{ id: number; p: string }>, name: string, keywords: string) {
  const stems = mpStems(mpWords(`${name} ${keywords || ""}`));
  let best: { id: number; p: string } | null = null;
  let bestScore = 0;
  for (const cat of categories) {
    let score = 0;
    for (const s of mpStems(mpWords(cat.p || ""))) if (stems.has(s)) score++;
    if (score > bestScore) {
      best = cat;
      bestScore = score;
    }
  }
  return best;
}

function visionPrompt(): string {
  return "Рассмотри фото товара для карточки маркетплейса. Опиши только то, что видно: " +
    "тип товара, материал, цвет, конструкцию, детали и комплектацию. " +
    "Пиши связным текстом, 3–5 предложений, без советов и оценки качества.";
}

// Разные «голоса» описания, чтобы карточки разных товаров не были похожи.
const CARD_VOICES = [
  "деловой и конкретный: факты, выгоды, цифры",
  "живой и тёплый: расскажи о товаре так, будто советуешь другу",
  "экспертный: подчеркни материалы, технологию и качество",
  "динамичный: короткие энергичные фразы, акцент на результате",
  "доверительный: объясни, кому и для каких задач подойдёт товар",
];

function hashStr(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

function cardPrompt(name: string, price: number, visionText: string | null, platform: string): string {
  const mp = MARKETPLACES[platform] || MARKETPLACES.wb;
  const visionLine = visionText ? `- Что видно на фото: ${visionText}\n` : "";
  const voice = CARD_VOICES[hashStr(platform + "|" + name) % CARD_VOICES.length];
  return `${mp.persona}\n` +
    `Стиль описания (соблюдай): ${voice}.\n` +
    `Данные товара:\n- Название: ${name}\n- Цена: ${price} руб.\n` +
    visionLine +
    "Составь карточку товара. Верни СТРОГО один JSON-объект без markdown и пояснений:\n" +
    `{"description": "${mp.description}", ` +
    `"characteristics": [{"name": "название характеристики", "value": "значение"}] — ${mp.characters}, ` +
    `"keywords": "${mp.keywords}"}`;
}

function extractJson(text: string): any {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error("Модель вернула ответ не в формате JSON");
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new Error("Не удалось разобрать карточку из ответа модели");
  }
}

async function savePhoto(bytes: Uint8Array, mime: string): Promise<string> {
  const ext = PHOTO_MIME[mime] || "jpg";
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const name = toHex(digest).slice(0, 24) + "." + ext;
  return await storageUpload(`mp/${name}`, bytes, mime);
}

async function sha1Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", enc.encode(text)));
  return toHex(digest);
}

// ===== Wildberries =====
async function wbGetSubjects(token: string): Promise<string[]> {
  let resp: Response;
  try {
    resp = await fetch(`${WB_CONTENT_API}/content/v2/object/all?lang=ru&limit=1000`, {
      headers: { Authorization: token },
    });
  } catch (e) {
    throw new MarketplaceError(`Wildberries недоступен: ${e}`);
  }
  if (resp.status === 401 || resp.status === 403) {
    throw new MarketplaceError("Токен Wildberries отклонён (проверьте кабинет продавца).");
  }
  if (resp.status !== 200) {
    throw new MarketplaceError(`Wildberries HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  }
  const data = await resp.json().catch(() => ({ data: [] }));
  return (data.data || []).map((d: any) => d.subjectName || "").filter(Boolean);
}

function pickSubject(subjects: string[], name: string, keywords: string): string | null {
  const stems = mpStems(mpWords(`${name} ${keywords || ""}`));
  let best: string | null = null;
  let bestScore = 0;
  for (const subject of subjects) {
    let score = 0;
    for (const s of mpStems(mpWords(subject))) if (stems.has(s)) score++;
    if (score > bestScore) {
      best = subject;
      bestScore = score;
    }
  }
  return best;
}

async function wbPublish(token: string, photoBytes: Uint8Array, mime: string, name: string, card: any): Promise<string> {
  const subjects = await wbGetSubjects(token);
  const subject = pickSubject(subjects, name, card.keywords || "");
  if (!subject) throw new MarketplaceError("Не удалось подобрать категорию товара в Wildberries.");
  const ext = PHOTO_MIME[mime] || "jpg";

  const fd = new FormData();
  fd.append("photo", new Blob([photoBytes], { type: mime }), `item.${ext}`);
  let resp: Response;
  try {
    resp = await fetch(CMP_UPLOAD_URL, { method: "POST", headers: { Authorization: token }, body: fd });
  } catch (e) {
    throw new MarketplaceError(`Не удалось загрузить фото в Wildberries: ${e}`);
  }
  if (resp.status !== 200) {
    throw new MarketplaceError(`Загрузка фото: WB HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  }
  const up = await resp.json().catch(() => null);
  const filename = up?.result?.filename;
  if (!filename) throw new MarketplaceError("Wildberries не вернул имя загруженного фото.");

  const props: Array<{ title: string; value: string }> = [{ title: "Наименование", value: name }];
  for (const char of card.characteristics || []) {
    if (char?.name && char?.value) {
      props.push({ title: String(char.name).slice(0, 100), value: String(char.value).slice(0, 800) });
    }
  }
  props.push({ title: "Описание", value: String(card.description || "").slice(0, 2000) });

  try {
    resp = await fetch(`${WB_CONTENT_API}/content/v2/cards/multifactor`, {
      method: "POST",
      headers: { Authorization: token, "Content-Type": "application/json" },
      body: JSON.stringify({
        cards: [{ subject: { name: subject, props }, variants: [{ title: name }], photos: [{ filename }] }],
      }),
    });
  } catch (e) {
    throw new MarketplaceError(`Не удалось создать карточку: ${e}`);
  }
  if (resp.status !== 200 && resp.status !== 201) {
    throw new MarketplaceError(`Создание карточки: WB HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  }
  return subject;
}

// ===== Ozon =====
function ozonHeaders(clientId: string, apiKey: string): Record<string, string> {
  return { "Client-Id": clientId, "Api-Key": apiKey, "Content-Type": "application/json" };
}

async function ozonValidate(clientId: string, apiKey: string): Promise<void> {
  let resp: Response;
  try {
    resp = await fetch(`${OZON_API}/v3/product/list`, {
      method: "POST",
      headers: ozonHeaders(clientId, apiKey),
      body: JSON.stringify({ filter: {}, limit: 1 }),
    });
  } catch (e) {
    throw new MarketplaceError(`Ozon недоступен: ${e}`);
  }
  if (resp.status === 401 || resp.status === 403) {
    throw new MarketplaceError("Ключи Ozon отклонены (проверьте кабинет продавца).");
  }
  if (resp.status !== 200) {
    throw new MarketplaceError(`Ozon HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  }
}

function flattenCategory(node: any, prefix: string, out: Array<{ id: number; p: string }>): void {
  const title = String(node.category_name || "").trim();
  const path = prefix ? `${prefix} > ${title}` : title;
  const cid = node.description_category_id;
  const children = node.children || [];
  if (cid && !children.length) out.push({ id: cid, p: path });
  for (const child of children) flattenCategory(child, path, out);
}

let ozonTreeCache: { at: number; data: Array<{ id: number; p: string }> } | null = null;
async function ozonLoadCategories(clientId: string, apiKey: string): Promise<Array<{ id: number; p: string }>> {
  if (ozonTreeCache && Date.now() - ozonTreeCache.at < OZON_TREE_TTL) return ozonTreeCache.data;
  let resp: Response;
  try {
    resp = await fetch(`${OZON_API}/v1/description-category/tree`, {
      method: "POST",
      headers: ozonHeaders(clientId, apiKey),
    });
  } catch (e) {
    throw new MarketplaceError(`Не удалось получить категории Ozon: ${e}`);
  }
  if (resp.status !== 200) {
    throw new MarketplaceError(`Категории Ozon: HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  }
  const out: Array<{ id: number; p: string }> = [];
  const body = await resp.json().catch(() => ({ result: [] }));
  for (const node of body.result || []) flattenCategory(node, "", out);
  ozonTreeCache = { at: Date.now(), data: out };
  return out;
}

async function ozonPublish(clientId: string, apiKey: string, photoUrl: string, name: string, price: number, card: any): Promise<string> {
  const categories = await ozonLoadCategories(clientId, apiKey);
  const cat = pickCategory(categories, name, card.keywords || "");
  if (!cat) throw new MarketplaceError("Не удалось подобрать категорию товара в Ozon.");
  const sku = "ac-" + (await sha1Hex(name)).slice(0, 8);
  const item = {
    name,
    offer_id: sku,
    price: String(price),
    vat: "0",
    description_category_id: cat.id,
    attributes: [
      { complex_id: 0, id: 4180, values: [{ value: name }] },
      { complex_id: 0, id: 4190, values: [{ value: String(card.description || "").slice(0, 6000) }] },
    ],
    images: [photoUrl],
  };
  const headers = ozonHeaders(clientId, apiKey);
  let resp: Response;
  try {
    resp = await fetch(`${OZON_API}/v2/product/import`, {
      method: "POST",
      headers,
      body: JSON.stringify({ items: [item] }),
    });
  } catch (e) {
    throw new MarketplaceError(`Не удалось создать карточку в Ozon: ${e}`);
  }
  if (resp.status !== 200 && resp.status !== 201) {
    throw new MarketplaceError(`Создание в Ozon: HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  }
  const body = await resp.json().catch(() => ({ result: {} }));
  const taskId = body?.result?.task_id;
  if (taskId === undefined || taskId === null) return `категория: ${cat.p}`;

  let errors: string[] = [];
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    let info: Response;
    try {
      info = await fetch(`${OZON_API}/v1/product/import/info`, {
        method: "POST",
        headers,
        body: JSON.stringify({ task_id: taskId }),
      });
    } catch {
      break;
    }
    if (info.status !== 200) break;
    const ib = await info.json().catch(() => ({ result: {} }));
    const items = ib?.result?.items || [];
    if (items.length) {
      errors = items.flatMap((it: any) => (it.errors || []).map((err: any) => String(err.message || err).slice(0, 200)));
      break;
    }
  }
  if (errors.length) throw new MarketplaceError(`Ozon: ${errors.slice(0, 2).join("; ")}`);
  return `категория: ${cat.p}`;
}

// ===== Яндекс Маркет =====
function ymHeaders(token: string): Record<string, string> {
  return { Authorization: `OAuth ${token}`, "Content-Type": "application/json", Accept: "application/json" };
}

async function yamarketValidate(token: string): Promise<number> {
  let resp: Response;
  try {
    resp = await fetch(`${YM_API}/v2/campaigns`, { headers: ymHeaders(token) });
  } catch (e) {
    throw new MarketplaceError(`Яндекс Маркет недоступен: ${e}`);
  }
  if (resp.status === 401 || resp.status === 403) {
    throw new MarketplaceError("Токен Яндекс Маркета отклонён (проверьте кабинет магазина).");
  }
  if (resp.status !== 200) {
    throw new MarketplaceError(`Яндекс Маркет HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  }
  const body = await resp.json().catch(() => ({ campaigns: [] }));
  const campaigns = body.campaigns || [];
  if (!campaigns.length) {
    throw new MarketplaceError("У этого токена нет ни одного магазина — проверьте кабинет Яндекс Маркета.");
  }
  return campaigns[0].id;
}

async function yamarketPublish(token: string, campaignId: number, photoUrl: string, name: string, price: number, card: any): Promise<string> {
  const headers = ymHeaders(token);
  const sku = "ac-" + (await sha1Hex(name)).slice(0, 8);
  const cardBody = {
    cards: [{
      offer: { shopSku: sku, name, description: String(card.description || "").slice(0, 6000) },
      media: [{ type: "PHOTO", url: photoUrl }],
    }],
  };
  let resp: Response;
  try {
    resp = await fetch(`${YM_API}/v2/campaigns/${campaignId}/offer-cards`, {
      method: "PUT",
      headers,
      body: JSON.stringify(cardBody),
    });
  } catch (e) {
    throw new MarketplaceError(`Не удалось создать карточку в Маркете: ${e}`);
  }
  if (resp.status !== 200 && resp.status !== 201 && resp.status !== 204) {
    throw new MarketplaceError(`Создание в Маркете: HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  }
  let priceResp: Response | null;
  try {
    priceResp = await fetch(`${YM_API}/v2/campaigns/${campaignId}/offer-prices`, {
      method: "POST",
      headers,
      body: JSON.stringify({ offers: [{ shopSku: sku, price: { value: String(price), currencyId: "RUR" } }] }),
    });
  } catch {
    priceResp = null;
  }
  if (priceResp && priceResp.status !== 200 && priceResp.status !== 201 && priceResp.status !== 204) {
    throw new MarketplaceError(`Карточка создана, но цена не обновилась: HTTP ${priceResp.status}: ${(await priceResp.text()).slice(0, 200)}`);
  }
  return `артикул: ${sku}`;
}

// ===== AliExpress (протокол TOP) =====
function aliSign(params: Record<string, string>, secret: string): string {
  const keys = Object.keys(params).sort();
  let src = secret;
  for (const k of keys) src += k + params[k];
  src += secret;
  return md5(src).toUpperCase();
}

async function aliCall(
  appKey: string,
  appSecret: string,
  accessToken: string,
  method: string,
  apiParams: Record<string, unknown> = {},
  file: { name: string; bytes: Uint8Array; mime: string } | null = null,
): Promise<any> {
  const params: Record<string, string> = {
    method,
    app_key: appKey,
    session: accessToken,
    timestamp: String(Date.now()),
    format: "JSON",
    v: "2.0",
    sign_method: "md5",
  };
  for (const [k, v] of Object.entries(apiParams)) params[k] = String(v);
  params["sign"] = aliSign(params, appSecret);

  let body: BodyInit;
  const headers: Record<string, string> = {};
  if (file) {
    const fd = new FormData();
    for (const [k, v] of Object.entries(params)) fd.append(k, v);
    fd.append("image", new Blob([file.bytes], { type: file.mime }), file.name);
    body = fd;
  } else {
    body = new URLSearchParams(params);
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  }
  let resp: Response;
  try {
    resp = await fetch(ALIEXPRESS_GATEWAY, { method: "POST", headers, body });
  } catch (e) {
    throw new MarketplaceError(`AliExpress недоступен: ${e}`);
  }
  const text = await resp.text();
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    throw new MarketplaceError(`AliExpress: неожиданный ответ HTTP ${resp.status}: ${text.slice(0, 200)}`);
  }
  if (data && typeof data === "object" && data.error_response) {
    const err = data.error_response || {};
    const msg = ["msg", "sub_msg"].map((k) => (err[k] ? String(err[k]) : "")).filter(Boolean).join(" ").trim();
    throw new MarketplaceError(`AliExpress отклонил запрос: ${(msg || text).slice(0, 220)}`);
  }
  return data;
}

function aliFind(obj: any, keys: string[]): any {
  if (obj && typeof obj === "object") {
    if (Array.isArray(obj)) {
      for (const item of obj) {
        const found = aliFind(item, keys);
        if (found !== undefined && found !== null) return found;
      }
    } else {
      for (const [k, v] of Object.entries(obj)) {
        if (keys.includes(k) && v !== null && v !== "" && !(Array.isArray(v) && !v.length) &&
          !(typeof v === "object" && !Array.isArray(v) && !Object.keys(v).length)) {
          return v;
        }
      }
      for (const v of Object.values(obj)) {
        const found = aliFind(v, keys);
        if (found !== undefined && found !== null) return found;
      }
    }
  }
  return null;
}

async function aliValidate(appKey: string, appSecret: string, accessToken: string): Promise<void> {
  await aliCall(appKey, appSecret, accessToken, "aliexpress.category.recommendfun.get", { title: "test" });
}

async function aliUploadPhoto(appKey: string, appSecret: string, accessToken: string, bytes: Uint8Array, mime: string): Promise<string> {
  const ext = PHOTO_MIME[mime] || "jpg";
  const data = await aliCall(appKey, appSecret, accessToken, "aliexpress.photobank.image.upload", {}, {
    name: `item.${ext}`,
    bytes,
    mime,
  });
  const url = aliFind(data, ["url", "image_url", "image_full_path", "full_image_url"]);
  if (typeof url !== "string" || !url.startsWith("http")) {
    throw new MarketplaceError("AliExpress не вернул адрес загруженного фото.");
  }
  return url;
}

async function aliPickCategory(appKey: string, appSecret: string, accessToken: string, name: string): Promise<any> {
  const data = await aliCall(appKey, appSecret, accessToken, "aliexpress.category.recommendfun.get", { title: name.slice(0, 50) });
  const cats = aliFind(data, ["result_list", "category_list", "categories", "list"]);
  if (!Array.isArray(cats) || !cats.length) {
    throw new MarketplaceError("Не удалось подобрать категорию товара в AliExpress.");
  }
  const catId = aliFind(cats[0], ["category_id", "cat_id", "id"]);
  if (!catId) throw new MarketplaceError("Не удалось подобрать категорию товара в AliExpress.");
  return catId;
}

async function aliPublish(creds: any, bytes: Uint8Array, mime: string, name: string, price: number, card: any): Promise<string> {
  const appKey = creds.app_key, appSecret = creds.app_secret, token = creds.access_token;
  const imageUrl = await aliUploadPhoto(appKey, appSecret, token, bytes, mime);
  const catId = await aliPickCategory(appKey, appSecret, token, name);
  const keywords = (card.keywords || "").split(",").map((w: string) => w.trim()).filter(Boolean).slice(0, 3).join(", ");
  const product = {
    subject: name.slice(0, 128),
    image_urls: [imageUrl],
    product_units: [{ price: String(price), sku_id: "default" }],
    keyword_product: keywords.slice(0, 128),
    description: String(card.description || "").slice(0, 3000),
  };
  const data = await aliCall(appKey, appSecret, token, "aliexpress.solution.open.product.publish", {
    product: JSON.stringify(product),
    cat_id: String(catId),
  });
  const productId = aliFind(data, ["product_id", "productId"]);
  return productId ? `ID товара: ${productId}` : "отправлена в AliExpress";
}

// ============================================================================
// Маршруты
// ============================================================================
type Ctx = { req: Request; method: string; path: string };
type Handler = (ctx: Ctx, m: RegExpMatchArray) => Promise<Response> | Response;

const routes: Array<{ method: string; re: RegExp; fn: Handler }> = [];
const route = (method: string, re: RegExp, fn: Handler) => routes.push({ method, re, fn });

// --- Служебные ---
route("GET", /^\/api\/health$/, () => json({ status: "ok" }));
// TEMP diag: which providers answer and what error they give.
route("GET", /^\/api\/diag$/, async () => {
  const out: any[] = [];
  const probe = async (label: string, fn: () => Promise<string>) => {
    const t0 = Date.now();
    try {
      const t = await fn();
      out.push({ label, ok: true, ms: Date.now() - t0, sample: t.slice(0, 30) });
    } catch (e) {
      out.push({ label, ok: false, ms: Date.now() - t0, err: (e as Error)?.message });
    }
  };
  if (AGNES_KEYS.length) {
    for (let i = 0; i < AGNES_KEYS.length; i++) {
      const label = AGNES_KEYS.length > 1 ? "agnes-" + (i + 1) : "agnes";
      await probe(label, () => compatChat(AGNES_BASE, AGNES_KEYS[i], AGNES_TEXT_MODEL, "Say OK", 0.1, 16, 30000));
    }
  } else {
    out.push({ label: "agnes", ok: false, ms: 0, err: "ключ не задан" });
  }
  await probe("deepseek", () => compatChat(DEEPSEEK_BASE, DEEPSEEK_KEY, DEEPSEEK_MODEL, "Say OK", 0.1, 16, 30000));
  await probe("groq", () => compatChat("https://api.groq.com/openai/v1", GROQ_API_KEY, GROQ_TEXT_MODEL, "Say OK", 0.1, 16, 20000));
  await probe("gemini", () => geminiChat("Say OK", 0.1, 16));
  await probe("pollinations", () => compatChat("https://text.pollinations.ai/openai", "", "openai", "Say OK", 0.1, 16, 30000));
  try {
    const cfResp = await fetch("https://api.cloudflare.com/client/v4/accounts/" + CF_ACCOUNT + "/ai/v1/chat/completions", { method: "POST", headers: { "Content-Type": "application/json", "Authorization": "Bearer " + CF_TOKEN }, body: JSON.stringify({ model: CF_MODEL, messages: [{ role: "user", content: "Say OK" }], max_tokens: 10 }), signal: AbortSignal.timeout(30000) });
    const cfTxt = await cfResp.text();
    out.push({ label: "cloudflare-raw", ok: cfResp.ok, ms: 0, sample: cfTxt.slice(0, 300) });
  } catch (e) { out.push({ label: "cloudflare-raw", ok: false, ms: 0, err: (e as Error)?.message }); }
  try {
    const imgResp = await fetch("https://api.cloudflare.com/client/v4/accounts/" + CF_ACCOUNT + "/ai/run/@cf/black-forest-labs/flux-1-schnell", { method: "POST", headers: { "Content-Type": "application/json", "Authorization": "Bearer " + CF_TOKEN }, body: JSON.stringify({ prompt: "a small red apple on a white table", steps: 4 }), signal: AbortSignal.timeout(60000) });
    const imgTxt = await imgResp.text();
    let imgBytes = 0;
    try { const j = JSON.parse(imgTxt); if (j && j.result && j.result.image) imgBytes = b64urlDecode(j.result.image).length; } catch (_) { /* ignore */ }
    out.push({ label: "cloudflare-image", ok: imgResp.ok && imgBytes > 1024, bytes: imgBytes, sample: imgTxt.slice(0, 60) });
  } catch (e) { out.push({ label: "cloudflare-image", ok: false, bytes: 0, err: (e as Error)?.message }); }
  try {
    // Проверка запасного распознавания ровно тем же кодом, что и в бою: cfVision.
    const onePx = b64urlDecode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==");
    const vText = await cfVision("What color is this image? Answer in one word.", onePx);
    out.push({ label: "cloudflare-vision", ok: !!vText, ms: 0, sample: vText.slice(0, 120) });
  } catch (e) { out.push({ label: "cloudflare-vision", ok: false, ms: 0, err: (e as Error)?.message }); }
  if (AGNES_KEYS.length) {
    // Основной провайдер распознавания — тем же кодом, что и в бою: compatVision(Agnes).
    try {
      const onePx = b64urlDecode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==");
      const vText = await compatVision(AGNES_BASE, AGNES_KEY, AGNES_VISION_MODEL, "What color is this image? Answer in one word.", "image/png", bytesToBase64(onePx), 60000);
      out.push({ label: "agnes-vision", ok: !!vText, ms: 0, sample: vText.slice(0, 120) });
    } catch (e) { out.push({ label: "agnes-vision", ok: false, ms: 0, err: (e as Error)?.message }); }
    // Основной провайдер картинок — тем же кодом, что и в бою: agnesImageBytes.
    try {
      const imgBytes = await agnesImageBytes(AGNES_KEY, "a small red apple on a white table", 512, 512);
      out.push({ label: "agnes-image", ok: !!imgBytes && imgBytes.length > 1024, bytes: imgBytes ? imgBytes.length : 0, ms: 0 });
    } catch (e) { out.push({ label: "agnes-image", ok: false, bytes: 0, ms: 0, err: (e as Error)?.message }); }
  }
  await probe("compat", () => compatChat(LLM_BASE, LLM_KEY, LLM_MODEL, "Say OK", 0.1, 16, 30000));
  // Проверка терминала Т-Банка: CheckOrder по несуществующему заказу ничего не
  // создаёт и не меняет, но подтверждает, что терминал активен и пара
  // TerminalKey/Password верна. Коды: 202 — терминал заблокирован,
  // 204 — неверная подпись (не тот пароль), иной код — терминал отвечает штатно.
  if (TBANK_ENABLED) {
    try {
      const st = await tbankCall("CheckOrder", { TerminalKey: TBANK_TERMINAL_KEY, OrderId: "diagnostic-probe" });
      const code = st && String(st.ErrorCode || "");
      out.push({
        label: "tbank",
        ok: !!(st && (st.Success || (code && code !== "202" && code !== "204"))),
        errorCode: code || null,
        message: (st && st.Message) || null,
        sample: JSON.stringify(st).slice(0, 160),
      });
    } catch (e) {
      out.push({ label: "tbank", ok: false, err: (e as Error)?.message });
    }
  } else {
    out.push({ label: "tbank", ok: false, err: "терминал не настроен" });
  }
  return json({ agnesKeyLen: AGNES_KEY.length, agnesKeyCount: AGNES_KEYS.length, agnesTextModel: AGNES_TEXT_MODEL, agnesVisionModel: AGNES_VISION_MODEL, agnesImageModel: AGNES_IMAGE_MODEL, deepseekKeyLen: DEEPSEEK_KEY.length, deepseekModel: DEEPSEEK_MODEL, groqKeyLen: GROQ_API_KEY.length, groqModel: GROQ_TEXT_MODEL, geminiKeyLen: GEMINI_API_KEY.length, cfAccLen: CF_ACCOUNT.length, cfTokLen: CF_TOKEN.length, cfTokHead: CF_TOKEN.slice(0,5), cfModel: CF_MODEL, cfVisionModel: CF_VISION_MODEL, tbankEnabled: TBANK_ENABLED, tbankTerminal: TBANK_TERMINAL_KEY ? TBANK_TERMINAL_KEY.slice(0, 6) + "…" : "", tbankApiUrl: TBANK_API_URL, tbankCustomClient: typeof (Deno as any).createHttpClient === "function", siteUrl: SITE_URL, probes: out });
});
route("GET", /^\/$/, () => json({ service: "AI Content API (Supabase Edge Functions)", status: "ok" }));

// --- Auth ---
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

// --- Отправка писем ---------------------------------------------------------
// Поддерживаются несколько провайдеров: выбирается тот, для которого задан ключ.
// Порядок: Unisender Go (РФ) → Brevo → Resend. Ключи хранятся только в секретах.
const UNISENDER_API_KEY = (Deno.env.get("UNISENDER_API_KEY") || "").trim();
const BREVO_API_KEY = (Deno.env.get("BREVO_API_KEY") || "").trim();
const RESEND_API_KEY = (Deno.env.get("RESEND_API_KEY") || "").trim();
const MAILJET_API_KEY = (Deno.env.get("MAILJET_API_KEY") || "").trim();
const MAILJET_SECRET_KEY = (Deno.env.get("MAILJET_SECRET_KEY") || "").trim();
const SMTP2GO_API_KEY = (Deno.env.get("SMTP2GO_API_KEY") || "").trim();
const DASHAMAIL_API_KEY = (Deno.env.get("DASHAMAIL_API_KEY") || "").trim();
const MAIL_FROM = (Deno.env.get("MAIL_FROM") || "").trim();

// --- Свой SMTP-клиент -------------------------------------------------------
// Отправляем письма напрямую через почтовый ящик владельца сайта.
// Сторонние сервисы рассылок не нужны: только хост, логин и пароль приложения.
const SMTP_HOST = (Deno.env.get("SMTP_HOST") || "").trim();
const SMTP_PORT = parseInt(Deno.env.get("SMTP_PORT") || "465", 10);
const SMTP_USER = (Deno.env.get("SMTP_USER") || "").trim();
const SMTP_PASS = (Deno.env.get("SMTP_PASS") || "").trim();
const SMTP_FROM_NAME = (Deno.env.get("SMTP_FROM_NAME") || "AI Контент").trim();
const SMTP_ENABLED = !!(SMTP_HOST && SMTP_USER && SMTP_PASS);

const MAIL_ENABLED = !!(
  SMTP_ENABLED || UNISENDER_API_KEY || BREVO_API_KEY || RESEND_API_KEY ||
  (MAILJET_API_KEY && MAILJET_SECRET_KEY) || SMTP2GO_API_KEY || DASHAMAIL_API_KEY
);

const te = new TextEncoder();

// Минимальный SMTP-клиент: implicit TLS (порт 465), EHLO, AUTH LOGIN, DATA.
class SmtpSession {
  #conn: Deno.TlsConn;
  #reader: ReadableStreamDefaultReader<Uint8Array>;
  #dec = new TextDecoder();
  #buffer = "";

  constructor(conn: Deno.TlsConn) {
    this.#conn = conn;
    this.#reader = conn.readable.getReader();
  }

  static async connect(host: string, port: number): Promise<SmtpSession> {
    const conn = await Deno.connectTls({ hostname: host, port });
    return new SmtpSession(conn);
  }

  async #write(s: string): Promise<void> {
    await this.#conn.write(te.encode(s));
  }

  async #readReply(): Promise<{ code: number; text: string }> {
    const lines: string[] = [];
    for (;;) {
      let idx = -1;
      while ((idx = this.#buffer.indexOf("\r\n")) === -1) {
        const { value, done } = await this.#reader.read();
        if (done) throw new Error("SMTP: соединение закрыто сервером");
        if (value) this.#buffer += this.#dec.decode(value, { stream: true });
      }
      const line = this.#buffer.slice(0, idx);
      this.#buffer = this.#buffer.slice(idx + 2);
      lines.push(line);
      // «250-текст» — ответ продолжается, «250 текст» — последняя строка.
      if (line.length >= 4 && line[3] === "-") continue;
      const code = parseInt(line.slice(0, 3), 10) || 0;
      return { code, text: lines.join("\n") };
    }
  }

  async cmd(line: string, expect: number): Promise<{ code: number; text: string }> {
    await this.#write(line + "\r\n");
    const r = await this.#readReply();
    if (Math.floor(r.code / 100) !== expect) {
      throw new Error(`SMTP ${r.code}: ${r.text.slice(0, 300)}`);
    }
    return r;
  }

  // Приветствие сервера приходит сразу после подключения.
  async greet(): Promise<void> {
    const r = await this.#readReply();
    if (Math.floor(r.code / 100) !== 2) {
      throw new Error(`SMTP ${r.code}: ${r.text.slice(0, 300)}`);
    }
  }

  async ehlo(host: string): Promise<void> {
    await this.cmd("EHLO " + host, 2);
  }

  async authLogin(user: string, pass: string): Promise<void> {
    await this.cmd("AUTH LOGIN", 3);
    await this.cmd(btoa(user), 3);
    await this.cmd(btoa(pass), 2);
  }

  async data(raw: string): Promise<void> {
    await this.cmd("DATA", 3);
    // Точка в начале строки экранируется удвоением (RFC 5321).
    const safe = raw.replace(/\r\n\./g, "\r\n..");
    await this.#write(safe + "\r\n.\r\n");
    const r = await this.#readReply();
    if (Math.floor(r.code / 100) !== 2) {
      throw new Error(`SMTP ${r.code}: ${r.text.slice(0, 300)}`);
    }
  }

  close(): void {
    try { this.#conn.close(); } catch (_e) { /* уже закрыто */ }
  }
}

// Кодирует строку в base64 с переносом по 76 символов (для тела письма).
function b64Wrap(s: string): string {
  return btoa(unescape(encodeURIComponent(s))).replace(/(.{76})/g, "$1\r\n");
}

// Собирает MIME-письмо: текст + HTML альтернативой.
function buildMime(fromName: string, fromEmail: string, to: string, subject: string, html: string, text: string): string {
  const boundary = "ac-" + crypto.randomUUID().replace(/-/g, "");
  const domain = fromEmail.split("@")[1] || "ai-kontet.ru";
  const head = [
    `From: =?UTF-8?B?${btoa(unescape(encodeURIComponent(fromName)))}?= <${fromEmail}>`,
    `To: <${to}>`,
    `Subject: =?UTF-8?B?${btoa(unescape(encodeURIComponent(subject)))}?=`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ].join("\r\n");
  const part = (type: string, body: string) =>
    `--${boundary}\r\nContent-Type: ${type}; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64Wrap(body)}`;
  return [head, "", part("text/plain", text), part("text/html", html), `--${boundary}--`, ""].join("\r\n");
}

async function sendViaSmtp(to: string, subject: string, html: string, text: string): Promise<boolean> {
  let session: SmtpSession | null = null;
  try {
    session = await SmtpSession.connect(SMTP_HOST, SMTP_PORT);
    await session.greet();
    await session.ehlo("ai-kontet.ru");
    await session.authLogin(SMTP_USER, SMTP_PASS);
    await session.cmd(`MAIL FROM:<${SMTP_USER}>`, 2);
    await session.cmd(`RCPT TO:<${to}>`, 2);
    await session.data(buildMime(SMTP_FROM_NAME, SMTP_USER, to, subject, html, text));
    await session.cmd("QUIT", 2);
    return true;
  } catch (_e) {
    return false;
  } finally {
    if (session) session.close();
  }
}

// «AI Контент <no-reply@ai-kontet.ru>» → { name, email }
function parseFrom(): { name: string; email: string } {
  const raw = MAIL_FROM || "AI Контент <no-reply@ai-kontet.ru>";
  const m = raw.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  if (m) return { name: (m[1] || "AI Контент").trim(), email: m[2].trim() };
  return { name: "AI Контент", email: raw.trim() };
}

async function sendViaUnisender(to: string, subject: string, html: string, text: string): Promise<boolean> {
  const from = parseFrom();
  const r = await fetch("https://go1.unisender.ru/ru/transactional/api/v1/email/send.json", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-API-KEY": UNISENDER_API_KEY },
    body: JSON.stringify({
      message: {
        recipients: [{ email: to }],
        body: { html, plaintext: text },
        subject,
        from_email: from.email,
        from_name: from.name,
        track_links: 0,
        track_read: 0,
      },
    }),
  });
  if (!r.ok) return false;
  const d = await r.json().catch(() => ({}));
  return d && !d.failed && !d.error;
}

async function sendViaBrevo(to: string, subject: string, html: string, text: string): Promise<boolean> {
  const from = parseFrom();
  const r = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": BREVO_API_KEY, "Content-Type": "application/json", "accept": "application/json" },
    body: JSON.stringify({
      sender: { email: from.email, name: from.name },
      to: [{ email: to }],
      subject,
      htmlContent: html,
      textContent: text,
    }),
  });
  return r.ok;
}

async function sendViaResend(to: string, subject: string, html: string, text: string): Promise<boolean> {
  const from = parseFrom();
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: `${from.name} <${from.email}>`, to: [to], subject, html, text }),
  });
  return r.ok;
}

async function sendViaMailjet(to: string, subject: string, html: string, text: string): Promise<boolean> {
  const from = parseFrom();
  const auth = btoa(`${MAILJET_API_KEY}:${MAILJET_SECRET_KEY}`);
  const r = await fetch("https://api.mailjet.com/v3.1/send", {
    method: "POST",
    headers: { "Authorization": `Basic ${auth}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      Messages: [{
        From: { Email: from.email, Name: from.name },
        To: [{ Email: to }],
        Subject: subject,
        TextPart: text,
        HTMLPart: html,
      }],
    }),
  });
  if (!r.ok) return false;
  const d = await r.json().catch(() => ({}));
  const st = d && d.Messages && d.Messages[0] && d.Messages[0].Status;
  return st === "success";
}

async function sendViaSmtp2go(to: string, subject: string, html: string, text: string): Promise<boolean> {
  const from = parseFrom();
  const r = await fetch("https://api.smtp2go.com/v3/email/send", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      api_key: SMTP2GO_API_KEY,
      to: [to],
      sender: `${from.name} <${from.email}>`,
      subject,
      text_body: text,
      html_body: html,
    }),
  });
  if (!r.ok) return false;
  const d = await r.json().catch(() => ({}));
  return !!(d && d.data && Number(d.data.succeeded) > 0);
}

async function sendViaDashamail(to: string, subject: string, html: string, text: string): Promise<boolean> {
  const from = parseFrom();
  const r = await fetch("https://api.dashamail.com/v2/transactional/messages", {
    method: "POST",
    headers: { "Authorization": `Bearer ${DASHAMAIL_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      to,
      from_email: from.email,
      from_name: from.name,
      subject,
      message: html,
      plain_text: text,
      campaign_id: "password-reset",
      headers: { "X-Dashamail-Unsub-Ignore": "1" },
    }),
  });
  if (!r.ok) return false;
  const d = await r.json().catch(() => ({}));
  return !!(d && d.response && d.response.msg && Number(d.response.msg.err_code) === 0);
}

async function sendMail(to: string, subject: string, html: string, text: string): Promise<boolean> {
  try {
    if (SMTP_ENABLED) return await sendViaSmtp(to, subject, html, text);
    if (UNISENDER_API_KEY) return await sendViaUnisender(to, subject, html, text);
    if (BREVO_API_KEY) return await sendViaBrevo(to, subject, html, text);
    if (DASHAMAIL_API_KEY) return await sendViaDashamail(to, subject, html, text);
    if (MAILJET_API_KEY && MAILJET_SECRET_KEY) return await sendViaMailjet(to, subject, html, text);
    if (SMTP2GO_API_KEY) return await sendViaSmtp2go(to, subject, html, text);
    if (RESEND_API_KEY) return await sendViaResend(to, subject, html, text);
    return false;
  } catch (_e) {
    return false;
  }
}

// Временный пароль: без похожих символов (0/O, 1/l/I), чтобы его было легко
// переписать из письма вручную.
const PWD_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
function randomPassword(len = 12): string {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < len; i++) out += PWD_ALPHABET[bytes[i] % PWD_ALPHABET.length];
  return out;
}
const AVATAR_RE = /^data:image\/(png|jpe?g|webp);base64,[A-Za-z0-9+/=]+$/;

route("POST", /^\/api\/auth\/register$/, async (ctx) => {
  const body = await ctx.req.json().catch(() => ({}));
  const email = String(body.email || "").trim().toLowerCase();
  const password = String(body.password || "");
  if (!EMAIL_RE.test(email)) return fail(422, "Введите корректный email.");
  if (password.length < 8) return fail(422, "Пароль должен содержать минимум 8 символов.");
  if (password.length > 64) return fail(422, "Пароль слишком длинный: максимум 64 символа.");
  const exists = await sql`SELECT id FROM users WHERE email = ${email} LIMIT 1`;
  if (exists.length) return fail(409, "Пользователь с таким email уже зарегистрирован.");

  const uid = uuid();
  const hash = bcrypt.hashSync(password, bcrypt.genSaltSync(10));
  await sql`INSERT INTO users (id, email, password_hash, plan, created_at)
            VALUES (${uid}, ${email}, ${hash}, 'free', ${now()})`;
  return json({
    token: await createToken(uid),
    email,
    plan: "free",
    message: "Аккаунт создан. Доступно 5 бесплатных генераций в неделю.",
  });
});

route("POST", /^\/api\/auth\/login$/, async (ctx) => {
  const body = await ctx.req.json().catch(() => ({}));
  const email = String(body.email || "").trim().toLowerCase();
  const password = String(body.password || "");
  const rows = await sql<UserRow[]>`
    SELECT id, email, password_hash, plan, plan_expires_at, created_at
    FROM users WHERE email = ${email} LIMIT 1`;
  if (!rows.length || !bcrypt.compareSync(password, rows[0].password_hash || "")) {
    return fail(401, "Неверный email или пароль.");
  }
  const user = await ensureActivePlan(rows[0]);
  return json({ token: await createToken(user.id), email: user.email, plan: user.plan });
});

// «Не помню пароль»: генерируем новый временный пароль и отправляем на почту.
// Исходный пароль восстановить нельзя — в базе только bcrypt-хэш.
route("POST", /^\/api\/auth\/forgot-password$/, async (ctx) => {
  const body = await ctx.req.json().catch(() => ({}));
  const email = String(body.email || "").trim().toLowerCase();
  if (!EMAIL_RE.test(email)) return fail(422, "Введите корректный email.");
  if (!MAIL_ENABLED) {
    return fail(503, "Отправка писем пока не настроена. Напишите нам: savolovins@gmail.com");
  }
  const rows = await sql<{ id: string; pwd_reset_at: Date | null }[]>`
    SELECT id, pwd_reset_at FROM users WHERE email = ${email} LIMIT 1`;
  if (rows.length) {
    // Антиспам: не чаще одного письма в минуту на аккаунт.
    const last = rows[0].pwd_reset_at ? new Date(rows[0].pwd_reset_at).getTime() : 0;
    if (Date.now() - last < 60_000) {
      return fail(429, "Письмо уже отправлено. Подождите минуту и проверьте почту.");
    }
    const temp = randomPassword(12);
    const hash = bcrypt.hashSync(temp, bcrypt.genSaltSync(10));
    await sql`UPDATE users SET password_hash = ${hash}, pwd_reset_at = ${now()} WHERE id = ${rows[0].id}`;
    const text = [
      "Здравствуйте!",
      "",
      "Вы запросили восстановление пароля на сайте AI Контент (https://ai-kontet.ru).",
      "",
      "Ваш новый пароль: " + temp,
      "",
      "Войдите с ним на сайте: https://ai-kontet.ru/?login=1",
      "После входа рекомендуем сменить пароль на свой.",
      "",
      "Если вы не запрашивали восстановление — просто проигнорируйте письмо:",
      "прежний пароль останется действующим до следующего запроса.",
      "",
      "— AI Контент, ai-kontet.ru. Поддержка: savolovins@gmail.com",
    ].join("\n");
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.6;color:#0f172a">
      <p>Здравствуйте!</p>
      <p>Вы запросили восстановление пароля на сайте <b>AI Контент</b> (ai-kontet.ru).</p>
      <p>Ваш новый пароль:</p>
      <p style="font-size:22px;font-weight:bold;letter-spacing:2px;padding:12px 16px;background:#eef2ff;border-radius:10px;display:inline-block">${temp}</p>
      <p><a href="https://ai-kontet.ru/?login=1">Войти на сайте</a>. После входа рекомендуем сменить пароль на свой.</p>
      <p style="color:#64748b;font-size:13px">Если вы не запрашивали восстановление — просто проигнорируйте письмо: прежний пароль останется действующим до следующего запроса.</p>
      <p style="color:#64748b;font-size:13px">— AI Контент, ai-kontet.ru. Поддержка: savolovins@gmail.com</p>
    </div>`;
    const sent = await sendMail(email, "Новый пароль — AI Контент", html, text);
    if (!sent) return fail(502, "Не удалось отправить письмо. Напишите нам: savolovins@gmail.com");
  }
  // Ответ одинаковый и для несуществующего адреса — чтобы нельзя было
  // проверить, зарегистрирован ли человек на сайте.
  return json({
    status: "ok",
    message: "Если такой email зарегистрирован, письмо с новым паролем уже отправлено. Проверьте также папку «Спам».",
  });
});

route("GET", /^\/api\/auth\/me$/, async (ctx) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  let plan = user.plan;
  let planExpires = user.plan_expires_at;
  if (plan === "free") {
    // Страховка: если платёж уже прошёл, а возврат/webhook не сработали — активируем.
    await syncPendingPayments(user.id);
    const u2 = await sql<{ plan: string; plan_expires_at: Date | null }[]>`
      SELECT plan, plan_expires_at FROM users WHERE id = ${user.id} LIMIT 1`;
    if (u2.length) { plan = u2[0].plan; planExpires = u2[0].plan_expires_at; }
  }
  return json({
    id: user.id,
    email: user.email,
    plan,
    plan_expires_at: iso(planExpires),
  });
});

route("GET", /^\/api\/auth\/profile$/, async (ctx) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  const rows = await sql<{ name: string | null; avatar: string | null }[]>`
    SELECT name, avatar FROM users WHERE id = ${user.id} LIMIT 1`;
  return json({
    email: user.email,
    name: rows.length ? rows[0].name : null,
    avatar: rows.length ? rows[0].avatar : null,
  });
});

route("PATCH", /^\/api\/auth\/profile$/, async (ctx) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  const body = await ctx.req.json().catch(() => ({}));
  const rows = await sql<{ name: string | null; avatar: string | null }[]>`
    SELECT name, avatar FROM users WHERE id = ${user.id} LIMIT 1`;
  let name = rows.length ? rows[0].name : null;
  let avatar = rows.length ? rows[0].avatar : null;

  if (body.name !== undefined && body.name !== null) {
    name = String(body.name).trim() || null;
  }
  if (body.avatar !== undefined && body.avatar !== null) {
    avatar = String(body.avatar) || null;
    if (avatar) {
      if (avatar.length > 500_000) return fail(422, "Файл аватара слишком большой. Выберите изображение поменьше.");
      if (!AVATAR_RE.test(avatar)) return fail(422, "Аватар должен быть изображением PNG, JPEG или WebP.");
    }
  }
  await sql`UPDATE users SET name = ${name}, avatar = ${avatar} WHERE id = ${user.id}`;
  return json({ email: user.email, name, avatar, message: "Профиль сохранён." });
});

// --- Лимиты и история ---
route("GET", /^\/api\/usage$/, async (ctx) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  const used = await usedThisWeek(user.id);
  const limit = weeklyLimit(user.plan);
  const totalRows = await sql<{ n: number }[]>`
    SELECT COUNT(*)::int AS n FROM generations WHERE user_id = ${user.id}`;
  return json({
    plan: user.plan,
    plan_expires_at: iso(user.plan_expires_at),
    used_week: used,
    limit,
    remaining: Math.max(limit - used, 0),
    total_generated: totalRows.length ? Number(totalRows[0].n) : 0,
  });
});

route("GET", /^\/api\/history$/, async (ctx) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  const url = new URL(ctx.req.url);
  let limit = parseInt(url.searchParams.get("limit") || "20", 10);
  if (!Number.isFinite(limit) || limit < 1) limit = 20;
  if (limit > 50) limit = 50;
  const rows = await sql<
    { id: string; topic: string; content_type: string; result: string; model: string | null; image_url: string | null; created_at: Date | null }[]
  >`SELECT id, topic, content_type, result, model, image_url, created_at FROM generations
    WHERE user_id = ${user.id} ORDER BY created_at DESC LIMIT ${limit}`;
  return json({
    items: rows.map((r) => ({
      id: r.id,
      topic: r.topic,
      content_type: r.content_type,
      result: r.result,
      model: r.model,
      image_url: r.image_url,
      created_at: iso(r.created_at),
    })),
  });
});

// --- Генерация ---
route("POST", /^\/api\/generate$/, async (ctx) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  const body = await ctx.req.json().catch(() => ({}));
  const topic = String(body.topic || "").trim();
  const contentType = String(body.content_type || "post");
  const tone = String(body.tone || "дружелюбный");
  const language = String(body.language || "ru");
  // Необязательный промт картинки из «генератора картинок». Если задан — картинку
  // к посту рисуем по нему; если нет — по теме и смыслу поста.
  const imagePromptOverride = String(body.image_prompt || "").trim().slice(0, 1000);
  if (topic.length < 3) return fail(422, "Опишите тему подробнее: минимум 3 символа.");
  if (!["post", "article", "product"].includes(contentType)) {
    return fail(422, "Неизвестный тип контента. Доступно: post, article, product.");
  }

  const limit = weeklyLimit(user.plan);
  let used = await usedThisWeek(user.id);
  if (used >= limit) {
    return fail(429,
      `Достигнут недельный лимит: ${used} из ${limit} генераций. Лимит обновится в понедельник 00:00 UTC` +
      (user.plan === "free" ? " — или оформите тариф PRO или PRO+." : "."));
  }

  const waitSec = await aiRateWait(user.id);
  if (waitSec > 0) {
    return fail(429, `Слишком часто: подождите ${waitSec} сек. и попробуйте снова.`);
  }

  let text: string, model: string, imageUrl: string | null;
  try {
    const gen = await generateTextAndImage(topic, contentType, tone, language, imagePromptOverride);
    text = gen.text;
    model = gen.model;
    imageUrl = gen.imageUrl;
  } catch (e) {
    return fail(502, `Сервис генерации временно недоступен, попробуйте ещё раз через минуту. (${e})`);
  }

  const gid = uuid();
  await sql`INSERT INTO generations (id, user_id, topic, content_type, tone, language, result, model, image_url, created_at)
            VALUES (${gid}, ${user.id}, ${topic}, ${contentType}, ${tone}, ${language}, ${text}, ${model}, ${imageUrl}, ${now()})`;
  used += 1;
  return json({
    id: gid,
    content: text,
    model,
    image_url: imageUrl,
    used_week: used,
    limit,
    remaining: Math.max(limit - used, 0),
  });
});

// --- AI: генерация картинки по промту (свой бесплатный аналог TalePix) -------
// Тот же движок, что для карточек: Cloudflare FLUX с резервом Pollinations.
const IMAGE_SIZES: Record<string, [number, number]> = {
  square: [1024, 1024],
  portrait: [832, 1216],
  landscape: [1216, 832],
};

route("POST", /^\/api\/image$/, async (ctx) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  const body = await ctx.req.json().catch(() => ({}));
  const prompt = String(body.prompt || "").trim();
  if (prompt.length < 3) return fail(422, "Опишите картинку: минимум 3 символа.");
  if (prompt.length > 1000) return fail(422, "Описание слишком длинное: максимум 1000 символов.");
  const [w, h] = IMAGE_SIZES[String(body.aspect || "square")] || IMAGE_SIZES.square;

  const limit = weeklyLimit(user.plan);
  const used = await usedThisWeek(user.id);
  if (used >= limit) {
    return fail(429,
      `Достигнут недельный лимит: ${used} из ${limit} генераций. Лимит обновится в понедельник 00:00 UTC` +
      (user.plan === "free" ? " — или оформите тариф PRO или PRO+." : "."));
  }

  const waitSec = await aiRateWait(user.id);
  if (waitSec > 0) {
    return fail(429, `Слишком часто: подождите ${waitSec} сек. и попробуйте снова.`);
  }

  const res = await generateImageBytes(prompt, w, h);
  if (!res) return fail(502, "Не удалось создать изображение. Попробуйте ещё раз через минуту.");

  const gid = uuid();
  await sql`INSERT INTO generations (id, user_id, topic, content_type, tone, language, result, model, image_url, created_at)
            VALUES (${gid}, ${user.id}, ${prompt}, 'image', null, 'ru', ${""}, ${"image:flux"}, ${res.url}, ${now()})`;
  const usedAfter = used + 1;
  return json({
    id: gid,
    image_url: res.url,
    used_week: usedAfter,
    limit,
    remaining: Math.max(limit - usedAfter, 0),
  });
});

// --- Оплата (тестовый режим, как и в Python-backend) ---
route("POST", /^\/api\/subscribe$/, async (ctx) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  const body = await ctx.req.json().catch(() => ({}));
  const plan = String(body.plan || "pro");
  if (!["pro", "pro_plus"].includes(plan)) return fail(422, "Доступны тарифы 'pro' и 'pro_plus'.");
  const price = plan === "pro" ? PRO_PRICE_RUB : PRO_PLUS_PRICE_RUB;
  const limit = plan === "pro" ? LIMITS.pro : LIMITS.pro_plus;
  const started = now();
  const expires = new Date(started.getTime() + PRO_PERIOD_DAYS * 86400_000);
  const paymentRef = `TEST-${uuid().replace(/-/g, "").slice(0, 8).toUpperCase()}`;
  await sql`INSERT INTO subscriptions (id, user_id, plan, status, amount_rub, payment_ref, started_at, expires_at)
            VALUES (${uuid()}, ${user.id}, ${plan}, 'active', ${price}, ${paymentRef}, ${started}, ${expires})`;
  await sql`UPDATE users SET plan = ${plan}, plan_expires_at = ${expires} WHERE id = ${user.id}`;
  const title = plan === "pro" ? "PRO" : "PRO+";
  return json({
    status: "active",
    plan,
    price_rub: price,
    weekly_limit: limit,
    expires_at: iso(expires),
    payment_ref: paymentRef,
    message: `Тариф ${title} активирован (тестовый режим, деньги не списаны). Лимит: ${limit} генераций в неделю.`,
  });
});

route("GET", /^\/api\/subscription$/, async (ctx) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  const rows = await sql<
    { plan: string; status: string; amount_rub: number | null; payment_ref: string | null; started_at: Date | null; expires_at: Date | null }[]
  >`SELECT plan, status, amount_rub, payment_ref, started_at, expires_at FROM subscriptions
    WHERE user_id = ${user.id} ORDER BY started_at DESC LIMIT 1`;
  const r = rows[0];
  return json({
    current_plan: user.plan,
    plan_expires_at: iso(user.plan_expires_at),
    last_payment: !r ? null : {
      plan: r.plan,
      status: r.status,
      amount_rub: r.amount_rub,
      payment_ref: r.payment_ref,
      started_at: iso(r.started_at),
      expires_at: iso(r.expires_at),
    },
  });
});

// --- Оплата: Т-Банк (Т-Касса, интернет-эквайринг) ---------------------------
// Тестовый терминал задаётся секретами TBANK_TERMINAL_KEY / TBANK_PASSWORD.
// Ключи хранятся только на сервере и никогда не уходят на фронтенд.

async function sha256hex(s: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Подпись Т-Кассы (Token): значения всех параметров (кроме Token, Receipt, DATA
// и вложенных объектов) в алфавитном порядке + пароль, затем SHA-256.
async function tbankToken(params: Record<string, unknown>): Promise<string> {
  const flat: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    if (k === "Token" || k === "Receipt" || k === "DATA") continue;
    if (typeof v === "object") continue;
    flat[k] = String(v);
  }
  flat["Password"] = TBANK_PASSWORD;
  return await sha256hex(Object.keys(flat).sort().map((k) => flat[k]).join(""));
}

async function tbankCall(method: string, params: Record<string, unknown>): Promise<any> {
  const token = await tbankToken(params);
  const client = tbankHttpClient();
  const init: RequestInit & { client?: any } = {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...params, Token: token }),
    signal: AbortSignal.timeout(30000),
  };
  if (client) init.client = client;
  const resp = await fetch(TBANK_API_URL + "/" + method, init as RequestInit);
  return await resp.json().catch(() => null);
}

// Платёж подтверждён? Проверяем статус в ответе Т-Кассы.
function tbankPaid(data: any): boolean {
  const okStat = (s: unknown) => ["CONFIRMED", "AUTHORIZED"].includes(String(s));
  if (!data || !data.Success) return false;
  if (Array.isArray(data.Payments)) return data.Payments.some((p: any) => okStat(p && p.Status));
  return okStat(data.Status);
}

// Активирует подписку по OrderId (после подтверждения платежа).
async function activateByOrderId(orderId: string): Promise<boolean> {
  const rows = await sql<{ id: string; user_id: string; plan: string; status: string }[]>`
    SELECT id, user_id, plan, status FROM subscriptions WHERE payment_ref = ${orderId} LIMIT 1`;
  if (!rows.length) return false;
  const s = rows[0];
  if (s.status === "active") return true;
  const started = now();
  const expires = new Date(started.getTime() + PRO_PERIOD_DAYS * 86400_000);
  await sql`UPDATE subscriptions SET status = 'active', started_at = ${started}, expires_at = ${expires} WHERE id = ${s.id}`;
  await sql`UPDATE users SET plan = ${s.plan}, plan_expires_at = ${expires} WHERE id = ${s.user_id}`;
  return true;
}

// Самовосстановление: перепроверяем «зависшие» (pending) платежи пользователя за
// последние сутки и активируем уже оплаченные. Страховка на случай, если браузер
// не вернулся на SuccessURL, страница не открылась или webhook не настроен.
async function syncPendingPayments(userId: string): Promise<void> {
  if (!TBANK_ENABLED) return;
  try {
    const rows = await sql<{ payment_ref: string }[]>`
      SELECT payment_ref FROM subscriptions
      WHERE user_id = ${userId} AND status = 'pending'
        AND payment_ref IS NOT NULL
        AND started_at > now() - interval '1 day'
      ORDER BY started_at DESC LIMIT 5`;
    for (const r of rows) {
      const st = await tbankCall("CheckOrder", { TerminalKey: TBANK_TERMINAL_KEY, OrderId: r.payment_ref });
      if (tbankPaid(st)) await activateByOrderId(r.payment_ref);
    }
  } catch (_e) { /* не мешаем основному ответу */ }
}

// Создать платёж и получить ссылку на оплату.
route("POST", /^\/api\/pay\/tbank\/init$/, async (ctx) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  if (!TBANK_ENABLED) return fail(503, "Онлайн-оплата пока не подключена. Напишите нам — пришлём ссылку.");
  const body = await ctx.req.json().catch(() => ({}));
  const plan = String(body.plan || "pro");
  if (!["pro", "pro_plus"].includes(plan)) return fail(422, "Доступны тарифы 'pro' и 'pro_plus'.");
  const price = plan === "pro" ? PRO_PRICE_RUB : PRO_PLUS_PRICE_RUB;
  const orderId = "AC-" + uuid().replace(/-/g, "").slice(0, 24);
  await sql`INSERT INTO subscriptions (id, user_id, plan, status, amount_rub, payment_ref, started_at, expires_at)
            VALUES (${uuid()}, ${user.id}, ${plan}, 'pending', ${price}, ${orderId}, ${now()}, ${null})`;
  const title = plan === "pro" ? "PRO" : "PRO+";
  const init = await tbankCall("Init", {
    TerminalKey: TBANK_TERMINAL_KEY,
    Amount: price * 100,
    OrderId: orderId,
    Description: `Подписка AI Контент ${title} на 30 дней`,
    SuccessURL: `${SITE_URL}/pay.html?plan=${plan}&pay=success&order=${orderId}`,
    FailURL: `${SITE_URL}/pay.html?plan=${plan}&pay=fail&order=${orderId}`,
  });
  if (!init || !init.Success || !init.PaymentURL) {
    return fail(502, `Не удалось создать платёж: ${(init && (init.Message || init.Details)) || "нет ответа"}`);
  }
  return json({
    payment_url: init.PaymentURL,
    order_id: orderId,
    plan,
    amount_rub: price,
    test: TBANK_TERMINAL_KEY.toUpperCase().endsWith("DEMO"),
  });
});

// Проверка статуса платежа после возврата с оплаты (по номеру заказа).
route("POST", /^\/api\/pay\/tbank\/check$/, async (ctx) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  if (!TBANK_ENABLED) return fail(503, "Онлайн-оплата пока не подключена.");
  const body = await ctx.req.json().catch(() => ({}));
  const orderId = String(body.order_id || "").trim();
  if (!orderId) return fail(422, "Не указан номер заказа.");
  const own = await sql<{ id: string; plan: string; status: string }[]>`
    SELECT id, plan, status FROM subscriptions WHERE payment_ref = ${orderId} AND user_id = ${user.id} LIMIT 1`;
  if (!own.length) return fail(404, "Платёж не найден.");
  let status = own[0].status;
  if (status !== "active") {
    const st = await tbankCall("CheckOrder", { TerminalKey: TBANK_TERMINAL_KEY, OrderId: orderId });
    if (tbankPaid(st)) {
      await activateByOrderId(orderId);
      status = "active";
    }
  }
  const fresh = await sql<{ status: string; plan: string }[]>`
    SELECT status, plan FROM subscriptions WHERE payment_ref = ${orderId} LIMIT 1`;
  return json({ status: fresh[0]?.status || status, plan: fresh[0]?.plan || own[0].plan });
});

// Уведомление от Т-Кассы о смене статуса платежа (webhook).
route("POST", /^\/api\/pay\/tbank\/notification$/, async (ctx) => {
  const body: any = await ctx.req.json().catch(() => ({}));
  const tokenOk = body && typeof body === "object" && TBANK_ENABLED &&
    (await tbankToken(body)) === body.Token;
  if (!tokenOk) return new Response("BAD TOKEN", { status: 403 });
  const orderId = String(body.OrderId || "");
  if (orderId && tbankPaid(body)) await activateByOrderId(orderId);
  return new Response("OK", { status: 200 });
});

// Страховка серверного уровня: массовый опрос «зависших» платежей по cron.
// Нужна, когда браузер закрыли сразу после оплаты и webhook в кабинете
// Т-Кассы не настроен. Активирует подписку без участия пользователя.
route("POST", /^\/api\/cron\/payments-sync$/, async (ctx) => {
  const secret = ctx.req.headers.get("x-cron-secret") || "";
  if (!CRON_SECRET || secret !== CRON_SECRET) {
    return fail(403, "Недействительный секрет cron-задачи.");
  }
  if (!TBANK_ENABLED) return json({ status: "skipped", reason: "tbank disabled" });
  const rows = await sql<{ payment_ref: string }[]>`
    SELECT DISTINCT payment_ref FROM subscriptions
    WHERE status = 'pending' AND payment_ref IS NOT NULL
      AND started_at > now() - interval '3 days'
    LIMIT 50`;
  let activated = 0, checked = 0;
  for (const r of rows) {
    checked++;
    try {
      const st = await tbankCall("CheckOrder", { TerminalKey: TBANK_TERMINAL_KEY, OrderId: r.payment_ref });
      if (tbankPaid(st) && await activateByOrderId(r.payment_ref)) activated++;
    } catch (_e) { /* один платёж не должен ломать весь проход */ }
  }
  return json({ status: "ok", checked, activated });
});

// --- Админка: управление пользователями и подписками ------------------------
// Доступ есть только у аккаунта из ADMIN_EMAIL (по умолчанию — владелец сайта).
// Секрет ADMIN_EMAIL необязателен: без него работает адрес по умолчанию.
const ADMIN_EMAIL = (Deno.env.get("ADMIN_EMAIL") || "vsvolodin2014@gmail.com").trim().toLowerCase();

async function requireAdmin(req: Request): Promise<{ user?: UserRow; error?: Response }> {
  const user = await currentUser(req);
  if (!user) return { error: fail(401, "Требуется авторизация. Войдите в аккаунт.") };
  if ((user.email || "").toLowerCase() !== ADMIN_EMAIL) {
    return { error: fail(403, "Доступ только для администратора сайта.") };
  }
  return { user };
}

// Сводка: сколько всего пользователей, по тарифам, активные подписки, свежие регистрации.
route("GET", /^\/api\/admin\/overview$/, async (ctx) => {
  const guard = await requireAdmin(ctx.req);
  if (guard.error) return guard.error;
  const start = dayStartUtc();

  const agg = await sql<{ total: number; free: number; pro: number; pro_plus: number }[]>`
    SELECT COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE plan = 'free')::int AS free,
           COUNT(*) FILTER (WHERE plan = 'pro')::int AS pro,
           COUNT(*) FILTER (WHERE plan = 'pro_plus')::int AS pro_plus
    FROM users`;
  const a = agg[0] || { total: 0, free: 0, pro: 0, pro_plus: 0 };

  const newToday = await sql<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM users WHERE created_at >= ${start}`;
  const genToday = await sql<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM generations WHERE created_at >= ${start}`;
  const genAll = await sql<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM generations`;
  const active = await sql<{ n: number }[]>`
    SELECT COUNT(*)::int AS n FROM users
    WHERE plan <> 'free' AND plan_expires_at IS NOT NULL AND plan_expires_at > ${now()}`;
  const recent = await sql<{ id: string; email: string; plan: string; created_at: Date | null }[]>`
    SELECT id, email, plan, created_at FROM users ORDER BY created_at DESC LIMIT 8`;

  return json({
    admin_email: ADMIN_EMAIL,
    users_total: Number(a.total),
    plans: { free: Number(a.free), pro: Number(a.pro), pro_plus: Number(a.pro_plus) },
    active_subscriptions: Number(active[0]?.n || 0),
    new_today: Number(newToday[0]?.n || 0),
    generations_today: Number(genToday[0]?.n || 0),
    generations_total: Number(genAll[0]?.n || 0),
    recent_users: recent.map((r) => ({ id: r.id, email: r.email, plan: r.plan, created_at: iso(r.created_at) })),
  });
});

// Поиск и список пользователей. q — поиск по email, имени или id; plan — фильтр тарифа.
route("GET", /^\/api\/admin\/users$/, async (ctx) => {
  const guard = await requireAdmin(ctx.req);
  if (guard.error) return guard.error;
  const url = new URL(ctx.req.url);
  const q = (url.searchParams.get("q") || "").trim();
  const plan = (url.searchParams.get("plan") || "").trim();
  let limit = parseInt(url.searchParams.get("limit") || "25", 10);
  if (!Number.isFinite(limit) || limit < 1) limit = 25;
  if (limit > 100) limit = 100;
  let offset = parseInt(url.searchParams.get("offset") || "0", 10);
  if (!Number.isFinite(offset) || offset < 0) offset = 0;

  const like = `%${q.toLowerCase()}%`;
  const start = weekStartUtc();
  const rows = await sql<{
    id: string; email: string; name: string | null; plan: string;
    plan_expires_at: Date | null; created_at: Date | null;
    used_week: number; total_generated: number;
  }[]>`
    SELECT u.id, u.email, u.name, u.plan, u.plan_expires_at, u.created_at,
           (SELECT COUNT(*) FROM generations g WHERE g.user_id = u.id AND g.created_at >= ${start})::int AS used_week,
           (SELECT COUNT(*) FROM generations g WHERE g.user_id = u.id)::int AS total_generated
    FROM users u
    WHERE (${q} = '' OR lower(u.email) LIKE ${like} OR lower(COALESCE(u.name, '')) LIKE ${like} OR u.id = ${q})
      AND (${plan} = '' OR u.plan = ${plan})
    ORDER BY u.created_at DESC
    LIMIT ${limit} OFFSET ${offset}`;

  const countRows = await sql<{ n: number }[]>`
    SELECT COUNT(*)::int AS n FROM users u
    WHERE (${q} = '' OR lower(u.email) LIKE ${like} OR lower(COALESCE(u.name, '')) LIKE ${like} OR u.id = ${q})
      AND (${plan} = '' OR u.plan = ${plan})`;

  return json({
    total: Number(countRows[0]?.n || 0),
    limit,
    offset,
    items: rows.map((r) => ({
      id: r.id,
      email: r.email,
      name: r.name,
      plan: r.plan,
      plan_expires_at: iso(r.plan_expires_at),
      created_at: iso(r.created_at),
      used_week: Number(r.used_week),
      total_generated: Number(r.total_generated),
    })),
  });
});

// Карточка одного пользователя: подписки и последние генерации.
route("GET", /^\/api\/admin\/users\/([^/]+)$/, async (ctx, m) => {
  const guard = await requireAdmin(ctx.req);
  if (guard.error) return guard.error;
  const uid = m[1];
  const rows = await sql<UserRow[]>`
    SELECT id, email, password_hash, plan, plan_expires_at, created_at FROM users WHERE id = ${uid} LIMIT 1`;
  if (!rows.length) return fail(404, "Пользователь не найден.");
  const u = rows[0];
  const prof = await sql<{ name: string | null }[]>`SELECT name FROM users WHERE id = ${uid} LIMIT 1`;
  const subs = await sql<{
    plan: string; status: string; payment_ref: string | null; started_at: Date | null; expires_at: Date | null;
  }[]>`SELECT plan, status, payment_ref, started_at, expires_at FROM subscriptions
     WHERE user_id = ${uid} ORDER BY started_at DESC LIMIT 10`;
  const gens = await sql<{ id: string; topic: string; created_at: Date | null }[]>`
    SELECT id, topic, created_at FROM generations
    WHERE user_id = ${uid} ORDER BY created_at DESC LIMIT 10`;

  return json({
    id: u.id,
    email: u.email,
    name: prof[0]?.name ?? null,
    plan: u.plan,
    plan_expires_at: iso(u.plan_expires_at),
    created_at: iso(u.created_at),
    used_week: await usedThisWeek(uid),
    weekly_limit: weeklyLimit(u.plan),
    subscriptions: subs.map((s) => ({
      plan: s.plan, status: s.status, payment_ref: s.payment_ref,
      started_at: iso(s.started_at), expires_at: iso(s.expires_at),
    })),
    generations: gens.map((g) => ({ id: g.id, topic: g.topic, created_at: iso(g.created_at) })),
  });
});

// Выдать подписку: plan = pro/pro_plus/free, days — срок в днях (по умолчанию 30).
// plan=free просто сбрасывает тариф на бесплатный.
route("POST", /^\/api\/admin\/users\/([^/]+)\/grant$/, async (ctx, m) => {
  const guard = await requireAdmin(ctx.req);
  if (guard.error) return guard.error;
  const uid = m[1];
  const body = await ctx.req.json().catch(() => ({}));
  const plan = String(body.plan || "pro").trim();
  if (!["free", "pro", "pro_plus"].includes(plan)) return fail(422, "Доступны тарифы: free, pro, pro_plus.");
  let days = parseInt(body.days, 10);
  if (!Number.isFinite(days) || days < 1) days = PRO_PERIOD_DAYS;
  if (days > 3650) days = 3650;

  const rows = await sql<{ id: string; email: string }[]>`
    SELECT id, email FROM users WHERE id = ${uid} LIMIT 1`;
  if (!rows.length) return fail(404, "Пользователь не найден.");
  const email = rows[0].email;

  if (plan === "free") {
    await sql`UPDATE users SET plan = 'free', plan_expires_at = NULL WHERE id = ${uid}`;
    return json({ id: uid, email, plan: "free", plan_expires_at: null, message: "Подписка отключена — тариф FREE." });
  }

  const started = now();
  const expires = new Date(started.getTime() + days * 86400_000);
  const price = plan === "pro" ? PRO_PRICE_RUB : PRO_PLUS_PRICE_RUB;
  const paymentRef = `ADMIN-${uuid().replace(/-/g, "").slice(0, 8).toUpperCase()}`;
  await sql`INSERT INTO subscriptions (id, user_id, plan, status, amount_rub, payment_ref, started_at, expires_at)
            VALUES (${uuid()}, ${uid}, ${plan}, 'active', 0, ${paymentRef}, ${started}, ${expires})`;
  await sql`UPDATE users SET plan = ${plan}, plan_expires_at = ${expires} WHERE id = ${uid}`;
  const title = plan === "pro" ? "PRO" : "PRO+";
  return json({
    id: uid,
    email,
    plan,
    plan_expires_at: iso(expires),
    weekly_limit: plan === "pro" ? LIMITS.pro : LIMITS.pro_plus,
    payment_ref: paymentRef,
    message: `Выдан тариф ${title} на ${days} дн. (подарок администратора).`,
  });
});

// Сбросить пароль пользователя (для случая «забыл пароль», без почты).
// Новый пароль возвращается администратору и показывается только ему.
route("POST", /^\/api\/admin\/users\/([^/]+)\/reset-password$/, async (ctx, m) => {
  const guard = await requireAdmin(ctx.req);
  if (guard.error) return guard.error;
  const uid = m[1];
  const rows = await sql<{ email: string }[]>`SELECT email FROM users WHERE id = ${uid} LIMIT 1`;
  if (!rows.length) return fail(404, "Пользователь не найден.");
  const temp = randomPassword(12);
  const hash = bcrypt.hashSync(temp, bcrypt.genSaltSync(10));
  await sql`UPDATE users SET password_hash = ${hash}, pwd_reset_at = ${now()} WHERE id = ${uid}`;
  return json({
    id: uid,
    email: rows[0].email,
    password: temp,
    message: "Новый пароль создан. Передайте его пользователю — он вступил в силу сразу.",
  });
});

// Проверка почтовых настроек: отправляет тестовое письмо администратору.
route("POST", /^\/api\/admin\/mail\/test$/, async (ctx) => {
  const guard = await requireAdmin(ctx.req);
  if (guard.error) return guard.error;
  const body = await ctx.req.json().catch(() => ({}));
  const to = String(body.to || (guard.user && guard.user.email) || "").trim();
  if (!EMAIL_RE.test(to)) return fail(422, "Некорректный email получателя.");
  if (!MAIL_ENABLED) return fail(503, "Почта не настроена: не заданы SMTP-данные или ключи сервисов.");
  const ok = await sendMail(
    to,
    "Проверка почты — AI Контент",
    "<p>Это тестовое письмо с сайта <b>ai-kontet.ru</b>.</p><p>Если вы его видите — отправка писем работает.</p>",
    "Это тестовое письмо с сайта ai-kontet.ru. Если вы его видите — отправка писем работает.",
  );
  if (!ok) {
    return fail(502, "Почта не приняла письмо. Проверьте хост, логин и пароль приложения.");
  }
  return json({
    status: "ok",
    to,
    provider: SMTP_ENABLED ? "smtp" : "api",
    message: "Письмо отправлено. Проверьте ящик и папку «Спам».",
  });
});

// Отозвать подписку (сброс на FREE).
route("POST", /^\/api\/admin\/users\/([^/]+)\/revoke$/, async (ctx, m) => {
  const guard = await requireAdmin(ctx.req);
  if (guard.error) return guard.error;
  const uid = m[1];
  const rows = await sql<{ email: string }[]>`SELECT email FROM users WHERE id = ${uid} LIMIT 1`;
  if (!rows.length) return fail(404, "Пользователь не найден.");
  await sql`UPDATE users SET plan = 'free', plan_expires_at = NULL WHERE id = ${uid}`;
  return json({ id: uid, email: rows[0].email, plan: "free", message: "Подписка отключена — тариф FREE." });
});

// --- ВКонтакте (VKontakte) — ядро API ---------------------------------------
// >>> VK-CORE-START
// Самодостаточный блок: обращается только к глобальному fetch и стандартным
// API (URLSearchParams, FormData, Blob), поэтому его можно тестировать изолированно
// (см. tests/vk_autopost_test.ts).
const VK_API = "https://api.vk.com/method";
const VK_VERSION = "5.199";

class VkError extends Error {}

// Приводит адрес сообщества к значению, понятному параметру group_id VK:
// https://vk.com/my_shop -> my_shop, @my_shop -> my_shop, club123 -> 123,
// -123456 -> 123456, 123456 -> 123456.
function normalizeVkGroup(raw: string): string {
  let s = String(raw || "").trim();
  if (!s) return "";
  s = s.replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/^(m\.)?vk\.com\//i, "");
  s = s.split(/[/?#]/)[0];                       // отбрасываем путь и параметры
  s = s.replace(/^@/, "");
  // club123456 -> 123456, но короткое имя publiclab не трогаем.
  s = s.replace(/^(?:club|public|event)(\d+)$/i, "$1");
  if (/^-\d+$/.test(s)) s = s.slice(1);          // -123456 -> 123456
  return s;
}

// Универсальный вызов метода VK. Бросает VkError с человекочитаемым текстом.
async function vkApi(method: string, params: Record<string, unknown>, token: string): Promise<any> {
  if (!token) throw new VkError("Не задан токен ВКонтакте.");
  const form = new URLSearchParams();
  form.set("access_token", token);
  form.set("v", VK_VERSION);
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === "") continue;
    form.set(k, String(v));
  }
  let resp: Response;
  try {
    resp = await fetch(`${VK_API}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
      signal: AbortSignal.timeout(30000),
    });
  } catch (e) {
    throw new VkError(`ВКонтакте недоступен: ${e}`);
  }
  const data: any = await resp.json().catch(() => null);
  if (!data) throw new VkError(`ВКонтакте вернул нечитаемый ответ (код ${resp.status}).`);
  if (data.error) {
    const code = data.error.error_code;
    const msg = data.error.error_msg || `ошибка ${code}`;
    throw new VkError(`ВКонтакте: ${msg}${code ? ` (код ${code})` : ""}`);
  }
  return data.response;
}

// Определяет сообщество по токену. groupHint (адрес или id) необязателен:
// для токена сообщества VK и без него вернёт своё сообщество.
async function vkCommunity(token: string, groupHint?: string): Promise<{ id: string; name: string; screen_name: string }> {
  const gid = normalizeVkGroup(groupHint || "");
  const params: Record<string, unknown> = {};
  if (gid) params.group_id = gid;
  const resp = await vkApi("groups.getById", params, token);
  const group = Array.isArray(resp) ? resp[0] : (resp && resp.groups ? resp.groups[0] : resp);
  if (!group || !group.id) {
    throw new VkError("Не удалось определить сообщество. Проверьте, что это токен сообщества, а не пользователя.");
  }
  return { id: String(group.id), name: String(group.name || ""), screen_name: String(group.screen_name || "") };
}

// Загружает картинку (по публичному URL) в альбом стены сообщества.
// Возвращает строку-вложение вида "photo-123_456" либо null, если не вышло
// (тогда пост уйдёт только текстом — картинка не критична).
async function vkUploadPhoto(token: string, groupId: string, imageUrl: string): Promise<string | null> {
  const up = await vkApi("photos.getWallUploadServer", { group_id: groupId }, token);
  const uploadUrl = up && up.upload_url;
  if (!uploadUrl) return null;

  const imgResp = await fetch(imageUrl, { signal: AbortSignal.timeout(60000) });
  if (!imgResp.ok) return null;
  const buf = new Uint8Array(await imgResp.arrayBuffer());
  if (buf.length < 128) return null;
  const contentType = imgResp.headers.get("content-type") || "image/jpeg";
  const ext = contentType.includes("png") ? "png" : "jpg";

  const form = new FormData();
  form.append("photo", new Blob([buf], { type: contentType }), `photo.${ext}`);
  let upResp: Response;
  try {
    upResp = await fetch(uploadUrl, { method: "POST", body: form, signal: AbortSignal.timeout(60000) });
  } catch {
    return null;
  }
  const upData: any = await upResp.json().catch(() => null);
  if (!upData || !upData.photo || !upData.server || !upData.hash) return null;

  const saved = await vkApi("photos.saveWallPhoto", {
    group_id: groupId,
    server: upData.server,
    photo: upData.photo,
    hash: upData.hash,
  }, token);
  const photo = Array.isArray(saved) ? saved[0] : null;
  if (!photo || !photo.id) return null;
  return `photo${photo.owner_id}_${photo.id}`;
}

// Публикует запись на стене сообщества. ownerId — id со знаком минус (например, "-123456").
async function vkPostToWall(token: string, ownerId: string, message: string, attachment?: string | null): Promise<{ postId: string }> {
  const params: Record<string, unknown> = {
    owner_id: ownerId,
    from_group: 1,
    message,
  };
  if (attachment) params.attachments = attachment;
  const resp = await vkApi("wall.post", params, token);
  if (!resp || !resp.post_id) throw new VkError("ВКонтакте не подтвердил публикацию записи.");
  return { postId: String(resp.post_id) };
}

// --- ВКонтакте: Callback API для ботов-сообществ ----------------------------
// Позволяет принимать сообщения клиентов и отвечать от имени сообщества.

// Строка подтверждения адреса Callback API (со временем меняется — берём свежую).
async function vkConfirmationCode(token: string, groupId: string): Promise<string> {
  const r = await vkApi("groups.getCallbackConfirmationCode", { group_id: groupId }, token);
  return r && r.code ? String(r.code) : "";
}

// Уже подключённые Callback-серверы сообщества.
async function vkCallbackServers(token: string, groupId: string): Promise<{ server_id: number; url: string }[]> {
  const r = await vkApi("groups.getCallbackServers", { group_id: groupId }, token);
  return r && Array.isArray(r.items) ? r.items : [];
}

// Подключает наш адрес как Callback-сервер сообщества и включает событие
// «новое сообщение». Возвращает server_id. Перед добавлением удаляет старый
// сервер с тем же адресом (иначе VK вернёт ошибку лимита/дубликата).
async function vkRegisterCallback(token: string, groupId: string, url: string, secret: string): Promise<string> {
  for (const s of await vkCallbackServers(token, groupId)) {
    if (s.url === url) {
      try { await vkApi("groups.deleteCallbackServer", { group_id: groupId, server_id: s.server_id }, token); }
      catch { /* уже удалён */ }
    }
  }
  const added = await vkApi("groups.addCallbackServer",
    { group_id: groupId, url, title: "AI Контент", secret_key: secret }, token);
  const serverId = added && added.server_id ? String(added.server_id) : "";
  if (!serverId) throw new VkError("ВКонтакте не вернул id Callback-сервера.");
  await vkApi("groups.setCallbackSettings",
    { group_id: groupId, server_id: serverId, api_version: VK_VERSION, message_new: 1 }, token);
  return serverId;
}

// Отключает наш Callback-сервер (при паузе/удалении бота). Сбой не критичен.
async function vkUnregisterCallback(token: string, groupId: string, url: string): Promise<void> {
  try {
    for (const s of await vkCallbackServers(token, groupId)) {
      if (s.url === url) {
        try { await vkApi("groups.deleteCallbackServer", { group_id: groupId, server_id: s.server_id }, token); }
        catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
}

// Отправляет сообщение клиенту от имени сообщества.
// peerId — id диалога (для личных сообщений = id пользователя).
async function vkSendMessage(token: string, peerId: string, message: string, randomId?: number): Promise<void> {
  await vkApi("messages.send", {
    peer_id: peerId,
    message,
    random_id: randomId ?? (Math.floor(Math.random() * 2147483647) + 1),
  }, token);
}

// --- ВКонтакте: OAuth («Войти через ВКонтакте») ------------------------------
// Обмен кода авторизации на токен пользователя (authorization code flow).
// id/secret приложения передаются аргументами (секреты VK_APP_ID / VK_APP_SECRET).
async function vkExchangeCode(
  code: string,
  appId: string,
  appSecret: string,
  redirectUri: string,
): Promise<{ access_token: string; user_id: string; expires_in: number }> {
  const qs = new URLSearchParams({
    client_id: appId,
    client_secret: appSecret,
    redirect_uri: redirectUri,
    code,
  });
  let resp: Response;
  try {
    resp = await fetch("https://oauth.vk.com/access_token?" + qs.toString());
  } catch (e) {
    throw new VkError("ВКонтакте недоступен: " + e);
  }
  const data = await resp.json().catch(() => null);
  if (!data || !data.access_token) {
    const why = data && (data.error_description || data.error)
      ? String(data.error_description || ("код " + data.error))
      : "не удалось войти";
    throw new VkError("ВКонтакте: " + why);
  }
  return {
    access_token: String(data.access_token),
    user_id: String(data.user_id || ""),
    expires_in: Number(data.expires_in || 0),
  };
}

// Сообщества, где пользователь — администратор (для выбора при подключении).
async function vkAdminCommunities(
  token: string,
): Promise<{ id: string; name: string; screen_name: string; photo: string }[]> {
  const r = await vkApi("groups.get", { filter: "admin", extended: 1, fields: "photo_100", count: 100 }, token);
  const items = r && Array.isArray(r.items) ? r.items : [];
  return items.map((g: any) => ({
    id: String(g.id),
    name: String(g.name || ""),
    screen_name: String(g.screen_name || ""),
    photo: String(g.photo_100 || ""),
  }));
}

// Включает у сообщества «Сообщения сообщества» и «Возможности ботов» — так клиенты
// могут написать сообществу, а бот — ответить. Раньше это приходилось включать
// вручную в настройках ВКонтакте; теперь делаем сами при «Запустить».
// Сбой не критичен: возможно, настройки уже включены или у ключа нет права
// «Управление сообществом» — тогда понятная ошибка всплывёт при регистрации
// Callback-сервера ниже.
async function vkSetCommunitySettings(token: string, groupId: string): Promise<void> {
  await vkApi("groups.setSettings", {
    group_id: groupId,
    messages: 1,
    bots_capabilities: 1,
  }, token);
}
// <<< VK-CORE-END

// Ленивая миграция: колонка с id сообщества ВКонтакте. Создаётся один раз при
// первом обращении к каналам; при ошибке (нет прав на DDL) повторяем позже.
let vkColumnsReady: Promise<unknown> | null = null;
function ensureVkColumns(): Promise<unknown> {
  if (!vkColumnsReady) {
    vkColumnsReady = (async () => {
      try {
        await sql`ALTER TABLE channels ADD COLUMN IF NOT EXISTS vk_group_id TEXT`;
      } catch (e) {
        console.error("Не удалось добавить колонку vk_group_id:", e);
        vkColumnsReady = null;
      }
    })();
  }
  return vkColumnsReady;
}

// Ленивая миграция ВК-колонок для ботов: id сообщества и строка подтверждения.
let botVkColumnsReady: Promise<unknown> | null = null;
function ensureBotVkColumns(): Promise<unknown> {
  if (!botVkColumnsReady) {
    botVkColumnsReady = (async () => {
      try {
        await sql`ALTER TABLE bots ADD COLUMN IF NOT EXISTS vk_group_id TEXT`;
        await sql`ALTER TABLE bots ADD COLUMN IF NOT EXISTS vk_confirm_code TEXT`;
      } catch (e) {
        console.error("Не удалось добавить ВК-колонки к bots:", e);
        botVkColumnsReady = null;
      }
    })();
  }
  return botVkColumnsReady;
}

// --- Каналы (Telegram + Instagram + ВКонтакте) ---
const CHANNEL_COLS = `id, title, description, channel_username, tone, interval_hours, active,
  last_post_at, created_at, platform, ig_username, token_expires_at, vk_group_id`;

type ChannelRow = {
  id: string; title: string; description: string; channel_username: string; tone: string;
  interval_hours: number; active: number; last_post_at: Date | null; created_at: Date | null;
  platform: string | null; ig_username: string | null; token_expires_at: Date | null;
  vk_group_id: string | null;
};

function rowToChannel(r: ChannelRow) {
  return {
    id: r.id,
    title: r.title,
    description: r.description,
    channel_username: r.channel_username,
    tone: r.tone,
    interval_hours: r.interval_hours,
    active: !!r.active,
    last_post_at: iso(r.last_post_at),
    created_at: iso(r.created_at),
    platform: r.platform || "telegram",
    ig_username: r.ig_username,
    token_expires_at: iso(r.token_expires_at),
    vk_group_id: r.vk_group_id || null,
  };
}

async function logPost(channelId: string, userId: string, text: string, status: string, error: string | null) {
  await sql`INSERT INTO channel_posts (id, channel_id, user_id, text, status, error, created_at)
            VALUES (${uuid()}, ${channelId}, ${userId}, ${text}, ${status}, ${error}, ${now()})`;
}

route("GET", /^\/api\/channels\/setup$/, async (ctx) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  if (!TELEGRAM_BOT_TOKEN) return json({ ready: false, bot_username: null });
  try {
    const me = await tgCall("getMe", {});
    return json({ ready: true, bot_username: me?.username || null });
  } catch {
    return json({ ready: false, bot_username: null });
  }
});

route("POST", /^\/api\/channels\/instagram$/, async (ctx) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  const body = await ctx.req.json().catch(() => ({}));
  const title = String(body.title || "").trim();
  const description = String(body.description || "").trim();
  const tone = String(body.tone || "дружелюбный");
  const interval = parseInt(body.interval_hours ?? 12, 10);
  const accessToken = String(body.access_token || "").trim();
  const appSecret = String(body.app_secret || "").trim();

  if (title.length < 2) return fail(422, "Введите название канала.");
  if (description.length < 10) return fail(422, "Опишите канал подробнее: минимум 10 символов.");
  if (![6, 12, 24].includes(interval)) return fail(422, "Интервал постинга: 6, 12 или 24 часа.");
  if (accessToken.length < 20) return fail(422, "Вставьте токен из кабинета Meta (он живёт ~1 час).");
  if (appSecret.length < 16) return fail(422, "Вставьте App Secret из настроек приложения Meta.");

  let token: string, expiresIn: number;
  try {
    [token, expiresIn] = await igExchangeToken(accessToken, appSecret);
  } catch (e) {
    return fail(422,
      `Не удалось активировать токен: ${e} ` +
      "Проверьте, что токен скопирован целиком и свежий (живёт ~1 час после генерации), " +
      "а App Secret взят из настроек того же приложения Meta.");
  }
  if (!token || !expiresIn) return fail(502, "Instagram вернул пустой ответ при обмене токена.");

  let profile: { user_id: string; username: string };
  try {
    profile = await igGetProfile(token);
  } catch (e) {
    return fail(422, `Токен отклонён Instagram: ${e}`);
  }
  if (!profile.user_id) return fail(502, "Instagram не вернул id аккаунта — попробуйте ещё раз.");

  const expiresAt = new Date(Date.now() + expiresIn * 1000);
  const cid = uuid();
  await sql`INSERT INTO channels (id, user_id, title, description, bot_token, channel_username,
              tone, interval_hours, active, last_post_at, created_at, platform, access_token,
              ig_user_id, ig_username, token_expires_at)
            VALUES (${cid}, ${user.id}, ${title}, ${description}, '', ${profile.username},
              ${tone}, ${interval}, 1, NULL, ${now()}, 'instagram', ${token},
              ${profile.user_id}, ${profile.username}, ${expiresAt})`;
  return json({
    id: cid,
    status: "created",
    ig_username: profile.username,
    token_expires_at: expiresAt.toISOString(),
  });
});

// Подключение сообщества ВКонтакте: пользователь вставляет токен сообщества
// (создаётся в настройках сообщества), сервер проверяет его через groups.getById.
route("POST", /^\/api\/channels\/vk$/, async (ctx) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  const body = await ctx.req.json().catch(() => ({}));
  const title = String(body.title || "").trim();
  const description = String(body.description || "").trim();
  const tone = String(body.tone || "дружелюбный");
  const interval = parseInt(body.interval_hours ?? 12, 10);
  const accessToken = String(body.access_token || "").trim();
  const groupHint = String(body.group || body.channel_username || "").trim();

  if (title.length < 2) return fail(422, "Введите название сообщества.");
  if (description.length < 10) return fail(422, "Опишите сообщество подробнее: минимум 10 символов.");
  if (![6, 12, 24].includes(interval)) return fail(422, "Интервал постинга: 6, 12 или 24 часа.");
  if (accessToken.length < 30) return fail(422, "Вставьте токен сообщества ВКонтакте (он длинный, начинается с vk1.a…).");

  await ensureVkColumns();
  let community: { id: string; name: string; screen_name: string };
  try {
    community = await vkCommunity(accessToken, groupHint);
  } catch (e) {
    return fail(422,
      `${e} Ключ создаётся в настройках сообщества: Управление → Работа с API → Создать ключ ` +
      "с правами «Управление» и «Записи на стене». Скопируйте ключ целиком.");
  }

  const cid = uuid();
  const handle = community.screen_name || community.id;
  await sql`INSERT INTO channels (id, user_id, title, description, bot_token, channel_username,
              tone, interval_hours, active, last_post_at, created_at, platform, access_token,
              vk_group_id)
            VALUES (${cid}, ${user.id}, ${title}, ${description}, '', ${handle},
              ${tone}, ${interval}, 1, NULL, ${now()}, 'vk', ${accessToken}, ${community.id})`;
  return json({ id: cid, status: "created", vk_group_id: community.id, vk_username: handle });
});

// Публичная настройка входа через ВКонтакте (app_id не секрет — он и так виден в
// адресе авторизации). redirect_uri совпадает с доверенным адресом в приложении ВК.
route("GET", /^\/api\/vk\/oauth$/, async () =>
  json({
    enabled: VK_OAUTH_ENABLED,
    app_id: VK_APP_ID,
    redirect_uri: VK_OAUTH_REDIRECT,
    scope: VK_OAUTH_SCOPE,
  }));

// Обмен кода авторизации ВК: возвращает список сообществ, где пользователь админ.
route("POST", /^\/api\/vk\/oauth\/exchange$/, async (ctx) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  if (!VK_OAUTH_ENABLED) return fail(503, "Вход через ВКонтакте пока не настроен — введите ключ сообщества вручную.");
  const body = await ctx.req.json().catch(() => ({}));
  const code = String(body.code || "").trim();
  if (!code) return fail(422, "ВКонтакте не вернул код авторизации. Попробуйте войти ещё раз.");
  let tok: { access_token: string; user_id: string; expires_in: number };
  try {
    tok = await vkExchangeCode(code, VK_APP_ID, VK_APP_SECRET, VK_OAUTH_REDIRECT);
  } catch (e) {
    return fail(422, `${e} Попробуйте войти ещё раз.`);
  }
  let groups: { id: string; name: string; screen_name: string; photo: string }[];
  try {
    groups = await vkAdminCommunities(tok.access_token);
  } catch (e) {
    return fail(422,
      `Не удалось получить список сообществ: ${e} ` +
      "Проверьте, что в настройках приложения ВКонтакте выдано право «Управление сообществом».");
  }
  return json({ access_token: tok.access_token, user_id: tok.user_id, expires_in: tok.expires_in, groups });
});

route("POST", /^\/api\/channels$/, async (ctx) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  const body = await ctx.req.json().catch(() => ({}));
  const title = String(body.title || "").trim();
  const description = String(body.description || "").trim();
  const tone = String(body.tone || "дружелюбный");
  const interval = parseInt(body.interval_hours ?? 12, 10);
  const username = normChannel(String(body.channel_username || ""));

  if (title.length < 2) return fail(422, "Введите название канала.");
  if (description.length < 10) return fail(422, "Опишите канал подробнее: минимум 10 символов.");
  if (!username) return fail(422, "Укажите адрес канала: @my_channel или https://t.me/my_channel");
  if (![6, 12, 24].includes(interval)) return fail(422, "Интервал постинга: 6, 12 или 24 часа.");
  if (!TELEGRAM_BOT_TOKEN) {
    return fail(503, "Автопостинг подключается: администратор сервиса регистрирует бота. Попробуйте чуть позже.");
  }

  let me: any;
  try {
    me = await tgCall("getMe", {});
  } catch (e) {
    return fail(502, `Бот сервиса недоступен: ${e}`);
  }
  const botUsername = me?.username || "бота сервиса";

  let status: string | null = null;
  try {
    const member = await tgCall("getChatMember", {
      chat_id: username.startsWith("-") ? username : `@${username}`,
      user_id: me?.id,
    });
    status = member?.status ?? null;
  } catch {
    status = null;
  }
  if (status !== "administrator" && status !== "creator") {
    return fail(422,
      `Бот сервиса ещё не администратор канала @${username}. ` +
      `Откройте канал → Администраторы → добавьте @${botUsername} администратором ` +
      "с правом публикации сообщений — и нажмите кнопку ещё раз.");
  }

  const cid = uuid();
  await sql`INSERT INTO channels (id, user_id, title, description, bot_token, channel_username,
              tone, interval_hours, active, last_post_at, created_at, platform)
            VALUES (${cid}, ${user.id}, ${title}, ${description}, '', ${username},
              ${tone}, ${interval}, 1, NULL, ${now()}, 'telegram')`;
  return json({ id: cid, bot_username: botUsername, status: "created" });
});

route("GET", /^\/api\/channels$/, async (ctx) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  await ensureVkColumns();
  const rows = await sql<ChannelRow[]>`
    SELECT ${sql.unsafe(CHANNEL_COLS)} FROM channels
    WHERE user_id = ${user.id} ORDER BY created_at DESC`;
  const channels = [];
  for (const r of rows) {
    const stat = await sql<{ total: number; sent: number }[]>`
      SELECT COUNT(*)::int AS total,
             COALESCE(SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END), 0)::int AS sent
      FROM channel_posts WHERE channel_id = ${r.id}`;
    const ch = rowToChannel(r) as Record<string, unknown>;
    ch.posts_total = stat.length ? Number(stat[0].total) : 0;
    ch.posts_sent = stat.length ? Number(stat[0].sent) : 0;
    channels.push(ch);
  }
  return json({ channels });
});

route("GET", /^\/api\/channels\/([^/]+)\/posts$/, async (ctx, m) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  const cid = m[1];
  const own = await sql`SELECT id FROM channels WHERE id = ${cid} AND user_id = ${user.id} LIMIT 1`;
  if (!own.length) return fail(404, "Канал не найден.");
  const posts = await sql<
    { id: string; text: string; status: string; error: string | null; created_at: Date | null }[]
  >`SELECT id, text, status, error, created_at FROM channel_posts
    WHERE channel_id = ${cid} ORDER BY created_at DESC LIMIT 10`;
  return json({
    posts: posts.map((p) => ({
      id: p.id,
      text: p.text,
      status: p.status,
      error: p.error,
      created_at: iso(p.created_at),
    })),
  });
});

route("POST", /^\/api\/channels\/([^/]+)\/toggle$/, async (ctx, m) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  const cid = m[1];
  const rows = await sql<{ active: number }[]>`
    SELECT active FROM channels WHERE id = ${cid} AND user_id = ${user.id} LIMIT 1`;
  if (!rows.length) return fail(404, "Канал не найден.");
  const next = rows[0].active ? 0 : 1;
  await sql`UPDATE channels SET active = ${next} WHERE id = ${cid}`;
  return json({ id: cid, active: !!next });
});

route("DELETE", /^\/api\/channels\/([^/]+)$/, async (ctx, m) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  const cid = m[1];
  const rows = await sql`SELECT id FROM channels WHERE id = ${cid} AND user_id = ${user.id} LIMIT 1`;
  if (!rows.length) return fail(404, "Канал не найден.");
  await sql`DELETE FROM channel_posts WHERE channel_id = ${cid}`;
  await sql`DELETE FROM channels WHERE id = ${cid}`;
  return json({ status: "deleted" });
});

// Продление долгосрочного токена Instagram (за неделю до истечения).
async function freshIgToken(channelId: string, token: string | null, expiresAt: Date | null, ts: Date): Promise<string | null> {
  const exp = expiresAt ? (expiresAt instanceof Date ? expiresAt : new Date(expiresAt)) : null;
  if (token && exp && (exp.getTime() - ts.getTime()) / 1000 > 7 * 86400) return token;
  if (!token) return null;
  try {
    const [newToken, expiresIn] = await igRefreshToken(token);
    if (!newToken) return token;
    const newExp = new Date(ts.getTime() + (expiresIn || 60 * 86400) * 1000);
    await sql`UPDATE channels SET access_token = ${newToken}, token_expires_at = ${newExp} WHERE id = ${channelId}`;
    return newToken;
  } catch {
    return token;
  }
}

type PubChannel = {
  id: string; user_id: string; title: string; description: string; tone: string;
  channel_username: string; platform: string | null;
  access_token: string | null; ig_user_id: string | null; token_expires_at: Date | null;
  vk_group_id: string | null;
};

// --- Вариативность автопостинга: ракурс, стиль и формат чередуются между постами ---
const AUTOPOST_ANGLES = [
  "полезный практический совет по теме канала",
  "закулисье: как это устроено или как это делается",
  "ответ на частый вопрос подписчиков",
  "короткая история или кейс из практики",
  "подборка или топ (например, 3–5 пунктов)",
  "разбор популярного мифа или типичной ошибки",
  "анонс или напоминание о предложении, событии, новинке",
  "вовлекающий вопрос к аудитории, приглашающий к обсуждению",
  "чек-лист действий, который можно применить сразу",
];

const AUTOPOST_STYLES = [
  "дружелюбный и живой, как совет знакомого",
  "экспертный и уверенный, с фактами",
  "интригующий: начни с неожиданного вопроса или загадки",
  "с лёгким юмором и самоиронией",
  "вдохновляющий и эмоциональный",
  "короткий и дерзкий, рублеными фразами",
  "доверительный, от первого лица, личный опыт",
  "спокойный и информативный, без воды",
];

const AUTOPOST_FORMATS = [
  "обычный связный текст на 2–4 абзаца",
  "пост-список: короткое вступление и 3–5 пунктов",
  "пост-история: одна короткая сценка с выводом",
  "пост-вопрос: начни с вопроса читателю и раскрой ответ",
];

// Картинка уместна не в каждом посте. Ракурсы, которые выигрывают от визуала
// (советы, подборки, кейсы, закулисье, анонсы, чек-листы), публикуем с картинкой;
// короткие вопросы и разборы мифов — обычным текстом. Определяем по номеру поста,
// чтобы визуал шёл вперемешку с текстом, а не подряд.
function postWantsImage(seq: number, platform: string): boolean {
  // Instagram не публикует пост без изображения — там картинка нужна всегда.
  if (platform === "instagram") return true;
  const angle = AUTOPOST_ANGLES[seq % AUTOPOST_ANGLES.length];
  return /совет|подборк|кейс|закулисье|анонс|чек-лист|топ/.test(angle);
}

function buildChannelPostPrompt(params: {
  platform: string; title: string; description: string; tone: string;
  seq: number; previous: string[];
}): string {
  const { platform, title, description, tone, seq, previous } = params;
  const angle = AUTOPOST_ANGLES[seq % AUTOPOST_ANGLES.length];
  const style = AUTOPOST_STYLES[Math.floor(seq / AUTOPOST_ANGLES.length) % AUTOPOST_STYLES.length];
  const format = AUTOPOST_FORMATS[seq % AUTOPOST_FORMATS.length];
  const context = platform === "instagram"
    ? `Пост для Instagram-аккаунта «${title}» (публикуется как картинка с подписью). О чём аккаунт: ${description}`
    : platform === "vk"
      ? `Пост для сообщества ВКонтакте «${title}». О чём сообщество: ${description}`
      : `Пост для Telegram-канала «${title}». О чём канал: ${description}`;
  const avoid = previous.length
    ? "\nНиже уже опубликованные посты — НЕ повторяй их темы, первые фразы, структуру и хештеги:\n" +
      previous.map((p, i) => `  ${i + 1}. ${String(p).replace(/\s+/g, " ").slice(0, 80)}`).join("\n") + "\n"
    : "";
  return "Ты — опытный SMM-редактор и копирайтер, который ведёт соцсети много лет.\n" +
    `Контекст: ${context}.\n` +
    "Придумай НОВЫЙ пост на тему, уместную для этого канала, и обязательно следуй заданному ракурсу, стилю и формату.\n" +
    `Ракурс подачи: ${angle}.\n` +
    `Стиль изложения: ${style}${tone ? ` (тональность бренда: ${tone})` : ""}.\n` +
    `Формат: ${format}.\n` +
    "Объём — примерно 200 символов (не больше 220 символов, включая пробелы). Это очень короткий пост: 1–2 коротких предложения. Без хештегов, без длинных вступлений — сразу суть и при необходимости короткий призыв к действию в конце.\n" +
    avoid +
    "Пиши на русском языке. Выведи только готовый текст поста, без пояснений и служебных пометок. Без Markdown-разметки.";
}

// Жёсткая страховка: обрезает готовый пост до лимита символов, не ломая слова.
// Сначала пытается закончить на границе предложения, затем на границе слова.
function clampPostText(text: string, max: number): string {
  let s = String(text || "").replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  const slice = s.slice(0, max);
  const sentenceEnd = Math.max(slice.lastIndexOf(". "), slice.lastIndexOf("! "), slice.lastIndexOf("? "));
  if (sentenceEnd >= max * 0.6) return slice.slice(0, sentenceEnd + 1).trim();
  const wordEnd = slice.lastIndexOf(" ");
  if (wordEnd > 0) return (slice.slice(0, wordEnd).trim() + "…");
  return slice.trim() + "…";
}

// Сколько всего постов уже сохранялось по каналу — задаёт позицию в ротации стилей.
async function channelPostCount(channelId: string): Promise<number> {
  const rows = await sql<{ n: number }[]>`
    SELECT COUNT(*)::int AS n FROM channel_posts WHERE channel_id = ${channelId}`;
  return rows[0]?.n || 0;
}

// Последние опубликованные тексты канала — чтобы модель не повторялась.
async function lastChannelPostTexts(channelId: string, n: number): Promise<string[]> {
  const rows = await sql<{ text: string }[]>`
    SELECT text FROM channel_posts
    WHERE channel_id = ${channelId} AND status = 'sent'
    ORDER BY created_at DESC LIMIT ${n}`;
  return rows.map((r) => String(r.text || "")).filter(Boolean);
}

// Публикация одного поста в канал. Возвращает {status, text, error}.
async function publishChannelOnce(ch: PubChannel, ts: Date): Promise<{ status: string; text: string; error: string | null }> {
  const platform = ch.platform || "telegram";
  if (platform === "telegram" && !TELEGRAM_BOT_TOKEN) {
    return { status: "failed", text: "", error: "Автопостинг в Telegram недоступен: администратор сервиса не настроил бота." };
  }
  if (platform === "instagram" && !(ch.access_token && ch.ig_user_id)) {
    return { status: "failed", text: "", error: "Аккаунт Instagram подключён не полностью — удалите канал и подключите заново." };
  }
  if (platform === "vk" && !(ch.access_token && ch.vk_group_id)) {
    return { status: "failed", text: "", error: "Сообщество ВКонтакте подключено не полностью — удалите канал и подключите заново." };
  }

  let text: string, model: string, imageUrl: string | null;
  try {
    const seq = await channelPostCount(ch.id);
    const previous = await lastChannelPostTexts(ch.id, 3);
    const prompt = buildChannelPostPrompt({
      platform, title: ch.title, description: ch.description, tone: ch.tone, seq, previous,
    });
    const wantImage = postWantsImage(seq, platform);
    // Текст и (когда уместно) картинку создаёт один и тот же провайдер/ключ.
    const gen = await generateChannelPost(prompt, wantImage, (t) => imagePrompt(ch.title, "post", t));
    text = clampPostText(gen.text, 200);
    model = gen.model;
    imageUrl = gen.imageUrl;
  } catch (e) {
    return { status: "failed", text: "", error: String(e) };
  }

  if (platform === "instagram") {
    const token = await freshIgToken(ch.id, ch.access_token, ch.token_expires_at, ts);
    if (!token) {
      return { status: "failed", text, error: "Токен Instagram истёк — сгенерируйте новый в кабинете Meta и подключите аккаунт заново." };
    }
    try {
      // Instagram не публикует пост без картинки: если AI-картинка не получилась,
      // рисуем фирменную текстовую карточку.
      let media = imageUrl;
      if (!media) {
        const jpg = await makeCardJpeg(ch.title, text);
        media = await storageUpload(`ig/${uuid()}.jpg`, jpg, "image/jpeg");
      }
      await igPublishImage(token, ch.ig_user_id!, media, text);
    } catch (e) {
      return { status: "failed", text, error: String((e as Error)?.message || e) };
    }
  } else if (platform === "vk") {
    try {
      let attach: string | null = null;
      if (imageUrl) {
        // Картинка не критична: если загрузка не удалась, публикуем текстом.
        try { attach = await vkUploadPhoto(ch.access_token!, ch.vk_group_id!, imageUrl); }
        catch { attach = null; }
      }
      await vkPostToWall(ch.access_token!, `-${ch.vk_group_id!}`, text, attach);
    } catch (e) {
      return { status: "failed", text, error: String((e as Error)?.message || e) };
    }
  } else {
    try {
      const chat = ch.channel_username.replace(/^@/, "");
      const chatId = /^-?\d+$/.test(chat) ? chat : `@${chat}`;
      if (imageUrl) {
        // Фото с подписью. Если Telegram не примет фото — публикуем текстом.
        try {
          await tgCall("sendPhoto", { chat_id: chatId, photo: imageUrl, caption: text.slice(0, 1024) });
        } catch {
          await tgCall("sendMessage", { chat_id: chatId, text: text.slice(0, 4000), disable_web_page_preview: true });
        }
      } else {
        await tgCall("sendMessage", { chat_id: chatId, text: text.slice(0, 4000), disable_web_page_preview: true });
      }
    } catch (e) {
      return { status: "failed", text, error: String(e) };
    }
  }

  await sql`UPDATE channels SET last_post_at = ${ts} WHERE id = ${ch.id}`;
  await sql`INSERT INTO generations (id, user_id, topic, content_type, tone, language, result, model, created_at)
            VALUES (${uuid()}, ${ch.user_id}, ${"Автопостинг: " + ch.title}, 'post', ${ch.tone}, 'ru', ${text}, ${model}, ${ts})`;
  return { status: "sent", text, error: null };
}

route("POST", /^\/api\/channels\/([^/]+)\/publish$/, async (ctx, m) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  const cid = m[1];
  await ensureVkColumns();
  const rows = await sql<PubChannel[]>`
    SELECT id, user_id, title, description, tone, channel_username, platform,
           access_token, ig_user_id, token_expires_at, vk_group_id
    FROM channels WHERE id = ${cid} AND user_id = ${user.id} LIMIT 1`;
  if (!rows.length) return fail(404, "Канал не найден.");
  const ch = rows[0];

  const limit = weeklyLimit(user.plan);
  const used = await usedThisWeek(user.id);
  if (used >= limit) {
    return fail(429, `Недельный лимит генераций исчерпан (${used} из ${limit}). Обновите тариф или попробуйте на следующей неделе.`);
  }

  const waitSec = await aiRateWait(user.id);
  if (waitSec > 0) {
    return fail(429, `Слишком часто: подождите ${waitSec} сек. и попробуйте снова.`);
  }

  const res = await publishChannelOnce(ch, now());
  await logPost(cid, user.id, res.text, res.status, res.error);
  if (res.status !== "sent") return fail(502, res.error || "Не удалось опубликовать пост.");
  const usedAfter = await usedThisWeek(user.id);
  return json({ status: "sent", text: res.text, remaining: Math.max(0, limit - usedAfter) });
});

// --- Автопостинг по расписанию (Telegram + Instagram + ВКонтакте) ---
route("POST", /^\/api\/cron\/autopost$/, async (ctx) => {
  const secret = ctx.req.headers.get("x-cron-secret") || "";
  if (!CRON_SECRET || secret !== CRON_SECRET) {
    return fail(403, "Недействительный секрет cron-задачи.");
  }
  const ts = now();
  await ensureVkColumns();
  const rows = await sql<(PubChannel & { interval_hours: number; last_post_at: Date | null; plan: string })[]>`
    SELECT c.id, c.user_id, c.title, c.description, c.tone, c.interval_hours,
           c.channel_username, c.last_post_at, u.plan, c.platform, c.access_token,
           c.ig_user_id, c.token_expires_at, c.vk_group_id
    FROM channels c JOIN users u ON u.id = c.user_id
    WHERE c.active = 1`;
  let sent = 0, failed = 0, skipped = 0;
  for (const r of rows) {
    const last = r.last_post_at ? new Date(r.last_post_at) : null;
    if (last && (ts.getTime() - last.getTime()) / 1000 < r.interval_hours * 3600 - 600) { skipped++; continue; }
    if (await usedThisWeek(r.user_id) >= weeklyLimit(r.plan)) { skipped++; continue; }
    if ((r.platform || "telegram") === "telegram" && !TELEGRAM_BOT_TOKEN) { skipped++; continue; }
    const res = await publishChannelOnce(r, ts);
    await logPost(r.id, r.user_id, res.text, res.status, res.error);
    if (res.status === "sent") sent++; else failed++;
  }
  return json({ status: "ok", checked: rows.length, sent, failed, skipped });
});

// ============================================================================
// Маркетплейсы: маршруты
// ============================================================================
route("POST", /^\/api\/wb\/connect$/, async (ctx) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  const body = await ctx.req.json().catch(() => ({}));
  const platform = String(body.platform || "wb").trim().toLowerCase();
  if (!MARKETPLACES[platform]) return fail(422, "Неизвестный маркетплейс.");

  let creds: string, extra: string | null = null;
  let subjectsCount = 0;
  if (platform === "wb") {
    const token = String(body.api_token || "").trim();
    if (token.length < 10) return fail(422, "Вставьте API-токен кабинета Wildberries.");
    try {
      subjectsCount = (await wbGetSubjects(token)).length;
    } catch (e) {
      return fail(422, `${e} Токен берётся в кабинете WB: Настройки → Доступ к API.`);
    }
    creds = token;
  } else if (platform === "ozon") {
    const clientId = String(body.client_id || "").trim();
    const apiKey = String(body.api_key || "").trim();
    if (clientId.length < 4 || apiKey.length < 8) return fail(422, "Вставьте Client-Id и Api-Key из кабинета Ozon.");
    try {
      await ozonValidate(clientId, apiKey);
    } catch (e) {
      return fail(422, `${e} Ключи создаются в кабинете Ozon: Настройки → API-ключи (доступ «Продукты»).`);
    }
    creds = JSON.stringify({ client_id: clientId, api_key: apiKey });
  } else if (platform === "yamarket") {
    const token = String(body.api_token || "").trim();
    if (token.length < 10) return fail(422, "Вставьте API-ключ кабинета Яндекс Маркета.");
    let campaignId: number;
    try {
      campaignId = await yamarketValidate(token);
    } catch (e) {
      return fail(422, `${e} Ключ создаётся в кабинете Маркета: Настройки → API-ключи.`);
    }
    creds = token;
    extra = JSON.stringify({ campaign_id: campaignId });
  } else {
    const appKey = String(body.app_key || "").trim();
    const appSecret = String(body.app_secret || "").trim();
    const accessToken = String(body.access_token || "").trim();
    if (appKey.length < 4 || appSecret.length < 8 || accessToken.length < 10) {
      return fail(422, "Вставьте app_key, app_secret и access_token приложения из AliExpress Open Platform.");
    }
    try {
      await aliValidate(appKey, appSecret, accessToken);
    } catch (e) {
      return fail(422, `${e} Ключи берутся в кабинете разработчика AliExpress Open Platform (приложение с доступом к товарам).`);
    }
    creds = JSON.stringify({ app_key: appKey, app_secret: appSecret, access_token: accessToken });
  }

  await sql`DELETE FROM wb_accounts WHERE user_id = ${user.id} AND platform = ${platform}`;
  await sql`INSERT INTO wb_accounts (id, user_id, platform, api_token, extra, added_at)
            VALUES (${uuid()}, ${user.id}, ${platform}, ${creds}, ${extra}, ${now()})`;
  const result: Record<string, unknown> = {
    connected: true,
    platform,
    platform_name: MARKETPLACES[platform].name,
  };
  if (platform === "wb") result.categories_available = subjectsCount;
  return json(result);
});

route("GET", /^\/api\/wb\/accounts$/, async (ctx) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  const rows = await sql<{ platform: string; added_at: Date | null }[]>`
    SELECT platform, added_at FROM wb_accounts WHERE user_id = ${user.id}`;
  const connected: Record<string, Date | null> = {};
  for (const r of rows) connected[r.platform] = r.added_at;
  return json({
    accounts: Object.entries(MARKETPLACES).map(([key, meta]) => ({
      platform: key,
      name: meta.name,
      auto: true,
      connected: key in connected,
      added_at: key in connected ? iso(connected[key]) : null,
    })),
  });
});

route("DELETE", /^\/api\/wb\/account\/([^/]+)$/, async (ctx, m) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  const platform = m[1];
  if (!MARKETPLACES[platform]) return fail(422, "Неизвестный маркетплейс.");
  await sql`DELETE FROM wb_accounts WHERE user_id = ${user.id} AND platform = ${platform}`;
  return json({ connected: false, platform });
});

// Публичная раздача фото товара (Ozon и Яндекс Маркет скачивают картинку по ссылке).
route("GET", /^\/api\/wb\/photos\/([A-Za-z0-9]+\.(?:jpg|png|webp))$/, async (_ctx, m) => {
  const resp = await fetch(`${SUPABASE_URL}/storage/v1/object/public/media/mp/${m[1]}`);
  if (!resp.ok) return fail(404, "Фото не найдено.");
  const ext = m[1].split(".").pop();
  const mediaType = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
  return new Response(resp.body, { headers: { "Content-Type": mediaType, ...CORS } });
});

route("POST", /^\/api\/wb\/cards$/, async (ctx) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  const form = await ctx.req.formData().catch(() => null);
  if (!form) return fail(422, "Не удалось прочитать форму. Попробуйте ещё раз.");
  const file = form.get("photo");
  const name = String(form.get("name") || "").trim();
  const priceRub = parseInt(String(form.get("price_rub") || ""), 10);
  const platform = String(form.get("platform") || "wb").trim().toLowerCase();

  if (name.length < 3) return fail(422, "Укажите название товара (минимум 3 символа).");
  if (!(priceRub >= 1 && priceRub <= 10_000_000)) return fail(422, "Укажите цену в рублях от 1 до 10 000 000.");
  if (!MARKETPLACES[platform]) return fail(422, "Неизвестный маркетплейс. Доступны: Wildberries, Ozon, AliExpress, Яндекс Маркет.");
  const hasPhoto = file instanceof File && file.size > 0;
  let mime = "image/jpeg";
  if (hasPhoto) {
    if (file.size > PHOTO_MAX) return fail(422, "Фото слишком большое: максимум 8 МБ.");
    mime = (file.type || "").split(";")[0].trim().toLowerCase();
    if (!PHOTO_MIME[mime]) return fail(422, "Поддерживаются фото: JPEG, PNG, WebP.");
  }

  const limit = weeklyLimit(user.plan);
  let used = await usedThisWeek(user.id);
  if (used >= limit) {
    return fail(429, `Достигнут недельный лимит: ${used} из ${limit} генераций. Лимит обновится в понедельник 00:00 UTC.`);
  }

  const waitSec = await aiRateWait(user.id);
  if (waitSec > 0) {
    return fail(429, `Слишком часто: подождите ${waitSec} сек. и попробуйте снова.`);
  }

  const mpName = MARKETPLACES[platform].name;

  let photoBytes: Uint8Array;
  let imageUrl: string | null = null;
  let visionText: string | null = null;
  let visionModel = "нет (карточка по названию и цене)";

  if (hasPhoto) {
    photoBytes = new Uint8Array(await file.arrayBuffer());
    imageUrl = await savePhoto(photoBytes, mime);
    try {
      const vision = await describeImage(photoBytes, mime, visionPrompt(), imageUrl || undefined);
      if (vision) {
        visionText = vision[0];
        visionModel = vision[1];
      }
    } catch {
      visionText = null;
    }
  } else {
    // Фото не загружено — бесплатно генерируем изображение товара в браузере ИИ.
    const gen = await generateImageBytes(
      `${name}, professional product photo, clean bright background, studio lighting, high detail, centered`,
    );
    if (!gen) return fail(502, "Не удалось сгенерировать изображение товара. Загрузите фото или попробуйте позже.");
    photoBytes = gen.bytes;
    mime = gen.mime;
    imageUrl = gen.url;
    visionModel = "нет (фото сгенерировано)";
  }

  let card: any, model: string;
  try {
    const [raw, m] = await runPrompt(cardPrompt(name, priceRub, visionText, platform));
    model = m;
    card = extractJson(raw);
  } catch (e) {
    return fail(502, `Сервис генерации временно недоступен, попробуйте ещё раз через минуту. (${e})`);
  }

  const description = String(card.description || "").trim();
  const characteristics = Array.isArray(card.characteristics) ? card.characteristics : [];
  const keywords = String(card.keywords || "").trim();
  if (!description) return fail(502, "Модель вернула пустое описание, попробуйте ещё раз.");

  let status = "ready";
  let error: string | null = null;
  let subject: string | null = null;

  const account = await sql<{ api_token: string; extra: string | null }[]>`
    SELECT api_token, extra FROM wb_accounts WHERE user_id = ${user.id} AND platform = ${platform} LIMIT 1`;
  if (account.length) {
    try {
      const acc = account[0];
      if (platform === "wb") {
        subject = await wbPublish(acc.api_token, photoBytes, mime, name, card);
      } else if (platform === "ozon") {
        const creds = JSON.parse(acc.api_token);
        subject = await ozonPublish(creds.client_id, creds.api_key, imageUrl!, name, priceRub, card);
      } else if (platform === "yamarket") {
        const extraData = JSON.parse(acc.extra || "{}");
        const campaignId = extraData.campaign_id;
        if (!campaignId) throw new MarketplaceError("Магазин Маркета подключён без кампании — подключите его заново.");
        subject = await yamarketPublish(acc.api_token, campaignId, imageUrl!, name, priceRub, card);
      } else {
        const creds = JSON.parse(acc.api_token);
        subject = await aliPublish(creds, photoBytes, mime, name, priceRub, card);
      }
      status = "published";
    } catch (e) {
      status = "error";
      error = String((e as Error)?.message || e).slice(0, 300);
    }
  }

  await sql`INSERT INTO generations (id, user_id, topic, content_type, tone, language, result, model, image_url, created_at)
            VALUES (${uuid()}, ${user.id}, ${"Карточка " + mpName + ": " + name}, 'product', 'продающий', 'ru', ${description}, ${model}, ${imageUrl}, ${now()})`;
  const wid = uuid();
  await sql`INSERT INTO wb_cards (id, user_id, platform, name, price_rub, description, characteristics, keywords, status, error, image_url, created_at)
            VALUES (${wid}, ${user.id}, ${platform}, ${name}, ${priceRub}, ${description},
              ${JSON.stringify(characteristics)}, ${keywords}, ${status}, ${error}, ${imageUrl}, ${now()})`;
  used += 1;
  return json({
    id: wid,
    platform,
    platform_name: mpName,
    name,
    price_rub: priceRub,
    description,
    characteristics,
    keywords,
    image_url: imageUrl,
    publish_status: status,
    publish_subject: subject,
    publish_error: error,
    vision_model: visionModel,
    model,
    used_week: used,
    limit,
    remaining: Math.max(limit - used, 0),
  });
});

route("GET", /^\/api\/wb\/cards$/, async (ctx) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  const rows = await sql<
    { id: string; platform: string; name: string; price_rub: number; description: string;
      characteristics: string | null; keywords: string | null; status: string; error: string | null;
      image_url: string | null; created_at: Date | null }[]
  >`SELECT id, platform, name, price_rub, description, characteristics, keywords, status, error, image_url, created_at
    FROM wb_cards WHERE user_id = ${user.id} ORDER BY created_at DESC LIMIT 20`;
  const cards = rows.map((r) => {
    let chars: any[] = [];
    try {
      chars = r.characteristics ? JSON.parse(r.characteristics) : [];
    } catch {
      chars = [];
    }
    const plat = r.platform || "wb";
    return {
      id: r.id,
      platform: plat,
      platform_name: (MARKETPLACES[plat] || MARKETPLACES.wb).name,
      name: r.name,
      price_rub: r.price_rub,
      description: r.description,
      characteristics: chars,
      keywords: r.keywords,
      status: r.status,
      error: r.error,
      image_url: r.image_url,
      created_at: iso(r.created_at),
    };
  });
  return json({ cards });
});

// ============================================================================
// ИИ-боты (Telegram + Instagram Direct + ВКонтакте)
// ============================================================================
const BOT_COLS = `id, name, role, tone, knowledge, webhook_secret, active, replies_today,
  stat_date, created_at, platform, ig_user_id, token_expires_at, vk_group_id, vk_confirm_code`;

type BotRow = {
  id: string; name: string; role: string; tone: string; knowledge: string;
  webhook_secret: string; active: number; replies_today: number; stat_date: string | null;
  created_at: Date | null; platform: string | null; ig_user_id: string | null; token_expires_at: Date | null;
  vk_group_id: string | null; vk_confirm_code: string | null;
};

type BotFull = BotRow & { bot_token: string };

function rowToBot(r: BotRow) {
  return {
    id: r.id,
    name: r.name,
    role: r.role,
    tone: r.tone,
    knowledge: r.knowledge,
    active: !!r.active,
    replies_today: r.replies_today,
    stat_date: r.stat_date,
    created_at: iso(r.created_at),
    platform: r.platform || "telegram",
    token_expires_at: iso(r.token_expires_at),
  };
}

function botSystemPrompt(name: string, role: string, tone: string, knowledge: string, platform = "telegram"): string {
  const who = platform === "instagram"
    ? `ИИ-помощник в Direct Instagram «${name}» малого бизнеса`
    : platform === "vk"
      ? `ИИ-помощник в сообщениях сообщества ВКонтакте «${name}» малого бизнеса`
      : `Telegram-бот «${name}» малого бизнеса`;
  return `Ты — ${who}. Твоя роль: ${role}.\n` +
    `Тон общения: ${tone}.\n` +
    `Знания о бизнесе, товарах и ценах: ${knowledge}\n` +
    "Правила ответов:\n" +
    "- Отвечай кратко (до 600 символов), простым языком, по-русски.\n" +
    "- Не выдумывай факты, которых нет в знаниях.\n" +
    "- Если не знаешь ответа — честно скажи и предложи связаться с менеджером.\n" +
    "- Если клиент заинтересовался — мягко позови к покупке или попроси контакт.";
}

// Сброс дневного счётчика ответов, если наступил новый день.
function botStat(statDate: string | null, repliesToday: number): { replies: number; statDate: string; reset: boolean } {
  const today = new Date().toISOString().slice(0, 10);
  if (statDate !== today) return { replies: 0, statDate: today, reset: true };
  return { replies: repliesToday, statDate: today, reset: false };
}

route("POST", /^\/api\/bots$/, async (ctx) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  const body = await ctx.req.json().catch(() => ({}));
  const name = String(body.name || "").trim();
  const role = String(body.role || "").trim();
  const tone = String(body.tone || "дружелюбный");
  const knowledge = String(body.knowledge || "").trim();
  const botToken = String(body.bot_token || "").trim();
  if (name.length < 2) return fail(422, "Введите имя бота.");
  if (role.length < 2) return fail(422, "Выберите или напишите роль бота.");
  if (knowledge.length < 10) return fail(422, "Расскажите боту о бизнесе: минимум 10 символов.");
  if (botToken.length < 20) return fail(422, "Вставьте токен бота, полученный у @BotFather.");

  let me: any;
  try {
    me = await tgApi(botToken, "getMe");
  } catch (e) {
    return fail(422, `Токен бота не подошёл: ${e}. Создайте бота у @BotFather и скопируйте токен.`);
  }
  const bid = uuid();
  await sql`INSERT INTO bots (id, user_id, name, role, tone, knowledge, bot_token, webhook_secret,
              active, replies_today, stat_date, created_at)
            VALUES (${bid}, ${user.id}, ${name}, ${role}, ${tone}, ${knowledge}, ${botToken},
              ${uuid().replace(/-/g, "")}, 0, 0, NULL, ${now()})`;
  return json({ id: bid, bot_username: me?.username || null, active: false, status: "created" });
});

route("POST", /^\/api\/bots\/instagram$/, async (ctx) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  const body = await ctx.req.json().catch(() => ({}));
  const name = String(body.name || "").trim();
  const role = String(body.role || "").trim();
  const tone = String(body.tone || "дружелюбный");
  const knowledge = String(body.knowledge || "").trim();
  const accessToken = String(body.access_token || "").trim();
  const appId = String(body.app_id || "").trim();
  const appSecret = String(body.app_secret || "").trim();
  if (name.length < 2) return fail(422, "Введите имя бота.");
  if (role.length < 2) return fail(422, "Выберите или напишите роль бота.");
  if (knowledge.length < 10) return fail(422, "Расскажите боту о бизнесе: минимум 10 символов.");
  if (accessToken.length < 20) return fail(422, "Вставьте токен из кабинета Meta.");
  if (appId.length < 10 || appSecret.length < 16) return fail(422, "Вставьте App ID и App Secret из настроек приложения Meta.");

  let token: string, expiresIn: number;
  try {
    [token, expiresIn] = await igExchangeToken(accessToken, appSecret);
  } catch (e) {
    return fail(422,
      `Не удалось активировать токен: ${e} ` +
      "Проверьте, что токен свежий (живёт ~1 час), а App ID и App Secret взяты " +
      "из того же приложения Meta. Для бота нужен скоуп instagram_business_manage_messages.");
  }
  if (!token || !expiresIn) return fail(502, "Instagram вернул пустой ответ при обмене токена.");

  let profile: { user_id: string; username: string };
  try {
    profile = await igGetProfile(token);
  } catch (e) {
    return fail(422, `Токен отклонён Instagram: ${e}`);
  }
  if (!profile.user_id) return fail(502, "Instagram не вернул id аккаунта — попробуйте ещё раз.");

  const expiresAt = new Date(Date.now() + expiresIn * 1000);
  const bid = uuid();
  await sql`INSERT INTO bots (id, user_id, name, role, tone, knowledge, bot_token, webhook_secret,
              active, replies_today, stat_date, created_at, platform, app_id, app_secret,
              ig_user_id, token_expires_at)
            VALUES (${bid}, ${user.id}, ${name}, ${role}, ${tone}, ${knowledge}, ${token},
              ${uuid().replace(/-/g, "")}, 0, 0, NULL, ${now()}, 'instagram', ${appId}, ${appSecret},
              ${profile.user_id}, ${expiresAt})`;
  return json({ id: bid, ig_username: profile.username, active: false, status: "created" });
});

route("POST", /^\/api\/bots\/vk$/, async (ctx) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  const body = await ctx.req.json().catch(() => ({}));
  const name = String(body.name || "").trim();
  const role = String(body.role || "").trim();
  const tone = String(body.tone || "дружелюбный");
  const knowledge = String(body.knowledge || "").trim();
  const accessToken = String(body.access_token || "").trim();
  const groupHint = String(body.group || "").trim();
  if (name.length < 2) return fail(422, "Введите имя бота.");
  if (role.length < 2) return fail(422, "Выберите или напишите роль бота.");
  if (knowledge.length < 10) return fail(422, "Расскажите боту о бизнесе: минимум 10 символов.");
  if (accessToken.length < 30) return fail(422, "Вставьте ключ доступа сообщества ВКонтакте (он длинный, начинается с vk1.a…).");

  await ensureBotVkColumns();
  let community: { id: string; name: string; screen_name: string };
  try {
    community = await vkCommunity(accessToken, groupHint);
  } catch (e) {
    return fail(422, `Не удалось активировать ключ: ${e} Нужен ключ сообщества с правами «Управление сообществом» и «Сообщения сообщества». «Сообщения сообщества» и «Возможности ботов» мы включим сами при запуске бота.`);
  }
  const bid = uuid();
  await sql`INSERT INTO bots (id, user_id, name, role, tone, knowledge, bot_token, webhook_secret,
              active, replies_today, stat_date, created_at, platform, vk_group_id)
            VALUES (${bid}, ${user.id}, ${name}, ${role}, ${tone}, ${knowledge}, ${accessToken},
              ${uuid().replace(/-/g, "")}, 0, 0, NULL, ${now()}, 'vk', ${community.id})`;
  return json({
    id: bid,
    vk_group_id: community.id,
    vk_username: community.screen_name || community.name,
    active: false,
    status: "created",
  });
});

route("GET", /^\/api\/bots$/, async (ctx) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  await ensureBotVkColumns();
  const rows = await sql<BotRow[]>`
    SELECT ${sql.unsafe(BOT_COLS)} FROM bots WHERE user_id = ${user.id} ORDER BY created_at DESC`;
  return json({ bots: rows.map(rowToBot) });
});

route("POST", /^\/api\/bots\/([^/]+)\/activate$/, async (ctx, m) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  const bid = m[1];
  await ensureBotVkColumns();
  const rows = await sql<{
    bot_token: string; active: number; platform: string | null;
    app_id: string | null; app_secret: string | null; webhook_secret: string;
    vk_group_id: string | null;
  }[]>`SELECT bot_token, active, platform, app_id, app_secret, webhook_secret, vk_group_id FROM bots
    WHERE id = ${bid} AND user_id = ${user.id} LIMIT 1`;
  if (!rows.length) return fail(404, "Бот не найден.");
  const r = rows[0];
  if (r.active) return json({ id: bid, active: true, status: "already_active" });

  if ((r.platform || "telegram") === "vk") {
    const url = `${BACKEND_URL}/api/bots/vk-webhook/${bid}`;
    const groupId = r.vk_group_id || "";
    // Сами включаем «Сообщения сообщества» и «Возможности ботов» — пользователю
    // не нужно искать эти галочки в настройках ВКонтакте. Сбой не критичен.
    try { await vkSetCommunitySettings(r.bot_token, groupId); } catch { /* уже включено / включим позже */ }
    let code = "";
    try {
      code = await vkConfirmationCode(r.bot_token, groupId);
    } catch (e) {
      return fail(422, `Не удалось получить код подтверждения ВКонтакте: ${e} Проверьте, что у ключа есть право «Управление сообществом».`);
    }
    // Код сохраняем ДО добавления сервера: VK сразу шлёт запрос confirmation на наш адрес.
    await sql`UPDATE bots SET vk_confirm_code = ${code} WHERE id = ${bid}`;
    try {
      await vkRegisterCallback(r.bot_token, groupId, url, r.webhook_secret);
    } catch (e) {
      return fail(502, `ВКонтакте не принял Callback-сервер: ${e} Проверьте, что у ключа есть права «Управление сообществом» и «Сообщения сообщества».`);
    }
    await sql`UPDATE bots SET active = 1 WHERE id = ${bid}`;
    return json({ id: bid, active: true, status: "activated" });
  }

  if ((r.platform || "telegram") === "instagram") {
    const callback = `${BACKEND_URL}/api/bots/ig-webhook/${bid}`;
    try {
      await igConfigureAppWebhook(r.app_id || "", r.app_secret || "", callback, r.webhook_secret);
    } catch (e) {
      return fail(502,
        `Не удалось автоматически настроить приём сообщений: ${e} ` +
        `Настройте вручную в кабинете Meta: приложение → Webhooks → Instagram → ` +
        `поле «messages»; Callback URL: ${callback}; Verify token: ${r.webhook_secret}. ` +
        "После сохранения нажмите «Запустить» ещё раз.");
    }
    await sql`UPDATE bots SET active = 1 WHERE id = ${bid}`;
    return json({ id: bid, active: true, status: "activated" });
  }

  try {
    await tgApi(r.bot_token, "setWebhook", {
      url: `${BACKEND_URL}/api/bot-webhook/${bid}`,
      secret_token: r.webhook_secret,
      allowed_updates: ["message"],
    });
  } catch (e) {
    return fail(502, `Telegram не принял webhook: ${e}. Попробуйте ещё раз через минуту.`);
  }
  await sql`UPDATE bots SET active = 1 WHERE id = ${bid}`;
  return json({ id: bid, active: true, status: "activated" });
});

route("POST", /^\/api\/bots\/([^/]+)\/pause$/, async (ctx, m) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  const bid = m[1];
  const rows = await sql<{ bot_token: string; platform: string | null; active: number; vk_group_id: string | null }[]>`
    SELECT bot_token, platform, active, vk_group_id FROM bots WHERE id = ${bid} AND user_id = ${user.id} LIMIT 1`;
  if (!rows.length) return fail(404, "Бот не найден.");
  const r = rows[0];
  if ((r.platform || "telegram") === "telegram" && r.active) {
    try {
      await tgApi(r.bot_token, "deleteWebhook");
    } catch { /* webhook уже снят */ }
  }
  if ((r.platform || "telegram") === "vk" && r.active) {
    await vkUnregisterCallback(r.bot_token, r.vk_group_id || "", `${BACKEND_URL}/api/bots/vk-webhook/${bid}`);
  }
  // Instagram: подписка приложения остаётся, но бот со active=0 игнорирует сообщения.
  await sql`UPDATE bots SET active = 0 WHERE id = ${bid}`;
  return json({ id: bid, active: false, status: "paused" });
});

route("DELETE", /^\/api\/bots\/([^/]+)$/, async (ctx, m) => {
  const user = await currentUser(ctx.req);
  if (!user) return fail(401, "Требуется авторизация. Войдите в аккаунт.");
  const bid = m[1];
  const rows = await sql<{ bot_token: string; platform: string | null; active: number; vk_group_id: string | null }[]>`
    SELECT bot_token, platform, active, vk_group_id FROM bots WHERE id = ${bid} AND user_id = ${user.id} LIMIT 1`;
  if (!rows.length) return fail(404, "Бот не найден.");
  const r = rows[0];
  if ((r.platform || "telegram") === "telegram" && r.active) {
    try {
      await tgApi(r.bot_token, "deleteWebhook");
    } catch { /* webhook уже снят */ }
  }
  if ((r.platform || "telegram") === "vk" && r.active) {
    await vkUnregisterCallback(r.bot_token, r.vk_group_id || "", `${BACKEND_URL}/api/bots/vk-webhook/${bid}`);
  }
  await sql`DELETE FROM bots WHERE id = ${bid}`;
  return json({ status: "deleted" });
});

// --- Webhook Telegram ---
route("POST", /^\/api\/bot-webhook\/([^/]+)$/, async (ctx, m) => {
  const bid = m[1];
  await ensureBotVkColumns();
  const secret = ctx.req.headers.get("x-telegram-bot-api-secret-token") || "";
  const rows = await sql<BotFull[]>`
    SELECT ${sql.unsafe(BOT_COLS)}, bot_token FROM bots WHERE id = ${bid} LIMIT 1`;
  if (!rows.length || secret !== rows[0].webhook_secret) {
    return fail(403, "Недействительный webhook.");
  }
  const bot = rows[0];
  if (!bot.active) return json({ ok: true });

  const update = await ctx.req.json().catch(() => ({}));
  const message = update.message || update.edited_message || {};
  const chatId = message?.chat?.id;
  if (!chatId) return json({ ok: true });
  let text = String(message.text || "").trim();
  if (!text || text.startsWith("/start")) text = "здравствуйте, расскажите о себе";

  const stat = botStat(bot.stat_date, bot.replies_today);
  if (stat.reset) {
    await sql`UPDATE bots SET replies_today = 0, stat_date = ${stat.statDate} WHERE id = ${bid}`;
  }
  if (stat.replies >= BOT_DAILY_REPLY_LIMIT) {
    try {
      await tgApi(bot.bot_token, "sendMessage", {
        chat_id: chatId,
        text: "Сегодня я уже ответил на много вопросов и отдыхаю. Пожалуйста, напишите завтра.",
      });
    } catch { /* ignore */ }
    return json({ ok: true });
  }

  let answer: string;
  try {
    [answer] = await chatText(botSystemPrompt(bot.name, bot.role, bot.tone, bot.knowledge, bot.platform || "telegram"), text);
  } catch {
    answer = "Извините, я временно перегружен. Напишите, пожалуйста, через пару минут.";
  }
  try {
    await tgApi(bot.bot_token, "sendMessage", { chat_id: chatId, text: answer.slice(0, 4000) });
  } catch {
    return json({ ok: true });
  }
  await sql`UPDATE bots SET replies_today = replies_today + 1 WHERE id = ${bid}`;
  return json({ ok: true });
});

// Продление долгосрочного токена бота Instagram.
async function freshIgBotToken(botId: string, token: string | null, expiresAt: Date | null): Promise<string | null> {
  const exp = expiresAt ? (expiresAt instanceof Date ? expiresAt : new Date(expiresAt)) : null;
  if (token && exp && (exp.getTime() - Date.now()) / 1000 > 7 * 86400) return token;
  if (!token) return null;
  try {
    const [newToken, expiresIn] = await igRefreshToken(token);
    if (!newToken) return token;
    const newExp = new Date(Date.now() + (expiresIn || 60 * 86400) * 1000);
    await sql`UPDATE bots SET bot_token = ${newToken}, token_expires_at = ${newExp} WHERE id = ${botId}`;
    return newToken;
  } catch {
    return token;
  }
}

// --- Webhook Instagram Direct ---
route("GET", /^\/api\/bots\/ig-webhook\/([^/]+)$/, async (ctx, m) => {
  const bid = m[1];
  const url = new URL(ctx.req.url);
  const rows = await sql<{ webhook_secret: string }[]>`
    SELECT webhook_secret FROM bots WHERE id = ${bid} LIMIT 1`;
  if (!rows.length || url.searchParams.get("hub.verify_token") !== rows[0].webhook_secret) {
    return fail(403, "Недействительный verify token.");
  }
  const challenge = url.searchParams.get("hub.challenge") || "";
  return new Response(challenge, { headers: { "Content-Type": "text/plain; charset=utf-8", ...CORS } });
});

route("POST", /^\/api\/bots\/ig-webhook\/([^/]+)$/, async (ctx, m) => {
  const bid = m[1];
  await ensureBotVkColumns();
  const rows = await sql<BotFull[]>`
    SELECT ${sql.unsafe(BOT_COLS)}, bot_token FROM bots WHERE id = ${bid} LIMIT 1`;
  if (!rows.length) return fail(403, "Недействительный webhook.");
  const bot = rows[0];
  if (bot.platform !== "instagram" || !bot.active) return json({ ok: true });

  const igUserId = bot.ig_user_id || "";
  const token = await freshIgBotToken(bid, bot.bot_token, bot.token_expires_at);
  if (!token) return json({ ok: true });

  const stat = botStat(bot.stat_date, bot.replies_today);
  if (stat.reset) {
    await sql`UPDATE bots SET replies_today = 0, stat_date = ${stat.statDate} WHERE id = ${bid}`;
  }
  let replies = stat.replies;

  const payload = await ctx.req.json().catch(() => ({}));
  const events: any[] = [];
  for (const entry of payload.entry || []) for (const ev of entry.messaging || []) events.push(ev);
  for (const event of events) {
    const message = event.message || {};
    if (message.is_echo || message.is_deleted) continue;
    const text = String(message.text || "").trim();
    const senderId = String(event?.sender?.id || "");
    if (!text || !senderId || senderId === igUserId) continue;
    if (replies >= BOT_DAILY_REPLY_LIMIT) {
      try {
        await igSendMessage(token, igUserId, senderId, "Сегодня я уже ответил на много вопросов и отдыхаю. Пожалуйста, напишите завтра.");
      } catch { /* ignore */ }
      break;
    }
    let answer: string;
    try {
      [answer] = await chatText(botSystemPrompt(bot.name, bot.role, bot.tone, bot.knowledge, "instagram"), text);
    } catch {
      answer = "Извините, я временно перегружен. Напишите, пожалуйста, через пару минут.";
    }
    try {
      await igSendMessage(token, igUserId, senderId, answer);
    } catch {
      continue;
    }
    await sql`UPDATE bots SET replies_today = replies_today + 1 WHERE id = ${bid}`;
    replies += 1;
  }
  return json({ ok: true });
});

// --- Webhook ВКонтакте (Callback API) ---
// VK шлёт события на этот адрес. Формат: { type, object, group_id, secret }.
// На каждое событие отвечаем строкой "ok" (200); на confirmation — кодом.
// Токен сообщества и его id хранятся в записи бота.
route("POST", /^\/api\/bots\/vk-webhook\/([^/]+)$/, async (ctx, m) => {
  const bid = m[1];
  const okText = () => new Response("ok", { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  await ensureBotVkColumns();
  const rows = await sql<BotFull[]>`
    SELECT ${sql.unsafe(BOT_COLS)}, bot_token FROM bots WHERE id = ${bid} LIMIT 1`;
  if (!rows.length) return new Response("not found", { status: 404 });
  const bot = rows[0];
  const payload = await ctx.req.json().catch(() => ({}));
  const type = String(payload.type || "");

  // Подтверждение адреса сервера: возвращаем актуальный код подтверждения.
  if (type === "confirmation") {
    let code = bot.vk_confirm_code || "";
    try {
      const fresh = await vkConfirmationCode(bot.bot_token, bot.vk_group_id || "");
      if (fresh) code = fresh;
    } catch { /* используем сохранённый код */ }
    return new Response(code, { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }

  // Проверка секретного ключа: VK передаёт его полем secret.
  if (bot.webhook_secret && payload.secret !== bot.webhook_secret) {
    return fail(403, "Недействительный webhook.");
  }
  if (!bot.active || (bot.platform || "telegram") !== "vk" || type !== "message_new") {
    return okText();
  }

  const obj = payload.object || {};
  const message = obj.message || obj;
  const fromId = String(message.from_id || obj.from_id || "");
  let text = String(message.text || message.body || obj.body || "").trim();
  // Игнорируем исходящие и сообщения самого сообщества (from_id < 0).
  if (!fromId || fromId.startsWith("-")) return okText();
  if (!text || text === "/start" || /^начать$/i.test(text)) text = "здравствуйте, расскажите о себе";

  const stat = botStat(bot.stat_date, bot.replies_today);
  if (stat.reset) {
    await sql`UPDATE bots SET replies_today = 0, stat_date = ${stat.statDate} WHERE id = ${bid}`;
  }

  // У Callback API ВКонтакте короткий таймаут ожидания ответа, а генерация ИИ
  // может занять дольше. Поэтому подтверждаем приём сразу («ok»), а ответ
  // считаем и отправляем в фоне (EdgeRuntime.waitUntil, если он доступен).
  const process = (async () => {
    if (stat.replies >= BOT_DAILY_REPLY_LIMIT) {
      try {
        await vkSendMessage(bot.bot_token, fromId, "Сегодня я уже ответил на много вопросов и отдыхаю. Пожалуйста, напишите завтра.");
      } catch { /* ignore */ }
      return;
    }
    let answer: string;
    try {
      [answer] = await chatText(botSystemPrompt(bot.name, bot.role, bot.tone, bot.knowledge, "vk"), text);
    } catch {
      answer = "Извините, я временно перегружен. Напишите, пожалуйста, через пару минут.";
    }
    try {
      await vkSendMessage(bot.bot_token, fromId, answer.slice(0, 4000));
    } catch {
      return;
    }
    await sql`UPDATE bots SET replies_today = replies_today + 1 WHERE id = ${bid}`;
  })();

  const rt = (globalThis as any).EdgeRuntime;
  if (rt && typeof rt.waitUntil === "function") {
    rt.waitUntil(process);
    return okText();
  }
  await process;
  return okText();
});

// ============================================================================
// Диспетчер запросов
// ============================================================================
// Публичный адрес функции содержит префикс (/functions/v1/api), поэтому один и
// тот же роут доступен по нескольким путям. Перебираем все варианты.
function candidatePaths(reqUrl: string): string[] {
  const pathname = new URL(reqUrl).pathname;
  const out: string[] = [];
  const add = (v: string) => {
    if (!v) return;
    const norm = v.startsWith("/") ? v : "/" + v;
    if (!out.includes(norm)) out.push(norm);
  };
  add(pathname);
  for (const pref of ["/functions/v1/api", "/functions/v1", "/api"]) {
    if (pathname === pref) add("/");
    else if (pathname.startsWith(pref + "/")) add(pathname.slice(pref.length));
  }
  return out;
}

Deno.serve(async (req) => {
  try {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }
    const paths = candidatePaths(req.url);
    for (const path of paths) {
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = path.match(r.re);
        if (m) return await r.fn({ req, method: req.method, path }, m);
      }
    }
    return fail(404, "Такого адреса нет. Проверьте, что backend обновлён.");
  } catch (e) {
    console.error("Необработанная ошибка:", e);
    return fail(500, `Внутренняя ошибка сервера: ${(e as Error)?.message || e}`);
  }
});

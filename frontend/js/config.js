// ============ НАСТРОЙКА ПОСЛЕ ДЕПЛОЯ ============
// Backend работает на Supabase Edge Functions (функция "api").
// Публичный адрес: https://<project-ref>.supabase.co/functions/v1/api
// Фронтенд обращается к API_URL + "/api/...".
window.APP_CONFIG = {
  API_URL: "https://yapnxwamxmyobnffdhvu.supabase.co/functions/v1/api",

  // --- Прямая генерация в браузере (аварийный резерв) ----------------------
  // Используется, когда серверная генерация недоступна или вернула ошибку.
  // Ключ Pollinations удалён из кода сайта: он был виден любому в DevTools ->
  // Network и всё равно не является защитой. Здесь остаются только бесплатные
  // эндпоинты БЕЗ ключа. Качественные варианты (текст без обрезки, картинки без
  // водяного знака, резерв Cloudflare) даёт сервер.
  POLLINATIONS: {
    // Резервный текст без ключа (одна бесплатная модель, лимит ~1 запрос/45 с).
    CLASSIC: "https://text.pollinations.ai/openai/chat/completions",
    // Резерв картинки без ключа — работает всегда, но с водяным знаком pollinations.ai.
    IMAGE_FALLBACK: "https://image.pollinations.ai/prompt/",
  },
};

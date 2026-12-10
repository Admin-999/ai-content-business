// Диагностическая функция: проверяет, разрешает ли runtime Supabase Edge
// Functions исходящие TCP-соединения (нужны для прямого SMTP).
// После проверки эту функцию можно удалить.
Deno.serve(async () => {
  const targets = [
    { host: "smtp.yandex.ru", port: 465 },
    { host: "smtp.gmail.com", port: 465 },
    { host: "smtp.mail.ru", port: 465 },
    { host: "1.1.1.1", port: 53 },
  ];
  const out: Array<Record<string, unknown>> = [];
  for (const t of targets) {
    const started = Date.now();
    try {
      const conn = await Promise.race([
        Deno.connect({ hostname: t.host, port: t.port, transport: "tcp" }),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout 8s")), 8000)),
      ]) as Deno.Conn;
      try { conn.close(); } catch (_e) { /* ignore */ }
      out.push({ ...t, ok: true, ms: Date.now() - started });
    } catch (e) {
      out.push({ ...t, ok: false, err: String((e as Error)?.message || e), ms: Date.now() - started });
    }
  }
  return new Response(JSON.stringify({ status: "ok", probes: out }, null, 2), {
    headers: { "content-type": "application/json" },
  });
});

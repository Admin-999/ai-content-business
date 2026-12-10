// Разовая диагностика: проверяем SMTP Яндекс с 3 вариантами пароля.
// После проверки удалить функцию и этот workflow.
const host = "smtp.mail.ru";
const port = 465;
const user = "verrikkkkk@mail.ru";
const passwords = [
  "kolonoskop18!",
  "Kolonoskop18!",
  "kolonoskop18",
  "ScGWeGNyV",
  "q&7JU*S4^iRCASzb",
];

const te = new TextEncoder();
class S {
  c: Deno.Conn; r: ReadableStreamDefaultReader<Uint8Array>; d = new TextDecoder(); b = "";
  constructor(c: Deno.Conn) { this.c = c; this.r = c.readable.getReader(); }
  static async tls(h: string, p: number) { const c = await Deno.connectTls({ hostname: h, port: p }); return new S(c); }
  async w(s: string) { await this.c.write(te.encode(s)); }
  async rd() {
    const L: string[] = [];
    for (;;) {
      let i = -1;
      while ((i = this.b.indexOf("\r\n")) === -1) {
        const { value, done } = await this.r.read();
        if (done) throw new Error("closed");
        if (value) this.b += this.d.decode(value, { stream: true });
      }
      const l = this.b.slice(0, i); this.b = this.b.slice(i + 2); L.push(l);
      if (l.length >= 4 && l[3] === "-") continue;
      return { c: parseInt(l.slice(0, 3), 10) || 0, t: L.join("\n") };
    }
  }
  async cmd(x: string, e: number) {
    if (x) await this.w(x + "\r\n");
    const r = await this.rd();
    if (Math.floor(r.c / 100) !== e) throw new Error("SMTP " + r.c + ": " + r.t.slice(0, 200));
    return r;
  }
  close() { try { this.c.close(); } catch (_e) {} }
}

const results: Array<Record<string, unknown>> = [];
for (const pass of passwords) {
  let s: S | null = null;
  try {
    s = await S.tls(host, port);
    await s.cmd("", 2);
    await s.cmd("EHLO ai-kontet.ru", 2);
    await s.cmd("AUTH LOGIN", 3);
    await s.cmd(btoa(user), 3);
    const auth = await s.cmd(btoa(pass), 2);
    results.push({ pass: pass.slice(0, 3) + "…", ok: true, auth: auth.t.slice(0, 60) });
  } catch (e) {
    results.push({ pass: pass.slice(0, 3) + "…", ok: false, err: String((e as Error)?.message || e).slice(0, 200) });
  } finally {
    if (s) s.close();
  }
}

Deno.serve(() => new Response(JSON.stringify({ results }, null, 2), {
  headers: { "content-type": "application/json" },
}));

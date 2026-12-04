// 把 magpie 的 frame 导航到看板服务。
// magpie web 有 window.magpie.service（本服务在 magpie 域名下的转发地址）；
// 桌面窗口没有，回退到本机 127.0.0.1:<port>，端口取插件的 options.port。
(async () => {
  const DEFAULT_PORT = 3468;
  const bar = document.getElementById('bar');
  const msg = document.getElementById('msg');
  const say = (t) => { if (msg) msg.textContent = t; };
  const setBar = (pct) => { if (bar) bar.style.width = pct + '%'; };
  setBar(20);

  let port = DEFAULT_PORT;
  let service = '';
  try {
    const opts = await Promise.race([
      window.magpie?.ready ? window.magpie.ready.then(() => window.magpie.options.get()) : null,
      new Promise((r) => setTimeout(() => r(null), 4000)),
    ]);
    const n = Number(opts?.port);
    if (Number.isInteger(n) && n > 0 && n < 65536) port = n;
    service = String(window.magpie?.service || '');
  } catch {}

  const base = service
    ? service.replace(/\/+$/, '') + '/'
    : `http://127.0.0.1:${port}/`;
  // 带一个一次性参数，避免 WebView 复用旧 HTML / 旧缓存
  const target = base + (base.includes('?') ? '&' : '?') + 'r=' + Date.now();
  say('正在打开看板…');
  setBar(70);
  location.replace(target);
})();

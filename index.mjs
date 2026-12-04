// magpie 窗口里的「用量分析」页。
//
// 两层结构（照 @magpie-community/page-usage-board 的做法）：
//   1. 本文件作为 OpenCode v1 插件被 magpie 的 Bun 宿主加载。导入必须零副作用：
//      服务只在 magpie 调用 server(input, options) 时启动，并 await 到真正监听后返回。
//   2. page/index.html 是 magpie 托管的「带路页」，把窗口里的 frame 导航到本机服务
//      （桌面窗口用 http://127.0.0.1:<port>/，magpie web 优先用 window.magpie.service）。
//      真正的看板页面由本机服务提供，所以不受插件页 CSP（connect-src 'none'）的限制。
//
// console token 只存在本机配置文件里，不进 URL、不进日志；页面首次打开时粘贴一次。
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
let starting = null;

const plugin = {
  id: "codeplan-usage",
  server: async (_input, options) => {
    if (!starting) {
      const n = Number(options?.port);
      const port = Number.isInteger(n) && n > 0 && n < 65536 ? n : undefined;
      starting = import(pathToFileURL(path.join(here, "server.mjs")).href)
        .then((m) => m.startServer({ port, options }))
        .then((port) => ({ ok: true, port }))
        .catch((err) => {
          starting = null; // 允许 magpie 下次调用重试
          console.error("[codeplan-usage] server not started:", err?.message || err);
          throw err;
        });
    }
    await starting;
    return await starting;
  },
};

export default plugin;

// 手动启动入口：node index.mjs（与 server.mjs 直跑等价，走同一生命周期契约）
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  plugin.server().catch((e) => {
    console.error(`[codeplan-usage] not started: ${e?.message || e}`);
    process.exit(1);
  });
}

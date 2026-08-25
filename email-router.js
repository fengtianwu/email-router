/**
 * Cloudflare Email Worker — 正则路由
 *
 * 配置全部来自环境变量 MAIL_ROUTES,格式为有序数组:
 *   [[正则, 目标], ...]
 * 先命中先返回,具体规则写在宽泛规则前面。
 *
 * 正则匹配去掉 +tag 并转小写的本地部(local part)。
 * 目标: 邮箱字符串 | 邮箱数组(扇出到多个) | "!drop" 静默丢弃
 * 未命中任何规则则退信(550)。
 *
 * 所有目标邮箱必须已在 Email Routing → Destination Addresses 中验证。
 *
 * 配置示例(见 README):
 *   [["^(me|hi)$","you@gmail.com"],["^news-","reading@fastmail.com"]]
 */

let cached = null;

function loadRoutes(env) {
  const raw = env.MAIL_ROUTES;

  if (!raw) {
    console.log("MAIL_ROUTES 未设置");
    return [];
  }
  if (cached && cached.raw === raw) return cached.routes;

  let list;
  try {
    list = JSON.parse(raw);
  } catch (e) {
    console.log("MAIL_ROUTES 解析失败:", String(e));
    return [];
  }
  if (!Array.isArray(list)) {
    console.log("MAIL_ROUTES 不是数组");
    return [];
  }

  const routes = [];
  for (const entry of list) {
    if (!Array.isArray(entry) || entry.length < 2) {
      console.log("条目格式错误,已跳过:", JSON.stringify(entry));
      continue;
    }
    const [pattern, target] = entry;
    try {
      routes.push([new RegExp(pattern, "i"), target, pattern]);
    } catch (e) {
      console.log(`正则非法,已跳过 "${pattern}":`, String(e));
    }
  }

  cached = { raw, routes };
  return routes;
}

export default {
  async email(message, env, ctx) {
    const to = (message.to || "").toLowerCase().trim();
    const local = to.split("@")[0].split("+")[0];

    let dest = null, matched = null;
    for (const [re, target, pattern] of loadRoutes(env)) {
      if (re.test(local)) { dest = target; matched = pattern; break; }
    }

    if (dest === "!drop") {
      console.log(`丢弃 ${to} [${matched}]`);
      return;
    }

    if (dest === null) {
      console.log(`拒收 ${to}`);
      message.setReject("550 5.1.1 Recipient address rejected");
      return;
    }

    const targets = Array.isArray(dest) ? dest : [dest];
    const results = await Promise.allSettled(
      targets.map(addr => message.forward(addr))
    );

    const failed = [];
    results.forEach((r, i) => {
      if (r.status === "rejected") {
        failed.push({ addr: targets[i], reason: String(r.reason) });
      }
    });

    if (failed.length === targets.length) {
      console.log(`全部失败 ${to} [${matched}]:`, failed.map(f => f.reason).join("; "));
      message.setReject("550 5.1.1 Delivery failed");
    } else if (failed.length > 0) {
      console.log(`部分失败 ${to} [${matched}]:`, failed.map(f => `${f.addr}: ${f.reason}`).join("; "));
    } else {
      console.log(`${to} [${matched}] -> ${targets.join(", ")}`);
    }
  },
};

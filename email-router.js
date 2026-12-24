/**
 * Cloudflare Email Worker — 正则路由 + 自动回信
 *
 * 配置全部来自环境变量 MAIL_ROUTES,格式为有序数组:
 *   [[正则, 目标], ...]
 * 先命中先返回,具体规则写在宽泛规则前面。
 *
 * 正则匹配去掉 +tag 并转小写的本地部(local part)。
 * 一条正则可以匹配多个别名,如 "^(cfg-a1|cfg-b2)$",它们共用同一条规则。
 *
 * 目标:
 *   邮箱字符串 | 邮箱数组(扇出到多个)   转发(目标须在 Destination Addresses 中验证)
 *   "!drop"                              静默丢弃
 *   {"reply":"SECRET名","allow":[...]}   自动回信:发件人在 allow 列表内时,
 *                                        回信给该发件人,内容取自名为 SECRET名 的环境变量
 * 未命中任何规则则退信(550)。
 *
 * 自动回信的校验失败一律静默丢弃(不退信),不暴露别名存在。
 * 回信的发件地址是收信的那个别名;内容请放在 Secret 里,不要写进 MAIL_ROUTES。
 *
 * 可选变量:
 *   REPLY_REQUIRE_AUTH  设为 "0" 则不检查 DKIM/SPF,默认检查
 *
 * 配置示例(不同别名组、不同发件人、不同内容):
 *   [
 *     ["^(cfg-a1|cfg-a2)$", {"reply":"CONTENT_A","allow":["me@icloud.com","me2@outlook.com"]}],
 *     ["^cfg-b1$",          {"reply":"CONTENT_B","allow":["friend@icloud.com"]}],
 *     ["^(me|hi)$",         "you@gmail.com"],
 *     ["^news-",            "reading@fastmail.com"]
 *   ]
 */

import { EmailMessage } from "cloudflare:email";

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

/** 从 From 头里取出邮箱地址(支持 "Name <a@b.com>" 和裸地址) */
function extractAddr(header) {
  const m = header.match(/<([^<>\s]+)>/) || header.match(/([^\s<>"]+@[^\s<>"]+)/);
  return m ? m[1].toLowerCase().trim() : "";
}

/**
 * 自动回信:校验发件人在该规则的 allow 列表内 → 校验 DKIM/SPF → 回信给该发件人。
 * 任何校验失败都静默丢弃(不退信),避免向外界暴露这个别名存在。
 */
async function handleReply(message, env, to, matched, cfg) {
  const rawAllow = Array.isArray(cfg.allow) ? cfg.allow.join(",") : String(cfg.allow || "");
  const allowedList = rawAllow.toLowerCase().split(/[\s,;]+/).filter(Boolean);
  const payload = cfg.secret ? env[cfg.secret] : undefined;

  if (allowedList.length === 0 || !payload) {
    console.log(`回信配置不完整(allow 或内容变量 "${cfg.secret}" 缺失) [${matched}]`);
    return;
  }

  // 发件人:信封发件人必须在列表内,且 From 头的地址与之一致
  const sender = (message.from || "").toLowerCase().trim();
  const headerAddr = extractAddr(message.headers.get("from") || "");
  if (!allowedList.includes(sender) || headerAddr !== sender) {
    console.log(`回信:发件人不在允许列表,已丢弃 ${to}`);
    return;
  }

  // 防伪造:要求 DKIM 或 SPF 通过
  if (env.REPLY_REQUIRE_AUTH !== "0") {
    const auth = (message.headers.get("authentication-results") || "").toLowerCase();
    if (!/dkim=pass|spf=pass/.test(auth)) {
      console.log(`回信:DKIM/SPF 未通过,已丢弃 ${to}`);
      return;
    }
  }

  // reply 的 From 必须是收到邮件的那个地址
  const replyFrom = message.to;
  const domain = replyFrom.split("@")[1] || "localhost";
  const origId = message.headers.get("message-id") || "";

  // 附件内容转 base64(UTF-8),每 76 字符换行
  const bytes = new TextEncoder().encode(payload);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  const b64 = btoa(bin).replace(/.{1,76}/g, "$&\r\n").trimEnd();

  const boundary = "b_" + crypto.randomUUID().replace(/-/g, "");
  const lines = [
    `From: <${replyFrom}>`,
    `To: <${sender}>`,
    `Subject: Memo`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
  ];
  if (origId) {
    lines.push(`In-Reply-To: ${origId}`, `References: ${origId}`);
  }
  lines.push(
    `MIME-Version: 1.0`,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    ``,
    `--${boundary}`,
    `Content-Type: text/plain; charset=utf-8`,
    ``,
    `Hello, the memo is attached. Please have a look.`,
    ``,
    `--${boundary}`,
    `Content-Type: text/plain; charset=utf-8; name="memo.txt"`,
    `Content-Disposition: attachment; filename="memo.txt"`,
    `Content-Transfer-Encoding: base64`,
    ``,
    b64,
    ``,
    `--${boundary}--`,
    ``
  );

  try {
    await message.reply(new EmailMessage(replyFrom, sender, lines.join("\r\n")));
    console.log(`回信已发送 ${to} -> ${sender} [${matched}]`);
  } catch (e) {
    console.log(`回信失败 ${to} -> ${sender} [${matched}]:`, String(e));
  }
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

    if (dest && typeof dest === "object" && !Array.isArray(dest) && dest.reply) {
      await handleReply(message, env, to, matched,
        { allow: dest.allow, secret: dest.reply });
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

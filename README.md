# email-router

基于正则表达式的 Cloudflare Email Worker,按收件地址将邮件路由 / 转发 / 丢弃 / 拒收到指定目标邮箱。

## 特性

- 规则由环境变量 `MAIL_ROUTES` 配置,无需改代码、重新部署即可调整路由
- 按顺序匹配,先命中先返回(具体规则要写在宽泛规则前面)
- 匹配前会去掉收件地址的 `+tag` 并转小写
- 支持单目标转发、多目标扇出(数组)、静默丢弃(`"!drop"`)
- 未命中任何规则时退信(SMTP 550)
- 转发失败时记录日志,并按失败情况返回退信或部分失败提示

## 部署

1. 在 Cloudflare 控制台为域名开启 Email Routing,并将所有目标邮箱加入 **Destination Addresses** 完成验证。
2. 用 [wrangler](https://developers.cloudflare.com/workers/wrangler/) 部署本 Worker:

   ```bash
   wrangler deploy email-router.js
   ```

3. 在 Worker 的环境变量中添加 `MAIL_ROUTES`(见下方格式),值为一个 JSON 字符串。
4. 在 Email Routing 规则中,将 `Catch-all` 或指定地址路由到本 Worker。

## MAIL_ROUTES 格式

一个有序数组,每项为 `[正则, 目标]`:

```json
[
  ["^(me|hi)$", "you@gmail.com"],
  ["^news-[a-z0-9]{2}$", "reading@fastmail.com"],
  ["^(team|all)$", ["you@gmail.com", "teammate@gmail.com"]],
  ["^spam-", "!drop"]
]
```

- **正则**:匹配收件地址去掉 `+tag` 并转小写后的本地部(local part),不区分大小写
- **目标**:
  - 单个邮箱字符串 → 转发到该地址
  - 邮箱数组 → 扇出转发到多个地址
  - `"!drop"` → 静默丢弃,不转发也不退信
- 所有作为目标的邮箱都必须已在 Destination Addresses 中验证,否则转发会失败

规则按数组顺序依次匹配,第一个命中的规则生效,因此更具体的规则应写在更宽泛的规则前面。

## 日志

所有路由决策(命中规则、转发结果、拒收、丢弃)都会通过 `console.log` 输出,可在 Cloudflare Workers 的日志 / Tail 中查看。

## License

[GPL-3.0](LICENSE)

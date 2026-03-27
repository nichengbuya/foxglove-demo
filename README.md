## MCAP Example Project

这是一个基于 Next.js 的 MCAP 示例项目，当前重点演示两件事：

- 首页提供一个更像“示例站点”的入口，而不是默认模板。
- `/download` 页面会通过服务端 API 动态生成并下载一个最小但合法的 `.mcap` 文件。

下载到的示例文件包含：

- Header
- Schema
- Channel
- 3 条 Message
- Data End
- Summary section
- Summary Offset
- Footer

## Start

运行开发环境：

```bash
npm run dev
```

打开 [http://localhost:3000](http://localhost:3000)。

## Project Structure

- `src/app/page.tsx`: MCAP 示例项目首页
- `src/app/download/page.tsx`: 下载入口页
- `src/app/api/download/route.ts`: 生成并返回 `.mcap` 文件
- `src/lib/mcap.ts`: 轻量 MCAP writer，实现记录拼装和二进制输出

## Notes

- 当前实现没有引入额外 MCAP npm 包，而是直接按 MCAP 官方结构写出一个最小示例文件。
- 这个仓库后续很适合继续加上传解析页、消息预览页或真实日志导出能力。

## Verify

你可以启动项目后点击下载按钮，确认浏览器拿到的是 `.mcap` 文件。需要的话，也可以再接一个解析器页面把内容读出来。

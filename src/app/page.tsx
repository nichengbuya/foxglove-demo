'use client';

import Link from 'next/link';

export default function HomePage() {
  return (
    <main className="page-shell">
      <section className="hero-card">
        <span className="eyebrow">Next.js + MCAP</span>
        <h1>把这个项目改造成一个可直接演示的 MCAP 示例站点</h1>
        <p className="hero-copy">
          现在的仓库以 MCAP 为主线：你可以直接下载示例文件、查看项目用途，并把它继续扩展成机器人日志、
          传感器录包或 Foxglove 调试用的小型 demo。
        </p>

        <div className="button-row">
          <Link className="primary-link" href="/viewer">
            打开 Viewer
          </Link>
          <Link className="primary-link" href="/download">
            打开 MCAP 下载页
          </Link>
          <a
            className="ghost-link"
            href="https://mcap.dev/spec"
            target="_blank"
            rel="noreferrer"
          >
            查看 MCAP 规范
          </a>
        </div>
      </section>

      <section className="info-grid">
        <article className="info-card">
          <h2>本地上传解析</h2>
          <p>第一版 viewer 已经可以读取本地 `.mcap` 文件，并展示基础元数据和 topic 列表。</p>
        </article>

        <article className="info-card">
          <h2>示例下载</h2>
          <p>服务端实时生成一个 `.mcap` 文件，包含 header、schema、channel、messages 和 summary。</p>
        </article>

        <article className="info-card">
          <h2>前端入口清晰</h2>
          <p>现在已经有下载页和 viewer，两条主线都围绕后续的 Foxglove 风格 demo 展开。</p>
        </article>
      </section>
    </main>
  );
}

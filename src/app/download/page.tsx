'use client';

import { postDownload } from '@/utils';
import Link from 'next/link';

export default function DownloadPage() {
  const handleDownload = () => {
    postDownload({
      url: '/api/download',
      params: {
        fileName: 'demo-joint-states.mcap',
      },
    });
  };

  return (
    <main className="page-shell">
      <section className="hero-card">
        <span className="eyebrow">MCAP Example</span>
        <h1>下载一个最小但合法的 MCAP 示例文件</h1>
        <p className="hero-copy">
          这个页面会调用服务端 API，动态生成一个包含 schema、channel、message、
          summary 和 footer 的 `.mcap` 文件，适合用来演示格式结构或做本地联调。
        </p>

        <div className="button-row">
          <button className="primary-button" onClick={handleDownload}>
            下载示例 MCAP
          </button>
          <Link className="ghost-link" href="/viewer">
            打开 Viewer
          </Link>
          <Link className="ghost-link" href="/">
            返回首页
          </Link>
        </div>
      </section>

      <section className="info-grid">
        <article className="info-card">
          <h2>文件里包含什么</h2>
          <p>1 个 schema、1 个 channel、3 条 JSON 消息，以及 summary offset。</p>
        </article>

        <article className="info-card">
          <h2>消息内容</h2>
          <p>主题是 `/demo/joint_states`，数据使用 JSON 编码，模拟机械臂关节状态。</p>
        </article>

        <article className="info-card">
          <h2>适合什么场景</h2>
          <p>适合做下载示例、格式学习、解析器调试，或者作为后续机器人数据演示的起点。</p>
        </article>
      </section>
    </main>
  );
}

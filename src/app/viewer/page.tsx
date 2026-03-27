'use client';

import { parseMcapSummary, type McapViewerSummary } from '@/lib/mcap-browser';
import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;

  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unitIndex = 0;

  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  return `${value.toFixed(value >= 10 ? 1 : 2)} ${units[unitIndex]}`;
}

export default function ViewerPage() {
  const [summary, setSummary] = useState<McapViewerSummary | null>(null);
  const [selectedFileName, setSelectedFileName] = useState('');
  const [error, setError] = useState('');
  const [isDragging, setIsDragging] = useState(false);
  const [isLoadingDefault, setIsLoadingDefault] = useState(true);

  const topicCountLabel = useMemo(() => {
    if (!summary) return '还没有加载文件';
    return `共 ${summary.topics.length} 个 topic`;
  }, [summary]);

  const handleFile = async (file: File) => {
    try {
      setError('');
      setSelectedFileName(file.name);
      const arrayBuffer = await file.arrayBuffer();
      const nextSummary = parseMcapSummary(arrayBuffer);
      setSummary(nextSummary);
    } catch (nextError) {
      setSummary(null);
      setError(nextError instanceof Error ? nextError.message : '解析 MCAP 文件失败。');
    }
  };

  useEffect(() => {
    const loadDefaultSample = async () => {
      try {
        setIsLoadingDefault(true);
        setError('');

        const response = await fetch('/api/download', { method: 'GET' });
        if (!response.ok) {
          throw new Error(`加载默认样例失败: ${response.status}`);
        }

        const arrayBuffer = await response.arrayBuffer();
        const nextSummary = parseMcapSummary(arrayBuffer);

        setSelectedFileName('demo-joint-states.mcap');
        setSummary(nextSummary);
      } catch (nextError) {
        setError(nextError instanceof Error ? nextError.message : '加载默认样例失败。');
      } finally {
        setIsLoadingDefault(false);
      }
    };

    void loadDefaultSample();
  }, []);

  return (
    <main className="page-shell">
      <section className="hero-card">
        <span className="eyebrow">MCAP Viewer MVP</span>
        <h1>先用内置 MCAP 样例跑通，再支持你上传自己的文件</h1>
        <p className="hero-copy">
          这是我们做 Foxglove 风格小型 demo 的第一步。页面打开时会自动加载项目内置的
          `.mcap` 样例，你也可以随时切换成自己本地的文件继续调试。
        </p>

        <div className="button-row">
          <Link className="primary-link" href="/download">
            先下载示例 MCAP
          </Link>
          <button
            className="ghost-button"
            onClick={async () => {
              setSummary(null);
              setSelectedFileName('');
              setError('');
              setIsLoadingDefault(true);

              try {
                const response = await fetch('/api/download', { method: 'GET' });
                if (!response.ok) {
                  throw new Error(`加载默认样例失败: ${response.status}`);
                }

                const arrayBuffer = await response.arrayBuffer();
                const nextSummary = parseMcapSummary(arrayBuffer);
                setSelectedFileName('demo-joint-states.mcap');
                setSummary(nextSummary);
              } catch (nextError) {
                setError(nextError instanceof Error ? nextError.message : '加载默认样例失败。');
              } finally {
                setIsLoadingDefault(false);
              }
            }}
            type="button"
          >
            重新加载默认样例
          </button>
          <Link className="ghost-link" href="/">
            返回首页
          </Link>
        </div>
      </section>

      <section
        className={`dropzone-card ${isDragging ? 'dropzone-active' : ''}`}
        onDragEnter={(event) => {
          event.preventDefault();
          setIsDragging(true);
        }}
        onDragOver={(event) => {
          event.preventDefault();
          setIsDragging(true);
        }}
        onDragLeave={(event) => {
          event.preventDefault();
          if (event.currentTarget === event.target) {
            setIsDragging(false);
          }
        }}
        onDrop={async (event) => {
          event.preventDefault();
          setIsDragging(false);
          const file = event.dataTransfer.files[0];
          if (file) {
            await handleFile(file);
          }
        }}
      >
        <div>
          <p className="dropzone-title">拖拽 `.mcap` 文件到这里</p>
          <p className="dropzone-copy">
            {isLoadingDefault
              ? '内置样例正在加载中，你也可以直接选择自己的文件覆盖它。'
              : '默认样例已经就绪，你也可以点击下面按钮切换成自己的文件。'}
          </p>
        </div>

        <label className="primary-button upload-button">
          选择 MCAP 文件
          <input
            type="file"
            accept=".mcap,application/octet-stream"
            className="sr-only"
            onChange={async (event) => {
              const file = event.target.files?.[0];
              if (file) {
                await handleFile(file);
              }
            }}
          />
        </label>

        {selectedFileName ? <p className="dropzone-file">当前文件：{selectedFileName}</p> : null}
        {error ? <p className="error-text">{error}</p> : null}
      </section>

      <section className="viewer-layout">
        <article className="viewer-panel">
          <div className="panel-header">
            <h2>文件概览</h2>
            <span className="panel-note">{selectedFileName || '未加载文件'}</span>
          </div>

          <div className="stats-grid">
            <div className="stat-box">
              <span>文件大小</span>
              <strong>{summary ? formatBytes(summary.fileSize) : '--'}</strong>
            </div>
            <div className="stat-box">
              <span>Schemas</span>
              <strong>{summary?.schemaCount ?? '--'}</strong>
            </div>
            <div className="stat-box">
              <span>Channels</span>
              <strong>{summary?.channelCount ?? '--'}</strong>
            </div>
            <div className="stat-box">
              <span>Messages</span>
              <strong>{summary?.messageCount ?? '--'}</strong>
            </div>
          </div>

          <div className="meta-list">
            <div className="meta-row">
              <span>Profile</span>
              <strong>{summary?.profile || '未提供'}</strong>
            </div>
            <div className="meta-row">
              <span>Library</span>
              <strong>{summary?.library || '未提供'}</strong>
            </div>
            <div className="meta-row">
              <span>Chunk 记录</span>
              <strong>{summary ? String(summary.chunkCount) : '--'}</strong>
            </div>
          </div>

          {summary?.warnings.map((warning) => (
            <p className="warning-text" key={warning}>
              {warning}
            </p>
          ))}
        </article>

        <article className="viewer-panel">
          <div className="panel-header">
            <h2>Topic 列表</h2>
            <span className="panel-note">{topicCountLabel}</span>
          </div>

          {summary && summary.topics.length > 0 ? (
            <div className="topic-list">
              {summary.topics.map((topic) => (
                <div className="topic-row" key={topic.id}>
                  <div>
                    <p className="topic-name">{topic.topic}</p>
                    <p className="topic-meta">
                      channel #{topic.id} · schema #{topic.schemaId} · {topic.messageEncoding}
                    </p>
                  </div>
                  <strong className="topic-count">{topic.messageCount}</strong>
                </div>
              ))}
            </div>
          ) : (
            <p className="empty-text">上传文件后，这里会显示解析出的 topic 列表。</p>
          )}
        </article>
      </section>
    </main>
  );
}

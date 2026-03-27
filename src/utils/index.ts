// utils/postDownload.ts

export function postDownload({
  url,
  params = {},
  target = '_self',
}: {
  url: string;
  params?: Record<string, string | number | boolean>;
  target?: '_self' | '_blank';
}) {
  const form = document.createElement('form');
  form.method = 'POST';
  form.action = url;
  form.target = target; // 可选 _blank 也行
  form.style.display = 'none';

  form.setAttribute('rel', 'noopener noreferrer'); // 保险

  // 避免被 Next.js App Router 劫持
  form.setAttribute('data-nx-ignore', 'true');

  // 添加参数
  Object.entries(params).forEach(([key, value]) => {
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = key;
    input.value = String(value);
    form.appendChild(input);
  });

  document.body.appendChild(form);
  form.submit();
  document.body.removeChild(form);
}

/**
 * VeritasPDF — 渲染入口
 *
 * 挂载 <App /> 到 #root，并加载全局样式（Tailwind v4 + --vp-* 主题令牌）。
 * StrictMode 保留：开发期能立刻暴露副作用清理问题（PDF 渲染、selectionchange 监听、
 * 全文翻译任务的 pause/resume 都需要正确的清理路径）。
 */

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import App from './App';
import './index.css';

const container = document.getElementById('root');

if (!container) {
  throw new Error('Root container #root was not found in index.html.');
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

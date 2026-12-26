/// <reference types="vite/client" />
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import 'katex/dist/katex.min.css';
import './styles.css';
import { App } from './App.tsx';

const mountNode = document.getElementById('root');
if (!mountNode) {
  throw new Error('Missing #root container in index.html');
}

createRoot(mountNode).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

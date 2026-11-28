import { StrictMode, useLayoutEffect } from 'react';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import './styles/app.css';
import './styles/themePanel.css';
import { App } from './App';
import { bootTheme, revealBootRoot } from './lib/bootTheme';
import { CoreClient } from './rpc/client';

/** 首次提交后、浏览器绘制前取消隐藏，应用树与取消隐藏出现在同一帧。 */
function RevealOnCommit({ children }: { children: ReactNode }) {
  useLayoutEffect(() => revealBootRoot(), []);
  return children;
}

// 同一个 CoreClient 交给 App：握手只发生一次，App 复用其结果（含失败横幅路径）。
const core = new CoreClient();

void bootTheme(core).then((boot) => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <RevealOnCommit>
        <App client={core} boot={boot} />
      </RevealOnCommit>
    </StrictMode>
  );
});

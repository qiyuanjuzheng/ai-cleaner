import { StrictMode, useLayoutEffect } from 'react';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import './styles/app.css';
import './styles/themePanel.css';
// 放在组件样式之后：其 Reduced_Motion 块需覆盖同优先级的组件规则。
import './styles/motion.css';
import './styles/themeTransition.css';
import './styles/decorations.css';
import { App } from './App';
import type { AppExtensions } from './appExtensions';
import { bootTheme, revealBootRoot } from './lib/bootTheme';
import { installCircleTransition } from './lib/circleTransition';
import { installKiroweenTransitions } from './lib/kiroweenTransitions';
import { CoreClient } from './rpc/client';

/** 首次提交后、浏览器绘制前取消隐藏，应用树与取消隐藏出现在同一帧。 */
function RevealOnCommit({ children }: { children: ReactNode }) {
  useLayoutEffect(() => revealBootRoot(), []);
  return children;
}

export function mountApp(extensions?: AppExtensions): void {
  // 同一个 CoreClient 交给 App：握手只发生一次，App 复用其结果（含失败横幅路径）。
  const core = new CoreClient();

  // 生产环境下屏蔽 WebView2/WKWebView 自带的系统右键菜单（里面的“重新加载”等项与应用功能无关）。
  // 开发模式保留，便于用右键“检查元素”调试。
  if (!import.meta.env.DEV) {
    window.addEventListener('contextmenu', (event) => {
      event.preventDefault();
    });
  }

  installCircleTransition();
  installKiroweenTransitions();

  void bootTheme(core).then((boot) => {
    createRoot(document.getElementById('root')!).render(
      <StrictMode>
        <RevealOnCommit>
          <App client={core} boot={boot} extensions={extensions} />
        </RevealOnCommit>
      </StrictMode>
    );
  });
}

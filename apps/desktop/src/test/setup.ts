import '@testing-library/jest-dom/vitest';

// Pin default jsdom language to zh-CN so existing Chinese-copy test suites
// stay deterministic regardless of host OS locale; bilingual tests override explicitly.
if (typeof navigator !== 'undefined') {
  Object.defineProperty(navigator, 'language', {
    configurable: true,
    value: 'zh-CN',
  });
  Object.defineProperty(navigator, 'languages', {
    configurable: true,
    value: ['zh-CN'],
  });
}

if (typeof window !== 'undefined' && !window.matchMedia) {
  window.matchMedia = (query: string) =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList;
}

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

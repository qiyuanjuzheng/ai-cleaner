// 在首帧绘制前按 UA 预判平台，写入 <html data-platform>，让 index.html 的启动样式在 macOS 上
// 保持透明背景、在其他平台显示中性背景。与 src/rpc/client.ts 的 detectBrowserPlatform 规则一致。
// 握手成功后 bootTheme 会用核心返回的平台覆盖这里的预判。
(function () {
  var ua = ((navigator.platform || '') + ' ' + (navigator.userAgent || '')).toLowerCase();
  var platform = ua.indexOf('win') !== -1 ? 'windows' : ua.indexOf('linux') !== -1 ? 'linux' : 'macos';
  document.documentElement.setAttribute('data-platform', platform);
})();

# snow

若由于网页开启严格csp导致无法运行，可以使用油猴等插件添加用户脚本，或通过在浏览器console运行下面的代码，再复制snow.user.js的源码并在网页空白处点击左键添加新的下雪书签~
document.addEventListener('click', async () => {
  const raw = await navigator.clipboard.readText();
  // 精准移除所有行首注释与行尾注释（保护字符串内的 https:// 和 http://）
  const noComments = raw.replace(/^\s*\/\/.*$/gm, '').replace(/(\s)\/\/.*$/gm, '$1');
  const compact = noComments.replace(/\n+/g, '\n').trim();
  const bookmarklet = 'javascript:' + encodeURIComponent(
    `(()=>{if(window.__SNOW_EAVES_CLEANUP__){window.__SNOW_EAVES_CLEANUP__();delete window.__SNOW_EAVES_CLEANUP__;}else{${compact}}})();`
  );
  await navigator.clipboard.writeText(bookmarklet);
  alert('✅ 打包成功（长度 ' + bookmarklet.length + ' 字符）！现在直接右键书签 -> 修改 -> 粘贴到网址框保存，Gemini 也能点书签下雪啦！');
}, { once: true });
console.log('👉 复制好 v4.2 完整代码后，在网页空白处随便点一下左键即可自动转换！');

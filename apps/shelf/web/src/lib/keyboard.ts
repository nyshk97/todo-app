import type { KeyboardEvent } from "react";

/**
 * IMEで変換中の文字を確定・取り消すキー（Enter・Escapeなど）か。入力欄のEnter・Escapeの処理は、これがtrueなら何もしない。
 *
 * isComposingだけでは足りない。Safari・WKWebView（TodoMacのshelfのパネル）は、確定のEnterのkeydownより先に
 * compositionendを送るので、そのkeydownではisComposingがfalseになる。keyCodeは229のままなので、両方を見る。
 * Chromeは確定のEnterでもisComposingがtrueになる。
 */
export function isImeKey(e: KeyboardEvent): boolean {
  return e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229;
}

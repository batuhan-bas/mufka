// Math in notes ($…$, $$…$$) drawn with KaTeX. katex.render builds the DOM
// itself (no innerHTML); trust stays off, so \href, \includegraphics and the
// like are not run. A formula KaTeX cannot read shows its source in red.
import katex from 'katex';
import 'katex/dist/katex.min.css';

export function mathNode(tex, display) {
  const e = document.createElement(display ? 'div' : 'span');
  e.className = display ? 'math math-block' : 'math';
  katex.render(tex, e, { displayMode: display, throwOnError: false, strict: false });
  return e;
}

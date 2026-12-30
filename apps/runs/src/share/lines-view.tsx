// Long text drawn in blocks. The webview lays out only the blocks near the window, so a run of
// 20,000 steps opens at once, and the whole text is still in the page to read, select and copy.

const PER_BLOCK = 100
const LINE_PX = 18

export function LinesView({ lines, wrap = false }: { readonly lines: readonly string[]; readonly wrap?: boolean }) {
  const blocks = Array.from({ length: Math.ceil(lines.length / PER_BLOCK) }, (_, i) => lines.slice(i * PER_BLOCK, (i + 1) * PER_BLOCK))
  return blocks.map((block, i) => (
    <div key={i} style={{ contentVisibility: 'auto', containIntrinsicSize: `auto ${String(block.length * LINE_PX)}px` }}>
      {block.map((line, j) => (
        <span key={j} className={wrap ? 'block [overflow-wrap:anywhere] whitespace-pre-wrap' : 'block whitespace-pre'}>{line}</span>
      ))}
    </div>
  ))
}

/** 二维码生成：直接拼 SVG 节点，不用 innerHTML，桌面/手机同一套。 */
import qrcode from 'qrcode-generator'

const SVG_NS = 'http://www.w3.org/2000/svg'

/** 把二维码画进一个 SVG 元素；颜色固定黑底白底，保证暗色主题下也能扫。 */
export function qrElement(text: string, size = 240): SVGSVGElement {
  const qr = qrcode(0, 'M')
  qr.addData(text)
  qr.make()
  const count = qr.getModuleCount()
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('xmlns', SVG_NS)
  svg.setAttribute('viewBox', `0 0 ${count} ${count}`)
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('shape-rendering', 'crispEdges')

  const background = document.createElementNS(SVG_NS, 'rect')
  background.setAttribute('x', '0')
  background.setAttribute('y', '0')
  background.setAttribute('width', String(count))
  background.setAttribute('height', String(count))
  background.setAttribute('fill', '#ffffff')
  svg.appendChild(background)

  for (let row = 0; row < count; row += 1) {
    for (let col = 0; col < count; col += 1) {
      if (!qr.isDark(row, col)) continue
      const cell = document.createElementNS(SVG_NS, 'rect')
      cell.setAttribute('x', String(col))
      cell.setAttribute('y', String(row))
      cell.setAttribute('width', '1')
      cell.setAttribute('height', '1')
      cell.setAttribute('fill', '#000000')
      svg.appendChild(cell)
    }
  }
  return svg
}

export function qrSvg(text: string, cellSize = 6, margin = 3): string {
  const qr = qrcode(0, 'M')
  qr.addData(text)
  qr.make()
  return qr.createSvgTag({ cellSize, margin, scalable: true })
}

export function qrDataUrl(text: string, cellSize = 6, margin = 3): string {
  const qr = qrcode(0, 'M')
  qr.addData(text)
  qr.make()
  return qr.createDataURL(cellSize, margin)
}

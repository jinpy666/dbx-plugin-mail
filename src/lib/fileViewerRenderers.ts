/**
 * 邮件附件多格式预览渲染器装配（参考 ssh/files 插件的 filesStudioRenderers.ts）：
 * 显式装配邮件附件高频格式所需的 renderer 子包，避免全量 preset-all 引入 CAD/3D/地理等长尾体积：
 *   - renderer-text                 文本/代码/markdown/HTML/ipynb
 *   - renderer-pdf                  PDF（内置 pdf.js，沙箱 iframe 内不依赖原生 PDF 插件）
 *   - renderer-image                png/jpg/webp/svg/gif/bmp/tiff/avif/heic/jxl
 *   - renderer-spreadsheet          xlsx/xls/csv/tsv/dbf/ods 等电子表格
 *   - renderer-word                 docx/doc/rtf/odt/odp 文档
 *   - renderer-media                音视频（mp3/wav/flac/ogg/aac/mp4/webm/mov/mkv/midi 等）
 *   - renderer-presentation/pptx    pptx/pptm/potx/potm/ppsx/ppsm（OOXML 演示文稿；避开 18MB .ppt WASM+CJK 字体）
 *   - renderer-ofd                  ofd 电子公文/电子发票
 *   - renderer-mindmap              xmind 思维导图
 * 附带 4 个小体积 capability 增强（CJK PDF 字体修复 / RTF / diff+gzip / MIDI）。
 */
import textRenderer from '@file-viewer/renderer-text'
import pdfRenderer from '@file-viewer/renderer-pdf'
import imageRenderer from '@file-viewer/renderer-image'
import spreadsheetRenderer from '@file-viewer/renderer-spreadsheet'
import wordRenderer from '@file-viewer/renderer-word'
import mediaRenderer from '@file-viewer/renderer-media'
import ofdRenderer from '@file-viewer/renderer-ofd'
import mindmapRenderer from '@file-viewer/renderer-mindmap'
import { pptxRenderer } from '@file-viewer/renderer-presentation/pptx'
import '@file-viewer/capability-pdf-identity-repair'
import '@file-viewer/capability-rtf'
import '@file-viewer/capability-text-tools'
import '@file-viewer/capability-midi'

export const mailPreviewRenderers = {
  id: 'mail-preview-renderers',
  label: 'Mail attachment renderer preset',
  renderers: [
    textRenderer,
    pdfRenderer,
    imageRenderer,
    spreadsheetRenderer,
    wordRenderer,
    mediaRenderer,
    pptxRenderer,
    ofdRenderer,
    mindmapRenderer,
  ],
}

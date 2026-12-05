/**
 * 内嵌多格式渲染器包装（参考 ssh/frontend/src/components/FileViewerPreview.vue）：
 * 将附件字节/Blob 包装为 File + ObjectURL 交给 @file-viewer/react，
 * 跟随宿主明暗主题并在卸载或切换附件时回收 ObjectURL。
 */
import { useCallback, useEffect, useMemo } from 'react'
import { FileViewer, type ViewerOptions, type ViewerState } from '@file-viewer/react'
import { mailPreviewRenderers } from '../../lib/fileViewerRenderers'
import { extensionFor, extensionForMime } from '../../lib/previewResolver'

export interface FileViewerPreviewProps {
  source: Blob | File
  fileName?: string
  mime?: string
  theme: 'light' | 'dark'
  locale?: string
  className?: string
  onError?: (error: unknown) => void
}

export function FileViewerPreview({
  source,
  fileName,
  mime,
  theme,
  locale,
  className,
  onError,
}: FileViewerPreviewProps) {
  const resolved = useMemo(() => {
    const name = fileName || (source instanceof File ? source.name : 'attachment')
    const mimeType = mime || source.type || undefined
    // @file-viewer/core 的 source.type 语义是「文件扩展名」（如 pdf/xlsx/docx），而非 MIME；
    // 传 MIME 会导致核心拼接 `.application/pdf` 而判为不支持。
    const ext = extensionFor(name) || (mimeType ? extensionForMime(mimeType) : '')
    const file = new File([source], name, mimeType ? { type: mimeType } : undefined)
    const url = URL.createObjectURL(file)
    return { file, url, name, ext }
  }, [source, fileName, mime])

  useEffect(() => {
    return () => {
      URL.revokeObjectURL(resolved.url)
    }
  }, [resolved.url])

  const options = useMemo<ViewerOptions>(
    () => ({
      toolbar: false,
      search: { enabled: false },
      theme,
      locale: locale === 'zh-CN' || locale === 'zh-TW' ? 'zh-CN' : 'en-US',
      ui: { surfaceBackground: 'transparent' },
      rendererMode: 'replace',
      preset: mailPreviewRenderers,
    }),
    [theme, locale],
  )

  const handleStateChange = useCallback(
    (state: ViewerState) => {
      if (state.error) {
        onError?.(state.error)
      }
    },
    [onError],
  )

  return (
    <FileViewer
      file={resolved.file}
      url={resolved.url}
      name={resolved.name}
      filename={resolved.name}
      type={resolved.ext || undefined}
      size={resolved.file.size}
      options={options}
      className={className}
      onStateChange={handleStateChange}
    />
  )
}

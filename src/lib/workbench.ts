/**
 * DBX 工作台集成：标签页标题、外部链接。
 *
 * 两者都是 optional 降级：没有宿主桥（`npm run dev` / 浏览器直连）时静默跳过，
 * 宿主不声明对应权限时调用失败也只回退，不影响邮件主流程。
 */
import { bridge } from './bridge'

/** 更新当前工作台标签页标题；`null` 恢复宿主默认标题。需要 host.workbench。
 *
 * HARM-4：调用前做能力探测——`capabilities.workbenchTitle === false`（宿主
 * 显式声明不支持）时静默跳过；缺键视为支持（老宿主行为不变），请求失败
 * 同样静默降级，不影响邮件主流程。 */
export function setWorkbenchTitle(title: string | null): void {
  const host = bridge()
  if (!host) return
  const capabilities = (host as { capabilities?: Record<string, unknown> }).capabilities
  if (capabilities && capabilities.workbenchTitle === false) return
  void host.request('host.setTitle', { title }).catch(() => {
    /* 宿主不支持或未声明 host.workbench */
  })
}

/**
 * 订阅工作台关闭（Host API 1.2 optional，`workbench.onClose`）。
 * 宿主不支持 / 方法缺失时返回 no-op——调用方按 optional 降级，不做兜底轮询。
 */
export function onWorkbenchClose(handler: () => void): () => void {
  const host = bridge()
  const workbench = (host as { workbench?: unknown } | undefined)?.workbench
  if (!workbench || typeof workbench !== 'object') return () => {}
  const onClose = (workbench as { onClose?: unknown }).onClose
  if (typeof onClose !== 'function') return () => {}
  try {
    const off = (onClose as (listener: () => void) => unknown).call(workbench, handler)
    return typeof off === 'function' ? (off as () => void) : () => {}
  } catch {
    return () => {}
  }
}

/**
 * 打开邮件里的外部链接。
 *
 * 优先 `host.openUrl`（宿主按 `host.openUrl:<origin>` 白名单放行）；未声明
 * origin 时再试 `window.open`，最后把 URL 复制到剪贴板并告知用户——绝不
 * 让链接把插件自己的 iframe 导航走。
 */
export async function openExternalLink(url: string): Promise<'opened' | 'copied'> {
  const host = bridge()
  if (!host) {
    window.open(url, '_blank', 'noopener,noreferrer')
    return 'opened'
  }
  try {
    const result = (await host.request('host.openUrl', { url })) as { opened?: boolean }
    if (result?.opened) return 'opened'
  } catch {
    /* origin 未声明或宿主不支持 */
  }
  try {
    const opened = window.open(url, '_blank', 'noopener,noreferrer')
    if (opened) return 'opened'
  } catch {
    /* sandbox 禁止弹窗 */
  }
  if (host.copy) {
    await host.copy(url).catch(() => undefined)
  } else {
    await navigator.clipboard?.writeText(url).catch(() => undefined)
  }
  return 'copied'
}

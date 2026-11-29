/**
 * 设置对话框脏状态哨兵（UX-1）。
 *
 * ServerSection 等编辑位保存前先在这里登记「有未保存更改」；设置对话框的
 * 关闭按钮与 Esc 走 attemptSettingsClose，有登记时先弹应用内确认
 * （window.confirm 在沙箱 iframe 里被静默拦掉，沿用 AutoReply 的确认行模式）。
 * 模块级 Set：设置对话框不持有各折叠区的表单状态，这里只做跨组件汇总。
 */
const dirtyIds = new Set<string>()

/** 编辑位登记/解除脏标记（组件卸载时必须以 false 解除） */
export function reportSettingsDirty(id: string, dirty: boolean): void {
  if (dirty) dirtyIds.add(id)
  else dirtyIds.delete(id)
}

/** 是否有未保存的设置编辑（关闭设置对话框前询问用） */
export function hasUnsavedSettingsEdits(): boolean {
  return dirtyIds.size > 0
}

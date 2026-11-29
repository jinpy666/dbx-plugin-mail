/**
 * Sidebar 区块插槽（B0 并发脚手架；B2 注册「稍后」区块）
 *
 * B2：已稍后 / 提醒 / 已定时三个导航行（含徽标）+ 已定时内联面板 + 弹层宿主，
 * 见 components/later/sections.tsx。渲染位置：「保存的搜索」区块之后、标签区块之前。
 */
import type { ReactNode } from 'react'
import { LaterSections } from '../later/sections'

export interface NavSection {
  id: string
  render: () => ReactNode
}

/** 后续批次在此注册（不直接改 Sidebar.tsx）；注册表为空时不渲染任何新 DOM */
export const extraNavSections: NavSection[] = []

// B2：稍后处理三区块（点击切换 mail store 作用域，列表走对应视图数据）
extraNavSections.push({ id: 'later', render: () => <LaterSections /> })

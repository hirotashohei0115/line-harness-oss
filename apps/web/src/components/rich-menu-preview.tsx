'use client'
import { useState } from 'react'

export interface PreviewArea {
  bounds: { x: number; y: number; width: number; height: number }
  action:
    | { type: 'message'; text: string }
    | { type: 'uri'; uri: string; label?: string }
    | { type: 'postback'; data: string; displayText?: string; label?: string }
}

interface Props {
  imageSrc: string | null
  menuHeight: number
  areas: PreviewArea[]
  chatBarText: string
  accountName?: string
  /** name lookup for template ids (action=rich_menu_tpl&id=...) */
  templateNames?: Record<string, string>
  /** name lookup for flow ids (action=rich_menu_flow&id=...) */
  flowLabels?: Record<string, string>
  width?: number
}

const LINE_W = 2500
const STROKE = ['#3b82f6', '#ef4444', '#22c55e', '#f59e0b', '#8b5cf6', '#06b6d4']

export function describeAction(
  action: PreviewArea['action'],
  templateNames: Record<string, string> = {},
  flowLabels: Record<string, string> = {},
): { kind: string; detail: string; sends?: string } {
  if (action.type === 'message') return { kind: 'テキスト送信', detail: action.text, sends: action.text }
  if (action.type === 'uri') return { kind: 'URLを開く', detail: action.uri }
  const data = action.data
  const id = data.match(/[?&]?id=([^&]*)/)?.[1] ?? ''
  if (data.startsWith('action=rich_menu_tpl')) {
    return { kind: 'テンプレート送信', detail: templateNames[id] ?? (id || '未選択'), sends: action.displayText }
  }
  if (data.startsWith('action=rich_menu_flow')) {
    return { kind: 'LINEフロー起動', detail: flowLabels[id] ?? (id || '未選択'), sends: action.displayText }
  }
  if (data.startsWith('action=rich_menu_msg')) {
    let text = ''
    try { text = decodeURIComponent(data.replace('action=rich_menu_msg&text=', '')) } catch { /* ignore */ }
    return { kind: 'メッセージ返信', detail: text || '（未入力）', sends: action.displayText }
  }
  return { kind: 'ポストバック', detail: data, sends: action.displayText }
}

/** LINEトーク画面風のリッチメニュープレビュー */
export default function RichMenuPreview({
  imageSrc, menuHeight, areas, chatBarText, accountName = 'LINE公式アカウント',
  templateNames, flowLabels, width = 320,
}: Props) {
  const [open, setOpen] = useState(true)
  const [showAreas, setShowAreas] = useState(false)
  const [tapped, setTapped] = useState<number | null>(null)

  const sc = width / LINE_W
  const menuH = Math.round(menuHeight * sc)
  const tappedInfo = tapped !== null && areas[tapped] ? describeAction(areas[tapped].action, templateNames, flowLabels) : null

  return (
    <div style={{ width }}>
      <div className="rounded-2xl overflow-hidden border border-gray-300 shadow-sm bg-white select-none">
        {/* Header */}
        <div className="h-10 px-3 flex items-center gap-2 text-white text-sm font-semibold" style={{ backgroundColor: '#273246' }}>
          <span className="opacity-70">‹</span>
          <span className="truncate">{accountName}</span>
        </div>

        {/* Talk area */}
        <div className="relative h-40 p-3 flex flex-col justify-end gap-2" style={{ backgroundColor: '#8cabd9' }}>
          {tappedInfo?.sends && (
            <div className="self-end max-w-[80%] px-3 py-1.5 rounded-2xl text-xs text-gray-900 break-all" style={{ backgroundColor: '#85e249' }}>
              {tappedInfo.sends}
            </div>
          )}
          {tappedInfo && (
            <div className="self-center max-w-[95%] px-2.5 py-1.5 rounded-lg bg-black/50 text-[11px] text-white leading-snug break-all">
              エリア{tapped! + 1}：{tappedInfo.kind}
              <br />
              <span className="opacity-90">{tappedInfo.detail}</span>
            </div>
          )}
          {!tappedInfo && (
            <div className="self-center text-[11px] text-white/80">メニューをタップすると動作を確認できます</div>
          )}
        </div>

        {/* Rich menu */}
        {open && (
          <div className="relative bg-gray-100" style={{ width, height: menuH }}>
            {imageSrc ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={imageSrc} alt="リッチメニュー" className="absolute inset-0 w-full h-full object-fill" draggable={false} />
            ) : (
              <div className="absolute inset-0 flex items-center justify-center text-xs text-gray-400">画像なし</div>
            )}
            {areas.map((a, i) => (
              <button
                key={i}
                type="button"
                onClick={() => setTapped(i)}
                className="absolute transition-colors hover:bg-white/25 active:bg-black/20"
                style={{
                  left: a.bounds.x * sc,
                  top: a.bounds.y * sc,
                  width: a.bounds.width * sc,
                  height: a.bounds.height * sc,
                  outline: showAreas || tapped === i ? `2px solid ${STROKE[i % STROKE.length]}` : 'none',
                  outlineOffset: -2,
                }}
                title={`エリア${i + 1}`}
              >
                {showAreas && (
                  <span className="absolute top-1 left-1 w-4 h-4 rounded-full text-[10px] font-bold text-white flex items-center justify-center"
                    style={{ backgroundColor: STROKE[i % STROKE.length] }}>{i + 1}</span>
                )}
              </button>
            ))}
          </div>
        )}

        {/* Chat bar */}
        <button
          type="button"
          onClick={() => setOpen(o => !o)}
          className="w-full h-9 flex items-center justify-center gap-1 border-t border-gray-200 text-xs text-gray-700 bg-white hover:bg-gray-50"
        >
          <span className="truncate max-w-[80%]">{chatBarText || 'メニュー'}</span>
          <span className="text-[10px]">{open ? '▼' : '▲'}</span>
        </button>
      </div>

      <label className="mt-2 flex items-center gap-1.5 text-xs text-gray-500 cursor-pointer">
        <input type="checkbox" checked={showAreas} onChange={e => setShowAreas(e.target.checked)} />
        タップエリアの枠を表示
      </label>
    </div>
  )
}

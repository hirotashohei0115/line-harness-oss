'use client'
import { useState, useEffect, useCallback } from 'react'
import { fetchApi } from '@/lib/api'

const DAY_LABELS = ['日', '月', '火', '水', '木', '金', '土']

interface SpecialHour {
  id: string
  store_key: string
  date: string
  open_time: string
  close_time: string
  is_closed: number
}

interface Props {
  stores: { key: string; name: string }[]
  selectedStore: string
}

function formatDate(date: string): string {
  const [y, m, d] = date.split('-').map(Number)
  return `${y}/${m}/${d}（${DAY_LABELS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]}）`
}

const inputClass = 'border border-gray-300 rounded px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-green-500'

export default function SpecialHours({ stores, selectedStore }: Props) {
  const [items, setItems] = useState<SpecialHour[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(false)
  const [saving, setSaving] = useState(false)
  const [startDate, setStartDate] = useState('')
  const [endDate, setEndDate] = useState('')
  const [isClosed, setIsClosed] = useState(true)
  const [openTime, setOpenTime] = useState('10:00')
  const [closeTime, setCloseTime] = useState('19:00')
  const [targets, setTargets] = useState<string[]>([selectedStore])

  const storeName = stores.find(s => s.key === selectedStore)?.name ?? ''
  const today = new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10)
  const allSelected = targets.length === stores.length

  const load = useCallback(async () => {
    try {
      const res = await fetchApi<{ success: boolean; data: SpecialHour[] }>('/api/store-special-hours')
      setItems(res.data.filter(i => i.store_key === selectedStore))
      setLoadError(false)
    } catch { setLoadError(true) }
    setLoading(false)
  }, [selectedStore])

  useEffect(() => { load() }, [load])

  const handleSave = async () => {
    const end = endDate || startDate
    if (!startDate) { alert('日付を選択してください'); return }
    if (end < startDate) { alert('終了日は開始日以降にしてください'); return }
    if ((Date.parse(end) - Date.parse(startDate)) / 86400_000 >= 92) { alert('一度に登録できるのは92日分までです'); return }
    if (targets.length === 0) { alert('店舗を選択してください'); return }
    if (!isClosed && (!openTime || !closeTime || openTime >= closeTime)) { alert('閉店時間は開店時間より後にしてください'); return }
    setSaving(true)
    try {
      await fetchApi('/api/store-special-hours', {
        method: 'PUT',
        body: JSON.stringify({
          storeKeys: targets,
          startDate,
          endDate: end,
          openTime: isClosed ? '10:00' : openTime,
          closeTime: isClosed ? '19:00' : closeTime,
          isClosed,
        }),
      })
      setStartDate('')
      setEndDate('')
      await load()
      alert('保存しました')
    } catch { alert('保存に失敗しました') }
    setSaving(false)
  }

  const handleDelete = async (item: SpecialHour) => {
    if (!confirm(`${storeName} ${formatDate(item.date)} の設定を削除し、曜日別の営業時間に戻しますか？`)) return
    try {
      await fetchApi(`/api/store-special-hours/${item.id}`, { method: 'DELETE' })
      await load()
    } catch { alert('削除に失敗しました') }
  }

  return (
    <div className="bg-white rounded-lg border border-gray-200 overflow-hidden w-full max-w-lg">
      <div className="px-4 py-3 border-b border-gray-200 bg-gray-50">
        <h3 className="text-sm font-semibold text-gray-700">{storeName} — 日付指定の営業時間</h3>
        <p className="text-xs text-gray-500 mt-1">年末年始や臨時休業など。曜日別の設定より優先されます。</p>
      </div>

      <div className="px-4 py-4 space-y-3 border-b border-gray-200">
        <div className="flex flex-wrap items-center gap-2">
          <input type="date" aria-label="開始日" min={today} value={startDate} onChange={e => setStartDate(e.target.value)} className={inputClass} />
          <span className="text-gray-400 text-sm">〜</span>
          <input type="date" aria-label="終了日" min={startDate || today} value={endDate} onChange={e => setEndDate(e.target.value)} className={inputClass} />
          <span className="text-xs text-gray-400">1日だけなら終了日は空欄</span>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-sm text-gray-600">
          <label className="flex items-center gap-1.5 cursor-pointer">
            <input type="radio" name="specialType" checked={isClosed} onChange={() => setIsClosed(true)} />
            休業
          </label>
          <label className="flex items-center gap-1.5 cursor-pointer">
            <input type="radio" name="specialType" checked={!isClosed} onChange={() => setIsClosed(false)} />
            時間を変更
          </label>
          {!isClosed && (
            <div className="flex items-center gap-2">
              <input type="time" aria-label="開店時間" value={openTime} onChange={e => setOpenTime(e.target.value)} className={inputClass} />
              <span className="text-gray-400">〜</span>
              <input type="time" aria-label="閉店時間" value={closeTime} onChange={e => setCloseTime(e.target.value)} className={inputClass} />
            </div>
          )}
        </div>

        <div>
          <div className="flex items-center gap-3 mb-1.5">
            <span className="text-xs font-medium text-gray-600">適用する店舗</span>
            <button type="button" onClick={() => setTargets(allSelected ? [selectedStore] : stores.map(s => s.key))}
              className="text-xs text-green-600 hover:underline">
              {allSelected ? 'この店舗だけにする' : '全店舗を選択'}
            </button>
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1.5">
            {stores.map(s => (
              <label key={s.key} className="flex items-center gap-1.5 text-sm text-gray-600 cursor-pointer">
                <input type="checkbox" checked={targets.includes(s.key)} className="rounded"
                  onChange={e => setTargets(prev => e.target.checked ? [...prev, s.key] : prev.filter(k => k !== s.key))} />
                {s.name}
              </label>
            ))}
          </div>
        </div>

        <button onClick={handleSave} disabled={saving}
          className="px-6 py-2 text-sm text-white rounded-lg disabled:opacity-50"
          style={{ backgroundColor: '#06C755' }}>
          {saving ? '保存中...' : '登録'}
        </button>
      </div>

      <div className="divide-y divide-gray-100">
        {loading ? (
          <p className="px-4 py-4 text-sm text-gray-400">読み込み中...</p>
        ) : loadError ? (
          <p className="px-4 py-4 text-sm text-red-500">読み込みに失敗しました。ページを再読み込みしてください。</p>
        ) : items.length === 0 ? (
          <p className="px-4 py-4 text-sm text-gray-400">今日以降の登録はありません</p>
        ) : items.map(i => (
          <div key={i.id} className="flex items-center gap-3 px-4 py-2.5 text-sm">
            <span className="w-36 text-gray-700">{formatDate(i.date)}</span>
            <span className={i.is_closed === 1 ? 'text-red-500 font-medium' : 'text-gray-700'}>
              {i.is_closed === 1 ? '休業' : `${i.open_time}〜${i.close_time}`}
            </span>
            <button onClick={() => handleDelete(i)} className="ml-auto text-xs text-gray-400 hover:text-red-500">削除</button>
          </div>
        ))}
      </div>
    </div>
  )
}

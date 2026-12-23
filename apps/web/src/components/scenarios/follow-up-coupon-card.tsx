'use client'

import { useEffect, useState } from 'react'
import { api, type FollowUpCoupon } from '@/lib/api'
import FlexPreview from '@/components/flex-preview'

/** 見積もり翌日の自動クーポン（MacBook のみ。他アカウントでは何も表示しない） */
export default function FollowUpCouponCard({ accountId }: { accountId: string }) {
  const [coupon, setCoupon] = useState<FollowUpCoupon | null>(null)
  const [error, setError] = useState(false)

  useEffect(() => {
    let ignore = false
    api.followUpCoupon
      .get(accountId)
      .then((res) => {
        if (ignore) return
        if (res.success) setCoupon(res.data)
        else setError(true)
      })
      .catch(() => {
        if (!ignore) setError(true)
      })
    return () => {
      ignore = true
    }
  }, [accountId])

  if (error) {
    return <p className="mt-6 text-sm text-red-600">自動クーポンの読み込みに失敗しました。ページを再読み込みしてください。</p>
  }
  if (!coupon) return null

  return (
    <section className="mt-6 bg-white rounded-lg shadow-sm border border-gray-200 p-5">
      <div className="flex items-center gap-2">
        <h2 className="text-sm font-semibold text-gray-900">見積もり翌日の自動クーポン</h2>
        <span
          className={`px-2 py-0.5 rounded-full text-xs font-medium ${
            coupon.enabled ? 'bg-green-100 text-green-700' : 'bg-gray-100 text-gray-600'
          }`}
        >
          {coupon.enabled ? '配信中' : '停止中'}
        </span>
      </div>
      {!coupon.enabled && <p className="mt-2 text-sm text-gray-700">現在、このクーポンは誰にも送信されません。以下は配信していたときの内容です。</p>}
      <ul className="mt-2 text-xs text-gray-600 space-y-1 list-disc pl-4">
        <li>毎日10:00に、前日に見積もりした方へ送信します（1人1回まで）</li>
        <li>郵送依頼・来店予約・出張依頼・受注入力がある方、受注後の対応マークが付いている方には送りません</li>
      </ul>
      <div className="mt-4 grid gap-6 md:grid-cols-2">
        <div>
          <h3 className="mb-2 text-xs font-medium text-gray-500">送信内容</h3>
          <FlexPreview content={coupon.content} maxWidth={300} />
        </div>
        <div>
          <h3 className="mb-2 text-xs font-medium text-gray-500">送信履歴（最新50件）</h3>
          {coupon.history.length === 0 ? (
            <p className="text-sm text-gray-500">まだ送信していません</p>
          ) : (
            <ul className="max-h-80 overflow-y-auto divide-y divide-gray-100 border border-gray-200 rounded-lg">
              {coupon.history.map((h) => (
                <li key={`${h.friendId}-${h.sentDate}`} className="flex items-center gap-3 px-3 py-2 text-sm">
                  <span className="shrink-0 text-xs text-gray-500 tabular-nums">{h.sentDate.replaceAll('-', '/')}</span>
                  <span className="min-w-0 flex-1 truncate text-gray-900">{h.displayName || '名前なし'}</span>
                  <span className="max-w-[40%] truncate text-xs text-gray-500">{h.modelName}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  )
}

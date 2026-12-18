import { useEffect, useRef, useState } from 'react'
import type { QianwenSessionStatus } from '@shared/contracts'
import { useConfirmStore } from '../stores/confirm'
import { toast } from '../stores/toast'

/**
 * 千问创作网页额度通道：没有 Base URL / API Key，凭据是独立持久分区里用户本人扫码的网页登录态。
 * 这里只负责打开登录窗、展示积分并发起退出；Cookie 由主进程的隐藏窗口持有，渲染层接触不到。
 */
export function QianwenSessionControls({
  onSessionChange, disabled = false
}: { onSessionChange: () => void; disabled?: boolean }): React.JSX.Element {
  const onChanged = useRef(onSessionChange)
  useEffect(() => { onChanged.current = onSessionChange }, [onSessionChange])
  const [status, setStatus] = useState<QianwenSessionStatus | null>(null)
  const [busy, setBusy] = useState<'login' | 'logout' | null>(null)
  const [waiting, setWaiting] = useState(false)
  const [message, setMessage] = useState('')

  const refresh = async (): Promise<QianwenSessionStatus | null> => {
    const res = await window.api.gateway.qianwenStatus().catch(() => null)
    if (!res?.ok) return null
    setStatus(res.data)
    return res.data
  }

  useEffect(() => {
    let alive = true
    void (async () => {
      const res = await window.api.gateway.qianwenStatus().catch(() => null)
      if (!alive || !res?.ok) return
      setStatus(res.data)
      if (!res.data.loggedIn) setMessage('尚未登录：点击「登录千问创作」打开网页窗口，本人扫码即可')
    })()
    return () => { alive = false }
  }, [])

  // 登录窗由用户本人扫码；面板按固定节奏查询会话，登录成功即停，超过 3 分钟未完成则停表。
  useEffect(() => {
    if (!waiting) return
    let stopped = false
    let checking = false
    const deadline = Date.now() + 3 * 60_000
    const timer = window.setInterval(() => {
      if (Date.now() > deadline) {
        stopped = true
        window.clearInterval(timer)
        setWaiting(false)
        setMessage('还没检测到登录，可在登录窗重新扫码后再点「刷新状态」')
        return
      }
      if (checking) return
      checking = true
      void refresh()
        .then((data) => {
          if (stopped || !data?.loggedIn) return
          stopped = true
          window.clearInterval(timer)
          setWaiting(false)
          onChanged.current()
          setMessage(
            typeof data.totalCredit === 'number'
              ? `登录成功，当前网页积分 ${data.totalCredit}`
              : '登录成功'
          )
          toast('千问创作网页登录成功')
        })
        .catch(() => undefined)
        .finally(() => { checking = false })
    }, 3000)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [waiting])

  const openLogin = async (): Promise<void> => {
    setBusy('login')
    setMessage('')
    const res = await window.api.gateway.qianwenLoginOpen().catch(() => null)
    setBusy(null)
    if (!res?.ok) {
      setMessage('打开千问创作登录窗失败，请重试')
      return
    }
    setStatus(res.data)
    if (res.data.loggedIn) {
      setMessage(
        typeof res.data.totalCredit === 'number'
          ? `已登录，当前网页积分 ${res.data.totalCredit}`
          : '已登录'
      )
      onChanged.current()
      return
    }
    setWaiting(true)
    setMessage('已打开「千问创作 · 登录」窗口，请在窗口中本人扫码登录（成功后自动刷新）')
  }

  const logout = async (): Promise<void> => {
    if (!await useConfirmStore.getState().confirm({
      title: '退出千问创作网页账号？',
      message: '退出后将清除本应用内保存的千问创作网页登录态，正在查询的视频任务会因无法访问网页会话而失败。',
      confirmText: '退出登录', danger: true
    })) return
    setBusy('logout')
    setWaiting(false)
    try {
      const res = await window.api.gateway.qianwenLogout()
      if (res.ok) {
        onChanged.current()
        await refresh()
        setMessage('已退出千问创作网页账号')
      } else {
        setMessage(res.error.message)
      }
    } catch {
      setMessage('退出登录失败，请重试')
    } finally {
      setBusy(null)
    }
  }

  const loggedIn = Boolean(status?.loggedIn)
  const credit = typeof status?.totalCredit === 'number' ? status.totalCredit : undefined
  return (
    <>
      <div className="gw-row">
        <span className="gw-label">网页额度</span>
        <span className="gw-empty">
          千问创作网页通道不需要 Base URL 与 API Key，使用你本人扫码登录的网页账号积分
        </span>
      </div>
      <div className="gw-row">
        <span className="gw-label">登录</span>
        <button
          className="btn-ghost small"
          disabled={disabled || busy !== null || waiting}
          onClick={() => void openLogin()}
        >
          {waiting ? '等待扫码…' : busy === 'login' ? '打开中…' : '登录千问创作'}
        </button>
        <button
          className="btn-ghost small"
          disabled={disabled || busy !== null}
          onClick={() => void refresh().then(() => setMessage('已刷新登录状态'))}
        >
          刷新状态
        </button>
        <button
          className="btn-ghost small"
          disabled={disabled || busy !== null}
          onClick={() => void logout()}
        >
          退出登录
        </button>
      </div>
      <div className="gw-empty" role="status">
        {status === null
          ? '正在读取千问创作登录状态…'
          : loggedIn
            ? `已登录${credit !== undefined ? ` · 网页积分 ${credit}` : ''}`
            : '未登录'}
        {message ? ` · ${message}` : ''}
      </div>
    </>
  )
}
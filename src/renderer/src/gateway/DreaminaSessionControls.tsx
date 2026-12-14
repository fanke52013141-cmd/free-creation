import { useEffect, useRef, useState } from 'react'
import { useConfirmStore } from '../stores/confirm'
import { toast } from '../stores/toast'

/** Shared device flow: only this component owns the short-lived device code. */
export function DreaminaSessionControls({
  onSessionChange, disabled = false
}: { onSessionChange: () => void; disabled?: boolean }): React.JSX.Element {
  const onChanged = useRef(onSessionChange)
  useEffect(() => { onChanged.current = onSessionChange }, [onSessionChange])
  /** 即梦 的设备流登录：pending 时持有授权材料并轮询 checklogin。 */
  const [dreaminaLogin, setDreaminaLogin] = useState<{
    verificationUri?: string
    userCode?: string
    deviceCode: string
    expiresAt?: string
  } | null>(null)
  const [dreaminaLoginBusy, setDreaminaLoginBusy] = useState(false)
  const [dreaminaLoginMsg, setDreaminaLoginMsg] = useState('')

  // 授权在浏览器里完成，面板按固定节奏查询；过期或失败即停止，避免无限轮询。
  useEffect(() => {
    const deviceCode = dreaminaLogin?.deviceCode
    if (!deviceCode) return
    let stopped = false
    let checking = false
    const deadline = Date.parse(dreaminaLogin.expiresAt ?? '') || Date.now() + 10 * 60_000
    const timer = window.setInterval(() => {
      if (Date.now() > deadline) {
        stopped = true
        window.clearInterval(timer)
        setDreaminaLogin(null)
        setDreaminaLoginMsg('登录授权已过期，请重新登录')
        return
      }
      if (checking) return
      checking = true
      void (async () => {
        const res = await window.api.gateway.dreaminaLoginCheck(deviceCode)
        if (stopped) return
        if (!res.ok) {
          setDreaminaLoginMsg(`检查登录失败：${res.error.message}`)
          return
        }
        if (res.data.status === 'success') {
          window.clearInterval(timer)
          setDreaminaLogin(null)
          onChanged.current()
          setDreaminaLoginMsg('即梦登录成功，点「检测本机 CLI」刷新状态')
          toast('即梦登录成功')
          return
        }
        if (res.data.status === 'expired' || res.data.status === 'failed') {
          window.clearInterval(timer)
          setDreaminaLogin(null)
          setDreaminaLoginMsg(res.data.message)
          return
        }
        setDreaminaLoginMsg(res.data.message)
      })().catch(() => {
        if (!stopped) setDreaminaLoginMsg('暂时无法检查登录状态')
      }).finally(() => { checking = false })
    }, 2500)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [dreaminaLogin])

  /**
   * 一键登录：主进程发起设备流并把浏览器打开，这里只负责展示材料与轮询结果。
   * 登录态由 CLI 自己持久化，应用不接触任何 token。
   */
  const startDreaminaLogin = async (): Promise<void> => {
    setDreaminaLoginBusy(true)
    setDreaminaLoginMsg('')
    const res = await window.api.gateway.dreaminaLoginStart().catch(() => null)
    setDreaminaLoginBusy(false)
    if (!res) return setDreaminaLoginMsg('发起登录失败，请重试')
    if (!res.ok) {
      setDreaminaLoginMsg(`发起登录失败：${res.error.message}`)
      return
    }
    if (res.data.status === 'already') {
      setDreaminaLogin(null)
      setDreaminaLoginMsg(`${res.data.message}，无需重复授权`)
      toast('本机已有有效登录态')
      return
    }
    if (res.data.status !== 'pending' || !res.data.deviceCode) {
      setDreaminaLogin(null)
      setDreaminaLoginMsg(res.data.message)
      return
    }
    setDreaminaLogin({
      ...(res.data.verificationUri ? { verificationUri: res.data.verificationUri } : {}),
      ...(res.data.userCode ? { userCode: res.data.userCode } : {}),
      ...(res.data.expiresAt ? { expiresAt: res.data.expiresAt } : {}),
      deviceCode: res.data.deviceCode
    })
    setDreaminaLoginMsg('已打开浏览器，请在页面中完成授权（本面板会自动检测结果）')
  }

  const exitDreaminaLogin = async (): Promise<void> => {
    if (!await useConfirmStore.getState().confirm({
      title: '退出本机即梦账号？', message: '所有即梦连接共用这台设备的登录态。执行中的任务可能需要原账号才能继续查询。',
      confirmText: '退出登录', danger: true
    })) return
    setDreaminaLoginBusy(true)
    setDreaminaLogin(null)
    try {
      const result = await window.api.gateway.dreaminaLogout()
      if (result.ok) onSessionChange()
      setDreaminaLoginMsg(result.ok ? '已退出即梦，可以重新登录其他账号' : result.error.message)
    } catch {
      setDreaminaLoginMsg('退出即梦失败，请重试')
    } finally {
      setDreaminaLoginBusy(false)
    }
  }

  const copyDreaminaLink = (value: string): void => {
    if (!navigator.clipboard) {
      toast('当前环境不支持剪贴板，请手动复制')
      return
    }
    void navigator.clipboard.writeText(value).then(
      () => toast('已复制'),
      () => toast('复制失败，请手动选择文本')
    )
  }

  return (
    <>
      <div className="gw-row">
        <span className="gw-label">本机通道</span>
        <span className="gw-empty">
          即梦 CLI 不需要 Base URL 与 API Key，直接使用本机登录态
        </span>
      </div>
      <div className="gw-row">
        <span className="gw-label">登录</span>
        <button
          className="btn-ghost small"
          disabled={disabled || dreaminaLoginBusy || !!dreaminaLogin}
          onClick={() => void startDreaminaLogin()}
        >
          登录即梦
        </button>
        <button
          className="btn-ghost small"
          disabled={disabled || dreaminaLoginBusy}
          onClick={() => void exitDreaminaLogin()}
        >
          退出登录
        </button>
      </div>
      {dreaminaLogin && (
        <div className="gw-empty">
          已打开浏览器；若未自动跳转请手动打开
          {dreaminaLogin.verificationUri ? (
            <>
              {' '}
              <code>{dreaminaLogin.verificationUri}</code>{' '}
              <button
                className="btn-ghost small"
                onClick={() => copyDreaminaLink(dreaminaLogin.verificationUri!)}
              >
                复制链接
              </button>
            </>
          ) : null}
          {dreaminaLogin.userCode ? (
            <>
              {' '}
              并输入设备码 <code>{dreaminaLogin.userCode}</code>
            </>
          ) : null}
        </div>
      )}
      {dreaminaLoginMsg && <div className="gw-empty">{dreaminaLoginMsg}</div>}
    </>
  )
}

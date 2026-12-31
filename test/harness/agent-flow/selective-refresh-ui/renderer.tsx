/* L1: production React and a counted synthetic host. No actual native approval or C4 decision. */
// The Node TS graph includes this fixture but not the renderer ambient declarations.
// Reuse the exact production preload type; do not provide a permissive stand-in.
import type { Api } from '../../../../src/preload/index'
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { StageSelectiveRefresh } from '../../../../src/renderer/src/canvas/StageSelectiveRefresh'
import { StageRefreshHistorical } from '../../../../src/renderer/src/canvas/StageRefreshHistorical'
import { useStageRefreshDiscovery } from '../../../../src/renderer/src/canvas/use-stage-refresh-discovery'
import {
  selectiveRefreshApi,
  type RefreshScope,
  type RefreshHumanWait
} from '../../../../src/renderer/src/canvas/stage-selective-refresh-client'
import { ModalShell } from '../../../../src/renderer/src/components/ModalShell'
import '../../../../src/renderer/src/assets/ui-foundation.css'
import '../../../../src/renderer/src/assets/modal-shell.css'
import '../../../../src/renderer/src/canvas/agent-stage-studio.css'
import '../../../../src/renderer/src/assets/scrollbars.css'
type Fixture = { submitted?: RefreshHumanWait; beforeResumeCalls: number; opened: string[] }
declare global {
  interface Window {
    api: Api
    fixtureRefresh?: Fixture
  }
}
function fixture(): Fixture {
  if (!window.fixtureRefresh) throw Error('Selective refresh test fixture missing')
  return window.fixtureRefresh
}
const state = fixture(),
  scope: RefreshScope = { projectId: 'project-a', coordinatorId: 'flow', runId: 'run-a' }
const names = {
  role: '角色',
  board: '分镜汇总',
  prep: '构图前置',
  other: '另一个出口',
  human: '人工复核'
}
function Workbench({ close }: { close: () => void }): React.JSX.Element {
  const [stage, setStage] = useState('board'),
    [rev, setRev] = useState(0),
    [submitted, setSubmitted] = useState(state.submitted)
  const api = selectiveRefreshApi(),
    d = useStageRefreshDiscovery(scope, api, rev),
    stale = d.value?.selectiveRefreshNodeIds ?? [],
    binding = d.value?.staleStageBindings.find((x) => x.nodeId === stage)
  return (
    <ModalShell title="更新工作台 L1 夹具" size="fullscreen" onClose={close}>
      {api && (
        <StageSelectiveRefresh
          scope={scope}
          api={api}
          staleNodeIds={stale}
          names={names}
          disabled={!d.ready}
          resumeAvailable={!!d.value?.resumeAvailable}
          onReadRun={() => setRev((x) => x + 1)}
          onOpenHumanGate={(id) => {
            state.opened.push(id)
            setStage(id)
          }}
          submittedHumanWait={submitted?.nodeId === stage ? submitted : undefined}
          beforeResumeHuman={async (wait) => {
            state.beforeResumeCalls++
            return (
              submitted?.nodeId === wait.nodeId &&
              submitted.taskId === wait.taskId &&
              submitted.waitRevision === wait.waitRevision
            )
          }}
        />
      )}
      {binding ? (
        <StageRefreshHistorical
          key={JSON.stringify(binding)}
          projectId={scope.projectId}
          binding={binding}
          names={names}
          renderValue={(v) => <pre>{v.kind === 'text' ? v.text : JSON.stringify(v)}</pre>}
        />
      ) : (
        <p data-testid="formal">当前有效成果</p>
      )}
      {stage === 'human' && (
        <button onClick={() => setSubmitted(state.submitted)}>夹具：读取本轮人工提交</button>
      )}
      <button onClick={() => setRev((x) => x + 1)}>夹具：重新读取范围</button>
    </ModalShell>
  )
}
export function App(): React.JSX.Element {
  const [open, setOpen] = useState(true)
  return open ? (
    <Workbench close={() => setOpen(false)} />
  ) : (
    <button onClick={() => setOpen(true)}>重开工作台</button>
  )
}
createRoot(document.getElementById('root')!).render(<App />)

/* L1 isolated renderer: synthetic receipts only; no native decision, production DB or model. */
import { useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  StageWorkspacePanel,
  type WorkspaceNavigation
} from '../../../../src/renderer/src/canvas/StageWorkspacePanel'
import { StageViewMemory } from '../../../../src/renderer/src/canvas/stage-view-memory'
import type { StageWorkspaceApi } from '../../../../src/renderer/src/canvas/stage-workspace-client'
import type { WorkspaceView } from '../../../../src/shared/agent-flow/stage-workspace'
import { ModalShell } from '../../../../src/renderer/src/components/ModalShell'
import '../../../../src/renderer/src/assets/ui-foundation.css'
import '../../../../src/renderer/src/assets/modal-shell.css'
import '../../../../src/renderer/src/canvas/agent-stage-studio.css'
import '../../../../src/renderer/src/assets/scrollbars.css'
const branch: WorkspaceView = {
  branchId: 'A',
  revision: 3,
  name: '角色方向 A',
  archived: false,
  mode: 'selection',
  savedAt: 1,
  parentBranchId: null,
  forkSeq: null,
  draft: '银色月亮',
  input: '',
  turns: []
}
const ok = <T,>(data: T) => ({ ok: true as const, data: structuredClone(data) })
type Scenario = {
  formal: { versionId: string; text: string }
  historical?: WorkspaceView
  originalContinue: number
}
// Playwright injects this before the bundle is loaded. It is not present in a normal window.
declare global {
  interface Window {
    fixtureRevision?: Scenario
  }
}
const injectedScenario = window.fixtureRevision
if (
  !injectedScenario ||
  typeof injectedScenario.formal?.versionId !== 'string' ||
  typeof injectedScenario.formal?.text !== 'string' ||
  !Number.isSafeInteger(injectedScenario.originalContinue) ||
  injectedScenario.originalContinue < 0
)
  throw Error('Stage revision browser fixture missing or invalid initial scenario.')
const scenario: Scenario = injectedScenario
const resolve = (id?: string): WorkspaceView =>
  id && scenario.historical?.branchId === id ? scenario.historical : branch
const api: StageWorkspaceApi = {
  flowStageFeature: async () => ok({ enabled: true }),
  flowStageGet: async (v) => ok(resolve(v.branchId)),
  flowStageOpen: async (v) => ok(resolve(v.branchId)),
  flowStageList: async () =>
    ok({ branches: [branch, ...(scenario.historical ? [scenario.historical] : [])] }),
  flowStageSave: async (v) => {
    Object.assign(branch, v.patch, { revision: branch.revision + 1 })
    return ok({ branchId: 'A', revision: branch.revision, savedAt: 1 })
  },
  flowStageFork: async () => {
    throw Error('unexpected fork')
  },
  flowStageArchive: async () => {
    throw Error('unexpected archive')
  }
}
const memory = new StageViewMemory(),
  target = {
    projectId: 'project-a',
    coordinatorId: 'flow',
    stageKey: 'role',
    nodeId: 'role',
    identity: { kind: 'run' as const, runId: 'run-a' }
  }
export function App(): React.JSX.Element {
  const [formal, setFormal] = useState({ ...scenario.formal }),
    [open, setOpen] = useState(true),
    [continued, setContinued] = useState(false),
    ref = useRef<WorkspaceNavigation | null>(null)
  return open ? (
    <ModalShell title="角色工作台" size="fullscreen" onClose={() => setOpen(false)}>
      <StageWorkspacePanel
        api={api}
        target={target}
        controlRef={ref}
        memory={memory}
        fixed={<p>固定剧本</p>}
        formal={
          <p data-testid="current-formal">
            {formal.text} · {formal.versionId}
          </p>
        }
        onReadFormal={() => setFormal({ ...scenario.formal })}
        onContinueOriginal={
          continued
            ? undefined
            : () => {
                scenario.originalContinue++
                setContinued(true)
              }
        }
        adoptionBase={{ versionId: formal.versionId }}
        stageNames={{
          role: '角色',
          board: '分镜汇总',
          script: '剧本',
          scene: '场景',
          prop: '道具'
        }}
      />
    </ModalShell>
  ) : (
    <button onClick={() => setOpen(true)}>重开工作台</button>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
